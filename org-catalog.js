// Bộ danh mục phòng ban / chức danh & mức lương cơ bản gợi ý cho từng chức danh.
// Seed bổ sung theo TÊN (idempotent) — không bao giờ ghi đè lương/phụ cấp HR đã chỉnh sửa.
const { callEmployeeService } = require('./employee-client');
const { positionAllowanceRules, savePositionAllowanceRule } = require('./payroll-client');

const DEFAULT_DEPARTMENTS = [
  'Kinh doanh', 'Kỹ thuật', 'Hành chính',
  'Nhân sự', 'Kế toán - Tài chính', 'Marketing', 'Chăm sóc khách hàng',
  'Kho vận', 'Bảo vệ - An ninh',
];

const POSITION_GRADES = [
  { name: 'Thực tập sinh', base_salary: 3000000, allowance: 0, exempt_allowance: 0 },
  { name: 'Bảo vệ', base_salary: 5500000, allowance: 500000, exempt_allowance: 300000 },
  { name: 'Nhân viên kho', base_salary: 5500000, allowance: 500000, exempt_allowance: 300000 },
  { name: 'Nhân viên', base_salary: 6000000, allowance: 500000, exempt_allowance: 500000 },
  { name: 'Kỹ thuật viên', base_salary: 7000000, allowance: 800000, exempt_allowance: 500000 },
  { name: 'Chuyên viên', base_salary: 7500000, allowance: 700000, exempt_allowance: 500000 },
  { name: 'Trưởng nhóm', base_salary: 8000000, allowance: 1000000, exempt_allowance: 750000 },
  { name: 'Phó phòng', base_salary: 8500000, allowance: 1000000, exempt_allowance: 700000 },
  { name: 'Trưởng phòng', base_salary: 10000000, allowance: 1200000, exempt_allowance: 800000 },
  { name: 'Phó giám đốc', base_salary: 12000000, allowance: 1500000, exempt_allowance: 1000000 },
  { name: 'Giám đốc', base_salary: 15000000, allowance: 2000000, exempt_allowance: 1250000 },
];

async function ensureRichOrgCatalog() {
  for (const name of DEFAULT_DEPARTMENTS) {
    try {
      await callEmployeeService('/internal/v1/departments', { method: 'POST', body: { name } });
    } catch (error) {
      if (error.statusCode !== 409) throw error;
    }
  }
  for (const grade of POSITION_GRADES) {
    try {
      await callEmployeeService('/internal/v1/positions', { method: 'POST', body: { name: grade.name } });
    } catch (error) {
      if (error.statusCode !== 409) throw error;
    }
  }
  const [positions, rules] = await Promise.all([
    callEmployeeService('/internal/v1/positions', { method: 'GET' }),
    positionAllowanceRules(),
  ]);
  const ruleIds = new Set(rules.map((rule) => Number(rule.position_id)));
  for (const grade of POSITION_GRADES) {
    const position = positions.find((item) => item.name.toLowerCase() === grade.name.toLowerCase());
    if (!position || ruleIds.has(Number(position.id))) continue;
    await savePositionAllowanceRule(position.id, {
      base_salary: grade.base_salary,
      allowance: grade.allowance,
      exempt_allowance: grade.exempt_allowance,
      updated_by: 'system',
    });
    ruleIds.add(Number(position.id));
  }
  return { positions: positions.length };
}

module.exports = { DEFAULT_DEPARTMENTS, POSITION_GRADES, ensureRichOrgCatalog };
