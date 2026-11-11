'use strict';
// 로컬 화면 변화 감지(무료, LLM 호출 없음).
// 캡처 창이 보내는 축소 회색조 프레임(기본 128×72)을 비교해 "의미 있는 변화" 사건을 만든다.
//
// - 화소 차이 > pixelThresh 인 화소 비율(frac)로 변화량을 잰다(전역 평균보다 작은 변화—타자 입력 등—에 민감).
// - 기준 프레임(key: 마지막으로 안정된 화면)과 비교해 변화가 시작되면 'changing' 상태로 들어가고,
//   움직임이 settleFrames 프레임 동안 멈추거나 maxMotionMs가 지나면 'change' 사건을 낸다.
// - 변화가 기준 화면으로 되돌아가면(잠깐 떴다 사라진 창 등) 'transient' 사건으로 기록한다.
//   이보다 짧은 변화(캡처 간격 200ms 미만)는 원리상 감지되지 않는다.

function diffFrac(a, b, thresh) {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let c = 0;
  for (let i = 0; i < n; i++) {
    const d = a[i] - b[i];
    if (d > thresh || d < -thresh) c++;
  }
  return c / n;
}

// 변화 화소의 비율과, 변화 화소를 감싸는 사각형의 넓이 비율(내용이 넓은 영역에서 바뀌었는지)
function diffInfo(a, b, thresh, w) {
  const n = Math.min(a.length, b.length);
  if (!n || !w) return { frac: 0, bboxFrac: 0 };
  let c = 0; let x0 = w; let y0 = Infinity; let x1 = -1; let y1 = -1;
  for (let i = 0; i < n; i++) {
    const d = a[i] - b[i];
    if (d > thresh || d < -thresh) {
      c++;
      const x = i % w; const y = (i - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  const bbox = c ? ((x1 - x0 + 1) * (y1 - y0 + 1)) / n : 0;
  return { frac: c / n, bboxFrac: bbox };
}

function createDetector(opts = {}) {
  const o = {
    pixelThresh: 16,     // 0~255 회색조 차이
    minFrac: 0.002,      // 128×72 기준 약 18화소 이상 변하면 변화로 본다
    bigFrac: 0.12,       // 화면의 12% 이상이면 큰 변화
    bigBboxFrac: 0.08,   // 또는 변화 영역이 화면의 8% 이상을 덮고(글자·그림 내용이 넓게 바뀜)
    bigBboxMinFrac: 0.01,  //   화면 화소 1% 이상이 바뀌면 큰 변화(흰 바탕 위 글자·그림 교체 등)
    sigFrac: 0.01,       // 직접 질문의 '변화 직전' 기준이 되는 의미 있는 변화
    settleFrames: 2,     // 연속 2프레임(약 0.4초) 정지하면 안정
    maxMotionMs: 3000,   // 계속 움직이면(영상 등) 3초마다 사건
    ...opts,
  };
  let key = null;
  let prev = null;
  let changing = null; // { startT, still }
  let dims = '';

  function push({ t, gray, w, h }) {
    const d = `${w}x${h}`;
    if (!key || d !== dims) {
      // 첫 프레임 또는 해상도 변경: 기준 재설정
      dims = d; key = { t, gray }; prev = { t, gray }; changing = null;
      return null;
    }
    const dPrev = diffFrac(gray, prev.gray, o.pixelThresh);
    const ki = diffInfo(gray, key.gray, o.pixelThresh, w);
    const dKey = ki.frac;
    let ev = null;
    if (!changing) {
      if (dKey >= o.minFrac) changing = { startT: t, prevT: prev.t, still: dPrev < o.minFrac / 2 ? 1 : 0, peak: dKey };
    } else {
      changing.peak = Math.max(changing.peak, dKey);
      if (dKey < o.minFrac) {
        ev = { type: 'transient', startT: changing.startT, t, magnitude: changing.peak, durationMs: t - changing.startT };
        changing = null;
      } else {
        changing.still = dPrev < o.minFrac / 2 ? changing.still + 1 : 0;
        const continuous = t - changing.startT >= o.maxMotionMs;
        if (changing.still >= o.settleFrames || continuous) {
          const big = dKey >= o.bigFrac || (ki.bboxFrac >= o.bigBboxFrac && dKey >= o.bigBboxMinFrac);
          ev = {
            type: 'change', startT: changing.startT, beforeT: changing.prevT, t,
            magnitude: dKey, area: ki.bboxFrac, big, significant: big || dKey >= o.sigFrac || continuous, continuous,
          };
          key = { t, gray };
          changing = null;
        }
      }
    }
    prev = { t, gray };
    return ev;
  }

  function reset() { key = null; prev = null; changing = null; dims = ''; }

  return { push, reset, options: o, isChanging: () => Boolean(changing) };
}

module.exports = { createDetector, diffFrac, diffInfo };
