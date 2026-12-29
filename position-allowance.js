const { payrollSalaries, upsertPayrollSalary, positionAllowanceRules } = require('./payroll-client');
const { recordEmployeeHistory } = require('./employee-client');
const L = require('./lib');

/**
 * Apply a position's salary grade (base salary + allowance) to one employee's salary
 * WITHOUT touching their individual dependents or insurance flags.
 */
async function applyPositionRuleToEmployee(employee, rule, meta = {}) {
  if (!rule || !employee || employee.status === 'Nghỉ việc') return false;
  const [current] = await payrollSalaries([employee.id]);
  const effectiveFrom = meta.effective_from && /^\d{4}-\d{2}-\d{2}$/.test(String(meta.effective_from))
    ? String(meta.effective_from)
    : L.today();
  const hasGrade = Number(rule.base_salary) > 0;
  const next = {
    base_salary: hasGrade ? Number(rule.base_salary) : (current ? Number(current.base_salary) : 0),
    allowance: Number(rule.allowance) || 0,
    exempt_allowance: Number(rule.exempt_allowance) || 0,
    dependents: current ? Number(current.dependents) || 0 : 0,
    insured: current ? Number(current.insured) : 1,
    insured_salary: current ? Number(current.insured_salary) || 0 : 0,
    effective_from: effectiveFrom,
    start_date: employee.start_date || '',
    note: meta.note || `Lương theo chức danh ${employee.position || employee.position_id}`,
    created_by: (meta.actor && meta.actor.email) || 'position-allowance',
  };
  await upsertPayrollSalary(employee.id, next);
  if (meta.actor) {
    const changes = {
      'Phụ cấp': { old: current ? current.allowance : null, new: next.allowance },
      'Phụ cấp miễn thuế': { old: current ? current.exempt_allowance : null, new: next.exempt_allowance },
    };
    if (hasGrade && (!current || Number(current.base_salary) !== next.base_salary)) {
      changes['Lương cơ bản'] = { old: current ? current.base_salary : null, new: next.base_salary };
    }
    await recordEmployeeHistory(employee, meta.actor, 'salary', changes).catch(() => {});
  }
  return true;
}

/** Auto-apply position salary grade when HR creates or changes an employee's position. */
async function autoApplyOnPositionAssign(employee, previousPositionId, actor, effectiveFrom) {
  try {
    if (!employee || employee.status === 'Nghỉ việc') return false;
    if (employee.position_id && previousPositionId !== undefined && Number(previousPositionId) === Number(employee.position_id)) return false;
    const rules = await positionAllowanceRules();
    if (!rules.length) return false;
    const rule = employee.position_id
      ? rules.find((r) => Number(r.position_id) === Number(employee.position_id))
      : rules.slice().sort((a, b) => Number(a.base_salary || 0) - Number(b.base_salary || 0))[0];
    if (!rule) return false;
    return await applyPositionRuleToEmployee(employee, rule, {
      actor, effective_from: effectiveFrom,
      note: employee.position_id ? undefined : `Lương khởi tạo theo định mức ${rule.name || 'chức danh thấp nhất'}`,
    });
  } catch (error) {
    console.error(`Không tự áp được lương theo chức danh cho nhân viên #${employee?.id}:`, error.message);
    return false;
  }
}

module.exports = { applyPositionRuleToEmployee, autoApplyOnPositionAssign };
