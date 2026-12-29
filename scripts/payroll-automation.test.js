// Unit tests cho tu dong tinh luong nhap & tu chot luong (payroll-automation.js).
process.env.DB_FILE = ':memory:';

const assert = require('node:assert/strict');
const path = require('node:path');
const auto = require(path.join(__dirname, '..', 'payroll-automation.js'));

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }

function makeFakeEnv(overrides = {}) {
  const periods = new Map();
  const payslips = new Map();
  const salaryIds = new Set();
  const calls = { create: 0, calc: 0, lock: 0, notifyHr: 0, notifyUser: 0, audit: 0, hrAlertKeys: new Set() };
  let nextId = 1;
  let users = [{ id: 11, email: 'hr@cty.vn', role: 'hr' }, { id: 1, email: 'admin@cty.vn', role: 'admin' }];

  const employees = [{ id: 1, code: 'NV001', email: 'a@cty.vn' }, { id: 2, code: 'NV002', email: 'b@cty.vn' }];

  const deps = {
    payrollPeriods: async () => Array.from(periods.values()),
    payrollPeriod: async (id) => Array.from(periods.values()).find((p) => p.id === id) || null,
    createPayrollPeriod: async (month) => {
      calls.create += 1;
      if (Array.from(periods.values()).some((p) => p.month === month)) {
        throw Object.assign(new Error('Kỳ lương đã tồn tại'), { statusCode: 409 });
      }
      const p = { id: nextId++, month, status: 'Nháp' };
      periods.set(p.id, p);
      payslips.set(p.id, employees.map((e) => ({ employee_id: e.id, employee_code: e.code })));
      return { id: p.id };
    },
    calculatePayrollPeriod: async (id) => {
      calls.calc += 1;
      const p = periods.get(id);
      if (!p) throw Object.assign(new Error('not found'), { statusCode: 404 });
      if (p.status !== 'Nháp') throw Object.assign(new Error('Kỳ lương đã chốt'), { statusCode: 400 });
      return { count: payslips.get(id).length, skipped: [] };
    },
    lockPayrollPeriod: async (id) => {
      calls.lock += 1;
      periods.get(id).status = 'Đã chốt';
    },
    payrollPayslips: async (id) => payslips.get(id) || [],
    payrollSalaries: async (ids) => ids.filter((id) => salaryIds.has(id)).map((id) => ({ employee_id: id })),
    employeeQuery: async () => employees,
    employeesByIds: async (ids) => employees.filter((e) => ids.includes(e.id)),
    usersByRoles: async () => users,
    usersByEmails: async (emails) => emails.map((email, idx) => ({ id: 100 + idx, email })),
    configSettings: async () => ({
      payroll_auto_draft_enabled: '1', payroll_auto_draft_time: '00:30',
      payroll_auto_lock_enabled: '1', payroll_auto_lock_day: '3', payroll_auto_lock_time: '08:00',
    }),
    notifyWorkflowEmail: () => {},
    notifyUser: (userId, title, message) => {
      if (title === 'Hệ thống chưa thể tự chốt kỳ lương' || title.startsWith('Lỗi tự động')) {
        calls.hrAlertKeys.add(`${title}|${message}`);
        calls.notifyHr += 1;
      } else calls.notifyUser += 1;
    },
    audit: () => { calls.audit += 1; },
    ...overrides,
  };
  return { periods, payslips, salaryIds, calls, deps, employees };
}

(async () => {
  ok(auto.shiftMonth('2027-01', -1) === '2026-12' && auto.shiftMonth('2027-12', 1) === '2028-01',
    'shiftMonth rolls over year boundaries correctly');

  // 1. Logic lich chay thuan.
  const st = (draftDate = '', lockDate = '') => ({ draft: { last_run_date: draftDate }, lock: { last_run_date: lockDate } });
  const cfg = { payroll_auto_draft_enabled: '1', payroll_auto_draft_time: '00:30', payroll_auto_lock_enabled: '1', payroll_auto_lock_day: '3', payroll_auto_lock_time: '08:00' };
  ok(!auto.checkDueJobs(cfg, st(), '2027-05-03', '00:15').draftDue, 'draft not due before scheduled time');
  ok(auto.checkDueJobs(cfg, st(), '2027-05-03', '00:30').draftDue, 'draft due at scheduled time');
  ok(!auto.checkDueJobs(cfg, st('2027-05-03'), '2027-05-03', '09:00').draftDue, 'draft runs at most once per calendar date');
  ok(!auto.checkDueJobs(cfg, st(), '2027-05-02', '23:59').lockDue, 'lock never fires before day N of month');
  ok(auto.checkDueJobs(cfg, st(), '2027-05-03', '08:00').lockDue, 'lock due on day N after time');
  ok(auto.checkDueJobs(cfg, st('', '2027-05-03'), '2027-05-04', '08:05').lockDue,
    'blocked lock retries once on the following day');
  ok(!auto.checkDueJobs({ ...cfg, payroll_auto_lock_enabled: '0' }, st(), '2027-05-05', '09:00').lockDue,
    'disabling lock switch prevents automatic lock');
  const crossYear = auto.checkDueJobs(cfg, st(), '2027-01-04', '08:10');
  ok(crossYear.lockDue && crossYear.targetLockMonth === '2026-12', 'January auto-lock targets December of previous year');

  // 2. Auto draft: create + calculate, recalculate, never touch locked period.
  const envD = makeFakeEnv();
  envD.salaryIds.add(1); envD.salaryIds.add(2);
  const d1 = await auto.runPayrollAutoDraft({ month: '2027-05', deps: envD.deps });
  ok(d1.status === 'created-and-calculated' && d1.count === 2 && envD.calls.create === 1 && envD.calls.calc === 1,
    'draft job auto-creates missing period and calculates payslips');
  const d2 = await auto.runPayrollAutoDraft({ month: '2027-05', deps: envD.deps });
  ok(d2.status === 'calculated' && envD.calls.create === 1 && envD.calls.calc === 2,
    'subsequent draft run recalculates existing Nhap period without duplicating');
  envD.periods.get(d1.period_id).status = 'Đã chốt';
  const d3 = await auto.runPayrollAutoDraft({ month: '2027-05', deps: envD.deps });
  ok(d3.status === 'skipped-locked' && envD.calls.calc === 2, 'draft job never recalculates a locked period');

  // 3. Auto lock: recalculates then locks cleanly; blocks and notifies on critical without locking.
  const envL = makeFakeEnv();
  const dl = await auto.runPayrollAutoDraft({ month: '2027-04', deps: envL.deps });
  envL.salaryIds.add(1); envL.salaryIds.add(2);
  const beforeCalc = envL.calls.calc;
  const l1 = await auto.runPayrollAutoLock({ month: '2027-04', deps: envL.deps });
  ok(l1.status === 'locked' && l1.count === 2 && envL.calls.lock === 1 && envL.calls.calc === beforeCalc + 1,
    'auto-lock recalculates latest draft and locks when no critical alerts');
  ok(envL.calls.notifyUser === 2, 'auto-lock sends payslip-ready notifications to employees');
  const lAgain = await auto.runPayrollAutoLock({ month: '2027-04', deps: envL.deps });
  ok(lAgain.status === 'already-locked' && envL.calls.lock === 1, 'auto-lock is idempotent on already locked period');
  void dl;

  const envCrit = makeFakeEnv();
  envCrit.salaryIds.add(1); envCrit.salaryIds.add(2);
  const dc = await auto.runPayrollAutoDraft({ month: '2027-04', deps: envCrit.deps });
  // Gia lap mot nhan vien co trong danh sach phieu nhung thieu thiet lap luong -> critical.
  envCrit.deps.payrollSalaries = async () => [{ employee_id: 1 }];
  const lc = await auto.runPayrollAutoLock({ month: '2027-04', deps: envCrit.deps });
  ok(lc.status === 'blocked-critical' && lc.total === 1 && envCrit.calls.lock === 0
    && envCrit.periods.get(dc.period_id).status === 'Nháp',
    'auto-lock refuses to lock when critical salary alerts exist and keeps period Nhap');

  const envEmpty = makeFakeEnv();
  const de = await auto.runPayrollAutoDraft({ month: '2027-04', deps: envEmpty.deps });
  envEmpty.payslips.set(de.period_id, []);
  const le = await auto.runPayrollAutoLock({ month: '2027-04', deps: envEmpty.deps });
  ok(le.status === 'no-payslips' && envEmpty.calls.lock === 0, 'auto-lock skips periods with zero payslips');

  // 4. Scheduler daily state & notification dedupe across days + self-heal on next day.
  const envS = makeFakeEnv();
  envS.salaryIds.add(1); envS.salaryIds.add(2);
  // Override configSettings in env so draft and lock both run at 08:05 check time.
  const r1 = await auto.runDuePayrollJobs({ nowDate: '2027-05-03', nowHM: '08:05', deps: envS.deps });
  ok(r1.draft && (r1.draft.status === 'created-and-calculated') && r1.lock && r1.lock.status === 'not-found',
    'due scheduler runs both due draft and lock jobs at scheduled date/time');
  const r2 = await auto.runDuePayrollJobs({ nowDate: '2027-05-03', nowHM: '08:06', deps: envS.deps });
  ok(Object.keys(r2).length === 0, 'scheduler does not re-run same date jobs twice in one day');

  // Tao ky thang 4 bi thieu luong NV2 de chan tu chot va kiem tra dedupe thong bao qua cac ngay.
  envS.salaryIds.delete(2);
  await auto.runPayrollAutoDraft({ month: '2027-05', deps: envS.deps });
  envS.deps.configSettings = async () => ({
    payroll_auto_draft_enabled: '0', payroll_auto_draft_time: '00:30',
    payroll_auto_lock_enabled: '1', payroll_auto_lock_day: '3', payroll_auto_lock_time: '08:00',
  });
  // Ky target cho tu chot cua 05 la thang 04 (chua co) -> them thang 04 vao env de bi blocked-critical.
  envS.salaryIds.add(2);
  await auto.runPayrollAutoDraft({ month: '2027-04', deps: envS.deps });
  envS.deps.payrollSalaries = async () => [{ employee_id: 1 }]; // NV2 thieu luong -> critical
  const hrAlertsBefore = envS.calls.hrAlertKeys.size;
  const d3Run = await auto.runDuePayrollJobs({ nowDate: '2027-05-04', nowHM: '09:00', deps: envS.deps });
  ok(d3Run.lock && d3Run.lock.status === 'blocked-critical' && envS.calls.hrAlertKeys.size === hrAlertsBefore + 1,
    'scheduled auto-lock sends HR alert once when blocked by critical');
  await auto.runDuePayrollJobs({ nowDate: '2027-05-05', nowHM: '08:05', deps: envS.deps });
  ok(envS.calls.hrAlertKeys.size === hrAlertsBefore + 1, 'next-day retry does not spam HR with duplicate critical notifications');
  // Khac phuc xong critical -> ngay tiep theo he thong tu dong chot lai thanh cong.
  envS.deps.payrollSalaries = async (ids) => ids.filter((id) => envS.salaryIds.has(id)).map((id) => ({ employee_id: id }));
  const heal = await auto.runDuePayrollJobs({ nowDate: '2027-05-06', nowHM: '08:05', deps: envS.deps });
  ok(heal.lock && heal.lock.status === 'locked', 'after critical alerts are resolved auto-lock self-heals and locks period');

  console.log(`payroll-automation checks passed: ${checks}`);
})().catch((err) => { console.error(err); process.exitCode = 1; });
