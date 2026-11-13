'use strict';
// 5단계: 쓰다듬기·클릭·끌기. 몸이 보낸 interact를 두뇌 이벤트로 바꾼다.
//   interact { kind: 'pat'|'touch', region }  → (잠깐 뒤) char.clicked { region, source: 'avatar3d' }
//     → 기존 부위별 반응 대사(app/main/voice/reactions.js)가 그대로 동작한다.
//     MateEngine 자체 반응 소리(웃음 등)를 살려 두었으므로, 그 소리가 먼저 나오고
//     한국어 대사는 REACTION_DELAY_MS 뒤에 나오게 해 둘이 겹치지 않게 한다.
//   interact { kind: 'dragStart'|'dragEnd' }  → avatar3d.dragged { phase }
//     char.dragged는 Live2D 창을 움직이는 이벤트라 쓰지 않는다.

const REGIONS = new Set(['head', 'body', 'legs', 'hand']);
const REACTION_DELAY_MS = 1200;

function attachInteract({ bus, bridge, delayMs = REACTION_DELAY_MS, setTimer = setTimeout }) {
  let pending = null; // 대기 중인 대사는 하나만(연속 쓰다듬기에 대사가 쌓이지 않게)

  bridge.on('interact', (msg) => {
    const kind = msg && msg.kind;
    if (kind === 'pat' || kind === 'touch') {
      const region = REGIONS.has(msg.region) ? msg.region : 'body';
      if (pending) return;
      const fire = () => {
        pending = null;
        if (bridge.status().connected) bus.emitEvent('char.clicked', { region, kind, source: 'avatar3d' });
      };
      if (delayMs > 0) pending = setTimer(fire, delayMs);
      else fire();
    } else if (kind === 'dragStart' || kind === 'dragEnd') {
      bus.emitEvent('avatar3d.dragged', { phase: kind === 'dragStart' ? 'start' : 'end' });
    }
  });
}

module.exports = { attachInteract, REACTION_DELAY_MS };
