/* Bộ quét khuôn mặt tự động, dùng chung cho Kiosk công khai (kiosk.html) và tab "Quét khuôn mặt" trong HRM.
 *
 * Cách hoạt động:
 *  - Cứ mỗi `intervalMs`, gửi 1 ảnh nhỏ (320x240) lên server để hỏi "trong khung có khuôn mặt không".
 *  - Có khuôn mặt liên tiếp `hitsNeeded` lần  -> gọi `onPresent()` để trang tự chạy xác minh / nhận diện.
 *  - Sau khi trang quét xong, gọi `resume({ requireLeave: true })`: kiosk sẽ chờ đến khi khuôn mặt rời khỏi khung
 *    (`emptyNeeded` lần liên tiếp không thấy mặt) rồi mới quét lượt tiếp theo. Nhờ vậy không cần bấm "Quét ngay",
 *    và không quét lặp lại liên tục khi cùng một người còn đứng trước camera.
 */
(function (global) {
  'use strict';

  function createScanner(options) {
    var opts = options || {};
    var video = opts.video;
    var presenceUrl = opts.presenceUrl;
    var headers = typeof opts.headers === 'function' ? opts.headers : function () { return opts.headers || {}; };
    var intervalMs = Number(opts.intervalMs) > 0 ? Number(opts.intervalMs) : 350;
    var hitsNeeded = Number(opts.hitsNeeded) > 0 ? Number(opts.hitsNeeded) : 2;
    var emptyNeeded = Number(opts.emptyNeeded) > 0 ? Number(opts.emptyNeeded) : 2;
    var onPresent = opts.onPresent || function () {};
    var onWaiting = opts.onWaiting || function () {};
    var onError = opts.onError || function () {};
    var onGuide = opts.onGuide || null;
    var onHold = opts.onHold || null;
    var holdMs = Number(opts.holdMs) > 0 ? Number(opts.holdMs) : 0;
    var requireReady = Boolean(opts.requireReady);

    var small = document.createElement('canvas');
    small.width = 320;
    small.height = 240;
    var smallCtx = small.getContext('2d', { willReadFrequently: true });

    var timer = null;
    var running = false;
    var paused = false;
    var inFlight = false;
    var armed = true;
    var hits = 0;
    var empties = 0;
    var holdStart = 0;
    var resumeAt = 0;

    function presenceFrame() {
      if (!video || !video.videoWidth || !video.videoHeight || !smallCtx) return null;
      smallCtx.drawImage(video, 0, 0, small.width, small.height);
      return 'data:image/jpeg;base64,' + small.toDataURL('image/jpeg', 0.6).split(',')[1];
    }

    function emitHold(progress, data) {
      if (onHold) { try { onHold(progress, data || {}); } catch (error) { /* bỏ qua */ } }
    }

    function handle(face, data) {
      if (onGuide) { try { onGuide(data || {}); } catch (error) { /* bỏ qua */ } }
      if (face) {
        empties = 0;
        if (!armed) { emitHold(1, data); return; }
        var activeHoldMs = typeof opts.holdMs === 'function' ? Number(opts.holdMs()) || 0 : holdMs;
        var activeRequireReady = typeof opts.requireReady === 'function' ? Boolean(opts.requireReady()) : requireReady;
        if (activeHoldMs > 0 || activeRequireReady) {
          var okNow = !activeRequireReady || !data || data.ready !== false;
          if (!okNow) { holdStart = 0; emitHold(0, data); return; }
          var now = Date.now();
          if (!holdStart) holdStart = now;
          var progress = activeHoldMs > 0 ? Math.min(1, (now - holdStart) / activeHoldMs) : 1;
          if (progress < 1) { emitHold(progress, data); return; }
        } else {
          hits += 1;
          if (hits < hitsNeeded) return;
        }
        hits = 0;
        holdStart = 0;
        armed = false;
        paused = true;
        onPresent(data);
        return;
      }
      hits = 0;
      holdStart = 0;
      emitHold(0, data);
      if (armed) return;
      empties += 1;
      if (empties < emptyNeeded) return;
      empties = 0;
      armed = true;
      if (!paused) onWaiting();
    }

    function tick() {
      if (!running || paused || inFlight) return;
      if (Date.now() < resumeAt) return;
      var frame = presenceFrame();
      if (!frame) return;
      inFlight = true;
      var request;
      try {
        request = fetch(presenceUrl, {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, headers() || {}),
          body: JSON.stringify({ frame: frame }),
        });
      } catch (error) {
        inFlight = false;
        resumeAt = Date.now() + 3000;
        onError(error);
        return;
      }
      request.then(function (response) {
        if (!response.ok) {
          var error = new Error('Kiểm tra khuôn mặt thất bại (' + response.status + ')');
          error.status = response.status;
          throw error;
        }
        return response.json();
      }).then(function (data) {
        if (!running) return;
        handle(Boolean(data && data.face), data || {});
      }).catch(function (error) {
        resumeAt = Date.now() + (error && error.status === 429 ? 15000 : 3000);
        onError(error);
      }).then(function () {
        inFlight = false;
      });
    }

    function start() {
      if (running) return;
      running = true;
      if (!timer) timer = setInterval(tick, intervalMs);
    }

    function stop() {
      running = false;
      if (timer) { clearInterval(timer); timer = null; }
      inFlight = false;
      paused = false;
      armed = true;
      hits = 0;
      empties = 0;
      holdStart = 0;
      resumeAt = 0;
    }

    function pause() {
      paused = true;
      hits = 0;
      holdStart = 0;
    }

    function resume(resumeOptions) {
      var value = resumeOptions || {};
      paused = false;
      hits = 0;
      empties = 0;
      holdStart = 0;
      armed = value.requireLeave === false;
      var delay = Number(value.delayMs) > 0 ? Number(value.delayMs) : 0;
      resumeAt = Date.now() + delay;
      if (armed) onWaiting();
    }

    return {
      start: start,
      stop: stop,
      pause: pause,
      resume: resume,
      tick: tick,
      isArmed: function () { return armed; },
      isRunning: function () { return running; },
    };
  }

  function captureFrame(video, quality) {
    var srcWidth = video.videoWidth || 640;
    var srcHeight = video.videoHeight || 480;
    // Gioi han 640px rong: nhan dang SFace/ArcFace chi can crop mat 112x112, anh nho gui & decode nhanh hon nhieu.
    var scale = Math.min(1, 640 / srcWidth);
    var width = Math.max(1, Math.round(srcWidth * scale));
    var height = Math.max(1, Math.round(srcHeight * scale));
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(video, 0, 0, width, height);
    return 'data:image/jpeg;base64,' + canvas.toDataURL('image/jpeg', quality || 0.82).split(',')[1];
  }

  function stopStream(stream) {
    if (!stream) return;
    try { stream.getTracks().forEach(function (track) { track.stop(); }); } catch (error) { /* bỏ qua */ }
  }

  global.FaceScan = {
    createScanner: createScanner,
    captureFrame: captureFrame,
    stopStream: stopStream,
  };
})(typeof window !== 'undefined' ? window : globalThis);
