const router = require('express').Router();
const { audit, notifyUser } = require('../db');
const { auth, need, wrap } = require('../middleware');
const L = require('../lib');
const { employeeById, employeesByCodes, organization } = require('../employee-client');
const {
  attendanceByDate, attendanceForEmployees, summarizeEmployees, upsertAttendance, recordScanEvent,
  deleteAttendance, importAttendance,
  listShifts, updateShift, shiftAssignments, setDefaultShift, setShiftOverride, setBulkShiftOverride,
  manualAttendanceRequests, createManualAttendanceRequest, decideManualAttendanceRequest, reviewEmergencyAttendance,
} = require('../attendance-client');
const { userByEmail, usersByRoles } = require('../identity-client');
const { approvedLeavesForEmployees } = require('../leave-client');
const { isPayrollLocked } = require('../payroll-client');
const { configSettings, officeNetworks } = require('../config-client');
const { normalizeIp, ipStatus } = require('../office-network');
const kioskProof = require('../kiosk-proof');

router.use(auth);

async function selfServiceIp(req, employee) {
  const forwarded = req.headers['x-forwarded-for'];
  const rawIp = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : req.ip;
  const ip = normalizeIp(rawIp) || rawIp || null;
  const settings = await configSettings();
  const mode = settings.office_ip_mode || 'off';
  const networks = mode === 'off' ? [] : (await officeNetworks()).filter((network) => Number(network.enabled) === 1);
  const status = ipStatus(ip, networks, mode, Number(employee.remote_work) === 1);
  if (mode === 'block' && status === 'outside') {
    const error = new Error('Bạn đang ở ngoài mạng văn phòng, không thể chấm công. Hãy kết nối mạng văn phòng hoặc liên hệ HR.');
    error.statusCode = 403;
    throw error;
  }
  return { ip, ip_status: status };
}

async function attendanceMode() {
  const settings = await configSettings();
  if (settings.attendance_mode !== 'emergency') return { mode: 'face_required', settings };
  const until = Date.parse(settings.attendance_emergency_until || '');
  if (!Number.isFinite(until) || until <= Date.now()) return { mode: 'face_required', settings };
  return { mode: 'emergency', settings, until };
}

async function requireAllowedSelfService(req) {
  const state = await attendanceMode();
  if (state.mode === 'face_required' && req.body?.kiosk !== true) {
    const error = new Error('Chấm công bằng tay đang bị tắt. Hãy chấm công bằng khuôn mặt tại Kiosk.');
    error.statusCode = 403;
    throw error;
  }
  return state;
}

function punchError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

async function recordPunch({ req, user, employee, action, kiosk, proof }) {
  const mode = await attendanceMode();
  if (mode.mode === 'face_required' && kiosk !== true) {
    throw punchError('Chấm công bằng tay đang bị tắt. Hãy chấm công bằng khuôn mặt tại Kiosk.', 403);
  }
  if (kiosk && !kioskProof.consume(proof, { userId: user.id, employeeId: employee?.id, action })) {
    throw punchError('Bằng chứng xác minh khuôn mặt không hợp lệ hoặc đã hết hạn', 403);
  }
  if (!employee) throw punchError('Tài khoản chưa có hồ sơ nhân viên', 404);
  if (employee.status === 'Nghỉ việc') throw punchError('Hồ sơ đã ở trạng thái nghỉ việc', 403);
  const network = await selfServiceIp(req, employee);
  const d = L.today();
  if (await isPayrollLocked(d.slice(0, 7))) {
    throw punchError('Kỳ lương tháng này đã chốt, không thể chấm công bổ sung', 409);
  }
  if (action === 'check-in') {
    const leaves = await approvedLeavesForEmployees([employee.id], d, d);
    if (leaves.some((leave) => !leave.half)) {
      throw punchError('Bạn đã được duyệt nghỉ cả ngày hôm nay, không thể check-in', 400);
    }
    const cur = await attendanceByDate(employee.id, d);
    if (cur && cur.check_in) throw punchError(`Hôm nay bạn đã check-in lúc ${cur.check_in}`, 400);
    const checkIn = L.nowHM();
    await upsertAttendance({
      employee_id: employee.id, date: d, check_in: checkIn, check_out: cur ? cur.check_out : null,
      note: cur ? cur.note : '', source: kiosk ? 'kiosk' : 'manual-emergency', ...network,
    });
    audit(user, `Check-in ${d}${kiosk ? ' kiosk' : ''}`);
    return { ok: true, check_in: checkIn, source: kiosk ? 'kiosk' : 'manual-emergency', emergency: mode.mode === 'emergency', ip_status: network.ip_status };
  }
  const cur = await attendanceByDate(employee.id, d);
  if (!cur || !cur.check_in) throw punchError('Bạn chưa check-in hôm nay', 400);
  if (cur.check_out) throw punchError('Bạn đã check-out hôm nay. Cần sửa hãy liên hệ HR', 400);
  const checkOut = L.nowHM();
  await upsertAttendance({
    employee_id: employee.id, date: d, check_in: cur.check_in, check_out: checkOut,
    note: cur.note, source: kiosk ? 'kiosk' : 'manual-emergency', ...network,
  });
  audit(user, `Check-out ${d}${kiosk ? ' kiosk' : ''}`);
  return { ok: true, check_out: checkOut, source: kiosk ? 'kiosk' : 'manual-emergency', emergency: mode.mode === 'emergency', ip_status: network.ip_status };
}

async function recordScanPunch({ req, user, employee, proof }) {
  const d = L.today();
  const settings = await configSettings();
  if (await isPayrollLocked(d.slice(0, 7))) throw punchError('Kỳ lương tháng này đã chốt, không thể chấm công bổ sung', 409);
  const leaves = await approvedLeavesForEmployees([employee.id], d, d);
  if (leaves.some((leave) => !leave.half)) throw punchError(`${employee.name} đã được duyệt nghỉ cả ngày hôm nay`, 400);
  const network = await selfServiceIp(req, employee);
  const time = L.nowHM();
  const otMinRaw = Number(settings.ot_min_minutes);
  const result = await recordScanEvent({
    employee_id: employee.id, date: d, time, occurred_at: `${d} ${time}`, source: 'kiosk',
    ot_min_minutes: Number.isFinite(otMinRaw) ? otMinRaw : 30, ...network,
  });
  if (!result || result.ok === false) {
    audit(user, `Kiosk quét 1:N ${employee.code || employee.id} bị bỏ qua lúc ${time}`);
    return {
      ok: false, code: result?.code || 'SCAN_OUTSIDE_SHIFT',
      message: result?.message || 'Giờ quét ngoài khung ca của nhân viên', time, ip_status: network.ip_status,
    };
  }
  const outsideShift = result.outside_shift === true;
  audit(user, `Kiosk quét 1:N ${employee.code || employee.id}: lượt quét lúc ${time}${outsideShift ? ' (ngoài khung ca, chỉ lưu vết)' : ''}`);
  return {
    ok: true, time, outside_shift: outsideShift, event_only: outsideShift,
    warning: outsideShift ? result.message : '',
    check_in: result.attendance ? result.attendance.check_in : null,
    check_out: result.attendance ? result.attendance.check_out : null,
    scans: result.scans, ot_hours: Number(result.attendance?.ot_hours || 0),
    shift_name: result.shift ? result.shift.name : '', ip_status: network.ip_status,
  };
}

// Chấm công của chính mình hôm nay
router.get('/today', wrap(async (req, res) => {
  const e = await L.meEmp(req.user);
  if (!e) return res.json({ employee: false });
  const a = await attendanceByDate(e.id, L.today());
  res.json({ employee: true, date: L.today(), check_in: a ? a.check_in : null, check_out: a ? a.check_out : null });
}));

router.get('/export', wrap(async (req, res) => {
  const month = String(req.query.month || L.curMonth());
  if (!L.validMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (YYYY-MM)' });
  let departmentId;
  if (req.query.department_id) {
    departmentId = Number(req.query.department_id);
    const departments = await organization('departments');
    if (!Number.isInteger(departmentId) || !departments.some((department) => department.id === departmentId)) {
      return res.status(400).json({ error: 'Phòng ban không hợp lệ' });
    }
  }
  const employees = await L.employeesInScope(req.user, departmentId ? { department_id: departmentId } : {});
  const rows = [['Mã nhân viên', 'Họ tên', 'Phòng ban', 'Ngày', 'Ca làm việc', 'Giờ vào', 'Giờ ra', 'Số giờ', 'OT (giờ)', 'Trạng thái', 'Ghi chú']];
  const summaries = await summarizeEmployees(month, employees);
  const summaryById = new Map(summaries.map((summary) => [summary.employee_id, summary]));
  employees.forEach((employee) => {
    summaryById.get(employee.id).days.forEach((day) => {
      rows.push([
        employee.code, employee.name, employee.department, day.date, day.shift_name || '', day.check_in, day.check_out,
        day.hours == null ? '' : day.hours.toFixed(2), day.ot_hours ? Number(day.ot_hours).toFixed(2) : '', day.status, day.note,
      ]);
    });
  });
  audit(req.user, `Xuất bảng chấm công ${month}: ${employees.length} nhân viên`);
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="bang-cham-cong-${month}.csv"`,
  });
  res.send('\uFEFF' + rows.map((row) => row.map(L.csvCell).join(',')).join('\r\n'));
}));

router.post('/check-in', wrap(async (req, res) => {
  const e = await L.meEmp(req.user);
  res.json(await recordPunch({
    req, user: req.user, employee: e, action: 'check-in',
    kiosk: req.body && req.body.kiosk === true, proof: req.body?.kiosk_proof,
  }));
}));

router.post('/check-out', wrap(async (req, res) => {
  const e = await L.meEmp(req.user);
  res.json(await recordPunch({
    req, user: req.user, employee: e, action: 'check-out',
    kiosk: req.body && req.body.kiosk === true, proof: req.body?.kiosk_proof,
  }));
}));

// Nhân viên có thể xin chấm công thủ công cho một ngày cụ thể khi Kiosk gặp sự cố.
router.get('/manual-requests', wrap(async (req, res) => {
  const scoped = await L.employeesInScope(req.user);
  const rows = await manualAttendanceRequests(scoped.map((employee) => employee.id), req.query.status);
  const employees = await Promise.all(rows.map((row) => employeeById(row.employee_id)));
  res.json(rows.map((row, index) => ({ ...row, employee_name: employees[index]?.name || `#${row.employee_id}` })));
}));

router.post('/manual-requests', wrap(async (req, res) => {
  const employee = await L.meEmp(req.user);
  if (!employee) return res.status(404).json({ error: 'Tài khoản chưa có hồ sơ nhân viên' });
  const body = req.body || {};
  const requestedDate = String(body.date || '');
  if (!L.validDate(requestedDate) || requestedDate > L.today()) return res.status(400).json({ error: 'Ngày chấm công phải hợp lệ và không được ở tương lai' });
  if (await isPayrollLocked(requestedDate.slice(0, 7))) return res.status(409).json({ error: 'Kỳ lương của ngày này đã chốt, không thể gửi yêu cầu' });
  const result = await createManualAttendanceRequest({
    employee_id: employee.id,
    date: requestedDate,
    check_in: String(body.check_in || ''),
    check_out: body.check_out ? String(body.check_out) : null,
    reason: String(body.reason || ''),
  });
  audit(req.user, `Gửi yêu cầu chấm công thủ công #${result.id} ngày ${result.date}`);
  const reviewers = await usersByRoles(['admin', 'hr']);
  reviewers.forEach((user) => notifyUser(user.id, 'Có yêu cầu chấm công thủ công', `${employee.name} cần xác nhận chấm công ngày ${result.date}.`, '/att'));
  res.status(201).json(result);
}));

router.put('/manual-requests/:id/decide', wrap(async (req, res) => {
  if (!['admin', 'hr', 'manager'].includes(req.user.role)) return res.status(403).json({ error: 'Bạn không có quyền duyệt yêu cầu này' });
  const all = await manualAttendanceRequests();
  const request = all.find((row) => String(row.id) === String(req.params.id));
  if (!request) return res.status(404).json({ error: 'Không tìm thấy yêu cầu chấm công' });
  const employee = await employeeById(request.employee_id);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy nhân viên' });
  if (String(employee.email).toLowerCase() === String(req.user.email).toLowerCase()) return res.status(403).json({ error: 'Bạn không được tự duyệt yêu cầu của chính mình' });
  if (req.user.role === 'manager' && !(await L.canSeeEmp(req.user, employee.id))) return res.status(403).json({ error: 'Bạn không quản lý nhân viên này' });
  const action = String(req.body?.action || '');
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: 'Hành động không hợp lệ' });
  const decided = await decideManualAttendanceRequest(request.id, {
    status: action === 'approve' ? 'approved' : 'rejected', decided_by: req.user.email, note: String(req.body?.note || ''),
  });
  if (action === 'approve') {
    await upsertAttendance({ employee_id: employee.id, date: request.date, check_in: request.check_in, check_out: request.check_out, note: `Yêu cầu thủ công: ${request.reason}`, source: 'manual-request' });
  }
  audit(req.user, `${action === 'approve' ? 'Duyệt' : 'Từ chối'} yêu cầu chấm công thủ công #${request.id}`);
  const owner = await userByEmail(employee.email);
  if (owner) notifyUser(owner.id, `Yêu cầu chấm công ${action === 'approve' ? 'đã được duyệt' : 'bị từ chối'}`, `${request.date}${req.body?.note ? ` · ${req.body.note}` : ''}`, '/att');
  res.json(decided);
}));

router.get('/emergency-records', need('admin', 'hr'), wrap(async (req, res) => {
  const month = String(req.query.month || L.curMonth());
  if (!L.validMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (YYYY-MM)' });
  const employees = await L.employeesInScope(req.user);
  const rows = await attendanceForEmployees(employees.map((employee) => employee.id), L.monthRange(month).from, L.monthRange(month).to);
  res.json(rows.filter((row) => row.source === 'manual-emergency'));
}));

router.put('/emergency-records/:id/review', need('admin', 'hr'), wrap(async (req, res) => {
  const note = String(req.body?.note || '').trim();
  if (note.length < 3) return res.status(400).json({ error: 'Ghi chú rà soát là bắt buộc' });
  const row = await reviewEmergencyAttendance(req.params.id, req.user.email, note);
  if (!row) return res.status(404).json({ error: 'Không tìm thấy bản ghi chấm công khẩn cấp' });
  audit(req.user, `Rà soát bản ghi chấm công khẩn cấp #${req.params.id}`);
  res.json({ ok: true, record: row });
}));

// Bảng công tổng hợp của tất cả nhân viên trong phạm vi được xem
router.get('/month', wrap(async (req, res) => {
  const month = req.query.month || L.curMonth();
  if (!L.validMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (định dạng YYYY-MM)' });
  let departmentId;
  if (req.query.department_id) {
    departmentId = Number(req.query.department_id);
    const departments = await organization('departments');
    if (!Number.isInteger(departmentId) || !departments.some((department) => department.id === departmentId)) {
      return res.status(400).json({ error: 'Phòng ban không hợp lệ' });
    }
  }
  const emps = await L.employeesInScope(req.user, departmentId ? { department_id: departmentId } : {});
  const summaries = await summarizeEmployees(month, emps);
  const summaryById = new Map(summaries.map((summary) => [summary.employee_id, summary]));
  res.json(emps.map((e) => ({
    employee_id: e.id, code: e.code, name: e.name, department: e.department, status: e.status,
    ...summaryById.get(e.id).summary,
  })));
}));

router.get('/outside', need('admin', 'hr'), wrap(async (req, res) => {
  const month = String(req.query.month || L.curMonth());
  if (!L.validMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (định dạng YYYY-MM)' });
  const { from, to } = L.monthRange(month);
  const employees = await L.employeesInScope(req.user);
  const rows = await attendanceForEmployees(employees.map((employee) => employee.id), from, to);
  const employeeById = new Map(employees.map((employee) => [employee.id, employee]));
  res.json(rows.filter((row) => row.ip_status === 'outside').map((row) => ({
    ...row,
    employee: employeeById.get(row.employee_id) || null,
  })));
}));

// Quản lý ca làm việc và gán ca (mặc định hoặc theo ngày)
// Xếp lịch ca nhanh cho nhiều nhân viên / cả phòng ban trong một khoảng ngày (đặt trước /shifts/:id)
router.put('/shifts/bulk-override', need('admin', 'hr'), wrap(async (req, res) => {
  const b = req.body || {};
  const from = String(b.from_date || '');
  const to = String(b.to_date || '');
  if (!L.validDate(from) || !L.validDate(to) || from > to) return res.status(400).json({ error: 'Khoảng ngày không hợp lệ' });
  const shiftId = b.shift_id == null || b.shift_id === '' ? null : Number(b.shift_id);
  if (shiftId != null && (!Number.isSafeInteger(shiftId) || shiftId < 1)) return res.status(400).json({ error: 'Ca không hợp lệ' });
  const shifts = await listShifts();
  if (shiftId != null && !shifts.some((s) => Number(s.id) === shiftId)) return res.status(400).json({ error: 'Ca không tồn tại' });

  let employees;
  if (b.department_id != null && b.department_id !== '') {
    const departmentId = Number(b.department_id);
    if (!Number.isSafeInteger(departmentId) || departmentId < 1) return res.status(400).json({ error: 'Phòng ban không hợp lệ' });
    employees = await L.employeesInScope(req.user, { department_id: departmentId });
  } else {
    employees = await L.employeesInScope(req.user);
  }
  if (Array.isArray(b.employee_ids) && b.employee_ids.length) {
    const picked = new Set(b.employee_ids.map(Number));
    employees = employees.filter((e) => picked.has(Number(e.id)));
  }
  employees = employees.filter((e) => e.status !== 'Nghỉ việc');
  if (!employees.length) return res.status(400).json({ error: 'Không có nhân viên nào trong phạm vi chọn' });

  const result = await setBulkShiftOverride({
    employee_ids: employees.map((e) => e.id), from_date: from, to_date: to, shift_id: shiftId,
  });
  const shiftName = shiftId ? (shifts.find((s) => Number(s.id) === shiftId) || {}).name : 'ca mặc định';
  audit(req.user, `Xếp lịch ca nhanh ${from}→${to}: ${result.employee_count} NV → ${shiftName}`);
  res.json(result);
}));

router.get('/shifts', wrap(async (req, res) => {
  const month = String(req.query.month || L.curMonth());
  if (!L.validMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (YYYY-MM)' });
  const [shifts, assignments] = await Promise.all([listShifts(), shiftAssignments(month)]);
  res.json({ shifts, ...assignments });
}));

router.put('/shifts/:id', need('admin', 'hr'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Mã ca không hợp lệ' });
  const b = req.body || {};
  const row = await updateShift(id, {
    name: b.name, start_time: b.start_time, end_time: b.end_time,
    ot_end_time: b.ot_end_time, early_minutes: b.early_minutes, enabled: b.enabled,
  });
  audit(req.user, `Sửa ca #${id} (${row.code}): ${row.start_time}-${row.end_time}, OT đến ${row.ot_end_time}`);
  res.json(row);
}));

router.put('/shifts/default/:employeeId', need('admin', 'hr'), wrap(async (req, res) => {
  const employee = await employeeById(req.params.employeeId);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy nhân viên' });
  const shiftId = Number(req.body?.shift_id);
  if (!Number.isSafeInteger(shiftId) || shiftId < 1) return res.status(400).json({ error: 'Ca mặc định không hợp lệ' });
  const result = await setDefaultShift(employee.id, shiftId);
  audit(req.user, `Gán ca mặc định cho ${employee.code || employee.id}: ca #${shiftId}`);
  res.json(result);
}));

router.put('/shifts/override/:employeeId', need('admin', 'hr'), wrap(async (req, res) => {
  const employee = await employeeById(req.params.employeeId);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy nhân viên' });
  const workDate = String(req.body?.work_date || '');
  if (!L.validDate(workDate)) return res.status(400).json({ error: 'Ngày công không hợp lệ (YYYY-MM-DD)' });
  const shiftId = req.body?.shift_id == null || req.body.shift_id === '' ? null : Number(req.body.shift_id);
  if (shiftId != null && (!Number.isSafeInteger(shiftId) || shiftId < 1)) return res.status(400).json({ error: 'Ca không hợp lệ' });
  const result = await setShiftOverride(employee.id, workDate, shiftId);
  audit(req.user, `${shiftId == null ? 'Xóa ghi đè ca' : 'Ghi đè ca'} cho ${employee.code || employee.id} ngày ${workDate}${shiftId != null ? `: ca #${shiftId}` : ''}`);
  res.json(result);
}));

// Chi tiết từng ngày của một nhân viên
router.get('/month/:employeeId', wrap(async (req, res) => {
  const month = req.query.month || L.curMonth();
  if (!L.validMonth(month)) return res.status(400).json({ error: 'Tháng không hợp lệ (định dạng YYYY-MM)' });
  const e = await L.canSeeEmp(req.user, req.params.employeeId);
  if (!e) return res.status(404).json({ error: 'Không tìm thấy hồ sơ' });
  const [r] = await summarizeEmployees(month, [e]);
  res.json({ employee: { id: e.id, code: e.code, name: e.name }, month, ...r });
}));

// HR/Admin sửa tay một ngày công (để trống cả giờ vào và giờ ra = xóa)
router.put('/', need('admin', 'hr'), wrap(async (req, res) => {
  const b = req.body || {};
  const e = await employeeById(b.employee_id);
  if (!e) return res.status(404).json({ error: 'Không tìm thấy nhân viên' });
  const reason = String(b.reason || '').trim();
  if (reason.length < 3) return res.status(400).json({ error: 'Lý do sửa công là bắt buộc' });
  if (!L.validDate(b.date)) return res.status(400).json({ error: 'Ngày không hợp lệ' });
  if (await isPayrollLocked(b.date.slice(0, 7))) return res.status(409).json({ error: `Kỳ lương tháng ${b.date.slice(0, 7)} đã chốt, không thể sửa chấm công` });
  const ci = String(b.check_in || '').trim(), co = String(b.check_out || '').trim();
  if (ci && !L.validTime(ci)) return res.status(400).json({ error: 'Giờ vào không hợp lệ (HH:MM)' });
  if (co && !L.validTime(co)) return res.status(400).json({ error: 'Giờ ra không hợp lệ (HH:MM)' });
  if (co && !ci) return res.status(400).json({ error: 'Có giờ ra thì phải có giờ vào' });
  if (ci && co && co < ci) return res.status(400).json({ error: 'Giờ ra phải sau giờ vào' });
  if (!ci && !co) {
    await deleteAttendance(e.id, b.date);
  } else {
    await upsertAttendance({
      employee_id: e.id, date: b.date, check_in: ci || null, check_out: co || null,
      note: `${reason.slice(0, 200)}${b.note ? ` · ${String(b.note).slice(0, 150)}` : ''}`, source: 'manual',
    });
  }
  audit(req.user, `Sửa công ${e.code} ngày ${b.date}: ${reason.slice(0, 120)}`);
  res.json({ ok: true });
}));

// Import file máy chấm công: mã NV, ngày, giờ vào, giờ ra (ngày dạng YYYY-MM-DD hoặc DD/MM/YYYY)
function normDate(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : s;
}
function normTime(s) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(s || '').trim());
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
}
router.post('/import', need('admin', 'hr'), wrap(async (req, res) => {
  const lines = String(req.body.csv || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length) return res.status(400).json({ error: 'Chưa có dữ liệu' });
  if (lines.length > 5000) return res.status(400).json({ error: 'Tối đa 5000 dòng mỗi lần import' });
  const errors = [];
  let imported = 0;
  const parsed = lines.map((line, index) => {
    if (index === 0 && /m[ãa]|code|date|ng[àa]y/i.test(line)) return null;
    const [code, d0, ci0, co0] = line.split(/[,;\t]/).map((value) => value.trim());
    return { code: code || '', date: normDate(d0 || ''), ci: normTime(ci0), co: normTime(co0), line: index + 1 };
  }).filter(Boolean);
  const employeeRows = await employeesByCodes(parsed.map((row) => row.code));
  const employeesByCode = new Map(employeeRows.map((employee) => [employee.code, employee]));
  const validRecords = [];
  for (const { code, date, ci, co, line } of parsed) {
    const e = employeesByCode.get(code);
    if (!e) { errors.push(`Dòng ${line}: không có mã nhân viên "${code}"`); continue; }
    if (!L.validDate(date)) { errors.push(`Dòng ${line}: ngày không hợp lệ`); continue; }
    if (await isPayrollLocked(date.slice(0, 7))) {
      errors.push(`Dòng ${line}: kỳ lương tháng ${date.slice(0, 7)} đã chốt`);
      continue;
    }
    if (!ci) { errors.push(`Dòng ${line}: thiếu hoặc sai giờ vào`); continue; }
    if (!L.validTime(ci) || (co && !L.validTime(co)) || (!co && String(lines[line - 1]).split(/[,;\t]/)[3])) {
      errors.push(`Dòng ${line}: giờ vào/ra không hợp lệ`);
      continue;
    }
    if (co && co < ci) { errors.push(`Dòng ${line}: giờ ra trước giờ vào`); continue; }
    validRecords.push({ employee_id: e.id, date, check_in: ci, check_out: co || null });
  }
  if (validRecords.length) {
    const result = await importAttendance(validRecords);
    imported = result.imported;
  }
  audit(req.user, `Import chấm công: ${imported} thành công, ${errors.length} lỗi`);
  res.json({ imported, errors });
}));

module.exports = router;
module.exports.recordPunch = recordPunch;
module.exports.recordScanPunch = recordScanPunch;
module.exports.attendanceByDate = attendanceByDate;
