const router = require('express').Router();
const crypto = require('crypto');
const { db, audit } = require('../db');
const { wrap } = require('../middleware');
const { employeeById, employeeByEmail } = require('../employee-client');
const { userByEmail, callIdentityService } = require('../identity-client');
const { callFaceService } = require('../face-service-client');
const { configSettings, officeNetworks } = require('../config-client');
const { normalizeIp, ipStatus } = require('../office-network');
const { recordScanPunch } = require('./attendance');

const MAX_FRAME_DATA_URL_LENGTH = 410000;
const CHALLENGE_TTL_MS = 120_000;

db.exec(`CREATE TABLE IF NOT EXISTS kiosk_scan_challenges (
  id TEXT PRIMARY KEY, nonce_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER
);`);

const attempts = new Map();
const now = () => Date.now();

function gatewayOnly(req, res, next) {
  const expected = process.env.INTERNAL_SERVICE_TOKEN
    || (process.env.NODE_ENV === 'production' ? '' : 'dev-only-internal-service-token');
  const provided = req.headers['x-internal-service-token'];
  if (!expected || typeof provided !== 'string'
    || Buffer.byteLength(expected) !== Buffer.byteLength(provided)
    || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))) {
    return res.status(401).json({ error: 'Yêu cầu kiosk không hợp lệ' });
  }
  next();
}

function rateLimit(ip) {
  const key = String(ip || '');
  const t = now();
  const row = attempts.get(key) || { start: t, count: 0 };
  if (t - row.start > 60_000) { row.start = t; row.count = 0; }
  row.count += 1;
  attempts.set(key, row);
  if (attempts.size > 500) {
    for (const [staleKey, stale] of attempts) {
      if (t - stale.start > 60_000) attempts.delete(staleKey);
    }
  }
  // 90 lan/phut cho phep kiosk tu quet lai lien tuc (~20 chu ky x 2 request challenge+scan) khi bao do.
  if (row.count > 90) {
    const error = new Error('Quét khuôn mặt quá nhiều lần, vui lòng thử lại sau một phút');
    error.statusCode = 429;
    throw error;
  }
}

// Kiosk tự hỏi "có người trong khung không" vài lần mỗi giây nên dùng hạn mức riêng, rộng hơn.
const presenceAttempts = new Map();
function presenceRateLimit(ip) {
  const key = String(ip || '');
  const t = now();
  const row = presenceAttempts.get(key) || { start: t, count: 0 };
  if (t - row.start > 60_000) { row.start = t; row.count = 0; }
  row.count += 1;
  if (presenceAttempts.size > 500) {
    for (const [staleKey, stale] of presenceAttempts) {
      if (t - stale.start > 60_000) presenceAttempts.delete(staleKey);
    }
  }
  presenceAttempts.set(key, row);
  if (row.count > 240) {
    const error = new Error('Kiosk kiểm tra khuôn mặt quá nhanh, vui lòng thử lại sau ít giây');
    error.statusCode = 429;
    throw error;
  }
}

async function officeNetworkAllowed(req, employee) {
  const settings = await configSettings();
  const mode = settings.office_ip_mode || 'off';
  const networks = (await officeNetworks()).filter((n) => Number(n.enabled) === 1);
  const forwarded = typeof req.headers['x-forwarded-for'] === 'string'
    ? req.headers['x-forwarded-for'].split(',')[0].trim() : '';
  const ip = normalizeIp(forwarded || req.ip);
  const status = ipStatus(ip, networks, mode, Number(employee?.remote_work) === 1);
  if (status === 'outside') return false;
  const configured = String(process.env.FACE_REGISTRATION_IPS || '').split(',').map((v) => v.trim()).filter(Boolean);
  if (configured.length) {
    const raw = String(req.ip || '').replace(/^::ffff:/, '');
    return configured.includes(raw) || configured.includes(req.ip);
  }
  return true;
}

function faceFrames(input) {
  if (!Array.isArray(input) || input.length !== 3
    || input.some((frame) => typeof frame !== 'string'
      || frame.length > MAX_FRAME_DATA_URL_LENGTH
      || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(frame))) {
    const error = new Error('Cần gửi đúng 3 ảnh JPEG hợp lệ');
    error.statusCode = 400;
    throw error;
  }
  return input;
}

function clientKey(req) {
  const ip = String(req.ip || '').replace(/^::ffff:/, '');
  const secret = process.env.INTERNAL_SERVICE_TOKEN || 'dev-only-internal-service-token';
  return crypto.createHash('sha256').update(`${ip}:${secret}`).digest('hex').slice(0, 32);
}

function singleFrame(input) {
  if (typeof input !== 'string' || input.length > MAX_FRAME_DATA_URL_LENGTH
    || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(input)) {
    const error = new Error('Cần gửi đúng 1 ảnh JPEG hợp lệ');
    error.statusCode = 400;
    throw error;
  }
  return input;
}

function rejectUnknownFields(body, allowed) {
  const unknown = Object.keys(body || {}).filter((key) => !allowed.includes(key));
  if (unknown.length) {
    const error = new Error('Yêu cầu chứa trường không được hỗ trợ');
    error.statusCode = 400;
    error.code = 'INVALID_REQUEST';
    throw error;
  }
}

function consumeChallenge(body) {
  const challenge = db.prepare('SELECT * FROM kiosk_scan_challenges WHERE id=?')
    .get(String(body?.challenge_id || ''));
  if (!challenge || challenge.used_at || Number(challenge.expires_at) < now()) {
    const error = new Error('Phiên quét không hợp lệ hoặc đã hết hạn');
    error.statusCode = 400;
    throw error;
  }
  if (crypto.createHash('sha256').update(String(body?.nonce || '')).digest('hex') !== challenge.nonce_hash) {
    const error = new Error('Nonce không hợp lệ');
    error.statusCode = 400;
    throw error;
  }
  const consumed = db.prepare('UPDATE kiosk_scan_challenges SET used_at=? WHERE id=? AND used_at IS NULL')
    .run(now(), challenge.id);
  if (!consumed.changes) {
    const error = new Error('Phiên quét đã được sử dụng');
    error.statusCode = 400;
    throw error;
  }
}

router.use(gatewayOnly);

// Kiosk hỏi nhanh xem có khuôn mặt trong khung không (chỉ phát hiện, không nhận diện, không tính thử sai).
router.post('/presence', wrap(async (req, res) => {
  presenceRateLimit(req.ip);
  rejectUnknownFields(req.body, ['frame']);
  const frame = singleFrame(req.body?.frame);
  const result = await callFaceService('/internal/v1/presence', { method: 'POST', body: { frame } });
  res.json({
    face: result?.face === true,
    ready: result?.ready === true,
    hint_code: result?.hint_code || (result?.face ? 'OK' : 'NO_FACE'),
    hint: result?.hint || '',
  });
}));

router.post('/challenge', wrap(async (req, res) => {
  rateLimit(req.ip);
  if (!await officeNetworkAllowed(req)) {
    return res.status(403).json({ error: 'Chỉ được quét khuôn mặt từ mạng văn phòng' });
  }
  const id = crypto.randomBytes(18).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now() + CHALLENGE_TTL_MS;
  db.prepare('INSERT INTO kiosk_scan_challenges(id,nonce_hash,expires_at) VALUES (?,?,?)')
    .run(id, crypto.createHash('sha256').update(nonce).digest('hex'), expiresAt);
  res.json({ challenge_id: id, nonce, expires_at: new Date(expiresAt).toISOString() });
}));

router.post('/enroll', wrap(async (req, res) => {
  rateLimit(req.ip);
  consumeChallenge(req.body);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) return res.status(400).json({ error: 'Vui lòng nhập email và mật khẩu' });
  const frame = singleFrame(req.body?.frame);

  let authResult;
  try {
    authResult = await callIdentityService('/internal/v1/auth/login', {
      method: 'POST',
      body: { email, password, ip: req.ip },
    });
  } catch (error) {
    if (error.statusCode === 401) return res.status(401).json({ error: 'Sai email hoặc mật khẩu' });
    if (error.statusCode === 429) return res.status(429).json({ error: 'Nhập sai mật khẩu quá nhiều lần, thử lại sau 15 phút' });
    throw error;
  }
  if (authResult.requires_2fa || authResult.setup_required) {
    return res.status(403).json({ error: 'Tài khoản đang bật 2FA. Vui lòng đăng ký khuôn mặt trên trang HRM sau khi đăng nhập.' });
  }
  const account = authResult.user;
  if (!account || !Number.isSafeInteger(Number(account.id))) {
    return res.status(401).json({ error: 'Xác thực tài khoản không thành công' });
  }
  const employee = await employeeByEmail(account.email);
  if (!employee) return res.status(404).json({ error: 'Tài khoản chưa có hồ sơ nhân viên' });
  if (employee.status === 'Nghỉ việc') return res.status(403).json({ error: 'Nhân viên nghỉ việc không được đăng ký khuôn mặt' });
  const allowed = await officeNetworkAllowed(req, employee);
  if (!allowed) return res.status(403).json({ error: 'Chỉ được đăng ký khuôn mặt từ mạng văn phòng' });

  // Consent only needs to be ticked once: reuse the stored consent for re-enrollment.
  let consentGiven = req.body?.consent === true;
  if (!consentGiven) {
    try {
      const existing = await callFaceService(`/internal/v1/profiles/${encodeURIComponent(employee.id)}`);
      consentGiven = Boolean(existing && existing.consented_at);
    } catch (error) {
      if (error.statusCode !== 404) throw error;
    }
  }
  if (!consentGiven) {
    return res.status(400).json({ error: 'Bạn cần đồng ý xử lý dữ liệu khuôn mặt trước khi đăng ký' });
  }

  const result = await callFaceService('/internal/v1/enroll', {
    method: 'POST',
    body: {
      employee_id: employee.id,
      user_id: Number(account.id),
      frames: [frame],
      consent: consentGiven,
      enrolled_by: 'kiosk-scan',
      auto_approve: allowed,
    },
  });
  audit(account, `Kiosk quét 1:N đăng ký khuôn mặt ${employee.code || employee.id}; kết quả ${result.status}`);
  res.status(201).json({
    ok: true,
    status: result.status,
    employee: { id: employee.id, code: employee.code, name: employee.name },
  });
}));

router.post('/scan', wrap(async (req, res) => {
  rateLimit(req.ip);
  const challenge = db.prepare('SELECT * FROM kiosk_scan_challenges WHERE id=?')
    .get(String(req.body?.challenge_id || ''));
  if (!challenge || challenge.used_at || Number(challenge.expires_at) < now()) {
    return res.status(400).json({ error: 'Phiên quét không hợp lệ hoặc đã hết hạn' });
  }
  if (crypto.createHash('sha256').update(String(req.body?.nonce || '')).digest('hex') !== challenge.nonce_hash) {
    return res.status(400).json({ error: 'Nonce không hợp lệ' });
  }
  const consumed = db.prepare('UPDATE kiosk_scan_challenges SET used_at=? WHERE id=? AND used_at IS NULL')
    .run(now(), challenge.id);
  if (!consumed.changes) return res.status(400).json({ error: 'Phiên quét đã được sử dụng' });

  const frames = faceFrames(req.body?.frames);
  const result = await callFaceService('/internal/v1/identify', {
    method: 'POST',
    body: { frames, client_key: clientKey(req) },
  });
  if (result.identified !== true || !Number.isSafeInteger(Number(result.employee_id))) {
    audit(null, 'Kiosk quét 1:N: không nhận diện được');
    return res.status(200).json({ ok: false, code: result.code || 'FACE_NOT_IDENTIFIED' });
  }

  const employee = await employeeById(Number(result.employee_id));
  if (!employee) return res.status(404).json({ error: 'Không tìm thấy hồ sơ nhân viên' });
  if (!await officeNetworkAllowed(req, employee)) {
    return res.status(403).json({ error: 'Chỉ được chấm công từ mạng văn phòng' });
  }
  const account = await userByEmail(employee.email);
  if (!account) return res.status(404).json({ error: 'Nhân viên chưa có tài khoản' });

  const punch = await recordScanPunch({ req, user: account, employee });
  const info = { id: employee.id, code: employee.code, name: employee.name, department: employee.department || '' };
  if (!punch.ok) {
    return res.json({
      ok: false,
      code: punch.code || 'SCAN_OUTSIDE_SHIFT',
      message: punch.message || 'Giờ quét ngoài khung ca',
      employee: info,
      time: punch.time,
    });
  }
  res.json({
    ok: true,
    code: 'FACE_IDENTIFIED',
    employee: info,
    time: punch.time,
    outside_shift: punch.outside_shift === true,
    warning: punch.warning || '',
    check_in: punch.check_in,
    check_out: punch.check_out,
    scans: punch.scans,
    ot_hours: punch.ot_hours,
    shift_name: punch.shift_name,
    ip_status: punch.ip_status,
  });
}));

module.exports = router;
