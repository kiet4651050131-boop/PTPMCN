const router = require('express').Router();
const crypto = require('crypto');
const { db, audit, notifyUser } = require('../db');
const { auth, need, wrap } = require('../middleware');
const { employeeByEmail, employeeById } = require('../employee-client');
const { usersByRoles, userByEmail } = require('../identity-client');
const { callFaceService, enrollFaceWithCleanup, removeFaceProfileQuietly } = require('../face-service-client');
const { configSettings, officeNetworks } = require('../config-client');
const { normalizeIp, ipStatus } = require('../office-network');
const kioskProof = require('../kiosk-proof');
const { recordScanPunch } = require('./attendance');

router.use(auth);

const APPROVED = 'approved';
const REJECTED = 'rejected';
const MAX_FRAME_DATA_URL_LENGTH = 410000;

db.exec(`CREATE TABLE IF NOT EXISTS kiosk_challenges (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, employee_id INTEGER NOT NULL,
  nonce_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, action TEXT NOT NULL DEFAULT ''
); CREATE INDEX IF NOT EXISTS idx_kiosk_challenge_user ON kiosk_challenges(user_id, expires_at);`);
const challengeColumns = db.prepare('PRAGMA table_info(kiosk_challenges)').all().map((column) => column.name);
if (!challengeColumns.includes('action')) db.exec("ALTER TABLE kiosk_challenges ADD COLUMN action TEXT NOT NULL DEFAULT ''");

const attempts = new Map();
const presenceAttempts = new Map();
const now = () => Date.now();
function rateLimit(user, ip) {
  const key = `${user.id}:${String(ip || '')}`; const t = now(); const row = attempts.get(key) || { start: t, count: 0 };
  if (t - row.start > 60_000) { row.start = t; row.count = 0; }
  row.count += 1; attempts.set(key, row);
  if (row.count > 90) throw Object.assign(new Error('Bạn thao tác kiosk quá nhiều lần, hãy thử lại sau một phút'), { statusCode: 429 });
}
// Tab "Quét khuôn mặt" hỏi liên tục xem có người trong khung không nên có hạn mức riêng, rộng hơn.
function presenceRateLimit(user, ip) {
  const key = `${user.id}:${String(ip || '')}`; const t = now(); const row = presenceAttempts.get(key) || { start: t, count: 0 };
  if (t - row.start > 60_000) { row.start = t; row.count = 0; }
  row.count += 1;
  if (presenceAttempts.size > 500) {
    for (const [staleKey, stale] of presenceAttempts) {
      if (t - stale.start > 60_000) presenceAttempts.delete(staleKey);
    }
  }
  presenceAttempts.set(key, row);
  if (row.count > 240) throw Object.assign(new Error('Hệ thống đang kiểm tra khuôn mặt quá nhanh, vui lòng thử lại sau ít giây'), { statusCode: 429 });
}
async function registrationNetworkAllowed(req, employee) {
  const settings = await configSettings();
  const mode = settings.office_ip_mode || 'off';
  const networks = (await officeNetworks()).filter((n) => Number(n.enabled) === 1);
  const forwarded = typeof req.headers['x-forwarded-for'] === 'string'
    ? req.headers['x-forwarded-for'].split(',')[0].trim() : '';
  const ip = normalizeIp(forwarded || req.ip);
  const status = ipStatus(ip, networks, mode, Number(employee?.remote_work) === 1);
  if (status === 'outside') return false;
  const configured = String(process.env.FACE_REGISTRATION_IPS || '').split(',').map((value) => value.trim()).filter(Boolean);
  if (configured.length) {
    const raw = String(req.ip || '').replace(/^::ffff:/, '');
    return configured.includes(raw) || configured.includes(req.ip);
  }
  return true;
}
function faceFrames(input, min = 3) {
  if (!Array.isArray(input) || input.length < min || input.length > 3
    || input.some((frame) => typeof frame !== 'string'
      || frame.length > MAX_FRAME_DATA_URL_LENGTH
      || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(frame))) {
    throw Object.assign(new Error(min === 3 ? 'Cần gửi đúng 3 ảnh JPEG hợp lệ' : 'Cần gửi 1 đến 3 ảnh JPEG hợp lệ'), { statusCode: 400, code: 'INVALID_FACE_FRAMES' });
  }
  return input;
}
function rejectUnknownFields(body, allowed) {
  const unknown = Object.keys(body || {}).filter((key) => !allowed.includes(key));
  if (unknown.length) {
    throw Object.assign(new Error('Yêu cầu chứa trường không được hỗ trợ'), { statusCode: 400, code: 'INVALID_REQUEST' });
  }
}
function singleFrame(input) {
  if (typeof input !== 'string' || input.length > MAX_FRAME_DATA_URL_LENGTH
    || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(input)) {
    throw Object.assign(new Error('Cần gửi đúng 1 ảnh JPEG hợp lệ'), { statusCode: 400, code: 'INVALID_FACE_FRAMES' });
  }
  return input;
}
async function ownEmployee(req) { return employeeByEmail(req.user.email); }
function publicProfile(profile) {
  const { user_id, ...safeProfile } = profile;
  return safeProfile;
}
async function profileForEmployee(employeeId) {
  try {
    return await callFaceService(`/internal/v1/profiles/${encodeURIComponent(employeeId)}`);
  } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

router.get('/face', wrap(async (req, res) => {
  const employee = await ownEmployee(req);
  if (!employee) return res.status(404).json({ error: 'Tài khoản chưa có hồ sơ nhân viên' });
  const profile = await profileForEmployee(employee.id);
  if (!profile) return res.json({ employee_id: employee.id, enrolled: false, status: 'not_registered' });
  res.json({ ...publicProfile(profile), employee_id: employee.id, enrolled: true, requires_reenrollment: false });
}));

router.get('/faces', need('admin', 'hr'), wrap(async (_req, res) => {
  const profiles = await callFaceService('/internal/v1/profiles');
  const employees = await Promise.all(profiles.map((profile) => employeeById(profile.employee_id).catch(() => null)));
  res.json(profiles.flatMap((profile, index) => {
    const employee = employees[index];
    if (!employee) return [];
    return [{
      ...publicProfile(profile),
      possible_duplicate_with: [],
      employee: { id: employee.id, code: employee.code, name: employee.name, department: employee.department || '' },
    }];
  }));
}));

router.get('/faces/:employeeId/image', need('admin', 'hr'), wrap(async (req, res) => {
  const employeeId = Number(req.params.employeeId);
  if (!Number.isSafeInteger(employeeId) || employeeId < 1) return res.status(400).json({ error: 'Mã nhân viên không hợp lệ' });
  const image = await callFaceService(`/internal/v1/enrollments/${employeeId}/image`);
  audit(req.user, `Xem ảnh khuôn mặt chờ duyệt của nhân viên #${employeeId}`);
  res.json(image);
}));

// Tab "Quét khuôn mặt" (đã đăng nhập) hỏi nhanh xem có khuôn mặt trong khung không
// để tự quét khi có người và tự nghỉ khi không có ai.
router.post('/presence', wrap(async (req, res) => {
  presenceRateLimit(req.user, req.ip);
  rejectUnknownFields(req.body, ['frame']);
  const frame = singleFrame(req.body?.frame);
  const result = await callFaceService('/internal/v1/presence', { method: 'POST', body: { frame } });
  res.json({
    face: result?.face === true,
    count: Number(result?.count || 0),
    ready: result?.ready === true,
    hint_code: result?.hint_code || (result?.face ? 'OK' : 'NO_FACE'),
    hint: result?.hint || '',
    cx: result?.cx, cy: result?.cy, size_ratio: result?.size_ratio,
  });
}));

router.post('/challenge', wrap(async (req, res) => {
  rateLimit(req.user, req.ip);
  rejectUnknownFields(req.body, ['action']);
  const action = String(req.body?.action || '');
  if (!['check-in', 'check-out', 'scan'].includes(action)) return res.status(400).json({ error: 'Hành động kiosk không hợp lệ' });
  const employee = await ownEmployee(req);
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy nhân viên' });
  const id = crypto.randomBytes(18).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now() + 120_000;
  db.prepare('INSERT INTO kiosk_challenges(id,user_id,employee_id,nonce_hash,expires_at,action) VALUES (?,?,?,?,?,?)')
    .run(id, req.user.id, employee.id, crypto.createHash('sha256').update(nonce).digest('hex'), expiresAt, action);
  res.json({ challenge_id: id, nonce, expires_at: new Date(expiresAt).toISOString() });
}));

router.post('/enroll', wrap(async (req, res) => {
  rateLimit(req.user, req.ip);
  rejectUnknownFields(req.body, ['consent', 'frames']);
  const employee = await ownEmployee(req);
  if (!employee) return res.status(404).json({ error: 'Tài khoản chưa có hồ sơ nhân viên' });
  let consentGiven = req.body?.consent === true;
  if (!consentGiven) {
    const existing = await profileForEmployee(employee.id);
    consentGiven = Boolean(existing && existing.consented_at);
  }
  if (!consentGiven) return res.status(400).json({ error: 'Cần xác nhận đồng ý xử lý dữ liệu khuôn mặt' });
  if (employee.status === 'Nghỉ việc') return res.status(403).json({ error: 'Nhân viên nghỉ việc không được đăng ký khuôn mặt' });
  const officeNetwork = await registrationNetworkAllowed(req, employee);
  if (!officeNetwork) return res.status(403).json({ error: 'Chỉ được đăng ký khuôn mặt từ mạng văn phòng' });
  const result = await enrollFaceWithCleanup({
    employee_id: employee.id,
    user_id: req.user.id,
    frames: faceFrames(req.body?.frames, 1),
    consent: consentGiven,
    enrolled_by: req.user.email,
    auto_approve: officeNetwork,
    self_reenroll: officeNetwork,
  });
  audit(req.user, `${result.reenroll ? 'Cập nhật lại' : 'Gửi đăng ký'} khuôn mặt ${employee.code || employee.id}; kết quả ${result.status}`);
  res.status(201).json({
    ok: true,
    employee_id: employee.id,
    status: result.status,
    reenroll: Boolean(result.reenroll),
    self_matched: result.self_matched !== false,
  });
}));

router.post('/faces/:employeeId/re-enroll-request', wrap(async (req, res) => {
  rejectUnknownFields(req.body, ['reason']);
  const employee = await ownEmployee(req);
  if (!employee || Number(req.params.employeeId) !== Number(employee.id)) {
    return res.status(403).json({ error: 'Không được yêu cầu đăng ký lại cho tài khoản khác' });
  }
  if (!await registrationNetworkAllowed(req, employee)) return res.status(403).json({ error: 'Chỉ được đăng ký khuôn mặt từ mạng văn phòng' });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'Lý do đăng ký lại là bắt buộc' });
  const result = await callFaceService(`/internal/v1/profiles/${employee.id}/re-enroll-request`, {
    method: 'POST',
    body: { user_id: req.user.id, reason },
  });
  const reviewers = await usersByRoles(['admin', 'hr']);
  reviewers.forEach((user) => notifyUser(
    user.id,
    'Yêu cầu đăng ký lại khuôn mặt',
    `${req.user.email} yêu cầu đăng ký lại khuôn mặt. Lý do: ${reason}`,
    '/kiosk',
  ));
  audit(req.user, `Yêu cầu đăng ký lại khuôn mặt ${employee.code || employee.id}`);
  res.status(201).json(result);
}));

// HR/Admin xóa hẳn mẫu khuôn mặt của một nhân viên (giải phóng mẫu mặt trùng hoặc thu hồi quyền quét bằng mặt).
router.delete('/faces/:employeeId', need('admin', 'hr'), wrap(async (req, res) => {
  const employeeId = Number(req.params.employeeId);
  if (!Number.isSafeInteger(employeeId) || employeeId < 1) return res.status(400).json({ error: 'Mã nhân viên không hợp lệ' });
  const targetEmployee = await employeeById(employeeId).catch(() => null);
  await removeFaceProfileQuietly(employeeId);
  audit(req.user, `Xóa mẫu khuôn mặt của ${targetEmployee ? targetEmployee.code : '#' + employeeId}`);
  res.json({ ok: true });
}));

router.put('/faces/:employeeId', need('admin', 'hr'), wrap(async (req, res) => {
  const employeeId = Number(req.params.employeeId);
  if (!Number.isSafeInteger(employeeId) || employeeId < 1) return res.status(400).json({ error: 'Mã nhân viên không hợp lệ' });
  const targetEmployee = await employeeById(employeeId);
  if (targetEmployee?.email === req.user.email) {
    const admins = await usersByRoles(['admin']);
    const allowed = req.user.role === 'admin' && admins.length === 1;
    if (!allowed) return res.status(403).json({ error: 'Người duyệt không được duyệt khuôn mặt của chính mình' });
    audit(req.user, `WARNING: Admin duyệt khuôn mặt của chính mình #${employeeId}`);
  }
  const status = String(req.body?.status || '');
  if (status === 'reopen') {
    const result = await callFaceService(`/internal/v1/profiles/${employeeId}/reopen`, { method: 'PUT' });
    const account = targetEmployee ? await userByEmail(targetEmployee.email) : null;
    if (account) notifyUser(account.id, 'Đã mở đăng ký lại khuôn mặt', 'Bạn có thể chụp và gửi mẫu khuôn mặt mới để HR/Admin duyệt.', '/kiosk');
    audit(req.user, `Mở quyền đăng ký lại khuôn mặt #${employeeId}`);
    return res.json(result);
  }
  if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'Trạng thái duyệt không hợp lệ' });
  const reason = String(req.body?.reason || '').trim();
  if (status === 'rejected' && !reason) return res.status(400).json({ error: 'Từ chối phải có lý do' });
  const result = await callFaceService(`/internal/v1/enrollments/${employeeId}/decision`, {
    method: 'PUT',
    body: {
      status,
      decided_by: req.user.email,
      decided_role: req.user.role,
      reason,
    },
  });
  if (status === 'approved') {
    const account = targetEmployee ? await userByEmail(targetEmployee.email) : null;
    if (account) notifyUser(account.id, 'Khuôn mặt mới đã được duyệt', 'Mẫu khuôn mặt mới đã được cập nhật và có thể dùng để chấm công.', '/kiosk');
    audit(req.user, `Duyệt khuôn mặt #${employeeId}; ảnh đại diện đã xóa`);
    return res.json({ ok: true, status: APPROVED });
  }
  const account = targetEmployee ? await userByEmail(targetEmployee.email) : null;
  if (account) notifyUser(account.id, 'Đăng ký khuôn mặt bị từ chối', reason, '/kiosk');
  audit(req.user, `Từ chối khuôn mặt #${employeeId}; ảnh đại diện đã xóa`);
  res.json({ ...result, status: REJECTED, reason });
}));

router.post('/verify', wrap(async (req, res) => {
  rateLimit(req.user, req.ip);
  rejectUnknownFields(req.body, ['challenge_id', 'nonce', 'action', 'frames']);
  const challenge = db.prepare('SELECT * FROM kiosk_challenges WHERE id=? AND user_id=?')
    .get(String(req.body?.challenge_id || ''), req.user.id);
  if (!challenge || challenge.used_at || Number(challenge.expires_at) < now()) {
    return res.status(400).json({ error: 'Challenge không hợp lệ hoặc đã hết hạn' });
  }
  if (crypto.createHash('sha256').update(String(req.body?.nonce || '')).digest('hex') !== challenge.nonce_hash) {
    return res.status(400).json({ error: 'Nonce không hợp lệ' });
  }
  const consumed = db.prepare('UPDATE kiosk_challenges SET used_at=? WHERE id=? AND used_at IS NULL')
    .run(now(), challenge.id);
  if (!consumed.changes) return res.status(400).json({ error: 'Challenge không hợp lệ hoặc đã được sử dụng' });
  const action = String(req.body?.action || '');
  if (!['check-in', 'check-out', 'scan'].includes(action) || action !== challenge.action) {
    return res.status(400).json({ error: 'Hành động không khớp challenge kiosk' });
  }
  const employee = await ownEmployee(req);
  if (!employee || Number(employee.id) !== Number(challenge.employee_id)) {
    return res.status(403).json({ error: 'Challenge không thuộc tài khoản đang đăng nhập' });
  }

  const result = await callFaceService('/internal/v1/verify', {
    method: 'POST',
    body: {
      employee_id: employee.id,
      user_id: req.user.id,
      frames: faceFrames(req.body?.frames),
    },
  });
  const matched = result.verified === true;
  audit(req.user, `Xác minh kiosk ${employee.id}: ${matched ? 'đạt' : 'không đạt'}`);
  const proof = matched
    ? kioskProof.issue({ userId: req.user.id, employeeId: employee.id, action })
    : null;
  res.json({
    ok: matched,
    matched,
    code: matched ? 'FACE_VERIFIED' : 'FACE_CHECK_FAILED',
    ...(proof ? { kiosk_proof: proof } : {}),
  });
}));

// Quét khuôn mặt 1:1 khi đã đăng nhập HRM: xác minh chính tài khoản rồi ghi 1 lượt quét theo hướng C
// (cho phép quét nhiều lần trong ngày, lấy giờ vào đầu tiên / giờ ra cuối cùng + tính tăng ca theo ca).
router.post('/scan-punch', wrap(async (req, res) => {
  rateLimit(req.user, req.ip);
  rejectUnknownFields(req.body, ['kiosk_proof']);
  const employee = await ownEmployee(req);
  if (!employee) return res.status(404).json({ error: 'Tài khoản chưa có hồ sơ nhân viên' });
  if (employee.status === 'Nghỉ việc') return res.status(403).json({ error: 'Hồ sơ đã ở trạng thái nghỉ việc' });
  if (!kioskProof.consume(req.body?.kiosk_proof, { userId: req.user.id, employeeId: employee.id, action: 'scan' })) {
    return res.status(403).json({ error: 'Bằng chứng xác minh khuôn mặt không hợp lệ hoặc đã hết hạn' });
  }
  const result = await recordScanPunch({ req, user: req.user, employee });
  res.json(result);
}));

module.exports = router;
