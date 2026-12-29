const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const publicDir = path.join(__dirname, '..', 'public');
const sharedSource = fs.readFileSync(path.join(publicDir, 'face-scan.js'), 'utf8');
const html = fs.readFileSync(path.join(publicDir, 'kiosk.html'), 'utf8');
assert.ok(html.includes('<script src="face-scan.js"></script>'), 'kiosk.html must load the shared face-scan.js');
const match = html.match(/<script>([\s\S]*)<\/script>/);
assert.ok(match, 'kiosk.html must contain an inline script');
const source = match[1];

let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }

function makeEl(id) {
  return {
    id, className: '', innerHTML: '', textContent: '', value: '', checked: false, disabled: false,
    style: {}, focus() {},
  };
}

const elements = {};
for (const id of ['video', 'frame', 'hint', 'hintText', 'status', 'result', 'scanBtn', 'enrollBtn', 'enrollForm',
  'tabScan', 'tabEnroll', 'title', 'sub', 'clock', 'enrollEmail', 'enrollPassword', 'enrollConsent', 'consentRow', 'consentSaved']) {
  elements[id] = makeEl(id);
}
const video = elements.video;
video.videoWidth = 640; video.videoHeight = 480;
video.play = async () => {};

const storage = new Map();
const calls = [];
let presenceCalls = 0;
let faceInFrame = false;
let scanResponse = { ok: false, code: 'FACE_NOT_IDENTIFIED' };
let challengeCount = 0;

const context = {
  console,
  document: {
    getElementById: (id) => elements[id] || null,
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
  localStorage: {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
  },
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout: (fn) => { Promise.resolve().then(fn); return 1; },
  clearTimeout: () => {},
  fetch: async (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    if (url === '/api/kiosk-scan/presence') {
      presenceCalls += 1;
      assert.ok(body && typeof body.frame === 'string' && body.frame.startsWith('data:image/jpeg;base64,'),
        'presence request sends a JPEG frame');
      return { ok: true, status: 200, json: async () => ({ face: faceInFrame }) };
    }
    calls.push({ url, body });
    if (url === '/api/kiosk-scan/challenge') {
      challengeCount += 1;
      return { ok: true, status: 200, json: async () => ({ challenge_id: 'c' + challengeCount, nonce: 'n' + challengeCount }) };
    }
    if (url === '/api/kiosk-scan/scan') {
      return { ok: true, status: 200, json: async () => scanResponse };
    }
    if (url === '/api/kiosk-scan/enroll') {
      return { ok: true, status: 201, json: async () => ({ ok: true, status: 'approved', employee: { name: 'Nguyễn Văn A' } }) };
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
vm.runInContext(sharedSource, context);
vm.runInContext(source, context);
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const tick = async () => { context.scanner.tick(); await flush(); };
const scanCalls = () => calls.filter((call) => call.url === '/api/kiosk-scan/scan').length;

(async () => {
  await flush();
  ok(context.scanner && context.scanner.isRunning(), 'camera start begins automatic presence polling');
  ok(elements.status.textContent === 'Đang chờ khuôn mặt…', 'kiosk starts in waiting state');

  // 1. Nobody in frame: presence is polled but no recognition request is sent.
  faceInFrame = false;
  for (let i = 0; i < 4; i += 1) await tick();
  ok(presenceCalls >= 4, 'presence endpoint is polled while idle');
  ok(calls.length === 0, 'no challenge/scan while nobody is in frame');

  // 2. Face appears: two consecutive presence hits trigger the scan automatically (no button click).
  // Unidentified result auto-retries without requiring the face to leave the frame.
  faceInFrame = true;
  await tick();
  ok(scanCalls() === 0, 'single presence hit is not enough');
  await tick();
  ok(scanCalls() === 1, 'face presence triggers one scan automatically');
  ok(calls.some((call) => call.url === '/api/kiosk-scan/challenge'), 'scan requests a fresh challenge');
  ok(elements.result.innerHTML.includes('Chưa nhận diện được'), 'unknown result shows message');
  ok(elements.status.textContent.includes('tự quét lại'), 'status explains auto retry after mismatch');
  ok(context.scanner.isArmed() === true, 'scanner re-arms immediately after a failed recognition');

  // 3. Same person stays in frame without stepping away: scanner must auto-rescan, never hang.
  fakeNow += 2000;
  await tick();
  ok(scanCalls() === 1, 'retry waits briefly for cooldown before scanning again');
  await tick();
  ok(scanCalls() === 2, 'failed scan auto-retries while the person never leaves frame');
  fakeNow += 2000;
  await tick(); await tick();
  ok(scanCalls() === 3, 'scanner keeps retrying on repeated mismatch without leaving frame');

  // 4. Recognition now succeeds while the person is still in frame -> punch recorded.
  scanResponse = {
    ok: true, code: 'FACE_IDENTIFIED',
    employee: { id: 2, code: 'NV002', name: 'Nguyễn Văn A', department: 'Kinh doanh' },
    time: '08:05', check_in: '08:00', check_out: '08:05', scans: 2, ot_hours: 1.5, shift_name: 'Hành chính',
  };
  fakeNow += 2000;
  await tick();
  await tick();
  ok(scanCalls() === 4, 'auto retry eventually identifies the person without manual click');
  ok(elements.result.innerHTML.includes('Nguyễn Văn A') && elements.result.innerHTML.includes('Đã xác nhận 08:05')
    && !elements.result.innerHTML.includes('Vào 08:00') && !elements.result.innerHTML.includes('(lần'),
  'result shows employee name and confirmed time without in/out or scan-count text');
  ok(elements.result.innerHTML.includes('1.5'), 'result shows OT hours');
  ok(context.scanner.isArmed() === false, 'after a successful punch scanner requires leaving the frame');

  // 5. Same person still standing in front AFTER a successful punch: must NOT punch repeatedly.
  fakeNow += 20000;
  for (let i = 0; i < 4; i += 1) await tick();
  ok(scanCalls() === 4, 'no rescan while the successfully punched person is still in frame');

  // 6. Person steps away and returns -> re-arms and scans the next punch automatically.
  faceInFrame = false;
  await tick(); await tick();
  ok(context.scanner.isArmed() === true, 'scanner re-arms once the face has left the frame');
  faceInFrame = true;
  await tick(); await tick();
  ok(scanCalls() === 5, 'auto-scan keeps working for further scans in the same day');
  ok(elements.result.innerHTML.includes('Đã xác nhận') && !elements.result.innerHTML.includes('lần'), 'result keeps confirmed label and never shows scan count');

  // 6b. Outside-shift scan is accepted (recorded) with a note, not shown as an error.
  faceInFrame = false;
  await tick(); await tick();
  scanResponse = {
    ok: true, code: 'FACE_IDENTIFIED', outside_shift: true,
    warning: 'Đã ghi nhận lượt quét 00:19 ngoài khung ca (không tính tăng ca).',
    employee: { id: 2, code: 'NV002', name: 'Nguyễn Văn A', department: 'Kinh doanh' },
    time: '00:19', check_in: '00:19', check_out: null, scans: 1, ot_hours: 0, shift_name: '',
  };
  faceInFrame = true;
  await tick(); await tick();
  ok(elements.status.textContent.includes('Chấm công thành công'), 'outside-shift scan is accepted, not shown as an error');
  ok(!elements.status.textContent.includes('Ngoài khung ca'), 'status no longer shows outside-shift tag');
  ok(elements.result.innerHTML.includes('Nguyễn Văn A') && elements.result.innerHTML.includes('Đã xác nhận 00:19')
    && !elements.result.innerHTML.includes('không tính công'),
  'outside-shift result shows name and confirmed time without no-credit note');

  // 7. Consent checkbox hidden once remembered for that email (public kiosk enroll tab).
  context.setMode('enroll');
  elements.enrollEmail.value = 'a@b.c';
  context.syncConsent();
  ok(elements.consentRow.style.display === '', 'consent row visible for first-time email');
  storage.set('kiosk_consent:a@b.c', new Date().toISOString());
  context.syncConsent();
  ok(elements.consentRow.style.display === 'none' && elements.consentSaved.style.display === '',
    'consent row hidden after first consent, saved notice shown');

  // 8. Enroll without consent (new email) is blocked client-side.
  elements.enrollEmail.value = 'new@b.c';
  elements.enrollPassword.value = 'secret123';
  elements.enrollConsent.checked = false;
  context.syncConsent();
  const before = calls.length;
  await context.enrollNow();
  ok(calls.length === before, 'enroll blocked until consent is given');
  ok(elements.status.textContent.includes('đồng ý'), 'status asks for consent');

  // 9. Enroll with consent succeeds and switches back to the scan tab.
  elements.enrollConsent.checked = true;
  await context.enrollNow();
  await flush();
  ok(calls.some((call) => call.url === '/api/kiosk-scan/enroll' && call.body.consent === true
    && typeof call.body.frame === 'string' && call.body.frame.startsWith('data:image/jpeg;base64,')),
  'enroll sends exactly one frame and the consent flag');
  ok(context.mode === 'scan' && context.scanner.isRunning(), 'after successful enrollment kiosk returns to scan mode');

  console.log(`kiosk-ui checks passed: ${checks}`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
