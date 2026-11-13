'use strict';
// 6단계: 상태·동작. 캐릭터 상태와 답변 동작을 MateEngine으로 넘긴다.
//   state  { state: 'idle'|'listening'|'thinking'|'speaking'|'working'|'done'|'error' }
//          몸은 thinking/working 동안 말풍선에 "…"을 띄운다.
//   motion { tag }  몸이 지원하는 동작만 재생(ready.motions). 모르는 동작은 몸이 무시하고 log로 알린다.

const STATES = new Set(['idle', 'listening', 'thinking', 'speaking', 'working', 'done', 'error']);
const MOTION_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

function attachState({ bus, bridge }) {
  let lastState = null;

  bus.on('char.state', (ev) => {
    if (!bridge.status().connected || !ev || !STATES.has(ev.state)) return;
    if (ev.state === lastState) return;
    lastState = ev.state;
    bridge.send('state', { state: ev.state });
  });

  bus.on('char.motion', (ev) => {
    if (!bridge.status().connected || !ev) return;
    const tag = String(ev.tag || '');
    if (!MOTION_RE.test(tag) || tag === 'none') return;
    bridge.send('motion', { tag });
  });

  // 다시 연결되면 상태를 처음부터 보낸다
  bus.on('avatar3d.status', (ev) => { if (!ev.connected) lastState = null; });
}

module.exports = { attachState, STATES };
