'use strict';
// 2단계: 말풍선. 두뇌의 답변·알림 이벤트를 MateEngine 말풍선 메시지로 바꾼다.
// 표시 시간 규칙은 Live2D 캐릭터 창(app/renderer/character/src/ui.js)과 같게 맞춘다.
//
// 보내는 메시지(두뇌 → 몸)
//   say      { turnId, text, holdMs }  말풍선 글 전체 교체 + holdMs 뒤 닫기
//   say.hold { holdMs }                닫기 시간을 다시 잡음(답변 끝)
//   say.hide {}                        바로 닫기(취소)
//   speaking { on }                    음성 재생 중에는 닫지 않음, 끝나면 3.5초 뒤 닫기
//   notice   { text, holdMs }          짧은 알림(답변을 말하는 중이면 몸이 무시)

const NOTICE_MS = 3500;
const REACTION_MS = 2500;

function readMs(text, voiceOut) {
  const n = (text || '').length;
  const base = voiceOut ? 4000 : 6000;
  return Math.min(30000, base + n * (voiceOut ? 60 : 110));
}

function attachSpeech({ bus, settings, bridge }) {
  let turnId = null;
  let text = '';

  const voiceOut = () => settings.get('voice.outputEnabled') !== false;
  const active = () => bridge.status().connected;

  function onReplyText(ev) {
    const t = String((ev && ev.text) || '').trim();
    if (!t) return;
    if (ev.turnId != null && bus.isStale && bus.isStale(ev.turnId)) return;
    // 같은 차례면 이어 붙인다(캐릭터 창과 같은 규칙)
    if (ev.turnId != null && ev.turnId === turnId && ev.kind !== 'final') {
      text = t.startsWith(text) ? t : `${text} ${t}`;
    } else {
      text = t;
    }
    turnId = ev.turnId;
    if (active()) bridge.send('say', { turnId, text, holdMs: readMs(text, voiceOut()) });
  }

  function onReplyEnd(ev) {
    if (!active()) return;
    if (ev && ev.reason === 'cancel') { bridge.send('say.hide', {}); return; }
    if (ev && ev.turnId != null && ev.turnId !== turnId) return;
    if (text) bridge.send('say.hold', { holdMs: readMs(text, voiceOut()) });
  }

  function onNotice(ev) {
    if (!active() || !ev || !ev.message) return;
    bridge.send('notice', { text: String(ev.message).slice(0, 500), holdMs: NOTICE_MS });
  }

  // 부위 반응 대사("헤헤." 등)는 목소리만 나오므로, 3D에서는 짧은 말풍선으로도 보여 준다
  function onReactionAudio(ev) {
    if (!active() || !ev || !ev.reaction || !ev.text) return;
    bridge.send('notice', { text: String(ev.text).slice(0, 200), holdMs: REACTION_MS });
  }

  bus.on('reply.text', onReplyText);
  bus.on('tts.audio', onReactionAudio);
  bus.on('reply.end', onReplyEnd);
  bus.on('app.notice', onNotice);
  bus.on('tts.playing', () => { if (active()) bridge.send('speaking', { on: true }); });
  bus.on('tts.stopped', () => { if (active()) bridge.send('speaking', { on: false }); });

  return { readMs };
}

module.exports = { attachSpeech, readMs, NOTICE_MS, REACTION_MS };
