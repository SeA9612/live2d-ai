'use strict';
// 화면 분석(LLM 전송)과 자발 화면 반응의 빈도 정책. 순수 함수 — 시계는 인자로 받는다.
//
// 원칙: 로컬 변화 감지는 항상(무료), LLM 전송은 "변화 사건" 또는 "기준 간격"일 때만,
// 화면 반응량(screen.reactLevel)과 구독 사용률에 따라 간격·시간당 상한을 조절한다.
// 연구 문서(docs/research/10) 권장: 이벤트 기반 + 2~5분 기준, 시간당 12~30회 이하, 사용률 50%↑ 감속, 80%↑ 중지.

const MIN = 60_000;

// minGapMs: 두 분석 사이 최소 간격 / baselineMs: 변화가 있었는데 사건이 분석되지 못했을 때의 기준 간격
// maxPerHour: 시간당 배경 분석 상한 / speakGapMs: 화면 자발 반응 사이 최소 간격 / speakInterest: 반응할 흥미 점수(0~10) 문턱
// minMagnitude: 이 반응량에서 분석을 일으키는 최소 변화 비율
const REACT_TABLE = {
  0:   { minGapMs: 2 * MIN,  baselineMs: 0,       maxPerHour: 6,  speakGapMs: Infinity, speakInterest: 11, minMagnitude: 0.12 },
  2.5: { minGapMs: 60_000,   baselineMs: 5 * MIN, maxPerHour: 12, speakGapMs: 20 * MIN, speakInterest: 8,  minMagnitude: 0.05 },
  5:   { minGapMs: 45_000,   baselineMs: 3 * MIN, maxPerHour: 18, speakGapMs: 10 * MIN, speakInterest: 7,  minMagnitude: 0.02 },
  7.5: { minGapMs: 30_000,   baselineMs: 2 * MIN, maxPerHour: 24, speakGapMs: 5 * MIN,  speakInterest: 6,  minMagnitude: 0.01 },
  10:  { minGapMs: 20_000,   baselineMs: 2 * MIN, maxPerHour: 30, speakGapMs: 2.5 * MIN, speakInterest: 5, minMagnitude: 0.004 },
};

const USER_ACTIVE_MS = 5 * MIN; // 최근 5분 안에 대화했으면 "대화 중"

function rowFor(level) {
  return REACT_TABLE[level] || REACT_TABLE[5];
}

// 사용률(0~1, 5시간·주간 중 큰 값)에 따른 감속. 80% 이상이면 배경 분석 중지.
function usageScale(usage) {
  if (typeof usage !== 'number' || !Number.isFinite(usage)) return { stop: false, gapMul: 1, capMul: 1 };
  if (usage >= 0.8) return { stop: true, gapMul: Infinity, capMul: 0 };
  if (usage >= 0.5) return { stop: false, gapMul: 2, capMul: 0.5 };
  return { stop: false, gapMul: 1, capMul: 1 };
}

/**
 * 배경 분석을 지금 보낼지 결정.
 * @param {object} s
 *  now, trigger('event'|'baseline'), magnitude(사건 변화량), level, usage, blocked(한도 등),
 *  lastAnalysisAt, recentAnalyses(최근 1시간 분석 시각 배열), lastUserAt, changedSinceAnalysis(bool), inflight(bool)
 * @returns {{ok:boolean, reason:string}}
 */
function shouldAnalyze(s) {
  if (s.inflight) return { ok: false, reason: 'inflight' };
  // 집중 모드: 배경 분석(LLM 전송)도 하지 않는다. 직접 질문(analyzeNow)만 예외.
  if (s.focusMode) return { ok: false, reason: 'focus' };
  if (s.blocked) return { ok: false, reason: `blocked:${s.blocked}` };
  const row = rowFor(s.level);
  const u = usageScale(s.usage);
  if (u.stop) return { ok: false, reason: 'usage>=80%' };
  const userActive = s.lastUserAt && s.now - s.lastUserAt < USER_ACTIVE_MS;
  // 반응량 0: 자발 반응은 하지 않는다. 배경 분석은 대화 중일 때 큰 변화만(대화 맥락용).
  if (s.level === 0 && !userActive) return { ok: false, reason: 'level0-idle' };
  const hourAgo = s.now - 60 * MIN;
  const count = (s.recentAnalyses || []).filter((t) => t > hourAgo).length;
  const cap = Math.floor(row.maxPerHour * u.capMul);
  if (count >= cap) return { ok: false, reason: 'hourly-cap' };
  // 대화 중에는 최소 간격을 30% 줄인다(사용자가 화면 얘기를 할 가능성이 높음).
  const gap = row.minGapMs * u.gapMul * (userActive ? 0.7 : 1);
  if (s.lastAnalysisAt && s.now - s.lastAnalysisAt < gap) return { ok: false, reason: 'min-gap' };
  if (s.trigger === 'event') {
    if ((s.magnitude || 0) < row.minMagnitude) return { ok: false, reason: 'small-change' };
    return { ok: true, reason: 'event' };
  }
  if (s.trigger === 'baseline') {
    if (!row.baselineMs) return { ok: false, reason: 'no-baseline' };
    if (!s.changedSinceAnalysis) return { ok: false, reason: 'unchanged' }; // 같은 화면을 다시 보내지 않음(무료 판단)
    if (s.lastAnalysisAt && s.now - s.lastAnalysisAt < row.baselineMs * u.gapMul) return { ok: false, reason: 'baseline-wait' };
    return { ok: true, reason: 'baseline' };
  }
  return { ok: false, reason: 'unknown-trigger' };
}

/**
 * 관찰 결과를 바탕으로 화면 자발 반응을 시도할지(LLM에 말 만들기 요청) 결정.
 * 최종 허용 여부(집중 모드·한도·대화 중)는 proactive.gate가 다시 확인한다.
 */
function shouldReact(s) {
  const row = rowFor(s.level);
  if (s.level === 0) return { ok: false, reason: 'level0' };
  if (s.focusMode) return { ok: false, reason: 'focus' };
  if ((s.interest || 0) < row.speakInterest) return { ok: false, reason: 'not-interesting' };
  if (s.lastScreenSpokeAt && s.now - s.lastScreenSpokeAt < row.speakGapMs) return { ok: false, reason: 'speak-gap' };
  return { ok: true, reason: 'react' };
}

module.exports = { REACT_TABLE, USER_ACTIVE_MS, rowFor, usageScale, shouldAnalyze, shouldReact };
