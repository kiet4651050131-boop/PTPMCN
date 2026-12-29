// Tu dong hoa tien luong:
// 1) Tu tao ky luong Nhap cho thang hien tai va tinh/cap nhat phieu nhap theo gio hang ngay.
// 2) Tu kiem tra va chot ky luong cua thang truoc vao mot ngay gio cau hinh, chi khi khong con canh bao critical;
//    neu bi chan thi KHONG chot, gui thong bao cho HR/Admin (khong spam lap lai) va tu thu lai vao ngay sau.
const { db, audit, notifyUser } = require('./db');

const SYSTEM_USER = { id: 0, email: 'system-auto-payroll@hrm.local', name: 'Hệ thống tự động', role: 'admin' };

let stateTableReady = false;
function ensureStateTable() {
  if (stateTableReady) return;
  db.exec(`CREATE TABLE IF NOT EXISTS payroll_automation_runs (
    kind TEXT PRIMARY KEY,
    last_run_date TEXT NOT NULL DEFAULT '',
    last_status TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    notified_key TEXT NOT NULL DEFAULT '',
    ran_at TEXT NOT NULL DEFAULT ''
  )`);
  stateTableReady = true;
}

function readRunState() {
  ensureStateTable();
  const rows = db.prepare('SELECT * FROM payroll_automation_runs').all();
  const map = { draft: null, lock: null };
  rows.forEach((r) => { map[r.kind] = r; });
  return map;
}

function writeRunState(kind, { lastRunDate, status, detail = '', notifiedKey = '' }) {
  ensureStateTable();
  const existing = db.prepare('SELECT last_run_date, notified_key FROM payroll_automation_runs WHERE kind = ?').get(kind);
  const dateVal = lastRunDate !== undefined && lastRunDate !== null ? lastRunDate : (existing ? existing.last_run_date : '');
  const nKey = notifiedKey !== undefined ? notifiedKey : (existing ? existing.notified_key : '');
  db.prepare(`INSERT INTO payroll_automation_runs(kind, last_run_date, last_status, detail, notified_key, ran_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind) DO UPDATE SET last_run_date = excluded.last_run_date, last_status = excluded.last_status,
      detail = excluded.detail, notified_key = excluded.notified_key, ran_at = excluded.ran_at`)
    .run(kind, String(dateVal || ''), String(status || ''), String(detail || '').slice(0, 500), String(nKey || ''), new Date().toISOString());
}

function shiftMonth(monthStr, delta) {
  const [y, m] = String(monthStr).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + Number(delta || 0), 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function defaultDeps() {
  const pc = require('./payroll-client');
  const { employeeQuery, employeesByIds } = require('./employee-client');
  const { usersByRoles, usersByEmails } = require('./identity-client');
  const { configSettings } = require('./config-client');
  const { notifyWorkflowEmail } = require('./mailer');
  return {
    payrollPeriods: pc.payrollPeriods,
    payrollPeriod: pc.payrollPeriod,
    createPayrollPeriod: pc.createPayrollPeriod,
    calculatePayrollPeriod: pc.calculatePayrollPeriod,
    lockPayrollPeriod: pc.lockPayrollPeriod,
    payrollPayslips: pc.payrollPayslips,
    payrollSalaries: pc.payrollSalaries,
    employeeQuery,
    employeesByIds,
    usersByRoles,
    usersByEmails,
    configSettings,
    notifyWorkflowEmail,
    notifyUser,
    audit,
  };
}

async function criticalPayrollAlerts(month, payrollEmployeeIds, deps = defaultDeps()) {
  const employees = (await deps.employeeQuery()).filter((employee) => payrollEmployeeIds.has(employee.id));
  const salaryRows = await deps.payrollSalaries([...payrollEmployeeIds]);
  const salaryIds = new Set(salaryRows.map((row) => Number(row.employee_id)));
  const critical = [];
  employees.forEach((employee) => {
    if (!salaryIds.has(employee.id)) critical.push(`${employee.code}: chưa được thiết lập lương`);
  });
  return critical;
}

async function lockWithNotifications(periodRow, payslips, actor, auditAction, deps = defaultDeps()) {
  const employeeEmails = (await deps.employeesByIds(payslips.map((slip) => slip.employee_id))).map((employee) => employee.email);
  const employees = await deps.usersByEmails(employeeEmails);
  await deps.lockPayrollPeriod(periodRow.id);
  employees.forEach((employee) => {
    deps.notifyUser(employee.id, 'Phiếu lương đã sẵn sàng', `Phiếu lương tháng ${periodRow.month} đã được chốt.`, '/pay');
  });
  deps.notifyWorkflowEmail(
    employees.map((employee) => employee.email),
    'Phiếu lương đã sẵn sàng',
    `Phiếu lương tháng ${periodRow.month} đã được chốt. Đăng nhập hệ thống để xem phiếu lương.`
  );
  deps.audit(actor, auditAction);
}

async function findPeriodByMonth(month, deps) {
  const periods = await deps.payrollPeriods();
  return periods.find((p) => String(p.month) === String(month)) || null;
}

async function runPayrollAutoDraft({ month, actor = SYSTEM_USER, deps = defaultDeps() } = {}) {
  const targetMonth = String(month || '');
  let period = await findPeriodByMonth(targetMonth, deps);
  let created = false;
  if (!period) {
    try {
      const res = await deps.createPayrollPeriod(targetMonth, actor.email || 'system-auto-payroll');
      created = true;
      period = await deps.payrollPeriod(Number(res.id));
    } catch (error) {
      if (Number(error && error.statusCode) === 409) period = await findPeriodByMonth(targetMonth, deps);
      else throw error;
    }
  }
  if (!period) return { kind: 'draft', month: targetMonth, status: 'not-found', message: `Không tìm thấy hoặc không tạo được kỳ lương tháng ${targetMonth}.` };
  const current = await deps.payrollPeriod(Number(period.id));
  if (!current || current.status !== 'Nháp') {
    return {
      kind: 'draft', month: targetMonth, status: 'skipped-locked', period_id: Number(period.id),
      message: `Kỳ lương tháng ${targetMonth} đã chốt nên hệ thống không tính lại, dữ liệu được giữ nguyên.`,
    };
  }
  const calc = await deps.calculatePayrollPeriod(current.id);
  const count = Number(calc?.count || 0);
  deps.audit(actor, `Tự động ${created ? 'tạo kỳ lương và ' : ''}tính lương nháp tháng ${targetMonth}: ${count} phiếu`);
  return {
    kind: 'draft',
    month: targetMonth,
    status: created ? 'created-and-calculated' : 'calculated',
    period_id: Number(current.id),
    count,
    skipped: Number((calc?.skipped || []).length),
    message: `Đã ${created ? 'tự tạo kỳ lương tháng ' + targetMonth + ' và ' : ''}tính lương nháp cho ${count} nhân viên.`,
  };
}

async function runPayrollAutoLock({ month, actor = SYSTEM_USER, deps = defaultDeps() } = {}) {
  const targetMonth = String(month || '');
  const period = await findPeriodByMonth(targetMonth, deps);
  if (!period) {
    return { kind: 'lock', month: targetMonth, status: 'not-found', message: `Chưa có kỳ lương tháng ${targetMonth} để tự động chốt.` };
  }
  const current = await deps.payrollPeriod(Number(period.id));
  if (!current || current.status === 'Đã chốt') {
    return {
      kind: 'lock', month: targetMonth, status: 'already-locked', period_id: Number(period.id),
      message: `Kỳ lương tháng ${targetMonth} đã được chốt trước đó, hệ thống bỏ qua.`,
    };
  }
  let calcSummary = '';
  try {
    const calc = await deps.calculatePayrollPeriod(current.id);
    calcSummary = ` (đã tự tính lại lương mới nhất cho ${Number(calc?.count || 0)} nhân viên)`;
  } catch (error) {
    return {
      kind: 'lock', month: targetMonth, status: 'calculate-failed', period_id: Number(current.id),
      message: `Không tính được lương trước khi tự chốt: ${error && error.message ? error.message : 'lỗi không rõ'}`,
    };
  }
  const payslips = await deps.payrollPayslips(current.id);
  if (!payslips.length) {
    return {
      kind: 'lock', month: targetMonth, status: 'no-payslips', period_id: Number(current.id),
      message: `Kỳ lương tháng ${targetMonth} chưa có phiếu lương nào nên chưa thể chốt.`,
    };
  }
  const critical = await criticalPayrollAlerts(targetMonth, new Set(payslips.map((s) => Number(s.employee_id))), deps);
  if (critical.length) {
    deps.audit(actor, `Bỏ qua tự động chốt kỳ lương ${targetMonth} do còn ${critical.length} cảnh báo critical`);
    return {
      kind: 'lock', month: targetMonth, status: 'blocked-critical', period_id: Number(current.id),
      critical: critical.slice(0, 50), total: critical.length,
      message: `Chưa thể tự động chốt kỳ lương tháng ${targetMonth}${calcSummary} vì còn ${critical.length} cảnh báo critical: ${critical.slice(0, 5).join('; ')}. Hệ thống giữ nguyên trạng thái nháp và sẽ tự thử lại sau.`,
    };
  }
  await lockWithNotifications(current, payslips, actor, `Tự động chốt kỳ lương ${targetMonth} theo lịch hệ thống`, deps);
  return {
    kind: 'lock', month: targetMonth, status: 'locked', period_id: Number(current.id), count: payslips.length,
    message: `Đã tự động chốt kỳ lương tháng ${targetMonth} với ${payslips.length} phiếu lương${calcSummary} và gửi thông báo cho nhân viên.`,
  };
}

// Ham thuan kiem tra lich chay, de test doc lap khong can mo ket noi.
function checkDueJobs(settings, stateMap, nowDate, nowHM) {
  const s = settings || {};
  const st = stateMap || {};
  const draftEnabled = s.payroll_auto_draft_enabled !== '0';
  const lockEnabled = s.payroll_auto_lock_enabled !== '0';
  const draftTime = String(s.payroll_auto_draft_time || '00:30');
  const lockTime = String(s.payroll_auto_lock_time || '08:00');
  const lockDay = Math.min(28, Math.max(1, Number(s.payroll_auto_lock_day || 3) || 3));
  const scheduledLockDate = `${nowDate.slice(0, 7)}-${String(lockDay).padStart(2, '0')}`;

  const draftLast = st.draft && st.draft.last_run_date;
  const lockLast = st.lock && st.lock.last_run_date;
  const draftDue = draftEnabled && nowHM >= draftTime && draftLast !== nowDate;
  // Chi tu chay sau moc lich chot trong thang; neu hom do bi chan critical, cac ngay sau van tu thu lai 1 lan/ngay.
  const lockDue = lockEnabled && nowDate >= scheduledLockDate && nowHM >= lockTime && lockLast !== nowDate;
  return { draftDue, lockDue, targetLockMonth: shiftMonth(nowDate.slice(0, 7), -1), currentMonth: nowDate.slice(0, 7) };
}

async function runDuePayrollJobs({ nowDate, nowHM, deps = defaultDeps() } = {}) {
  const today = nowDate || require('./lib').today();
  const hm = nowHM || require('./lib').nowHM();
  const settings = await deps.configSettings();
  const stateMap = readRunState();
  const due = checkDueJobs(settings, stateMap, today, hm);
  const results = {};

  if (due.draftDue) {
    // Danh dau ngay da chay truoc de tranh chay chong khi tien trinh khoi dong lai.
    writeRunState('draft', { lastRunDate: today, status: 'running', detail: `Dang chay lich ${settings.payroll_auto_draft_time || '00:30'}` });
    try {
      results.draft = await runPayrollAutoDraft({ month: due.currentMonth, deps });
      writeRunState('draft', { lastRunDate: today, status: results.draft.status, detail: results.draft.message });
    } catch (error) {
      const message = `Lỗi tự động tính lương nháp: ${error && error.message ? error.message : 'không rõ'}`;
      writeRunState('draft', { lastRunDate: today, status: 'failed', detail: message });
      results.draft = { status: 'failed', message };
      await notifyHrUsers('Lỗi tự động tính lương nháp', message, 'draft-fail:' + today, stateMap.draft, deps);
    }
  }

  if (due.lockDue) {
    writeRunState('lock', { lastRunDate: today, status: 'running', detail: `Dang kiem tra lich chot kỳ ${due.targetLockMonth}` });
    try {
      results.lock = await runPayrollAutoLock({ month: due.targetLockMonth, deps });
      const r = results.lock;
      const prevNotified = (stateMap.lock && stateMap.lock.notified_key) || '';
      const nKey = r.status === 'locked' ? '' : `${r.month}:${r.status}`;
      writeRunState('lock', { lastRunDate: today, status: r.status, detail: r.message, notifiedKey: nKey });
      if (r.status === 'locked') {
        deps.audit(SYSTEM_USER, `Tự động chốt lương thành công kỳ ${r.month}`);
      } else if (prevNotified !== nKey) {
        await notifyHrUsers('Hệ thống chưa thể tự chốt kỳ lương', r.message, nKey, stateMap.lock, deps);
      }
    } catch (error) {
      const message = `Lỗi tự động chốt lương: ${error && error.message ? error.message : 'không rõ'}`;
      writeRunState('lock', { lastRunDate: today, status: 'failed', detail: message });
      results.lock = { status: 'failed', message };
      await notifyHrUsers('Lỗi tự động chốt lương', message, `lock-fail:${today}`, stateMap.lock, deps);
    }
  }
  return results;
}

async function notifyHrUsers(title, message, nKey, prevState, deps) {
  const prevKey = (prevState && prevState.notified_key) || '';
  if (prevKey === nKey) return;
  const users = await deps.usersByRoles(['admin', 'hr']);
  users.forEach((u) => deps.notifyUser(u.id, title, message, '/pay'));
}

let schedulerTimer = null;
let bootstrapTimer = null;
let cycleBusy = false;

async function runSchedulerCycle(label) {
  if (cycleBusy) return;
  cycleBusy = true;
  try {
    const res = await runDuePayrollJobs({});
    if (res.draft || res.lock) console.log(`[payroll-auto] (${label})`, JSON.stringify({ draft: res.draft?.status, lock: res.lock?.status }));
  } catch (error) {
    console.error(`[payroll-auto] lỗi chu kỳ kiểm tra (${label}):`, error && error.message ? error.message : error);
  } finally {
    cycleBusy = false;
  }
}

function startPayrollAutomationScheduler() {
  if (schedulerTimer) return schedulerTimer;
  // Quet lich 30 giay/lan: chi goi cac tac vu nang khi da toi gio hen va chua chay trong hom nay.
  schedulerTimer = setInterval(() => { runSchedulerCycle('interval'); }, 30_000);
  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
  // Kiem tra bo sung sau khoi dong 15s de bu neu server mo muon hon gio hen trong ngay.
  bootstrapTimer = setTimeout(() => { runSchedulerCycle('startup-catchup'); }, 15_000);
  if (typeof bootstrapTimer.unref === 'function') bootstrapTimer.unref();
  return schedulerTimer;
}

module.exports = {
  SYSTEM_USER,
  shiftMonth,
  criticalPayrollAlerts,
  lockWithNotifications,
  runPayrollAutoDraft,
  runPayrollAutoLock,
  checkDueJobs,
  runDuePayrollJobs,
  readRunState,
  writeRunState,
  startPayrollAutomationScheduler,
};
