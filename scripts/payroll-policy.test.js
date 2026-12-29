const assert = require('node:assert/strict');
process.env.PAYROLL_DB_FILE = ':memory:';
const {
  PayrollService, prorateMonthlySalary, monthsWorkedInYear,
  calcAttendanceBonus, calcYearEndBonus, calcPerformanceBonus, tenureRaiseSchedule,
} = require('../dist/payroll-service');

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }

// 1. Tính ngày hiệu lực thâm niên trong năm
ok(monthsWorkedInYear('2026-01-10', 2026) === 12, 'vao lam 10/1 tinh du 12 thang');
ok(monthsWorkedInYear('2026-07-10', 2026) === 6, 'vao lam 10/7 (ngay <=15) tinh 6 thang (7..12)');
ok(monthsWorkedInYear('2026-07-20', 2026) === 5, 'vao lam 20/7 (ngay >15) tinh 5 thang (8..12)');
ok(monthsWorkedInYear('2025-03-01', 2026) === 12, 'vao lam tu nam truoc tinh 12 thang');
ok(monthsWorkedInYear('2027-02-01', 2026) === 0, 'vao lam nam sau chua tinh thang nao');

// 2. Chinh sach thuong chuyen can
const defaultPolicy = {
  attendance_full_amount: 500000, attendance_max_late: 0, attendance_partial_max_late: 2,
  attendance_partial_rate: 0.5, attendance_max_absent: 0, tet_base_amount: 0, tet_min_months: 3,
  tet_full_kpi_late_max: 2, tet_kpi_rate_full: 1.2, tet_kpi_normal_late_max: 4,
  tet_kpi_rate_normal: 1.0, tet_kpi_rate_low: 0.8, tet_max_absent: 2,
  perf_rate_a: 0.1, perf_rate_b: 0.05, perf_min_ot_hours: 8,
  raise_6m_rate: 0.05, raise_1y_rate: 0.1, raise_2y_rate: 0.15,
};
ok(calcAttendanceBonus({ late: 0, absent: 0 }, defaultPolicy).amount === 500000, 'khong muon khong vang: 500k');
ok(calcAttendanceBonus({ late: 2, absent: 0 }, defaultPolicy).amount === 250000, 'muon 2 lan: 50% = 250k');
ok(calcAttendanceBonus({ late: 3, absent: 0 }, defaultPolicy).amount === 0, 'muon 3 lan: 0d');
ok(calcAttendanceBonus({ late: 0, absent: 1 }, defaultPolicy).amount === 0, 'vang 1 ngay vuot nguong: 0d');

// 3. Thuong cuoi nam pro-rata + he so chuyen can
const halfYearA = calcYearEndBonus({ year: 2026, start_date: '2026-07-10', base_salary: 12000000, late: 1, absent: 0 }, defaultPolicy);
ok(halfYearA.months === 6 && halfYearA.kpi_rate === 1.2 && halfYearA.amount === 7200000,
  'lam 6 thang hang A: 12tr * 6/12 * 1.2 = 7.2tr');
const tooShort = calcYearEndBonus({ year: 2026, start_date: '2026-10-20', base_salary: 12000000, late: 0, absent: 0 }, defaultPolicy);
ok(tooShort.months === 2 && tooShort.amount === 0, 'tham nien 2 thang duoi nguong 3 thang -> 0d');
const badKpi = calcYearEndBonus({ year: 2026, start_date: '2020-01-01', base_salary: 12000000, late: 6, absent: 3 }, defaultPolicy);
ok(badKpi.amount === 0, 'vang qua nhieu hang D -> 0d');
const fixedBase = calcYearEndBonus({ year: 2026, start_date: '2020-01-01', base_salary: 20000000, late: 5, absent: 0 },
  { ...defaultPolicy, tet_base_amount: 10000000 });
ok(fixedBase.amount === 8000000, 'muc co dinh 10tr * 1 * 0.8 (hang C muon 5 lan) = 8tr');

// 3b. Thưởng hiệu suất tự động (A/B/C)
const perfA = calcPerformanceBonus({ late: 0, absent: 0, ot_hours: 10 }, 6000000, defaultPolicy);
ok(perfA.grade === 'A' && perfA.amount === 600000, 'A = 0 muộn, 0 vắng, OT ≥8h → 10% = 600k');
const perfB = calcPerformanceBonus({ late: 1, absent: 0, ot_hours: 2 }, 6000000, defaultPolicy);
ok(perfB.grade === 'B' && perfB.amount === 300000, 'B = muộn ≤2, 0 vắng → 5% = 300k');
const perfC = calcPerformanceBonus({ late: 3, absent: 0, ot_hours: 0 }, 6000000, defaultPolicy);
ok(perfC.grade === 'C' && perfC.amount === 0, 'C = muộn >2 → 0đ');
const perfAbsent = calcPerformanceBonus({ late: 0, absent: 1, ot_hours: 20 }, 6000000, defaultPolicy);
ok(perfAbsent.amount === 0, 'vắng 1 ngày thì không hưởng hiệu suất dù OT nhiều');

// 3c. Lịch tăng lương thâm niên +5 / +10 / +15% trên lương gốc
const raises = tenureRaiseSchedule('2025-01-10', 6000000, defaultPolicy);
ok(raises.length === 3 && raises[0].effective_from === '2025-07-10' && raises[0].base_salary === 6300000,
  'mốc 6 tháng: +5% = 6.3tr, hiệu lực đúng ngày tròn 6 tháng');
ok(raises[1].effective_from === '2026-01-10' && raises[1].base_salary === 6600000, 'mốc 1 năm: +10% = 6.6tr');
ok(raises[2].effective_from === '2027-01-10' && raises[2].base_salary === 6900000, 'mốc 2 năm: +15% = 6.9tr');
ok(tenureRaiseSchedule('', 6000000, defaultPolicy).length === 0 && tenureRaiseSchedule('2025-01-10', 0, defaultPolicy).length === 0,
  'thiếu ngày vào làm hoặc lương gốc thì không tạo mốc');

// 4. Chia lương giữa tháng theo lịch sử hiệu lực
const month = '2027-03'; // 22 ngày công chuẩn giả lập: 01-14 có 10 ngày, 15-31 có 12 ngày
const days = [];
for (let d = 1; d <= 22; d++) {
  const date = d <= 10 ? `2027-03-${String(d).padStart(2, '0')}` : `2027-03-${String(d + 6).padStart(2, '0')}`;
  days.push({ date, workday: true, credited_days: 1 });
}
const history = [
  { effective_from: '2000-01-01', base_salary: 10000000, allowance: 1000000, exempt_allowance: 300000 },
  { effective_from: '2027-03-15', base_salary: 12000000, allowance: 1500000, exempt_allowance: 400000 },
];
const pr = prorateMonthlySalary(month, days, { std_days: 22, present: 22, paid_leave: 0 }, history[1], history);
ok(pr.baseEarned === Math.round(10000000 * 10 / 22) + Math.round(12000000 * 12 / 22), 'luong co ban chia 2 doan 10/22 cu + 12/22 moi');
ok(pr.allowanceEarned === Math.round(1000000 * 10 / 22) + Math.round(1500000 * 12 / 22), 'phu cap chia 2 doan dung ty le');
ok(pr.exempt <= pr.allowanceEarned, 'phu cap mien thue khong vuot tong phu cap');

// Có bản ghi tăng lương tương lai (tháng sau) thì tháng này vẫn dùng mức cũ
const withFuture = prorateMonthlySalary(month, days, { std_days: 22, present: 22, paid_leave: 0 }, history[1], [
  { effective_from: '2000-01-01', base_salary: 10000000, allowance: 0, exempt_allowance: 0 },
  { effective_from: '2027-04-01', base_salary: 20000000, allowance: 0, exempt_allowance: 0 },
]);
ok(withFuture.baseEarned === 10000000, 'ban ghi hieu luc tu thang sau khong lam tang luong thang nay');

// 5. Service in-memory: salary_history, position rules, bonus apply idempotent
const svc = new PayrollService();
try {
  svc.upsertSalary(50, { base_salary: 10000000, allowance: 1000000, exempt_allowance: 300000, dependents: 1, insured: 1, insured_salary: 0 },
    { effective_from: '2027-03-01', note: 'Muc dau ky', created_by: 'test' });
  svc.upsertSalary(50, { base_salary: 12000000, allowance: 1200000, exempt_allowance: 300000, dependents: 1, insured: 1, insured_salary: 0 },
    { effective_from: '2027-03-16', note: 'Tang luong giua thang', created_by: 'test' });
  const hist = svc.salaryHistory(50);
  ok(hist.some((r) => r.effective_from === '2027-03-16' && r.base_salary === 12000000), 'salary_history luu moc hieu luc giua thang');
  ok(hist.some((r) => r.effective_from === '2027-03-01' && r.base_salary === 10000000), 'salary_history giu lai muc cu tu dau thang');

  const rule = svc.upsertPositionAllowanceRule(7, { allowance: 2000000, exempt_allowance: 500000, updated_by: 'hr@test' });
  ok(rule.allowance === 2000000 && rule.exempt_allowance === 500000, 'luu dinh muc phu cap chuc danh');
  assert.throws(() => svc.upsertPositionAllowanceRule(7, { allowance: 100, exempt_allowance: 500 }));
  checks += 1;

  const period = svc.createPeriod('2027-03', 'test');
  svc.createAdjustment(period.id, { employee_id: 50, type: 'bonus', amount: 111000, note: 'Thuong tay rieng', created_by: 'hr@test' });
  const a1 = svc.applyBonusSuggestions(period.id, 'attendance', [{ employee_id: 50, amount: 500000, note: 'CC' }]);
  ok(a1.applied === 1, 'ghi nhan thuong chuyen can lan 1');
  const a2 = svc.applyBonusSuggestions(period.id, 'attendance', [{ employee_id: 50, amount: 250000, note: 'CC 50%' }]);
  ok(a2.applied === 1 && a2.replaced_previous === 1, 'ap lai thuong tu dong thi thay the khoan cu, khong cong don');
  const allBonus = svc.listAdjustments(period.id).filter((x) => x.type === 'bonus');
  ok(allBonus.length === 2 && allBonus.some((x) => x.amount === 111000) && allBonus.some((x) => x.amount === 250000),
    'khoan thuong nhap tay duoc giu nguyen, khoan tu dong duy nhat');

  const upd = svc.updateBonusPolicy({ attendance_full_amount: 800000 });
  ok(upd.attendance_full_amount === 800000 && upd.tet_kpi_rate_full === 1.2, 'cap nhat 1 tham so giu nguyen cac tham so khac');
  ok(upd.perf_rate_a === 0.1 && upd.raise_2y_rate === 0.15, 'chinh sach hieu suat & tang lương co san trong bonus_policy');

  // Dinh mức lương theo chức danh (base + phụ cấp) và tự tạo mốc tăng lương
  const grade = svc.upsertPositionAllowanceRule(8, { base_salary: 6000000, allowance: 500000, exempt_allowance: 300000, updated_by: 'hr@test' });
  ok(grade.base_salary === 6000000 && grade.allowance === 500000, 'luu dinh muc luong co ban + phu cap theo chuc danh');
  svc.upsertSalary(60, { base_salary: 6000000, allowance: 500000, exempt_allowance: 300000, dependents: 0, insured: 1, insured_salary: 0 },
    { effective_from: '2025-01-10', start_date: '2025-01-10', note: 'Lương khởi tạo', created_by: 'test' });
  const hist60 = svc.salaryHistory(60);
  ok(hist60.some((r) => r.effective_from === '2025-07-10' && r.base_salary === 6300000), 'tu tao moc tang luong 6 thang trong salary_history');
  ok(hist60.some((r) => r.effective_from === '2026-01-10' && r.base_salary === 6600000), 'tu tao moc tang luong 1 nam');
  ok(hist60.some((r) => r.effective_from === '2027-01-10' && r.base_salary === 6900000), 'tu tao moc tang luong 2 nam');
  const synced = svc.applyTenureMilestones(60, '2025-01-10', 'test');
  ok(synced.applied === 0, 'dong bo lai khong tao trung moc (idempotent)');
} finally {
  svc.onModuleDestroy();
}

console.log(`payroll-policy checks passed: ${checks}`);
