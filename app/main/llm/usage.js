'use strict';
// 사용량(구독 한도) 판정과 개발용 한도 오류 기록.
// usage 형식(두 서비스 공통):
//  { windowPct, weeklyPct, windowResetsAt, weeklyResetsAt (ms), hardLimited, billingRisk, reason, updatedAt, source }
const fs = require('fs');
const path = require('path');

// 자발 발화(먼저 말 걸기·화면 반응·후속 질문)는 여유가 있을 때만
const SOFT_PURPOSES = new Set(['proactive', 'screen', 'followup']);
const SOFT_WEEKLY_PCT = 80;
const SOFT_WINDOW_PCT = 95;

const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const secToMs = (s) => (typeof s === 'number' && s > 0 ? (s < 1e12 ? s * 1000 : s) : null);

/** Codex account/rateLimits/read 응답 → usage */
function fromCodexRateLimits(rl) {
  if (!rl) return null;
  const snap = rl.rateLimits || rl;
  const primary = snap.primary || null;   // 5시간 창
  const secondary = snap.secondary || null; // 주간 창
  const credits = snap.credits || null;
  const wins = [primary, secondary].filter(Boolean);
  const maxPct = Math.max(0, ...wins.map((w) => w.usedPercent || 0));
  const creditBalance = credits ? Number(credits.balance || 0) : 0;
  const hasPaidCredits = Boolean(credits && (credits.unlimited || (credits.hasCredits && creditBalance > 0)));
  let hardLimited = false;
  let billingRisk = false;
  let reason = null;
  if (rl.ordinaryUsageAllowed === false) { hardLimited = true; reason = '포함 사용량 소진(ordinaryUsageAllowed=false)'; }
  if (snap.rateLimitReachedType) { hardLimited = true; reason = `한도 도달(${snap.rateLimitReachedType})`; }
  if (snap.individualLimit && snap.individualLimit.remainingPercent <= 0) { hardLimited = true; reason = '개별 사용 한도 도달'; }
  if (maxPct >= 100) { hardLimited = true; reason = reason || '사용량 100%'; }
  // 크레딧이 있으면 포함 한도를 넘긴 사용분이 크레딧(유료)에서 빠질 수 있다 → 한도 근처에서 멈춘다.
  if (hasPaidCredits && (maxPct >= 90 || hardLimited)) { billingRisk = true; reason = `크레딧 차감 가능 구간(사용량 ${maxPct}%)`; }
  return {
    windowPct: pct(primary && primary.usedPercent),
    weeklyPct: pct(secondary && secondary.usedPercent),
    windowResetsAt: secToMs(primary && primary.resetsAt),
    weeklyResetsAt: secToMs(secondary && secondary.resetsAt),
    credits: credits ? { hasCredits: !!credits.hasCredits, balance: credits.balance ?? null, unlimited: !!credits.unlimited } : null,
    hardLimited, billingRisk, reason,
    updatedAt: Date.now(), source: 'codex.rateLimits',
  };
}

/** Claude stream-json rate_limit_event.rate_limit_info → usage (이전 값과 병합) */
function fromClaudeRateLimit(info, prev) {
  if (!info) return prev || null;
  const w = info.unifiedWindows || {};
  const five = w.five_hour || (info.rateLimitType === 'five_hour' ? info : null);
  const week = w.seven_day || w.seven_day_opus || w.seven_day_sonnet || (info.rateLimitType === 'seven_day' ? info : null);
  const toPct = (x) => (x && typeof x.utilization === 'number' ? pct(x.utilization * 100) : null);
  const statuses = [info.status, ...Object.values(w).map((x) => x && x.status)].filter(Boolean);
  let hardLimited = statuses.some((s) => s !== 'allowed' && s !== 'allowed_warning');
  let billingRisk = false;
  let reason = hardLimited ? `한도 상태 ${statuses.find((s) => s !== 'allowed' && s !== 'allowed_warning')}` : null;
  const maxPct = Math.max(0, ...Object.values(w).map((x) => (x && typeof x.utilization === 'number' ? x.utilization * 100 : 0)));
  if (info.isUsingOverage) { billingRisk = true; reason = '추가 사용량(Extra usage) 사용 중'; }
  // 추가 사용량이 켜져 있으면 한도를 넘는 순간 과금된다 → 한도 근처에서 멈춘다.
  const overageOn = info.overageStatus && info.overageStatus !== 'rejected' && info.overageStatus !== 'disabled';
  if (overageOn && (maxPct >= 90 || hardLimited)) { billingRisk = true; reason = `추가 사용량 켜짐(${info.overageStatus}) + 사용량 ${Math.round(maxPct)}%`; }
  return {
    windowPct: five ? toPct(five) : prev ? prev.windowPct : null,
    weeklyPct: week ? toPct(week) : prev ? prev.weeklyPct : null,
    windowResetsAt: secToMs(five && five.resetsAt) || (prev && prev.windowResetsAt) || null,
    weeklyResetsAt: secToMs(week && week.resetsAt) || (prev && prev.weeklyResetsAt) || null,
    overage: { status: info.overageStatus || null, using: !!info.isUsingOverage },
    hardLimited, billingRisk, reason,
    resetsAt: secToMs(info.resetsAt),
    updatedAt: Date.now(), source: 'claude.rate_limit_event',
  };
}

/**
 * 호출 전 판정. 통과면 null, 거부면 { kind, message, soft }.
 * 한도 리셋 시각이 지났으면 막지 않는다(다음 응답·조회로 다시 갱신됨).
 */
function evaluate(usage, purpose, now = Date.now()) {
  if (!usage) return null;
  if (usage.billingRisk) return { kind: 'billing_risk', message: `추가 비용 위험으로 중지: ${usage.reason || ''}`.trim(), soft: false };
  if (usage.hardLimited) {
    const until = [usage.resetsAt, usage.windowResetsAt, usage.weeklyResetsAt].filter(Boolean);
    const passed = until.length && until.every((t) => t <= now);
    if (!passed) return { kind: 'rate_limited', message: `구독 한도 도달: ${usage.reason || ''}`.trim(), soft: false };
  }
  if (SOFT_PURPOSES.has(purpose)) {
    if ((usage.weeklyPct ?? 0) >= SOFT_WEEKLY_PCT) return { kind: 'rate_limited', message: `주간 사용량 ${usage.weeklyPct}% — 자발 발화·화면 반응을 쉬어요`, soft: true };
    if ((usage.windowPct ?? 0) >= SOFT_WINDOW_PCT) return { kind: 'rate_limited', message: `5시간 사용량 ${usage.windowPct}% — 자발 발화·화면 반응을 쉬어요`, soft: true };
  }
  return null;
}

/** 상태 표시용 한 단어 */
function stateOf({ loggedIn, usage, error }) {
  if (loggedIn === false) return 'logged_out';
  if (usage && (usage.hardLimited || usage.billingRisk)) return 'limited';
  if (usage && ((usage.weeklyPct ?? 0) >= SOFT_WEEKLY_PCT || (usage.windowPct ?? 0) >= SOFT_WINDOW_PCT)) return 'limited';
  if (error) return 'error';
  return 'ok';
}

/**
 * 처음 보는 한도/과금 관련 오류 원문을 개발 로그에 남긴다(보정용).
 * 위치: <실행 폴더>/logs/llm-limits.log (*.log 는 git 제외). 기억 폴더에는 쓰지 않는다.
 * 대화 내용은 쓰지 않고 오류 원문만(최대 2000자).
 */
function createDevLog(dir) {
  const file = dir ? path.join(dir, 'llm-limits.log') : null;
  const seen = new Set();
  const sig = (provider, kind, text) => `${provider}|${kind}|${String(text).replace(/\d+/g, '#').slice(0, 300)}`;
  if (file) {
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const r = JSON.parse(line); seen.add(sig(r.provider, r.kind, r.text)); } catch { /* 깨진 줄 무시 */ }
      }
    } catch { /* 파일 없음 */ }
  }
  return {
    file,
    record(provider, kind, text) {
      const s = sig(provider, kind, text);
      if (seen.has(s)) return false;
      seen.add(s);
      if (!file) return true;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), provider, kind, text: String(text).slice(0, 2000) }) + '\n');
      } catch { /* 로그 실패는 무시 */ }
      return true;
    },
  };
}

module.exports = { fromCodexRateLimits, fromClaudeRateLimit, evaluate, stateOf, createDevLog, SOFT_PURPOSES, SOFT_WEEKLY_PCT, SOFT_WINDOW_PCT };
