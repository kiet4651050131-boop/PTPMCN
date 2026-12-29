const router = require('express').Router();
const { audit } = require('../db');
const { auth, need, wrap, EMAIL_RE } = require('../middleware');
const { callService } = require('../service-client');
const { callIdentityService, userByEmail, createIdentityUser } = require('../identity-client');
const { callEmployeeService, employeeById, employeeQuery } = require('../employee-client');
const { createEmployeeProfile, upsertProfileForAccount, removeCreatedProfileQuietly, validateEmployeeProfile, nextEmployeeCode } = require('../employee-onboard');

router.use(auth);

const ROLES = ['admin', 'hr', 'manager', 'employee'];

// ----- Tài khoản (chỉ Admin) -----
router.get('/users', need('admin'), wrap(async (_req, res) => {
  const users = await callIdentityService('/internal/v1/users');
  res.json(users.map(({ id, email, name, role, created_at }) => ({ id, email, name, role, created_at })));
}));

const wantsInvite = (value) => value === true || value === 1 || value === '1' || value === 'true';

// Admin tạo được mọi vai trò; HR chỉ tạo tài khoản Nhân viên.
// Hỗ trợ tạo kèm hồ sơ nhân viên (profile_mode='create'), gắn hồ sơ đã có ('link'), hoặc chỉ tạo tài khoản ('account_only' — mặc định tương thích bản cũ).
router.post('/users', need('admin', 'hr'), wrap(async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const role = b.role || 'employee';
  const password = b.password == null || b.password === '' ? undefined : String(b.password);
  const profileMode = String(b.profile_mode || 'account_only');
  if (!['account_only', 'create', 'link'].includes(profileMode)) return res.status(400).json({ error: 'Chế độ hồ sơ không hợp lệ' });
  if (!name) return res.status(400).json({ error: 'Vui lòng nhập họ tên' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Email không hợp lệ' });
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Vai trò không hợp lệ' });
  if (role === 'admin') return res.status(403).json({ error: 'Không thể tạo thêm tài khoản Admin' });
  if (req.user.role === 'hr' && role !== 'employee') return res.status(403).json({ error: 'HR chỉ được tạo tài khoản Nhân viên' });
  if (password !== undefined && password.length < 8) return res.status(400).json({ error: 'Mật khẩu tối thiểu 8 ký tự' });

  const sendInvite = wantsInvite(b.send_invite);
  const identityBody = { name, email, role, ...(password ? { password } : {}), ...(sendInvite ? { send_invite: true } : {}) };

  if (profileMode === 'account_only') {
    const result = await callIdentityService('/internal/v1/users', { method: 'POST', body: identityBody });
    audit(req.user, `Tạo tài khoản ${email} (${role})`);
    return res.status(201).json(result);
  }

  if (profileMode === 'link') {
    const target = b.employee_id ? await employeeById(Number(b.employee_id)) : (await employeeQuery({ email })).find((emp) => emp.position_id || emp.status !== 'Chờ cập nhật');
    if (!target) return res.status(400).json({ error: 'Không tìm thấy hồ sơ nhân viên để gắn — hãy chọn từ danh sách hoặc tạo mới hồ sơ' });
    if (String(target.email).toLowerCase() !== email) {
      return res.status(400).json({ error: `Email tài khoản phải trùng email hồ sơ nhân viên (${target.email}) để chấm công và đăng ký mặt được` });
    }
    if (await userByEmail(email)) return res.status(409).json({ error: 'Email này đã có tài khoản đăng nhập' });
    const result = await callIdentityService('/internal/v1/users', {
      method: 'POST',
      body: { ...identityBody, name: target.name || name },
    });
    audit(req.user, `Tạo tài khoản ${email} (${role}) gắn hồ sơ ${target.code}`);
    return res.status(201).json({ ...result, profile_linked: true, employee: { id: target.id, code: target.code } });
  }

  // profileMode === 'create': kiểm tra trùng trước, tạo hồ sơ trước rồi tạo tài khoản; nếu lỗi tài khoản thì dọn lại hồ sơ.
  if (await userByEmail(email)) return res.status(409).json({ error: 'Email này đã có tài khoản đăng nhập — hãy chọn "Gắn với hồ sơ nhân viên đã có" hoặc dùng email khác' });
  const code = String(b.code || '').trim() || await nextEmployeeCode();
  const profileInput = {
    code, name, email, phone: b.phone || '', department_id: b.department_id || null, position_id: b.position_id || null,
    status: b.status || 'Thử việc', start_date: b.start_date || '', default_shift_id: b.default_shift_id,
    auto_salary: b.auto_salary, base_salary: b.base_salary, allowance: b.allowance, exempt_allowance: b.exempt_allowance,
  };
  const validationError = await validateEmployeeProfile(profileInput);
  if (validationError) return res.status(400).json({ error: validationError });
  const createdEmp = await createEmployeeProfile(profileInput, req.user);
  try {
    const result = await callIdentityService('/internal/v1/users', {
      method: 'POST',
      body: { ...identityBody, name: createdEmp.name },
    });
    audit(req.user, `Tạo tài khoản ${email} (${role}) kèm hồ sơ nhân viên ${createdEmp.code}`);
    return res.status(201).json({ ...result, profile_created: true, employee: { id: createdEmp.id, code: createdEmp.code } });
  } catch (error) {
    await removeCreatedProfileQuietly(createdEmp.id);
    throw error;
  }
}));

// Bổ sung / hoàn thiện hồ sơ nhân viên cho tài khoản (Identity tự tạo hồ sơ tối thiểu lúc cấp tài khoản).
router.post('/users/:id/employee-profile', need('admin', 'hr'), wrap(async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId < 1) return res.status(400).json({ error: 'Tài khoản không hợp lệ' });
  const users = await callIdentityService('/internal/v1/users');
  const account = users.find((user) => Number(user.id) === userId);
  if (!account) return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
  const b = req.body || {};
  const profileInput = {
    code: b.code, phone: b.phone, department_id: b.department_id || null, position_id: b.position_id || null,
    status: b.status || '', start_date: b.start_date || '', default_shift_id: b.default_shift_id,
    auto_salary: b.auto_salary, base_salary: b.base_salary, allowance: b.allowance, exempt_allowance: b.exempt_allowance,
  };
  const emp = await upsertProfileForAccount(account, profileInput, req.user);
  audit(req.user, `Bổ sung hồ sơ nhân viên ${emp.code} cho tài khoản ${account.email}`);
  res.status(200).json({ ok: true, id: emp.id, code: emp.code, email: emp.email });
}));

router.put('/users/:id/role', need('admin'), wrap(async (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'Không thể đổi vai trò của chính mình' });
  const role = (req.body || {}).role;
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Vai trò không hợp lệ' });
  if (role === 'admin') return res.status(403).json({ error: 'Không thể cấp thêm vai trò Admin' });
  const result = await callIdentityService(`/internal/v1/users/${encodeURIComponent(req.params.id)}/role`, {
    method: 'PUT',
    body: { role },
  });
  audit(req.user, `Đổi vai trò ${result.user_email} thành ${role}`);
  res.json({ ok: true });
}));

// Đặt lại mật khẩu: sinh mật khẩu tạm ngẫu nhiên, trả về cho Admin chuyển cho nhân viên
router.post('/users/:id/reset-password', need('admin'), wrap(async (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'Hãy dùng chức năng đổi mật khẩu' });
  const { temporaryPassword, user_email } = await callIdentityService(
    `/internal/v1/users/${encodeURIComponent(req.params.id)}/reset-password`,
    { method: 'POST' },
  );
  audit(req.user, `Đặt lại mật khẩu ${user_email}`);
  res.json({ temporaryPassword });
}));

router.delete('/users/:id', need('admin'), wrap(async (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'Không thể xóa chính mình' });
  const users = await callIdentityService('/internal/v1/users').catch(() => []);
  const targetUser = users.find((user) => Number(user.id) === Number(req.params.id));
  const result = await callIdentityService(`/internal/v1/users/${encodeURIComponent(req.params.id)}`, { method: 'DELETE' });
  // Xóa tài khoản phải thu hồi luôn mẫu khuôn mặt và chuyển hồ sơ NV liên kết sang Nghỉ việc (giữ lịch sử lương/công)
  // để tránh mẫu mặt cũ còn quét chấm công được hoặc chặn nhân viên mới đăng ký lại.
  const email = String(targetUser?.email || result.user_email || '').toLowerCase();
  if (email) {
    const linkedEmp = await employeeQuery({ email }).then((rows) => rows[0]).catch(() => null);
    if (linkedEmp) {
      const { removeFaceProfileQuietly } = require('../face-service-client');
      await removeFaceProfileQuietly(linkedEmp.id);
      if (linkedEmp.status !== 'Nghỉ việc') {
        await callEmployeeService(`/internal/v1/employees/${linkedEmp.id}`, {
          method: 'PUT',
          body: {
            code: linkedEmp.code, name: linkedEmp.name, email: linkedEmp.email, phone: linkedEmp.phone || '',
            department_id: linkedEmp.department_id || null, position_id: linkedEmp.position_id || null,
            status: 'Nghỉ việc', start_date: linkedEmp.start_date || '', remote_work: linkedEmp.remote_work ? 1 : 0,
          },
        }).catch((error) => console.error(`Không chuyển được hồ sơ #${linkedEmp.id} sang Nghỉ việc:`, error.message));
      }
    }
  }
  audit(req.user, `Xóa tài khoản ${result.user_email} (đã thu hồi mẫu mặt)`);
  res.json({ ok: true });
}));

// ----- Nhật ký thao tác (Admin, HR) -----
router.get('/logs', need('admin', 'hr'), wrap(async (_req, res) =>
  res.json(await callService('/internal/v1/audit?limit=300'))));

module.exports = router;
