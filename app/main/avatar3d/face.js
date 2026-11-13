'use strict';
// 4단계: 표정. 답변 감정(char.expression)을 MateEngine의 face 메시지로 넘긴다.
//   face { name, intensity: 0~1, holdMs }
// 감정 이름 → 실제 얼굴 값 매핑은 몸(BrainFace.cs)이 한다. 아바타마다 가진 표정이 달라서다.
// 유지 시간은 Live2D 캐릭터 창이 답변 감정을 보여 주는 시간(8초)과 맞춘다.

const EMOTIONS = new Set(['neutral', 'joy', 'surprise', 'worry', 'regret', 'shy', 'angry', 'sad', 'thinking']);
const HOLD_MS = 8000;

function attachFace({ bus, bridge }) {
  bus.on('char.expression', (ev) => {
    if (!bridge.status().connected || !ev) return;
    const name = String(ev.name || '');
    if (!EMOTIONS.has(name)) return;
    let intensity = Number(ev.intensity);
    if (!Number.isFinite(intensity)) intensity = 0.8;
    intensity = Math.min(1, Math.max(0, intensity));
    const holdMs = Number.isFinite(ev.holdMs) && ev.holdMs > 0 ? Math.min(60000, ev.holdMs) : HOLD_MS;
    bridge.send('face', { name, intensity, holdMs });
  });
}

module.exports = { attachFace, EMOTIONS, HOLD_MS };
