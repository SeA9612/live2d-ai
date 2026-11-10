'use strict';
// 실시간 미리보기: 메인이 지금 공유 중인 모니터의 소스 ID를 알려주면 getUserMedia로 같은 화면을
// 실제 프레임레이트(최대 30fps)로 표시한다. 미리보기 전용 — 이 영상은 어디에도 전송·저장하지 않는다.
// 사용: window.ScreenPreview.attach(videoEl, { onState(text, active) })
(function () {
  const api = window.live2dai;

  function attach(video, { onState = () => {}, fpsEl = null } = {}) {
    let stream = null;
    let curSource = null;
    let busy = false;
    let frames = 0;
    let fpsTimer = null;

    function stopStream() {
      if (stream) for (const t of stream.getTracks()) t.stop();
      stream = null;
      curSource = null;
      video.srcObject = null;
    }

    function countFrames() {
      if (!video.requestVideoFrameCallback) return;
      const cb = () => { frames++; if (stream) video.requestVideoFrameCallback(cb); };
      video.requestVideoFrameCallback(cb);
    }

    async function sync() {
      if (busy) return;
      busy = true;
      try {
        const st = await api.rpc('screen.previewSource');
        if (!st.sourceId) {
          stopStream();
          onState('공유 중이 아님', false);
          return;
        }
        if (st.sourceId === curSource && stream) return;
        stopStream();
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: st.sourceId, maxWidth: 1920, maxHeight: 1080, maxFrameRate: 30 } },
        });
        curSource = st.sourceId;
        video.srcObject = stream;
        await video.play();
        countFrames();
        onState(`공유 중: ${st.label || ''}`, true);
      } catch (err) {
        stopStream();
        onState(`미리보기 실패: ${err && (err.name || err.message)}`, false);
      } finally {
        busy = false;
      }
    }

    api.on((ev) => {
      if (ev.type === 'screen.status') sync();
    });
    if (fpsEl) {
      fpsTimer = setInterval(() => { fpsEl.textContent = stream ? `${frames} fps` : ''; frames = 0; }, 1000);
    }
    window.addEventListener('beforeunload', () => { clearInterval(fpsTimer); stopStream(); });
    sync();
    return { sync, stop: stopStream };
  }

  window.ScreenPreview = { attach };
})();
