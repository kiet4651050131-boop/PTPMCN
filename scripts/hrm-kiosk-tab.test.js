// Kiểm tra tab "Quét khuôn mặt" trong HRM (đã đăng nhập):
// tự kiểm tra tài khoản đã có mẫu khuôn mặt chưa -> chưa có thì hiện đăng ký, có rồi thì chỉ hiện quét;
// không còn ô email/mật khẩu; quét tự động và tự quét lại khi người rời khung rồi quay lại.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const publicDir = path.join(__dirname, '..', 'public');
const faceScanSource = fs.readFileSync(path.join(publicDir, 'face-scan.js'), 'utf8');
const modulesSource = fs.readFileSync(path.join(publicDir, 'modules.js'), 'utf8');

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }

function makeEl(id) {
  return {
    id, className: '', innerHTML: '', textContent: '', value: '', checked: false, disabled: false,
    style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, focus() {},
  };
}
const elements = {};
for (const id of ['v', 'kVideo', 'kFrame', 'kHint', 'kHintText', 'kStatus', 'kResult', 'kScanBtn', 'kEnrollBtn',
  'kToggleBtn', 'kConsentRow', 'kConsentSaved', 'kConsent', 'kToday', 'kEkyc', 'kEkycRing', 'kEkycTip']) {
  elements[id] = makeEl(id);
}
const video = elements.kVideo;
video.videoWidth = 640; video.videoHeight = 480;
video.play = async () => {};

let faceState = { status: 'approved', employee_id: 9, consented_at: '2026-12-01T08:00:00Z' };
let attendanceState = { employee: true, check_in: null, check_out: null };
let faceInFrame = false;
let guideReady = true;
let guideHint = '';
let verifyMatched = true;
let punchResponse = null;
let enrollResponse = null;
const requests = [];
let challengeCount = 0;
let presenceCount = 0;

const context = {
  console,
  document: {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: () => [],
    createElement: (tag) => {
      if (tag !== 'canvas') return makeEl(tag);
      return {
        width: 0, height: 0,
        getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) }),
        toDataURL: () => 'data:image/jpeg;base64,AAAA',
      };
    },
  },
  navigator: {
    mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
    },
  },
  localStorage: { getItem: () => null, setItem() {} },
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: (fn) => { Promise.resolve().then(fn); return 1; },
  clearTimeout: () => {},
  esc: (value) => String(value == null ? '' : value),
  getPresenceCount: () => presenceCount,
  $: (id) => elements[id] || null,
  mng: () => false,
  me: { name: 'Nguyễn Văn A', role: 'employee' },
  ROLES: {},
  TOKEN: 'test-token',
  setTok() {}, authUI() {}, toast() {}, fail() {}, modal() {}, closeM() {}, render() {},
  avatar: () => '', ico: () => '', dmy: (value) => value, stTag: () => '',
  fmt: (value) => String(value),
  api: async (url) => {
    if (url === '/kiosk/face') return faceState;
    if (url === '/attendance/today') return attendanceState;
    if (url === '/kiosk/faces') return [];
    throw new Error('Unexpected GET ' + url);
  },
  fetch: async (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    if (url === '/api/kiosk/presence') {
      presenceCount += 1;
      assert.equal(options.headers.Authorization, 'Bearer test-token', 'presence poll must carry the login token');
      return { ok: true, status: 200, json: async () => ({ face: faceInFrame, ready: guideReady, hint: guideHint }) };
    }
    requests.push({ url, body });
    if (url === '/api/kiosk/challenge') {
      challengeCount += 1;
      return { ok: true, status: 200, json: async () => ({ challenge_id: 'c' + challengeCount, nonce: 'n' + challengeCount }) };
    }
    if (url === '/api/kiosk/verify') {
      return {
        ok: true, status: 200,
        json: async () => (verifyMatched
          ? { ok: true, matched: true, code: 'FACE_VERIFIED', kiosk_proof: 'proof-' + challengeCount }
          : { ok: false, matched: false, code: 'FACE_CHECK_FAILED' }),
      };
    }
    if (url === '/api/kiosk/scan-punch') {
      return {
        ok: true, status: 200,
        json: async () => punchResponse || {
          ok: true, time: '00:08', check_in: '00:08', check_out: null, scans: 1, ot_hours: 0, shift_name: 'Hành chính',
        },
      };
    }
    if (url === '/api/kiosk/enroll') {
      // Giống server thật: sau khi đăng ký tự duyệt, hồ sơ khuôn mặt đã ở trạng thái approved.
      const payload = enrollResponse || { ok: true, employee_id: 9, status: 'approved' };
      faceState = payload.status === 'approved'
        ? { status: 'approved', employee_id: 9, consented_at: '2026-12-25T00:00:00Z' }
        : { status: 're_enroll_pending', employee_id: 9, has_pending_image: true, consented_at: '2026-12-25T00:00:00Z' };
      return { ok: true, status: 201, json: async () => payload };
    }
    throw new Error('Unexpected fetch ' + url);
  },
};
let fakeNow = 1_800_000_000_000;
class FakeDate extends Date {
  constructor(...args) { if (args.length === 0) super(fakeNow); else super(...args); }
  static now() { return fakeNow; }
}
context.Date = FakeDate;
context.window = context;
context.globalThis = context;

vm.createContext(context);
vm.runInContext(faceScanSource, context);
vm.runInContext(modulesSource, context);

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const tick = async () => { context.hrmKiosk.scanner.tick(); await flush(); };
const scans = () => requests.filter((r) => r.url === '/api/kiosk/scan-punch').length;

(async () => {
  // 1. Đã có mẫu khuôn mặt -> chỉ hiện quét, không có ô email/mật khẩu.
  faceState = { status: 'approved', employee_id: 9, consented_at: '2026-12-01T08:00:00Z' };
  await context.vKiosk();
  await flush();
  const approvedHtml = elements.v.innerHTML;
  ok(approvedHtml.includes('id="kVideo"') && approvedHtml.includes('id="kScanBtn"'), 'approved account shows the camera scan panel');
  ok(!/type="email"|type="password"|enrollEmail|enrollPassword/.test(approvedHtml),
    'approved account never shows email/password inputs');
  ok(elements.kEnrollBtn.style.display === 'none' && elements.kConsentRow.style.display === 'none'
    && elements.kScanBtn.style.display === '', 'approved account hides enrollment controls and shows only the scan button');
  ok(context.hrmKiosk && context.hrmKiosk.mode === 'scan' && context.hrmKiosk.scanner.isRunning(),
    'approved account starts automatic scanning right away');
  ok(approvedHtml.includes('id="kToggleBtn"') && approvedHtml.includes('Cập nhật khuôn mặt')
    && !approvedHtml.includes('Yêu cầu đăng ký lại') && !approvedHtml.includes('kioskRequestReEnroll('),
    'approved account can update face directly without sending an HR permission request');
  ok(approvedHtml.includes('<path id="kEkycRing"') && !approvedHtml.includes('transform="rotate(-90 200 146)"'),
    'progress ring uses an unrotated arc path aligned to the dashed oval');

  // Nhấn "Cập nhật khuôn mặt" từ chế độ quét -> vào chế độ đăng ký với khung eKYC mà không cần HR mở quyền.
  context.hrmKioskToggleMode();
  ok(context.hrmKiosk.mode === 'enroll' && elements.kEkyc.style.display === ''
    && elements.kToggleBtn.textContent === 'Quay lại quét khuôn mặt',
    'self-service update button switches straight into eKYC enrollment mode');
  context.hrmKioskToggleMode();
  ok(context.hrmKiosk.mode === 'scan' && elements.kEkyc.style.display === 'none',
    'toggle button switches back to scan mode');

  // 2. Không có người -> không gọi xác minh.
  faceInFrame = false;
  for (let i = 0; i < 4; i += 1) await tick();
  ok(requests.length === 0, 'no verification while nobody is in frame');

  // 3. Có mặt -> tự quét 1:1 rồi ghi lượt quét (không cần bấm "Quét ngay").
  faceInFrame = true;
  await tick();
  ok(requests.length === 0, 'single presence hit is not enough');
  await tick();
  ok(requests.some((r) => r.url === '/api/kiosk/challenge' && r.body.action === 'scan'), 'auto scan requests challenge for action scan');
  ok(requests.some((r) => r.url === '/api/kiosk/verify' && r.body.action === 'scan' && r.body.frames.length === 3),
    'auto scan verifies with 3 frames');
  ok(scans() === 1 && requests.some((r) => r.url === '/api/kiosk/scan-punch' && r.body.kiosk_proof === 'proof-1'),
    'auto scan records the punch with the single-use proof');
  ok(elements.kResult.innerHTML.includes('Nguyễn Văn A') && elements.kResult.innerHTML.includes('00:08'),
    'result shows the scan time and today attendance');
  ok(context.hrmKiosk.scanner.isArmed() === false, 'scanner waits for the face to leave after a result');

  // 4. Vẫn đứng trước camera -> không quét lặp liên tục.
  fakeNow += 20000;
  for (let i = 0; i < 4; i += 1) await tick();
  ok(scans() === 1, 'same person standing still is not scanned repeatedly');

  // 5. Rời khung rồi quay lại (quét ra lúc 00:09) -> tự quét tiếp, không cần bấm tay.
  faceInFrame = false;
  await tick(); await tick();
  ok(context.hrmKiosk.scanner.isArmed() === true, 'scanner re-arms after the face leaves');
  punchResponse = { ok: true, time: '00:09', check_in: '00:08', check_out: '00:09', scans: 2, ot_hours: 0, shift_name: 'Hành chính' };
  faceInFrame = true;
  await tick(); await tick();
  ok(scans() === 2, 'coming back to the camera triggers the next scan automatically');
  ok(elements.kResult.innerHTML.includes('Đã xác nhận 00:09') && !elements.kResult.innerHTML.includes('lần')
    && !elements.kResult.innerHTML.includes('Vào '),
  'second scan result shows confirmed time only without scan count or in/out');
  punchResponse = null;

  // 5b. Quét ngoài khung ca -> vẫn ghi nhận thành công, thẻ kết quả gọn không hiện dòng ngoài ca.
  faceInFrame = false;
  await tick(); await tick();
  punchResponse = {
    ok: true, outside_shift: true, warning: 'Đã ghi nhận lượt quét 00:19 ngoài khung ca (không tính tăng ca).',
    time: '00:19', check_in: '00:19', check_out: null, scans: 1, ot_hours: 0, shift_name: '',
  };
  faceInFrame = true;
  await tick(); await tick();
  ok(elements.kStatus.textContent.includes('Đã chấm công'), 'outside-shift scan is accepted, not shown as an error');
  ok(!elements.kStatus.textContent.includes('Ngoài khung ca'), 'outside-shift tag removed from status line');
  ok(elements.kResult.innerHTML.includes('Đã xác nhận 00:19') && !elements.kResult.innerHTML.includes('không tính công'),
    'outside-shift result shows confirmed time and omits no-credit note');
  punchResponse = null;

  // 6. Không khớp khuôn mặt -> báo lỗi rõ ràng và vẫn tự quét lại sau khi rời khung.
  // (sua: khong khop van tu quet lai ngay ca khi van dung trong khung camera)
  faceInFrame = false;
  await tick(); await tick();
  verifyMatched = false;
  faceInFrame = true;
  await tick(); await tick();
  ok(elements.kStatus.textContent.includes('Không khớp'), 'mismatch shows a clear message');
  ok(scans() === 3, 'failed verification does not record a punch');
  ok(context.hrmKiosk.scanner.isArmed() === true, 'mismatch re-arms scanner without waiting for face to leave');
  const verifiesAfterMismatch = requests.filter((r) => r.url === '/api/kiosk/verify').length;
  fakeNow += 2000;
  await tick(); await tick();
  const verifiesAfterRetry = requests.filter((r) => r.url === '/api/kiosk/verify').length;
  ok(verifiesAfterRetry === verifiesAfterMismatch + 1 && scans() === 3,
    'mismatch auto-verifies again while person stays in frame and still records no punch');
  verifyMatched = true;
  fakeNow += 2000;
  await tick(); await tick();
  ok(scans() === 4, 'standing in frame after mismatch auto-recovers and punches once matched');
  ok(context.hrmKiosk.scanner.isArmed() === false, 'after recovered punch scanner waits for face to leave');

  // 7. Chưa có mẫu -> hiện đăng ký (không có email/mật khẩu), đồng ý 1 lần rồi chụp 1 ảnh.
  faceInFrame = false;
  context.hrmKioskStop();
  faceState = { status: 'not_registered', employee_id: 9 };
  await context.vKiosk();
  await flush();
  const enrollHtml = elements.v.innerHTML;
  ok(enrollHtml.includes('id="kVideo"') && enrollHtml.includes('id="kEnrollBtn"') && enrollHtml.includes('id="kConsent"'),
    'account without a template shows the one-photo enrollment panel');
  ok(!/type="email"|type="password"|enrollEmail|enrollPassword/.test(enrollHtml),
    'enrollment inside HRM asks no email/password because the user is logged in');
  ok(context.hrmKiosk.mode === 'enroll' && context.hrmKiosk.scanner.isRunning() === true,
    'enrollment mode polls for faces so enrollment can run automatically');
  ok(enrollHtml.includes('tự chụp và đăng ký') || enrollHtml.includes('tự nhận diện'),
    'enrollment intro explains automatic capture without pressing buttons');
  ok(enrollHtml.includes('id="kEkyc"') && elements.kEkyc.style.display === '' && enrollHtml.includes('Thẳng mặt, mắt nhìn thẳng vào màn hình'),
    'eKYC oval guide ring and straight-face instruction are shown during enrollment');

  ok(enrollHtml.indexOf('id="kConsentRow"') > -1 && enrollHtml.indexOf('id="kConsentRow"') < enrollHtml.indexOf('id="kFrame"'),
    'consent checkbox is placed above the camera frame so users tick before scanning');

  // Chưa tích đồng ý: scanner bị pause (không gọi presence/enroll, vòng tiến trình đứng yên), đưa mặt vào cũng không quét lặp.
  elements.kConsent.checked = false;
  faceInFrame = true;
  const presenceBefore = context.getPresenceCount();
  for (let i = 0; i < 6; i += 1) { fakeNow += 1000; await tick(); }
  await flush();
  ok(!requests.some((r) => r.url === '/api/kiosk/enroll') && elements.kStatus.textContent.includes('đồng ý'),
    'auto enrollment waits for consent before sending any frame');
  ok(context.getPresenceCount() === presenceBefore,
    'scanner is paused (no recognition polling) until consent is ticked');

  // Nếu bấm nút đăng ký khi chưa tick: báo rõ và giữ scanner ở trạng thái dừng chờ, không resume vòng lặp treo.
  await context.hrmEnrollNow();
  ok(!requests.some((r) => r.url === '/api/kiosk/enroll') && elements.kResult.innerHTML.includes('đồng ý'),
    'manual enroll without consent explains clearly and stays paused');

  // Tích đồng ý: scanner chạy lại. Bỏ tick giữa chừng: scanner tạm dừng ngay.
  elements.kConsent.checked = true;
  if (typeof elements.kConsent.onchange === 'function') elements.kConsent.onchange();
  fakeNow += 500;
  await tick();
  ok(context.getPresenceCount() > presenceBefore, 'ticking consent starts face recognition polling');
  faceInFrame = false;
  await tick(); await tick();
  elements.kConsent.checked = false;
  if (typeof elements.kConsent.onchange === 'function') elements.kConsent.onchange();
  const pausedCount = context.getPresenceCount();
  fakeNow += 1000;
  await tick();
  ok(context.getPresenceCount() === pausedCount && elements.kStatus.textContent.includes('đồng ý'),
    'unticking consent pauses recognition immediately');

  // Tích đồng ý nhưng mặt chưa thẳng -> hiện hướng dẫn, chưa chụp.
  faceInFrame = true;
  elements.kConsent.checked = true;
  if (typeof elements.kConsent.onchange === 'function') elements.kConsent.onchange();
  guideReady = false;
  guideHint = 'Thẳng mặt, mắt nhìn thẳng vào màn hình';
  fakeNow += 10000;
  await tick(); fakeNow += 500; await tick(); fakeNow += 500; await tick(); await flush();
  ok(!requests.some((r) => r.url === '/api/kiosk/enroll') && elements.kEkycTip.textContent.includes('Thẳng mặt'),
    'on-screen guide warns when head/eyes are not aligned and does not capture yet');

  // Khi mặt thẳng, nhìn vào màn hình đủ ~2.5 giây -> vòng tiến trình chạy rồi tự chụp và đăng ký.
  guideReady = true;
  guideHint = '';
  fakeNow += 500;
  await tick(); await flush();
  fakeNow += 650;
  await tick(); await flush();
  const ringMid = Number(elements.kEkycRing.attrs['stroke-dashoffset']);
  ok(!requests.some((r) => r.url === '/api/kiosk/enroll') && ringMid < 100 && ringMid > 0,
    'progress ring advances while face is aligned, before capture');
  fakeNow += 3000;
  await tick(); await flush(); await flush();
  const enrollCall = requests.find((r) => r.url === '/api/kiosk/enroll');
  ok(Boolean(enrollCall) && enrollCall.body.consent === true && enrollCall.body.frames.length === 1,
    'enrollment sends exactly one frame and the consent flag');
  ok(enrollCall && !Object.prototype.hasOwnProperty.call(enrollCall.body, 'email'), 'enrollment payload has no email/password');

  // Sau khi đăng ký được duyệt, tab tự chuyển sang chế độ quét.
  faceState = { status: 'approved', employee_id: 9, consented_at: '2026-12-25T00:00:00Z' };
  await flush(); await flush();
  ok(context.hrmKiosk && context.hrmKiosk.mode === 'scan' && elements.v.innerHTML.includes('id="kScanBtn"'),
    'after auto-approved enrollment the tab switches to scanning automatically');

  // 7b. Cập nhật lại khuôn mặt không cần HR: khớp mẫu cũ -> tự duyệt ngay; lệch mẫu -> gửi HR duyệt, mẫu cũ vẫn quét.
  const enrollCountBefore = requests.filter((r) => r.url === '/api/kiosk/enroll').length;
  context.hrmKioskStop();
  faceState = { status: 'approved', employee_id: 9, consented_at: '2026-12-01T08:00:00Z' };
  await context.vKiosk();
  await flush();
  context.hrmKioskToggleMode();
  enrollResponse = { ok: true, employee_id: 9, status: 'approved', reenroll: true, self_matched: true };
  elements.kConsent.checked = true;
  guideReady = true;
  faceInFrame = true;
  await tick(); fakeNow += 3000; await tick(); await flush(); await flush();
  const selfUpdateCalls = requests.filter((r) => r.url === '/api/kiosk/enroll').length - enrollCountBefore;
  ok(selfUpdateCalls === 1 && context.hrmKiosk && context.hrmKiosk.mode === 'scan'
    && elements.v.innerHTML.includes('Cập nhật khuôn mặt'),
    'matching self re-enrollment sends one frame, auto-approves and returns to scanning with update button');

  context.hrmKioskStop();
  enrollResponse = { ok: true, employee_id: 9, status: 're_enroll_pending', reenroll: true, self_matched: false };
  faceState = { status: 'approved', employee_id: 9, consented_at: '2026-12-01T08:00:00Z' };
  await context.vKiosk();
  await flush();
  context.hrmKioskToggleMode();
  faceInFrame = false;
  await tick(); await tick();
  faceInFrame = true;
  fakeNow += 10000;
  await tick(); fakeNow += 3000; await tick(); await flush();
  // setTimeout trong mock chạy ngay microtask -> tab đã tự tải lại sang vKiosk() và hiện ghi chú mẫu cũ vẫn dùng được.
  ok(context.hrmKiosk && context.hrmKiosk.mode === 'scan' && elements.v.innerHTML.includes('chờ HR xác minh')
    && elements.v.innerHTML.includes('vẫn quét chấm công bình thường'),
    'non-matching re-enrollment returns to scan mode and notes old template still works while HR reviews');
  enrollResponse = null;
  faceInFrame = false;
  ok(!elements.v.innerHTML.includes('id="kToggleBtn"'),
    'toggle button hidden while a mismatch sample is already queued for HR');
  faceState = { status: 'approved', employee_id: 9, consented_at: '2026-12-25T00:00:00Z' };

  // 7c. Nút Check-in/Check-out trên trang Tổng quan mở tab camera quét mặt (trừ khi chế độ khẩn cấp).
  const btnNormal = context.dashboardCheckButtons({ check_in: null, check_out: null }, 'face_required');
  ok(btnNormal.includes("onclick=\"go('kiosk')\"") && btnNormal.includes('>Check-in</button>'),
    'dashboard Check-in button opens the kiosk camera view');
  const btnOut = context.dashboardCheckButtons({ check_in: '08:00', check_out: null }, 'face_required');
  ok(btnOut.includes("onclick=\"go('kiosk')\"") && btnOut.includes('>Check-out</button>'),
    'dashboard Check-out button also opens the kiosk camera view');
  ok(context.dashboardCheckButtons({ check_in: null, check_out: null }, 'emergency').includes("doCheck('check-in')"),
    'emergency mode keeps manual doCheck button');

  // 8. Đang chờ HR duyệt -> không mở camera, chỉ báo trạng thái.
  context.hrmKioskStop();
  faceState = { status: 'pending', employee_id: 9 };
  await context.vKiosk();
  await flush();
  ok(!elements.v.innerHTML.includes('id="kVideo"') && elements.v.innerHTML.includes('chờ HR xác minh'),
    'pending profile shows a waiting message without opening the camera');

  context.hrmKioskStop();
  console.log(`hrm-kiosk-tab checks passed: ${checks}`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
