class FaceServiceUnavailableError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'FaceServiceUnavailableError';
    this.statusCode = 503;
    this.code = 'FACE_SERVICE_UNAVAILABLE';
  }
}

async function callFaceService(path, options = {}) {
  const baseUrl = process.env.FACE_SERVICE_URL || 'http://127.0.0.1:3006';
  const timeoutMs = Number(process.env.FACE_SERVICE_TIMEOUT_MS || 15000);
  const token = process.env.INTERNAL_SERVICE_TOKEN
    || (process.env.NODE_ENV === 'production' ? '' : 'dev-only-internal-service-token');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('FACE_SERVICE_TIMEOUT_MS must be a positive integer');
  }
  if (Buffer.byteLength(token) < 32) {
    throw new FaceServiceUnavailableError('INTERNAL_SERVICE_TOKEN chưa được cấu hình hợp lệ');
  }

  let url;
  try {
    url = new URL(path, baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Invalid Face Service URL');
    }
  } catch (error) {
    throw new FaceServiceUnavailableError('FACE_SERVICE_URL chưa được cấu hình hợp lệ', error);
  }

  let response;
  try {
    response = await fetch(url, {
      method: options.method || 'GET',
      headers: {
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        'X-Internal-Service-Token': token,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new FaceServiceUnavailableError('Face Service hiện không khả dụng', error);
  }

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new FaceServiceUnavailableError('Face Service trả về phản hồi không hợp lệ', error);
  }
  if (response.ok) return payload;
  const detail = payload && typeof payload.detail === 'object' ? payload.detail : payload;
  const code = detail && typeof detail.code === 'string' ? detail.code : '';
  const message = detail && typeof (detail.message || detail.error) === 'string'
    ? (detail.message || detail.error)
    : code === 'FACE_TEMPORARILY_BLOCKED'
      ? 'Quét khuôn mặt tạm dừng giây lát do thử quá nhiều lần. Vui lòng đợi một chút rồi quét lại.'
      : code === 'FACE_SERVICE_UNAVAILABLE'
        ? 'Dịch vụ nhận diện khuôn mặt hiện không khả dụng'
        : code === 'FACE_ALREADY_ENROLLED'
          ? 'Khuôn mặt này đã được đăng ký cho nhân viên khác. Vui lòng liên hệ HR nếu cần hỗ trợ.'
          : code === 'CONSENT_REQUIRED'
            ? 'Bạn cần đồng ý xử lý dữ liệu khuôn mặt trước khi đăng ký.'
            : code === 'PROFILE_CONFLICT'
              ? 'Tài khoản này không khớp với hồ sơ khuôn mặt đã đăng ký.'
              : code === 'ENROLLMENT_CONFLICT'
                ? 'Hồ sơ khuôn mặt đang chờ duyệt hoặc chưa được HR mở quyền đăng ký lại.'
                : 'Face Service từ chối yêu cầu';
  const error = new Error(message);
  error.statusCode = response.status >= 500 ? 503 : response.status;
  error.code = detail && typeof detail.code === 'string'
    ? detail.code
    : (response.status >= 500 ? 'FACE_SERVICE_UNAVAILABLE' : undefined);
  if (detail && detail.conflict_employee_id != null && Number(detail.conflict_employee_id) > 0) {
    error.conflict_employee_id = Number(detail.conflict_employee_id);
  }
  if (response.status >= 500) error.message = 'Face Service hiện không khả dụng';
  throw error;
}

async function removeFaceProfileQuietly(employeeId) {
  try {
    await callFaceService(`/internal/v1/profiles/${encodeURIComponent(employeeId)}`, { method: 'DELETE' });
    return true;
  } catch (error) {
    if (error.statusCode !== 404) console.error(`Không xóa được mẫu khuôn mặt #${employeeId}:`, error.message);
    return false;
  }
}

/**
 * Đăng ký mẫu khuôn mặt kèm tự dọn mẫu trùng "mồ côi" (hồ sơ NV đã bị xóa) hoặc của NV đã nghỉ việc.
 * Nếu khuôn mặt thuộc một nhân viên đang làm việc thật -> báo lỗi chung, KHÔNG lộ mã/tên/email của ngườ đó.
 */
async function enrollFaceWithCleanup(body) {
  const { employeeById } = require('./employee-client');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await callFaceService('/internal/v1/enroll', { method: 'POST', body });
    } catch (error) {
      if (error.code !== 'FACE_ALREADY_ENROLLED') throw error;
      const conflictId = Number(error.conflict_employee_id || 0);
      if (!conflictId) throw error;
      let conflictEmp = null;
      try { conflictEmp = await employeeById(conflictId); } catch { conflictEmp = null; }
      if (!conflictEmp || conflictEmp.status === 'Nghỉ việc') {
        await removeFaceProfileQuietly(conflictId);
        console.log(`Đã dọn mẫu khuôn mặt trùng từ hồ sơ ${conflictEmp ? conflictEmp.code + ' (nghỉ việc)' : '#' + conflictId + ' (đã xóa)'}`);
        continue;
      }
      const friendly = new Error(
        'Khuôn mặt này đang trùng mẫu đã đăng ký của một nhân viên khác. '
        + 'Để bảo vệ thông tin cá nhân, hệ thống không hiển thị thông tin của tài khoản đó. '
        + 'Nếu bạn đã từng đăng ký mẫu ở tài khoản khác, vui lòng liên hệ HR để kiểm tra và gỡ mẫu cũ trước khi đăng ký lại.'
      );
      friendly.statusCode = 409;
      friendly.code = 'FACE_ALREADY_ENROLLED';
      throw friendly;
    }
  }
  throw Object.assign(new Error('Không thể đăng ký khuôn mặt do còn mẫu trùng'), { statusCode: 409, code: 'FACE_ALREADY_ENROLLED' });
}

module.exports = { callFaceService, FaceServiceUnavailableError, removeFaceProfileQuietly, enrollFaceWithCleanup };
