const router = require('express').Router();
const { audit, notifyUser } = require('../db');
const { auth, need, wrap } = require('../middleware');
const L = require('../lib');
const { notifyWorkflowEmail } = require('../mailer');
const { usersByRoles, usersByEmails, userByEmail } = require('../identity-client');
const { employeeById, employeeQuery, employeesByIds, organization, recordEmployeeHistory } = require('../employee-client');
const { applyPositionRuleToEmployee } = require('../position-allowance');
const { syncTenureRaises } = require('../payroll-client');
const {
  payrollSalaries,
  upsertPayrollSalary,
  payrollPeriods,
  payrollPeriod,
  createPayrollPeriod,
  payrollPayslips,
  payrollAdjustments,
  createPayrollAdjustment,
  deletePayrollAdjustment,
  payrollAdvances,
  payrollAdvance,
  payrollSalaryHistory,
  positionAllowanceRules,
  savePositionAllowanceRule,
  bonusPolicy,
  updateBonusPolicy,
  bonusPreview,
  applyBonusSuggestions,
  createPayrollAdvance,
  decidePayrollAdvance,
  payrollAdvanceSummary,
  calculatePayrollPeriod,
  lockPayrollPeriod,
  unlockPayrollPeriod,
  deletePayrollPeriod,
} = require('../payroll-client');

router.use(auth);

const HR = need('admin', 'hr');
const period = (id) => payrollPeriod(id);
const {
  shiftMonth, criticalPayrollAlerts: sharedCriticalPayrollAlerts, lockWithNotifications,
  runPayrollAutoDraft, runPayrollAutoLock, readRunState, writeRunState,
} = require('../payroll-automation');
const { configSettings } = require('../config-client');

async function criticalPayrollAlerts(month, payrollEmployeeIds) {
  // Thiếu checkout, vắng và vượt giờ là warning/info ở màn Cảnh báo, không chặn chốt.
  return sharedCriticalPayrollAlerts(month, payrollEmployeeIds);
}

/* ----- Thiết lập lương từng nhân viên (chỉ Admin/HR) ----- */
router.get('/salary', HR, wrap(async (_req, res) => {
  const [employees, salaries] = await Promise.all([employeeQuery(), payrollSalaries()]);
  const byEmployee = new Map(salaries.map((salary) => [salary.employee_id, salary]));
  res.json(employees.map((employee) => {
    const salary = byEmployee.get(employee.id);
    return {
      employee_id: employee.id, code: employee.code, name: employee.name, status: employee.status,
      department: employee.department, position: employee.position || '', position_id: employee.position_id || null,
      base_salary: salary ? salary.base_salary : 0,
      allowance: salary ? salary.allowance : 0, exempt_allowance: salary ? salary.exempt_allowance : 0,
      dependents: salary ? salary.dependents : 0, insured: salary ? salary.insured : 1,
      insured_salary: salary ? salary.insured_salary : 0, configured: salary ? 1 : 0,
    };
  }));
}));

router.get('/salary/:employeeId/history', HR, wrap(async (req, res) => {
  res.json(await payrollSalaryHistory(Number(req.params.employeeId)));
}));

const money = (value) => (Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) <= 10 ** 10 ? Number(value) : null);
router.put('/salary/:employeeId', HR, wrap(async (req, res) => {
  const employee = await employeeById(req.params.employeeId);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy nhân viên' });
  const body = req.body || {};
  const base = money(body.base_salary);
  const allowance = money(body.allowance || 0);
  const exempt = money(body.exempt_allowance || 0);
  const insuredSalary = money(body.insured_salary || 0);
  const dependents = Number(body.dependents || 0);
  if (base === null || allowance === null || exempt === null || insuredSalary === null) {
    return res.status(400).json({ error: 'Số tiền phải là số nguyên không âm' });
  }
  if (!Number.isInteger(dependents) || dependents < 0 || dependents > 20) {
    return res.status(400).json({ error: 'Số người phụ thuộc không hợp lệ' });
  }
  if (exempt > allowance) return res.status(400).json({ error: 'Phụ cấp miễn thuế không được lớn hơn tổng phụ cấp' });
  const effectiveFrom = body.effective_from ? String(body.effective_from).slice(0, 10) : '';
  if (effectiveFrom && !L.validDate(effectiveFrom)) return res.status(400).json({ error: 'Ngày hiệu lực không hợp lệ (YYYY-MM-DD)' });
  const next = {
    base_salary: base, allowance, exempt_allowance: exempt, dependents,
    insured: body.insured === false || body.insured === 0 || body.insured === '0' ? 0 : 1,
    insured_salary: insuredSalary,
    effective_from: effectiveFrom || undefined,
    note: String(body.note || 'Điều chỉnh lương thủ công').slice(0, 200),
    created_by: req.user.email,
    start_date: employee.start_date || '',
  };
  const { previous } = await upsertPayrollSalary(employee.id, next);
  const fields = {
    base_salary: 'Lương cơ bản', allowance: 'Phụ cấp', exempt_allowance: 'Phụ cấp miễn thuế',
    dependents: 'Người phụ thuộc', insured: 'Tham gia bảo hiểm', insured_salary: 'Mức lương đóng bảo hiểm',
  };
  const changes = {};
  Object.keys(fields).forEach((key) => {
    const oldValue = previous ? previous[key] : null;
    if (!previous || Number(oldValue) !== Number(next[key])) {
      changes[fields[key]] = { old: oldValue, new: next[key] };
    }
  });
  await recordEmployeeHistory(employee, req.user, 'salary', changes);
  audit(req.user, `Cập nhật thiết lập lương ${employee.code}`);
  res.json({ ok: true });
}));

// Trang thai va dieu khien cac tac vu tu dong tinh/chot luong (cho HR/Admin xem & demo ngay).
router.get('/automation/status', HR, wrap(async (_req, res) => {
  const settings = await configSettings();
  const runs = readRunState();
  res.json({
    settings: {
      draft_enabled: settings.payroll_auto_draft_enabled !== '0',
      draft_time: settings.payroll_auto_draft_time || '00:30',
      lock_enabled: settings.payroll_auto_lock_enabled !== '0',
      lock_day: Number(settings.payroll_auto_lock_day || 3),
      lock_time: settings.payroll_auto_lock_time || '08:00',
    },
    runs,
  });
}));

router.post('/automation/run', HR, wrap(async (req, res) => {
  const kind = String(req.body?.kind || '');
  if (!['draft', 'lock'].includes(kind)) return res.status(400).json({ error: 'Loại tác vụ tự động không hợp lệ' });
  const month = req.body?.month ? String(req.body.month).trim() : '';
  if (month && !L.validMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (YYYY-MM)' });
  const targetMonth = month || (kind === 'draft' ? L.today().slice(0, 7) : shiftMonth(L.today().slice(0, 7), -1));
  try {
    const result = kind === 'draft'
      ? await runPayrollAutoDraft({ month: targetMonth, actor: req.user })
      : await runPayrollAutoLock({ month: targetMonth, actor: req.user });
    writeRunState(kind, { lastRunDate: null, status: result.status, detail: `[chạy tay] ${result.message}`, notifiedKey: kind === 'lock' && result.status === 'locked' ? '' : undefined });
    res.json({ ok: true, result });
  } catch (error) {
    const message = error && error.message ? error.message : 'Không thể chạy tác vụ tự động';
    writeRunState(kind, { lastRunDate: null, status: 'failed', detail: `[chạy tay] ${message}` });
    res.status(Number(error?.statusCode) || 500).json({ error: message });
  }
}));

/* ----- Kỳ lương ----- */
router.get('/periods', wrap(async (req, res) => {
  if (L.isHr(req.user)) return res.json(await payrollPeriods());
  const employee = await L.meEmp(req.user);
  if (!employee) return res.json([]);
  res.json(await payrollPeriods(employee.id));
}));

router.post('/periods', HR, wrap(async (req, res) => {
  const month = String((req.body || {}).month || '');
  if (!L.validMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (YYYY-MM)' });
  const result = await createPayrollPeriod(month, req.user.email);
  audit(req.user, `Tạo kỳ lương ${month}`);
  res.status(201).json({ id: result.id });
}));

// HR/Admin xem tất cả phiếu; nhân viên chỉ xem phiếu của mình khi kỳ đã chốt.
router.get('/periods/:id/payslips', wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  if (L.isHr(req.user)) {
    return res.json({ period: current, payslips: await payrollPayslips(current.id) });
  }
  const employee = await L.meEmp(req.user);
  if (!employee || current.status !== 'Đã chốt') return res.status(404).json({ error: 'Không tìm thấy phiếu lương' });
  res.json({
    period: { id: current.id, month: current.month, status: current.status },
    payslips: await payrollPayslips(current.id, employee.id),
  });
}));

/* ----- Thưởng / phạt / tạm ứng theo kỳ ----- */
const ADJ_TYPES = { bonus: 'Thưởng', penalty: 'Phạt', advance: 'Tạm ứng' };

router.get('/advances', wrap(async (req, res) => {
  if (L.isHr(req.user)) {
    const requests = await payrollAdvances();
    const employees = await employeesByIds(requests.map((request) => request.employee_id));
    const byId = new Map(employees.map((employee) => [employee.id, employee]));
    return res.json({
      summary: null,
      requests: requests.flatMap((request) => {
        const employee = byId.get(request.employee_id);
        return employee ? [{ ...request, code: employee.code, name: employee.name, email: employee.email }] : [];
      }),
    });
  }
  const employee = await L.meEmp(req.user);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy hồ sơ nhân viên' });
  res.json({
    summary: await payrollAdvanceSummary(employee.id, L.curMonth(), undefined, L.today()),
    requests: await payrollAdvances(employee.id),
  });
}));

router.post('/advances', wrap(async (req, res) => {
  if (!['employee', 'manager'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Chỉ nhân viên mới có thể gửi yêu cầu ứng lương' });
  }
  const employee = await L.meEmp(req.user);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy hồ sơ nhân viên' });
  if (employee.status === 'Nghỉ việc') return res.status(400).json({ error: 'Nhân viên đã nghỉ việc không thể ứng lương' });
  const amount = Number((req.body || {}).amount);
  if (!Number.isInteger(amount) || amount <= 0 || amount > 10 ** 9) {
    return res.status(400).json({ error: 'Số tiền phải là số nguyên dương' });
  }
  const note = String((req.body || {}).note || '').trim().slice(0, 200);
  if (!note) return res.status(400).json({ error: 'Vui lòng nhập lý do ứng lương' });
  const month = L.curMonth();
  const recipients = await usersByRoles(['admin', 'hr']);
  const result = await createPayrollAdvance({ employee_id: employee.id, month, amount, note, as_of: L.today() });
  audit(req.user, `Gửi yêu cầu ứng lương ${amount} cho kỳ ${month}`);
  recipients.forEach((user) => notifyUser(user.id, 'Yêu cầu ứng lương mới',
    `${employee.name} đề nghị ứng ${amount} đồng.`, '/pay'));
  res.status(201).json({ id: result.id, month: result.month, amount });
}));

router.put('/advances/:id/decision', HR, wrap(async (req, res) => {
  const body = req.body || {};
  if (!['approve', 'reject'].includes(body.action)) return res.status(400).json({ error: 'Thao tác không hợp lệ' });
  const reviewNote = String(body.note || '').trim().slice(0, 200);
  const current = await payrollAdvance(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy yêu cầu ứng lương' });
  if (current.status !== 'Chờ duyệt') return res.status(409).json({ error: 'Yêu cầu này đã được xử lý' });
  const employee = await employeeById(current.employee_id);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy hồ sơ nhân viên' });
  const recipient = await userByEmail(employee.email);
  const result = await decidePayrollAdvance(req.params.id, {
    action: body.action,
    reviewed_by: req.user.email,
    review_note: reviewNote,
    as_of: L.today(),
  });
  if (recipient) notifyUser(recipient.id,
    body.action === 'approve' ? 'Yêu cầu ứng lương đã duyệt' : 'Yêu cầu ứng lương bị từ chối',
    body.action === 'approve'
      ? `Yêu cầu ứng ${result.request.amount} đồng đã được ghi nhận vào kỳ lương ${result.request.month}.`
      : (reviewNote || 'HR đã từ chối yêu cầu ứng lương.'),
    '/pay');
  audit(req.user, `${body.action === 'approve' ? 'Duyệt' : 'Từ chối'} ứng lương ${result.request.amount} cho ${result.request.code} kỳ ${result.request.month}`);
  res.json({ ok: true });
}));

router.get('/periods/:id/adjustments', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  const adjustments = await payrollAdjustments(current.id);
  const employees = await employeesByIds(adjustments.map((adjustment) => adjustment.employee_id));
  const byId = new Map(employees.map((employee) => [employee.id, employee]));
  res.json(adjustments.flatMap((adjustment) => {
    const employee = byId.get(adjustment.employee_id);
    return employee ? [{ ...adjustment, code: employee.code, name: employee.name }] : [];
  }));
}));

router.post('/periods/:id/adjustments', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  if (current.status !== 'Nháp') return res.status(400).json({ error: 'Kỳ lương đã chốt, không thể thêm khoản điều chỉnh' });
  const body = req.body || {};
  const employee = await employeeById(body.employee_id);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy nhân viên' });
  if (!ADJ_TYPES[body.type]) return res.status(400).json({ error: 'Loại khoản không hợp lệ (thưởng, phạt hoặc tạm ứng)' });
  const amount = Number(body.amount);
  if (!Number.isInteger(amount) || amount <= 0 || amount > 10 ** 9) {
    return res.status(400).json({ error: 'Số tiền phải là số nguyên dương' });
  }
  const note = String(body.note || '').trim().slice(0, 200);
  if (body.type !== 'advance' && !note) return res.status(400).json({ error: 'Vui lòng ghi lý do thưởng/phạt' });
  const result = await createPayrollAdjustment(current.id, {
    employee_id: employee.id, type: body.type, amount, note, created_by: req.user.email,
  });
  audit(req.user, `${ADJ_TYPES[body.type]} ${amount} cho ${employee.code} kỳ ${current.month}`);
  res.status(201).json({ id: result.id });
}));

router.delete('/periods/:id/adjustments/:adjId', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  if (current.status !== 'Nháp') return res.status(400).json({ error: 'Kỳ lương đã chốt, không thể xóa khoản điều chỉnh' });
  const adjustment = await deletePayrollAdjustment(current.id, req.params.adjId);
  const employee = await employeeById(adjustment.employee_id);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy nhân viên' });
  audit(req.user, `Xóa ${ADJ_TYPES[adjustment.type]} ${adjustment.amount} của ${employee.code} kỳ ${current.month}`);
  res.json({ ok: true });
}));

/* ----- Định mức phụ cấp theo chức danh ----- */
router.get('/position-allowances', HR, wrap(async (_req, res) => {
  const [positions, rules, employees] = await Promise.all([organization('positions'), positionAllowanceRules(), employeeQuery()]);
  const byPos = new Map(rules.map((r) => [Number(r.position_id), r]));
  res.json(positions.map((p) => {
    const rule = byPos.get(Number(p.id));
    return {
      position_id: p.id, name: p.name,
      base_salary: rule ? Number(rule.base_salary) : 0,
      allowance: rule ? Number(rule.allowance) : 0,
      exempt_allowance: rule ? Number(rule.exempt_allowance) : 0,
      configured: rule ? 1 : 0,
      headcount: employees.filter((e) => Number(e.position_id) === Number(p.id) && e.status !== 'Nghỉ việc').length,
    };
  }));
}));

router.put('/position-allowances/:positionId', HR, wrap(async (req, res) => {
  const positionId = Number(req.params.positionId);
  if (!Number.isSafeInteger(positionId) || positionId < 1) return res.status(400).json({ error: 'Chức danh không hợp lệ' });
  const positions = await organization('positions');
  if (!positions.some((p) => Number(p.id) === positionId)) return res.status(404).json({ error: 'Không tìm thấy chức danh' });
  const baseSalary = money(req.body?.base_salary || 0);
  const allowance = money(req.body?.allowance);
  const exempt = money(req.body?.exempt_allowance || 0);
  if (baseSalary === null || allowance === null || exempt === null || exempt > allowance) {
    return res.status(400).json({ error: 'Lương/phụ cấp phải là số nguyên ≥ 0 và miễn thuế không lớn hơn tổng phụ cấp' });
  }
  const effectiveFrom = req.body?.effective_from ? String(req.body.effective_from).slice(0, 10) : '';
  if (effectiveFrom && !L.validDate(effectiveFrom)) return res.status(400).json({ error: 'Ngày hiệu lực không hợp lệ' });
  const rule = await savePositionAllowanceRule(positionId, { base_salary: baseSalary, allowance, exempt_allowance: exempt, updated_by: req.user.email });
  let applied = 0;
  if (req.body?.apply_now !== false) {
    const employees = (await employeeQuery()).filter((e) => Number(e.position_id) === positionId && e.status !== 'Nghỉ việc');
    for (const employee of employees) {
      await applyPositionRuleToEmployee(employee, rule, {
        actor: req.user, effective_from: effectiveFrom || undefined,
        note: `Định mức lương/chức danh (hiệu lực ${effectiveFrom || L.today()})`,
      });
      applied += 1;
    }
  }
  audit(req.user, `Lưu định mức lương chức danh #${positionId}: CB ${baseSalary}, phụ cấp ${allowance} (miễn thuế ${exempt}), áp cho ${applied} nhân viên`);
  res.json({ ok: true, rule, applied });
}));

/* ----- Chính sách thưởng chuyên cần & thưởng cuối năm ----- */
router.get('/bonus-policy', HR, wrap(async (_req, res) => {
  res.json(await bonusPolicy());
}));

router.put('/bonus-policy', HR, wrap(async (req, res) => {
  const row = await updateBonusPolicy(req.body || {});
  audit(req.user, 'Cập nhật tham số quy chế thưởng và tăng lương theo thâm niên');
  res.json(row);
}));

// Đồng bộ mốc tăng lương theo thâm niên cho nhân viên đã có lương (idempotent).
router.post('/salary/sync-tenure', HR, wrap(async (req, res) => {
  const employees = (await employeeQuery()).filter((e) => e.status !== 'Nghỉ việc' && e.start_date);
  const salaries = new Set((await payrollSalaries()).map((s) => Number(s.employee_id)));
  let updated = 0;
  for (const employee of employees) {
    if (!salaries.has(employee.id)) continue;
    try {
      const r = await syncTenureRaises(employee.id, employee.start_date, req.user.email);
      updated += r.applied || 0;
    } catch (error) {
      console.error(`Không đồng bộ mốc tăng lương cho #${employee.id}:`, error.message);
    }
  }
  audit(req.user, `Đồng bộ mốc tăng lương thâm niên: ${updated} mốc mới`);
  res.json({ ok: true, updated });
}));

router.get('/periods/:id/bonus-preview', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  const kind = String(req.query.kind || 'attendance');
  const year = req.query.year ? Number(req.query.year) : undefined;
  res.json(await bonusPreview(current.id, kind, year));
}));

router.post('/periods/:id/bonus-apply', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  if (current.status !== 'Nháp') return res.status(400).json({ error: 'Kỳ lương đã chốt, không thể ghi nhận thưởng' });
  const kind = String(req.body?.kind || 'attendance');
  let items = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!items) {
    const preview = await bonusPreview(current.id, kind, req.body?.year ? Number(req.body.year) : undefined);
    items = preview.items.filter((x) => Number(x.amount) > 0);
  }
  const result = await applyBonusSuggestions(current.id, kind, items);
  const kindLabel = kind === 'attendance' ? 'chuyên cần' : kind === 'performance' ? 'hiệu suất' : 'cuối năm';
  audit(req.user, `Ghi nhận thưởng ${kindLabel} cho kỳ ${current.month}: ${result.applied} nhân viên (thay thế ${result.replaced_previous} khoản cũ)`);
  res.json(result);
}));

router.post('/periods/:id/calculate', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  if (current.status !== 'Nháp') return res.status(400).json({ error: 'Kỳ lương đã chốt, không thể tính lại' });
  const result = await calculatePayrollPeriod(current.id);
  audit(req.user, `Tính lương kỳ ${current.month}: ${result.count} nhân viên, bỏ qua ${result.skipped.length}`);
  res.json(result);
}));

router.post('/periods/:id/lock', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  if (current.status === 'Đã chốt') return res.status(400).json({ error: 'Kỳ lương đã được chốt' });
  const payslips = await payrollPayslips(current.id);
  if (!payslips.length) return res.status(400).json({ error: 'Chưa có phiếu lương, hãy bấm Tính lương trước' });
  const critical = await criticalPayrollAlerts(current.month, new Set(payslips.map((slip) => Number(slip.employee_id))));
  if (critical.length && !(req.body?.confirm_critical === true && String(req.body?.reason || '').trim())) {
    return res.status(409).json({
      error: 'Chưa thể chốt kỳ lương vì còn cảnh báo critical; cần xác nhận và nhập lý do',
      code: 'PAYROLL_CRITICAL_ALERTS', critical: critical.slice(0, 50), total: critical.length,
    });
  }
  await lockWithNotifications(
    current, payslips, req.user,
    `Chốt kỳ lương ${current.month}${critical.length ? ` (xác nhận cảnh báo: ${String(req.body.reason).trim().slice(0, 200)})` : ''}`,
  );
  res.json({ ok: true });
}));

router.post('/periods/:id/unlock', need('admin'), wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  await unlockPayrollPeriod(current.id);
  audit(req.user, `Mở khóa kỳ lương ${current.month}`);
  res.json({ ok: true });
}));

router.delete('/periods/:id', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  await deletePayrollPeriod(current.id);
  audit(req.user, `Xóa kỳ lương ${current.month}`);
  res.json({ ok: true });
}));

// Xuất CSV (mở được bằng Excel, có BOM để không lỗi tiếng Việt)
const cell = L.csvCell;
router.get('/periods/:id/export', HR, wrap(async (req, res) => {
  const current = await period(req.params.id);
  if (!current) return res.status(404).json({ error: 'Không tìm thấy kỳ lương' });
  const head = ['Mã NV', 'Họ tên', 'Phòng ban', 'Công chuẩn', 'Công tính lương', 'Nghỉ phép có lương', 'Nghỉ không lương', 'Vắng', 'Lương cơ bản', 'Phụ cấp', 'Tăng ca (giờ)', 'Tiền tăng ca', 'Thưởng', 'Tổng thu nhập', 'Bảo hiểm', 'Người phụ thuộc', 'Thu nhập tính thuế', 'Thuế TNCN', 'Phạt', 'Tạm ứng', 'Thực nhận'];
  const rows = (await payrollPayslips(current.id))
    .map((slip) => [slip.employee_code, slip.employee_name, slip.department, slip.std_days, slip.paid_days,
      slip.paid_leave_days, slip.unpaid_leave_days, slip.absent_days, slip.base_salary, slip.allowance,
      slip.overtime_hours, slip.overtime_pay, slip.bonus, slip.gross, slip.insurance, slip.dependents,
      slip.taxable, slip.tax, slip.penalty, slip.advance, slip.net]);
  audit(req.user, `Xuất bảng lương ${current.month}`);
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="bang-luong-${current.month}.csv"`,
  });
  res.send('\uFEFF' + [head, ...rows].map((row) => row.map(cell).join(',')).join('\r\n'));
}));

module.exports = router;
