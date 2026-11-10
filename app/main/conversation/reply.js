'use strict';
// LLM 답변에서 감정·동작 태그를 분리한다.
// 형식: 답변 맨 앞에 [감정:joy] [동작:nod] 처럼 태그를 붙인다. 태그는 화면·음성에 나오지 않는다.

const EMOTIONS = new Set(['neutral', 'joy', 'surprise', 'worry', 'regret', 'shy', 'angry', 'sad', 'thinking']);
const GESTURES = new Set(['nod', 'tilt', 'shake', 'wave', 'point', 'think', 'cheer', 'none']);

const TAG_RE = /\[(감정|동작|emotion|gesture)\s*[:：]\s*([a-zA-Z_]+)\s*\]/g;

function parseReply(raw) {
  let emotion = null;
  let gesture = null;
  const text = String(raw || '').replace(TAG_RE, (_m, kind, value) => {
    const v = value.toLowerCase();
    if ((kind === '감정' || kind === 'emotion') && EMOTIONS.has(v)) emotion = emotion || v;
    if ((kind === '동작' || kind === 'gesture') && GESTURES.has(v)) gesture = gesture || v;
    return '';
  }).replace(/[ \t]+\n/g, '\n').trim();
  return { text, emotion, gesture };
}

// 음성으로 읽기 좋게 정리: 마크다운 기호·코드·링크 주소 제거
function toSpeech(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' 코드는 채팅에 적어 뒀어. ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/https?:\/\/\S+/g, ' 링크 ')
    .replace(/[*_#>|~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const TAG_GUIDE = [
  '답변 맨 앞에 표정과 동작 태그를 하나씩 붙여도 된다. 예: [감정:joy][동작:nod] 좋아!',
  `감정 값: ${[...EMOTIONS].join(', ')}`,
  `동작 값: ${[...GESTURES].join(', ')}`,
  '태그는 화면과 음성에 나오지 않는다.',
].join('\n');

module.exports = { parseReply, toSpeech, TAG_GUIDE, EMOTIONS, GESTURES };
