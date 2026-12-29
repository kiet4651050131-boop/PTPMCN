const assert = require('node:assert/strict');
const { overtimeRateFor, calcOvertimePay } = require('../dist/payroll-service');

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }

const baseSettings = {
  work_saturday: '0',
  overtime_rate: '1.5',
  ot_weekday_rate: '1.5',
  ot_weekend_rate: '2',
  ot_holiday_rate: '3',
};
const noHolidays = new Set();
const holidays = new Set(['2026-09-14', '2026-09-06']);

// 2026-09-15 = thứ Ba, 2026-09-05 = thứ Bảy, 2026-09-06 = Chủ nhật, 2026-09-14 = thứ Hai (lễ)
ok(overtimeRateFor('2026-09-15', baseSettings, noHolidays) === 1.5, 'ngày thường dùng hệ số 1.5');
ok(overtimeRateFor('2026-09-05', baseSettings, noHolidays) === 2, 'thứ Bảy nghỉ dùng hệ số 2');
ok(overtimeRateFor('2026-09-06', baseSettings, noHolidays) === 2, 'Chủ nhật dùng hệ số 2');
ok(overtimeRateFor('2026-09-14', baseSettings, holidays) === 3, 'ngày lễ dùng hệ số 3');
ok(overtimeRateFor('2026-09-06', baseSettings, holidays) === 3, 'lễ trùng Chủ nhật ưu tiên hệ số lễ');
ok(overtimeRateFor('2026-09-05', { ...baseSettings, work_saturday: '1' }, noHolidays) === 1.5,
  'thứ Bảy làm việc tính hệ số ngày thường');
ok(overtimeRateFor('2026-09-06', { ...baseSettings, work_saturday: '1' }, noHolidays) === 2,
  'Chủ nhật vẫn là ngày nghỉ khi thứ Bảy làm việc');

// fallback về overtime_rate cũ khi thiếu / sai key mới
const legacy = { work_saturday: '0', overtime_rate: '1.7' };
ok(overtimeRateFor('2026-09-15', legacy, noHolidays) === 1.7, 'thiếu key mới thì fallback overtime_rate');
ok(overtimeRateFor('2026-09-05', legacy, noHolidays) === 1.7, 'fallback áp cho cuối tuần');
ok(overtimeRateFor('2026-09-14', legacy, holidays) === 1.7, 'fallback áp cho ngày lễ');
const partial = { ...legacy, ot_weekend_rate: '2.1' };
ok(overtimeRateFor('2026-09-05', partial, noHolidays) === 2.1, 'key mới có giá trị thì dùng giá trị mới');
ok(overtimeRateFor('2026-09-15', partial, noHolidays) === 1.7, 'key thiếu vẫn fallback riêng lẻ');
const broken = { work_saturday: '0', overtime_rate: '1.5', ot_weekday_rate: '0', ot_weekend_rate: 'abc', ot_holiday_rate: '' };
ok(overtimeRateFor('2026-09-15', broken, noHolidays) === 1.5, 'hệ số 0 không hợp lệ thì fallback');
ok(overtimeRateFor('2026-09-05', broken, noHolidays) === 1.5, 'hệ số không phải số thì fallback');
ok(overtimeRateFor('2026-09-14', broken, holidays) === 1.5, 'hệ số rỗng thì fallback');
ok(overtimeRateFor('2026-09-15', { work_saturday: '0' }, noHolidays) === 1.5, 'không có cấu hình nào thì mặc định 1.5');

// calcOvertimePay
const rows = [
  { date: '2026-09-15', hours: 2 },
  { date: '2026-09-05', hours: 2 },
  { date: '2026-09-14', hours: 2 },
];
const pay = calcOvertimePay(26000000, 26, rows, baseSettings, holidays);
ok(pay.hours === 6, 'cộng đúng tổng giờ tăng ca');
ok(pay.pay === 1625000, 'tính đúng tiền tăng ca theo 3 hệ số (375k + 500k + 750k)');

const rounding = calcOvertimePay(20000000, 22, [{ date: '2026-09-05', hours: 2 }], baseSettings, noHolidays);
ok(rounding.pay === 454545, 'làm tròn một lần trên tổng');

const multi = calcOvertimePay(26000000, 26, [
  { date: '2026-09-15', hours: 1.5 },
  { date: '2026-09-15', hours: 0.5 },
], baseSettings, noHolidays);
ok(multi.hours === 2 && multi.pay === 375000, 'nhiều đơn cùng ngày cộng giờ và cùng hệ số');

ok(calcOvertimePay(0, 26, rows, baseSettings, holidays).pay === 0, 'chưa có lương cơ bản thì tiền tăng ca 0');
ok(calcOvertimePay(26000000, 0, rows, baseSettings, holidays).pay === 0, 'không có ngày công chuẩn thì tiền tăng ca 0');
ok(calcOvertimePay(26000000, 0, rows, baseSettings, holidays).hours === 6, 'vẫn giữ tổng giờ tăng ca khi chưa tính được tiền');
ok(calcOvertimePay(26000000, 26, [], baseSettings, holidays).hours === 0, 'không có đơn thì 0 giờ');
ok(calcOvertimePay(26000000, 26, [], baseSettings, holidays).pay === 0, 'không có đơn thì 0 đồng');

const satWork = calcOvertimePay(26000000, 26, [{ date: '2026-09-05', hours: 2 }], { ...baseSettings, work_saturday: '1' }, noHolidays);
ok(satWork.pay === 375000, 'thứ Bảy làm việc tính hệ số ngày thường');

const halfHour = calcOvertimePay(26000000, 26, [{ date: '2026-09-15', hours: 0.5 }], baseSettings, noHolidays);
ok(halfHour.pay === 93750, 'tăng ca nửa giờ tính đúng (0,5h x 125k x 1,5)');

console.log(`overtime-rates checks passed: ${checks}`);
