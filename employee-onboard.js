// Logic tạo hồ sơ nhân viên dùng chung cho mục "Nhân viên" và mục "Tài khoản".
const { EMAIL_RE } = require('./middleware');
const L = require('./lib');
const {
  callEmployeeService, employeeById, employeeQuery, organization, recordEmployeeHistory,
} = require('./employee-client');
const { listShifts, setDefaultShift } = require('./attendance-client');
const { payrollSalaries, upsertPayrollSalary, deletePayrollSalary } = require('./payroll-client');
const { autoApplyOnPositionAssign } = require('./position-allowance');

const STATUSES = ['Thử việc', 'Chính thức', 'Nghỉ việc', 'Chờ cập nhật'];
const validPhone = (value) => {
  const phone = String(value || '').trim();
  if (!phone) return true;
  const digits = phone.replace(/\D/g, '');
  return /^[+()\d.\-\s]+$/.test(phone) && digits.length >= 7 && digits.length <= 15;
};

function suggestedRoleForPosition(positionName) {
  const name = String(positionName || '').toLowerCase();
  return /giám đốc|giam doc|trưởng phòng|truong phong|phó phòng|pho phong|trưởng nhóm|truong nhom|trưởng bộ phận|quản lý|quan ly/.test(name)
    ? 'manager' : 'employee';
}

async function nextEmployeeCode() {
  const existing = new Set((await employeeQuery({})).map((emp) => String(emp.code).toUpperCase()));
  let next = 1;
  for (const code of existing) {
    const match = /^NV(\d+)$/.exec(code);
    if (match) next = Math.max(next, Number(match[1]) + 1);
  }
  while (existing.has(`NV${String(next).padStart(3, '0')}`)) next++;
  return `NV${String(next).padStart(3, '0')}`;
}

async function validateEmployeeProfile(input, id) {
  const name = String(input.name || '').trim();
  const email = String(input.email || '').trim().toLowerCase();
  const code = String(input.code || '').trim();
  if (!name) return 'Vui lòng nhập họ tên';
  if (!code) return 'Vui lòng nhập mã nhân viên';
  if (!EMAIL_RE.test(email)) return 'Email không hợp lệ';
  if (!validPhone(input.phone)) return 'Số điện thoại không hợp lệ (7–15 chữ số)';
  if (input.start_date && !L.validDate(String(input.start_date))) return 'Ngày vào làm không hợp lệ';
  if (input.status && !STATUSES.includes(input.status)) return 'Trạng thái không hợp lệ';
  const [sameEmail, sameCode] = await Promise.all([
    employeeQuery({ email }),
    employeeQuery({ codes: code }),
  ]);
  if ([...sameEmail, ...sameCode].some((employee) => Number(employee.id) !== Number(id || 0))) return 'Mã hoặc email bị trùng';
  const [departments, positions] = await Promise.all([organization('departments'), organization('positions')]);
  if (input.department_id && !departments.some((department) => department.id === Number(input.department_id))) {
    return 'Phòng ban không tồn tại';
  }
  if (input.position_id && !positions.some((position) => position.id === Number(input.position_id))) {
    return 'Chức danh không tồn tại';
  }
  return null;
}

async function resolveShiftAndSalary(input) {
  let shiftId = null;
  try {
    const shifts = await listShifts();
    const requested = input.default_shift_id;
    const chosen = requested === undefined || requested === null || requested === ''
      ? shifts.find((s) => s.code === 'HC')
      : shifts.find((s) => Number(s.id) === Number(requested));
    if (!chosen) {
      const badRequest = new Error('Ca mặc định không hợp lệ');
      badRequest.statusCode = 400;
      throw badRequest;
    }
    shiftId = Number(chosen.id);
  } catch (error) {
    if (error && error.statusCode === 400) throw error;
    // Nếu Attendance Service chưa sẵn sàng, vẫn tạo hồ sơ; ca mặc định sẽ rơi về HC fallback.
  }
  const autoSalary = !(input.auto_salary === false || input.auto_salary === 0 || input.auto_salary === '0' || input.auto_salary === 'false');
  const hasManualSalary = input.base_salary !== undefined && input.base_salary !== null && input.base_salary !== '';
  const baseSalaryNum = hasManualSalary ? Number(input.base_salary) : 0;
  const allowanceNum = Number(input.allowance || 0);
  const exemptNum = Number(input.exempt_allowance || 0);
  if (hasManualSalary && (!Number.isInteger(baseSalaryNum) || baseSalaryNum < 0 || baseSalaryNum > 10 ** 10
    || !Number.isInteger(allowanceNum) || allowanceNum < 0 || !Number.isInteger(exemptNum) || exemptNum < 0 || exemptNum > allowanceNum)) {
    const badRequest = new Error('Lương/phụ cấp không hợp lệ (số nguyên ≥ 0, miễn thuế không lớn hơn tổng phụ cấp)');
    badRequest.statusCode = 400;
    throw badRequest;
  }
  return { shiftId, autoSalary, hasManualSalary, baseSalaryNum, allowanceNum, exemptNum };
}

async function applyShiftAndSalary(employee, data, actor, resolved, previousPositionId) {
  const { shiftId, autoSalary, hasManualSalary, baseSalaryNum, allowanceNum, exemptNum } = resolved;
  if (shiftId) {
    try { await setDefaultShift(employee.id, shiftId); } catch (error) { console.error(`Không gán ca mặc định cho #${employee.id}:`, error.message); }
  }
  if (autoSalary) {
    await autoApplyOnPositionAssign(employee, previousPositionId, actor, employee.start_date || undefined);
  }
  if (hasManualSalary) {
    const [current] = await payrollSalaries([employee.id]);
    await upsertPayrollSalary(employee.id, {
      base_salary: baseSalaryNum, allowance: allowanceNum, exempt_allowance: exemptNum,
      dependents: current ? Number(current.dependents) || 0 : 0,
      insured: current ? Number(current.insured) : 1,
      insured_salary: current ? Number(current.insured_salary) || 0 : 0,
      effective_from: employee.start_date && employee.start_date <= L.today() ? employee.start_date : undefined,
      start_date: employee.start_date || '',
      note: autoSalary ? 'Lương khởi tạo (HR điều chỉnh)' : 'Lương nhập tay khi cập nhật hồ sơ',
      created_by: (actor && actor.email) || 'system',
    });
  }
}

/** Tạo hồ sơ nhân viên kèm ca mặc định và lương tự động/tay. */
async function createEmployeeProfile(input, actor) {
  const data = { ...input };
  if (!String(data.code || '').trim()) data.code = await nextEmployeeCode();
  const error = await validateEmployeeProfile(data);
  if (error) {
    const badRequest = new Error(error);
    badRequest.statusCode = 400;
    throw badRequest;
  }
  const resolved = await resolveShiftAndSalary(data);
  const result = await callEmployeeService('/internal/v1/employees', {
    method: 'POST',
    body: {
      code: String(data.code).trim(), name: String(data.name).trim(),
      email: String(data.email).trim().toLowerCase(), phone: String(data.phone || ''),
      department_id: data.department_id || null, position_id: data.position_id || null,
      status: data.status || 'Thử việc', start_date: String(data.start_date || ''), remote_work: data.remote_work ? 1 : 0,
    },
  });
  const created = await employeeById(result.id);
  await applyShiftAndSalary(created, data, actor, resolved, undefined);
  await recordEmployeeHistory(created, actor || { email: 'system' }, 'employee', { profile: { old: null, new: {
    code: created.code, name: created.name, email: created.email, department_id: created.department_id,
    position_id: created.position_id, status: created.status, start_date: created.start_date,
  } } });
  return created;
}

/** Tài khoản mới từ Identity luôn được auto-ensure một hồ sơ tối thiểu; hàm này bổ sung hoặc cập nhật hồ sơ đó theo email. */
async function upsertProfileForAccount(account, input, actor) {
  const email = String(account.email).trim().toLowerCase();
  const [existing] = await employeeQuery({ email });
  if (!existing) return createEmployeeProfile({ ...input, name: account.name, email }, actor);
  const data = {
    ...input,
    code: String(input.code || existing.code).trim(),
    name: existing.name, email,
    phone: input.phone !== undefined ? input.phone : (existing.phone || ''),
    department_id: input.department_id || existing.department_id || null,
    position_id: input.position_id || existing.position_id || null,
    status: input.status || (existing.status === 'Chờ cập nhật' ? 'Thử việc' : existing.status),
    start_date: input.start_date || existing.start_date || '',
    remote_work: existing.remote_work ? 1 : 0,
  };
  const error = await validateEmployeeProfile(data, existing.id);
  if (error) {
    const badRequest = new Error(error);
    badRequest.statusCode = 400;
    throw badRequest;
  }
  const resolved = await resolveShiftAndSalary(data);
  await callEmployeeService(`/internal/v1/employees/${existing.id}`, {
    method: 'PUT',
    body: {
      code: data.code, name: data.name, email, phone: String(data.phone || ''),
      department_id: data.department_id || null, position_id: data.position_id || null,
      status: data.status, start_date: String(data.start_date || ''), remote_work: data.remote_work ? 1 : 0,
    },
  });
  const updated = await employeeById(existing.id);
  await applyShiftAndSalary(updated, data, actor, resolved, existing.position_id);
  await recordEmployeeHistory(existing, actor || { email: 'system' }, 'employee', { profile: {
    old: { code: existing.code, department_id: existing.department_id, position_id: existing.position_id, status: existing.status },
    new: { code: updated.code, department_id: updated.department_id, position_id: updated.position_id, status: updated.status },
  } });
  return updated;
}

async function removeCreatedProfileQuietly(employeeId) {
  try { await deletePayrollSalary(employeeId); } catch { /* bỏ qua */ }
  try { await callEmployeeService(`/internal/v1/employees/${employeeId}`, { method: 'DELETE' }); } catch { /* bỏ qua */ }
}

module.exports = {
  STATUSES, suggestedRoleForPosition, nextEmployeeCode,
  validateEmployeeProfile, createEmployeeProfile, upsertProfileForAccount, removeCreatedProfileQuietly,
};
