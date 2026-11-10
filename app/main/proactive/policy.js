'use strict';
// 먼저 말 걸기 스케줄러(순수 로직 — 시계·난수를 주입받아 모의 시간으로 시험 가능).
//
// 정해진 시간마다 말하지 않는다. 시간 값은 "이보다 자주 말하지 않는다"는 최소 간격이다.
// 최소 간격·최소 침묵이 지난 뒤에는 매 확인(tick)마다 확률적으로 말할지 정하며(평균 추가 대기 meanExtraMs),
// 그 확률은 시간대·사용자의 최근 응답 여부·화면 상황에 따라 달라진다.
//
// 추가 확인("많이 바빠?"): 먼저 한 말에 답이 없으면 followUp(0~1) 확률로 한 번만 확인하고 기다린다.
// 확인에도 답이 없으면 더 크게 물러난다(무시 횟수 +2). 같은 말에 두 번 이상 확인하지 않는다.

const MIN = 60_000;

// 먼저 말 걸기 단계별 표(0은 끔). 시간당 최대 횟수 ≈ 60 / minGap.
const PROACTIVE_TABLE = {
  0:   null,
  2.5: { minGapMs: 45 * MIN, minSilenceMs: 15 * MIN, meanExtraMs: 30 * MIN },
  5:   { minGapMs: 20 * MIN, minSilenceMs: 8 * MIN,  meanExtraMs: 15 * MIN },
  7.5: { minGapMs: 10 * MIN, minSilenceMs: 4 * MIN,  meanExtraMs: 8 * MIN },
  10:  { minGapMs: 4 * MIN,  minSilenceMs: 2 * MIN,  meanExtraMs: 4 * MIN },
};

const ANSWER_WINDOW_MS = 10 * MIN;   // 이 시간 안에 사용자 입력이 있으면 "응답함"
const MAX_BACKOFF_STEPS = 3;         // 무시가 쌓이면 간격 최대 2^3 = 8배
const SPONT_SPACING_MS = 90_000;     // 종류와 관계없이 자발 발화 사이 최소 90초
const USER_TALKING_MS = 20_000;      // 최근 20초 안에 사용자 입력/음성이 있으면 끼어들지 않음

function followUpDelayMs(f) { return Math.round((6 - 4 * f) * MIN); } // 적극 2분 ~ 소극 6분
function followUpProb(f) { return Math.max(0, Math.min(1, f)) * 0.8; } // 적극이어도 "가끔"(최대 80%)

// 시간대: 밤(0~7시)에는 간격 2배·확률 절반, 아침(7~9시)은 간격 1.5배
function timeOfDay(hour) {
  if (hour >= 0 && hour < 7) return { gapMul: 2, pMul: 0.5, label: '늦은 밤' };
  if (hour < 9) return { gapMul: 1.5, pMul: 0.8, label: '아침' };
  if (hour < 12) return { gapMul: 1, pMul: 1, label: '오전' };
  if (hour < 18) return { gapMul: 1, pMul: 1, label: '오후' };
  if (hour < 22) return { gapMul: 1, pMul: 1.1, label: '저녁' };
  return { gapMul: 1.2, pMul: 0.8, label: '밤' };
}

function createProactivePolicy({ rng = Math.random } = {}) {
  const st = {
    lastSpontaneousAt: 0,  // 모든 자발 발화(proactive·screen·followup)
    lastProactiveAt: 0,
    lastAttemptAt: 0,      // LLM이 PASS로 답한 시도 포함
    lastUserAt: 0,
    lastReplyAt: 0,
    ignoredStreak: 0,
    pending: null,         // { at, followUpDecided, followUpAt }
    history: [],           // { t, kind, answered }
  };

  function onUserActivity(t) {
    st.lastUserAt = Math.max(st.lastUserAt, t);
    if (st.pending) {
      st.history.push({ t: st.pending.at, kind: 'proactive', answered: true });
      st.pending = null;
      st.ignoredStreak = 0; // 대답해 주면 원래 빈도로
    }
  }

  function onReply(t) { st.lastReplyAt = Math.max(st.lastReplyAt, t); }

  function onSpoken(kind, t) {
    st.lastSpontaneousAt = t;
    if (kind === 'proactive') {
      st.lastProactiveAt = t;
      st.pending = { at: t, followUpDecided: false, followUpAt: 0 };
    } else if (kind === 'followup' && st.pending) {
      st.pending.followUpAt = t;
    }
  }

  // LLM이 PASS(할 말 없음)했거나 실패: 바로 다시 묻지 않도록 시도 시각만 기록
  function onAttempt(kind, t) { st.lastAttemptAt = t; if (kind === 'followup' && st.pending) st.pending.followUpDecided = true; }

  function gapFor(row, tod) {
    return row.minGapMs * 2 ** Math.min(st.ignoredStreak, MAX_BACKOFF_STEPS) * tod.gapMul;
  }

  /**
   * 주기 확인. c = { now, tickMs, level, followUp, focusMode, blocked, busy, hour, screenNovel }
   * 반환: null | { kind: 'proactive'|'followup', reason }
   */
  function tick(c) {
    const t = c.now;
    // 미응답 처리(설정과 무관하게 진행해야 기록이 맞다)
    if (st.pending) {
      const p = st.pending;
      const since = t - (p.followUpAt || p.at);
      if (since >= ANSWER_WINDOW_MS) {
        st.history.push({ t: p.at, kind: 'proactive', answered: false, followedUp: Boolean(p.followUpAt) });
        st.ignoredStreak += p.followUpAt ? 2 : 1;
        st.pending = null;
      }
    }
    const row = PROACTIVE_TABLE[c.level];
    if (!row) return null;                       // 0단계: 끔
    if (c.focusMode) return null;                // 집중 모드: 먼저 말하지 않음
    if (c.blocked) return null;                  // 한도·로그아웃: 호출하지 않음
    if (c.busy) return null;                     // 대화·재생 중
    if (t - st.lastUserAt < USER_TALKING_MS) return null;
    if (t - st.lastSpontaneousAt < SPONT_SPACING_MS) return null;

    // 추가 확인: 미응답인 먼저 한 말이 있으면 새 화제를 꺼내지 않는다
    if (st.pending) {
      const p = st.pending;
      if (!p.followUpDecided && !p.followUpAt && t - p.at >= followUpDelayMs(c.followUp)) {
        p.followUpDecided = true;
        if (c.followUp > 0 && rng() < followUpProb(c.followUp)) return { kind: 'followup', reason: 'no-answer' };
      }
      return null;
    }

    const tod = timeOfDay(c.hour);
    const gap = gapFor(row, tod);
    if (t - Math.max(st.lastProactiveAt, st.lastSpontaneousAt) < gap) return null;
    if (t - st.lastAttemptAt < gap / 2) return null;
    if (t - Math.max(st.lastUserAt, st.lastReplyAt) < row.minSilenceMs) return null;
    // 확률적 대기(지수 분포): 평균 meanExtraMs 뒤에 말한다. 화면에 새로운 것이 있으면 조금 더 빨리.
    let p = (c.tickMs || 30_000) / row.meanExtraMs;
    p *= tod.pMul;
    if (c.screenNovel) p *= 1.3;
    p /= 2 ** Math.min(st.ignoredStreak, MAX_BACKOFF_STEPS);
    if (rng() < Math.min(1, p)) return { kind: 'proactive', reason: 'silence' };
    return null;
  }

  return {
    tick, onUserActivity, onReply, onSpoken, onAttempt,
    state: () => ({ ...st, pending: st.pending && { ...st.pending }, history: st.history.slice(-20) }),
  };
}

module.exports = {
  PROACTIVE_TABLE, ANSWER_WINDOW_MS, SPONT_SPACING_MS, USER_TALKING_MS,
  followUpDelayMs, followUpProb, timeOfDay, createProactivePolicy,
};
