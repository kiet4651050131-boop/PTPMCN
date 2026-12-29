const assert = require('node:assert/strict');
process.env.ATTENDANCE_DB_FILE = ':memory:';
const {
  AttendanceService, summarizeEmployee, shiftOffsets, validateShiftTimes,
} = require('../dist/attendance-service');
const { reconcileOvertimeRows } = require('../dist/payroll-service');

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }

// 1. Khung giờ các ca và validate
const hcOffsets = shiftOffsets({ start_time: '08:00', end_time: '17:00', ot_end_time: '24:00' });
ok(hcOffsets.startOffset === 480 && hcOffsets.endOffset === 1020 && hcOffsets.otEndOffset === 1440, 'offsets ca hanh chinh 8-17 OT den 24h');
const demOffsets = shiftOffsets({ start_time: '19:00', end_time: '05:00', ot_end_time: '07:00' });
ok(demOffsets.startOffset === 1140 && demOffsets.endOffset === 1740 && demOffsets.otEndOffset === 1860, 'offsets ca dem 19-5 qua dem OT den 7h sang hom sau');
ok(validateShiftTimes({ start_time: '19:00', end_time: '05:00', ot_end_time: '07:00', early_minutes: 120 }) === true, 'validate ca dem hop le');
assert.throws(() => validateShiftTimes({ start_time: '08:00', end_time: '17:00', ot_end_time: '12:00' }));
checks += 1;

// 2. Logic luu su kien va tinh OT theo ca
const svc = new AttendanceService();
try {
  const shifts = svc.listShifts();
  const hc = shifts.find((s) => s.code === 'HC');
  const dem = shifts.find((s) => s.code === 'DEM');
  ok(Boolean(hc && dem), 'seed san 2 ca HC va DEM');
  ok(dem.ot_end_time === '08:00', 'ca dem seed OT den 08:00 sang hom sau');

  // Nhan vien #10 mac dinh HC
  let r = svc.recordScanEvent({ employee_id: 10, date: '2027-03-01', time: '07:55', ot_min_minutes: 30 });
  ok(r.ok === true && r.attendance.date === '2027-03-01' && r.attendance.check_in === '07:55' && r.attendance.check_out === null, 'NV10 quet vao 7:55 ghi nhan vao HC');
  r = svc.recordScanEvent({ employee_id: 10, date: '2027-03-01', time: '21:35', ot_min_minutes: 30 });
  ok(r.attendance.check_in === '07:55' && r.attendance.check_out === '21:35', 'NV10 quet ra 21:35 la lan cuoi');
  ok(r.attendance.ot_hours === 4.5 && r.ot_hours === 4.5, 'OT 17:00->21:35 (4h35) lam tron xuong con 4.5h');
  ok(r.attendance.worked_minutes === 13 * 60 + 40, 'tong gio tu 7:55 den 21:35 = 820 phut');

  // NV10 quet o 02:00 ngay hom sau (sau 00:00, ngoai cua so ca HC ket thuc 00:00) -> chi luu vet, KHONG tinh cong/OT
  r = svc.recordScanEvent({ employee_id: 10, date: '2027-03-02', time: '02:00', ot_min_minutes: 30 });
  ok(r.ok === true && r.outside_shift === true && r.event_only === true && r.code === 'SCAN_OUTSIDE_SHIFT', 'quet luc 2h sang (ngoai cua so den 24h) van duoc ghi nhan, danh dau ngoai ca');
  ok(r.attendance === null && !svc.getAttendance(10, '2027-03-02'), 'quet ngoai ca chi luu event, khong tao dong cham cong -> khong tinh cong');
  const outsideEvents = svc.db.prepare('SELECT outside_shift FROM attendance_events WHERE employee_id = 10 AND date = ? AND time = ?').get('2027-03-02', '02:00');
  ok(outsideEvents && outsideEvents.outside_shift === 1, 'event ngoai ca duoc danh dau outside_shift = 1 de luu vet');

  // Nhan vien #11 mac dinh DEM: quet vao 19:00 ngay D va ra 05:00 ngay D+1
  svc.setDefaultShift(11, dem.id);
  r = svc.recordScanEvent({ employee_id: 11, date: '2027-03-01', time: '19:00', ot_min_minutes: 30 });
  ok(r.ok && r.attendance.date === '2027-03-01' && r.attendance.check_in === '19:00' && r.attendance.check_out === null, 'ca dem bat dau 19:00 ngay 01/03');
  r = svc.recordScanEvent({ employee_id: 11, date: '2027-03-02', time: '05:00', ot_min_minutes: 30 });
  ok(r.attendance.date === '2027-03-01' && r.attendance.check_in === '19:00' && r.attendance.check_out === '05:00', 'quet ra 05:00 hom sau gom ve dung ngay cong 01/03');
  ok(r.attendance.ot_hours === 0 && r.attendance.worked_minutes === 600, '19:00 den 05:00 = 10 gio, khong tinh OT');
  ok(!svc.getAttendance(11, '2027-03-02'), 'khong sinh dong cham cong thua vao ngay 02/03');

  r = svc.recordScanEvent({ employee_id: 11, date: '2027-03-02', time: '06:20', ot_min_minutes: 30 });
  ok(r.attendance.check_out === '06:20' && r.attendance.ot_hours === 1, 'OT ca dem 05:00->06:20 (1h20) tinh ra 1.0 gio');

  // Quet luc 08:30 ngay 02/03 (ngoai cua so ca dem hom truoc, chua den gio vao ca dem moi 17:00)
  r = svc.recordScanEvent({ employee_id: 11, date: '2027-03-02', time: '08:30', ot_min_minutes: 30 });
  ok(r.ok === true && r.outside_shift === true && r.event_only === true && r.code === 'SCAN_OUTSIDE_SHIFT', 'quet ca dem luc 8h30 ngoai gio van ghi nhan, danh dau ngoai ca');
  ok(!svc.getAttendance(11, '2027-03-02'), 'quet ngoai ca khong tao dong cham cong ngay 02/03');
  ok(svc.getAttendance(11, '2027-03-01').ot_hours === 1, 'ngay cong 01/03 giu nguyen OT 1h');

  // Quet ngoai ca khong lam o nhiem tong hop gio cua ca hop le cung ngay
  svc.recordScanEvent({ employee_id: 14, date: '2027-03-01', time: '00:30', ot_min_minutes: 30 });
  r = svc.recordScanEvent({ employee_id: 14, date: '2027-03-01', time: '08:00', ot_min_minutes: 30 });
  r = svc.recordScanEvent({ employee_id: 14, date: '2027-03-01', time: '17:00', ot_min_minutes: 30 });
  ok(r.attendance.check_in === '08:00' && r.attendance.check_out === '17:00' && r.attendance.ot_hours === 0,
    'event ngoai ca 00:30 khong keo gio vao/ra cua ca HC 08:00-17:00');

  // Nguong OT toi thieu: NV HC quet ra 17:20 (20 phut < 30 phut) -> 0 OT
  svc.recordScanEvent({ employee_id: 12, date: '2027-03-01', time: '07:58', ot_min_minutes: 30 });
  r = svc.recordScanEvent({ employee_id: 12, date: '2027-03-01', time: '17:20', ot_min_minutes: 30 });
  ok(r.attendance.ot_hours === 0, 'OT duoi nguong 30 phut khong duoc tinh');

  // Ghi de ca theo ngay cho NV10: 05/03 lam ca dem du ca mac dinh la HC
  svc.setShiftOverride(10, '2027-03-05', dem.id);
  svc.recordScanEvent({ employee_id: 10, date: '2027-03-05', time: '19:10', ot_min_minutes: 30 });
  r = svc.recordScanEvent({ employee_id: 10, date: '2027-03-06', time: '05:10', ot_min_minutes: 30 });
  ok(r.attendance.date === '2027-03-05' && r.attendance.check_in === '19:10' && r.attendance.check_out === '05:10', 'ghi de ca theo ngay uu tien va gom qua dem ve ngay 05/03');

  // Dòng manual vẫn được ưu tiên giữ, event vẫn ghi log
  svc.upsertAttendance({ employee_id: 13, date: '2027-03-01', check_in: '08:00', check_out: '17:00', source: 'manual' });
  r = svc.recordScanEvent({ employee_id: 13, date: '2027-03-01', time: '20:00', ot_min_minutes: 30 });
  ok(r.ok === true && r.event_only === true && r.attendance.source === 'manual' && r.attendance.check_out === '17:00', 'ngay cong manual khong bi ghi de boi quet kiosk');

  // 3. summarizeEmployee tinh gio qua dem va di muon theo ca
  const shiftsById = new Map(svc.listShifts().map((s) => [s.id, s]));
  const summaryRows = svc.listAttendance({ employee_id: '11', from: '2027-03-01', to: '2027-03-31' });
  const sum = summarizeEmployee(
    { id: 11, start_date: '2027-01-01' }, '2027-03',
    { work_start: '08:30', work_saturday: '0' }, new Set(), summaryRows, [], shiftsById,
  );
  const day1 = sum.days.find((d) => d.date === '2027-03-01');
  ok(day1.hours === 11.33 && day1.ot_hours === 1 && day1.shift_name === 'Ca đêm' && day1.check_out === '06:20', 'summary tinh gio thuc te 19:00->06:20 = 11.33h (khong am) va OT 1h');

  const lateRows = [{ employee_id: 10, date: '2027-03-01', check_in: '08:20', check_out: '17:05', source: 'kiosk', shift_id: hc.id, worked_minutes: 525, ot_hours: 0, note: '', ip: null, ip_status: 'unchecked' }];
  const sumLate = summarizeEmployee({ id: 10 }, '2027-03', { work_start: '08:30', work_saturday: '0' }, new Set(), lateRows, [], shiftsById);
  ok(sumLate.days.find((d) => d.date === '2027-03-01').late === true, 'vao ca 8:20 muon hon gio ca 8:00 thi tinh di muon (khong dung 8:30 chung)');

  // Grace di muon 2 phut (mac dinh): 08:00->08:02 khong tinh muon, 08:03 tinh muon
  const graceRow = (checkIn) => [{ employee_id: 10, date: '2027-03-01', check_in: checkIn, check_out: '17:05', source: 'kiosk', shift_id: hc.id, worked_minutes: 540, ot_hours: 0, note: '', ip: null, ip_status: 'unchecked' }];
  const sGraceOn = summarizeEmployee({ id: 10 }, '2027-03', { work_start: '08:30', late_grace_minutes: '2' }, new Set(), graceRow('08:02'), [], shiftsById);
  ok(sGraceOn.days.find((d) => d.date === '2027-03-01').late !== true && sGraceOn.summary.late === 0, 'vao 08:02 (grace 2 phut) van tinh dung gio, khong di muon');
  const sGraceOver = summarizeEmployee({ id: 10 }, '2027-03', { work_start: '08:30', late_grace_minutes: '2' }, new Set(), graceRow('08:03'), [], shiftsById);
  ok(sGraceOver.days.find((d) => d.date === '2027-03-01').late === true && sGraceOver.summary.late === 1, 'vao 08:03 (qua grace 2 phut) tinh di muon');
  const sGrace5 = summarizeEmployee({ id: 10 }, '2027-03', { work_start: '08:30', late_grace_minutes: '5' }, new Set(), graceRow('08:05'), [], shiftsById);
  ok(sGrace5.summary.late === 0, 'cau hinh grace 5 phut thi 08:05 khong tinh muon');
  const sGrace0 = summarizeEmployee({ id: 10 }, '2027-03', { work_start: '08:30', late_grace_minutes: '0' }, new Set(), graceRow('08:01'), [], shiftsById);
  ok(sGrace0.summary.late === 1, 'grace 0 thi trễ 1 phut cung tinh muon');

  // 4. Payroll reconcile OT
  const approved = [{ date: '2027-03-01', hours: 3 }, { date: '2027-03-01', hours: 3 }, { date: '2027-03-03', hours: 2 }];
  const days = [
    { date: '2027-03-01', source: 'kiosk', ot_hours: 4.5 },
    { date: '2027-03-03', source: 'kiosk', ot_hours: 0 },
  ];
  ok(reconcileOvertimeRows(approved, days, 'require_approval').length === 1 && reconcileOvertimeRows(approved, days, 'require_approval')[0].hours === 4.5,
    'require_approval cong don don duyet cung ngay roi keo theo gio OT quet duoc (6h duyet -> 4.5h thuc)');
  ok(reconcileOvertimeRows(approved, days, 'auto_from_scan').length === 1 && reconcileOvertimeRows(approved, days, 'auto_from_scan')[0].hours === 4.5,
    'auto_from_scan tu tinh theo OT quet duoc khi co du lieu kiosk');
  ok(reconcileOvertimeRows([{ date: '2027-03-04', hours: 2 }], [{ date: '2027-03-04', source: 'manual', ot_hours: 0 }], 'require_approval')[0].hours === 2,
    'dong manual giu nguyen so gio OT duyet');

  // 5. Xếp lịch ca nhanh (bulk override) + ca mặc định khi tạo NV
  svc.setDefaultShift(20, dem.id);
  ok(svc.shiftForWorkDate(20, '2027-04-10').code === 'DEM', 'ca mac dinh gan luc tao NV duoc ap cho moi ngay');
  svc.setDefaultShift(21, hc.id);
  const bulk = svc.setBulkShiftOverride({ employee_ids: [20, 21, 20], from_date: '2027-04-12', to_date: '2027-04-14', shift_id: dem.id });
  ok(bulk.ok === true && bulk.employee_count === 2 && bulk.day_count === 3 && bulk.updated === 6,
    'xep lich nhanh 2 NV x 3 ngay (bo trung id), tra so luong cap nhat');
  ok(svc.shiftForWorkDate(21, '2027-04-13').code === 'DEM', 'override nhanh uu tien hon ca mac dinh HC');
  ok(svc.shiftForWorkDate(21, '2027-04-15').code === 'HC', 'ngoai khoang ngay override tro lai ca mac dinh');
  const cleared = svc.setBulkShiftOverride({ employee_ids: [20, 21], from_date: '2027-04-12', to_date: '2027-04-14', shift_id: null });
  ok(cleared.ok === true && cleared.shift_id === null && svc.shiftForWorkDate(21, '2027-04-13').code === 'HC',
    'xep lich nhanh ve ca mac dinh xoa override');
  assert.throws(() => svc.setBulkShiftOverride({ employee_ids: [20], from_date: '2027-04-15', to_date: '2027-04-12', shift_id: dem.id }));
  assert.throws(() => svc.setBulkShiftOverride({ employee_ids: [], from_date: '2027-04-12', to_date: '2027-04-14', shift_id: dem.id }));
  checks += 2;
  // Quét ca đêm OT tới 08:00 sáng (07:30 vẫn là OT, 08:00 là biên cuối)
  svc.setShiftOverride(21, '2027-04-20', dem.id);
  svc.recordScanEvent({ employee_id: 21, date: '2027-04-20', time: '19:00', ot_min_minutes: 30 });
  r = svc.recordScanEvent({ employee_id: 21, date: '2027-04-21', time: '07:30', ot_min_minutes: 30 });
  ok(r.ok === true && r.shift.code === 'DEM' && r.attendance.ot_hours === 2.5,
    'ca dem 19:00-05:00 OT den 08:00: quet ra 07:30 tinh OT 2.5h (05:00->07:30)');
} finally {
  svc.onModuleDestroy();
}

console.log(`attendance-shifts checks passed: ${checks}`);
