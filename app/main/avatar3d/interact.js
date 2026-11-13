'use strict';
// 5단계: 쓰다듬기·클릭·끌기. 몸이 보낸 interact를 두뇌 이벤트로 바꾼다.
//   interact { kind: 'pat'|'touch', region }  → char.clicked { region, source: 'avatar3d' }
//     → 기존 부위별 반응 대사(app/main/voice/reactions.js)가 그대로 동작한다.
//   interact { kind: 'dragStart'|'dragEnd' }  → avatar3d.dragged { phase }
//     char.dragged는 Live2D 창을 움직이는 이벤트라 쓰지 않는다.

const REGIONS = new Set(['head', 'body', 'legs', 'hand']);

function attachInteract({ bus, bridge }) {
  bridge.on('interact', (msg) => {
    const kind = msg && msg.kind;
    if (kind === 'pat' || kind === 'touch') {
      const region = REGIONS.has(msg.region) ? msg.region : 'body';
      bus.emitEvent('char.clicked', { region, kind, source: 'avatar3d' });
    } else if (kind === 'dragStart' || kind === 'dragEnd') {
      bus.emitEvent('avatar3d.dragged', { phase: kind === 'dragStart' ? 'start' : 'end' });
    }
  });
}

module.exports = { attachInteract };
