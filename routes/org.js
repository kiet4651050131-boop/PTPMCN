const express = require('express');
const { audit } = require('../db');
const { auth, need, wrap } = require('../middleware');
const { callEmployeeService, organization } = require('../employee-client');
const { positionAllowanceRules, savePositionAllowanceRule } = require('../payroll-client');

function makeRouter(table, label) {
  const servicePath = `/internal/v1/${table}`;
  const router = express.Router();
  router.use(auth);
  router.get('/', wrap(async (_req, res) => res.json(await organization(table))));
  router.post('/', need('admin', 'hr'), wrap(async (req, res) => {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên' });
    if (table === 'positions') {
      const baseSalary = Number(req.body.base_salary ?? 0);
      const allowance = Number(req.body.allowance ?? 0);
      const exempt = Number(req.body.exempt_allowance ?? 0);
      if (!Number.isInteger(baseSalary) || baseSalary < 0 || !Number.isInteger(allowance) || allowance < 0
        || !Number.isInteger(exempt) || exempt < 0 || exempt > allowance) {
        return res.status(400).json({ error: 'Định mức lương/phụ cấp mặc định không hợp lệ' });
      }
    }
    const created = await callEmployeeService(servicePath, { method: 'POST', body: { name } });
    if (table === 'positions') {
      try {
        const rules = await positionAllowanceRules();
        if (!rules.some((rule) => Number(rule.position_id) === Number(created.id))) {
          await savePositionAllowanceRule(created.id, {
            base_salary: Number(req.body.base_salary ?? 0),
            allowance: Number(req.body.allowance ?? 0),
            exempt_allowance: Number(req.body.exempt_allowance ?? 0),
            updated_by: req.user.email,
          });
        }
      } catch (error) {
        console.error('Không tạo được mức lương mặc định cho chức danh mới:', error.message);
      }
    }
    audit(req.user, `Thêm ${label.toLowerCase()} ${name}`);
    res.status(201).json(created);
  }));
  router.delete('/:id', need('admin', 'hr'), wrap(async (req, res) => {
    const rows = await organization(table);
    const existing = rows.find((row) => row.id === Number(req.params.id));
    if (!existing) return res.status(404).json({ error: 'Không tìm thấy' });
    await callEmployeeService(`${servicePath}/${encodeURIComponent(req.params.id)}`, { method: 'DELETE' });
    audit(req.user, `Xóa ${label.toLowerCase()} ${existing.name}`);
    res.json({ ok: true });
  }));
  return router;
}

module.exports = {
  departments: makeRouter('departments', 'Phòng ban'),
  positions: makeRouter('positions', 'Chức danh'),
};
