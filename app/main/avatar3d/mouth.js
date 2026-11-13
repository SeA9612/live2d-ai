'use strict';
// 3단계: 입 모양. 캐릭터 창이 TTS 재생 중 보내는 tts.lip {v}를 MateEngine의 mouth 메시지로 넘긴다.
// 캐릭터 창은 이미 초당 약 30번으로 줄여 보내므로 여기서는 범위만 맞추고 그대로 전달한다.
//   mouth { v: 0~1 }   몸은 0.25초 동안 값이 안 오면 입을 닫는다
// 같은 값이 계속 오면(무음 구간 0 등) 반복해서 보내지 않되, 0.2초마다 한 번은 보내 몸이 닫지 않게 한다.

const KEEPALIVE_MS = 200;

function attachMouth({ bus, bridge, now = () => Date.now() }) {
  let last = null;
  let lastAt = 0;

  bus.on('tts.lip', (ev) => {
    if (!bridge.status().connected) return;
    let v = Number(ev && ev.v);
    if (!Number.isFinite(v)) return;
    v = Math.min(1, Math.max(0, Math.round(v * 1000) / 1000));
    const t = now();
    if (v === last && t - lastAt < KEEPALIVE_MS) return;
    last = v;
    lastAt = t;
    bridge.send('mouth', { v });
  });

  // 재생이 끝나면 확실히 닫는다
  bus.on('tts.stopped', () => {
    if (!bridge.status().connected) return;
    last = 0;
    lastAt = now();
    bridge.send('mouth', { v: 0 });
  });
}

module.exports = { attachMouth, KEEPALIVE_MS };
