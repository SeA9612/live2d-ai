'use strict';
// 숨은 캡처 창. 선택한 모니터 영상을 받아
//  - fps(기본 5)마다 128×N 회색조 축소 프레임 → 메인(로컬 변화 감지용)
//  - jpegMs(기본 1초)마다 또는 메인이 요청할 때 최대 1280폭 JPEG → 메인 메모리 링 버퍼
// 메인이 stop을 돌려주면(세션 종료·토큰 불일치) 즉시 스트림을 끊는다.
(function () {
  const api = window.live2dai;
  const q = new URLSearchParams(location.search);
  const token = q.get('token');
  const sourceId = q.get('sourceId');
  const fps = Math.max(1, Math.min(10, Number(q.get('fps')) || 5));
  const jpegMs = Math.max(250, Number(q.get('jpegMs')) || 1000);
  const jpegW = Math.max(320, Math.min(1920, Number(q.get('jpegW')) || 1280));
  const SMALL_W = 128;

  const video = document.getElementById('v');
  const small = document.createElement('canvas');
  const sctx = small.getContext('2d', { willReadFrequently: true });
  const mid = document.createElement('canvas'); // 2단계 축소(작은 글자 변화도 평균으로 남도록)
  const mctx = mid.getContext('2d');
  const big = document.createElement('canvas');
  const bctx = big.getContext('2d');
  let stream = null;
  let timer = null;
  let stopped = false;
  let lastJpegAt = 0;
  let jpegBusy = false;

  function stopAll() {
    stopped = true;
    clearInterval(timer);
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
    video.srcObject = null;
  }

  async function sendJpeg() {
    if (jpegBusy || stopped) return;
    jpegBusy = true;
    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const w = Math.min(jpegW, vw);
      const h = Math.round((vh * w) / vw);
      if (big.width !== w || big.height !== h) { big.width = w; big.height = h; }
      bctx.imageSmoothingQuality = 'high';
      bctx.drawImage(video, 0, 0, w, h);
      const t = Date.now();
      const blob = await new Promise((r) => big.toBlob(r, 'image/jpeg', 0.6));
      if (!blob || stopped) return;
      const data = new Uint8Array(await blob.arrayBuffer());
      const res = await api.rpc('screen.jpeg', { token, t, w, h, data });
      if (res && res.stop) stopAll();
      lastJpegAt = t;
    } catch (err) {
      console.error(err);
    } finally {
      jpegBusy = false;
    }
  }

  async function tick() {
    if (stopped || video.readyState < 2 || !video.videoWidth) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const sh = Math.max(1, Math.round((vh * SMALL_W) / vw));
    const mw = SMALL_W * 4;
    const mh = sh * 4;
    if (small.width !== SMALL_W || small.height !== sh) { small.width = SMALL_W; small.height = sh; mid.width = mw; mid.height = mh; }
    mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(video, 0, 0, mw, mh);
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(mid, 0, 0, SMALL_W, sh);
    const px = sctx.getImageData(0, 0, SMALL_W, sh).data;
    const gray = new Uint8Array(SMALL_W * sh);
    for (let i = 0, j = 0; j < gray.length; i += 4, j++) gray[j] = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
    const t = Date.now();
    let res;
    try {
      res = await api.rpc('screen.frame', { token, t, w: SMALL_W, h: sh, gray });
    } catch { return; }
    if (!res || res.stop) { stopAll(); return; }
    if (res.wantJpeg || t - lastJpegAt >= jpegMs) sendJpeg();
  }

  async function begin() {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxWidth: 1920, maxHeight: 1080, maxFrameRate: 10 } },
      });
      if (stopped) { stopAll(); return; }
      video.srcObject = stream;
      await video.play();
      const track = stream.getVideoTracks()[0];
      if (track) track.addEventListener('ended', () => { api.rpc('screen.captureError', { token, message: '화면 스트림이 끝났어요' }); stopAll(); });
      timer = setInterval(tick, Math.round(1000 / fps));
    } catch (err) {
      api.rpc('screen.captureError', { token, message: err && (err.name || err.message) });
    }
  }

  window.addEventListener('beforeunload', stopAll);
  begin();
})();
