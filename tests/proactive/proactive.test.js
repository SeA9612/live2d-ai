'use strict';
// 먼저 말 걸기 스케줄러 모의 시간 시뮬레이션(node:test, 가짜 시계·고정 난수).
// 실제 LLM은 호출하지 않는다. 결과 표는 `node --test tests/proactive/` 출력에 찍힌다.
const test = require('node:test');
const assert = require('node:assert');
const { createProactivePolicy, PROACTIVE_TABLE, followUpDelayMs, ANSWER_WINDOW_MS } = require('../../app/main/proactive/policy');

const MIN = 60_000;
const HOUR = 60 * MIN;
const TICK = 30_000;

function seeded(seed) {
  let x = seed >>> 0;
  return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 2 ** 32; };
}

/**
 * hours 동안 시뮬레이션.
 * pattern.answerProb: 먼저 한 말(또는 추가 확인)에 답할 확률, answerDelayMs: 답하기까지 걸리는 시간
 * pattern.userChatEveryMs: 사용자가 스스로 말을 거는 평균 간격(0이면 없음)
 */
function simulate({ level, followUp = 0.5, hours = 8, pattern, seed = 1, hour = 14, focusMode = false, blocked = null }) {
  const rng = seeded(seed);
  const userRng = seeded(seed + 1000);
  const p = createProactivePolicy({ rng });
  let t = 0;
  const end = hours * HOUR;
  const out = { proactive: 0, followup: 0, answered: 0, followupsPerProactive: [], times: [] };
  const scheduled = []; // { at, fn }
  let curFollowups = 0;
  let nextUserChat = pattern.userChatEveryMs ? -Math.log(1 - userRng()) * pattern.userChatEveryMs : Infinity;
  while (t < end) {
    t += TICK;
    for (const s of scheduled.filter((x) => x.at <= t)) { s.fn(s.at); }
    for (let i = scheduled.length - 1; i >= 0; i--) if (scheduled[i].at <= t) scheduled.splice(i, 1);
    if (t >= nextUserChat) {
      p.onUserActivity(t); p.onReply(t + 5000);
      nextUserChat = t + -Math.log(1 - userRng()) * pattern.userChatEveryMs;
    }
    const a = p.tick({ now: t, tickMs: TICK, level, followUp, focusMode, blocked, busy: false, hour });
    if (!a) continue;
    if (a.kind === 'proactive') {
      if (curFollowups || out.proactive) out.followupsPerProactive.push(curFollowups);
      curFollowups = 0;
      out.proactive++;
      out.times.push(t);
      p.onSpoken('proactive', t);
    } else {
      out.followup++;
      curFollowups++;
      p.onSpoken('followup', t);
    }
    if (userRng() < pattern.answerProb) {
      out.answered++;
      scheduled.push({ at: t + pattern.answerDelayMs, fn: (at) => { p.onUserActivity(at); p.onReply(at + 5000); } });
    }
  }
  out.followupsPerProactive.push(curFollowups);
  out.perHour = out.proactive / hours;
  out.state = p.state();
  return out;
}

const PATTERNS = {
  '항상 대답(1분 뒤)': { answerProb: 1, answerDelayMs: MIN },
  '반쯤 대답': { answerProb: 0.5, answerDelayMs: 2 * MIN },
  '전혀 대답 안 함': { answerProb: 0, answerDelayMs: 0 },
  '스스로 자주 대화(평균 15분)+항상 대답': { answerProb: 1, answerDelayMs: MIN, userChatEveryMs: 15 * MIN },
};
const LEVELS = [0, 2.5, 5, 7.5, 10];

test('시뮬레이션: 단계별·응답 패턴별 시간당 먼저 말 걸기 횟수(8시간, 낮 시간대, 3개 시드 평균)', () => {
  const rows = [];
  const res = {};
  for (const [name, pattern] of Object.entries(PATTERNS)) {
    res[name] = {};
    for (const level of LEVELS) {
      let ph = 0; let fu = 0;
      for (const seed of [1, 2, 3]) { const r = simulate({ level, pattern, seed }); ph += r.perHour; fu += r.followup; }
      res[name][level] = { perHour: ph / 3, followups: fu / 3 };
    }
    rows.push(`${name.padEnd(28)} ` + LEVELS.map((l) => `${String(l).padStart(4)}: ${res[name][l].perHour.toFixed(2)}/h (확인 ${res[name][l].followups.toFixed(1)})`).join(' | '));
  }
  console.log('\n[먼저 말 걸기 시간당 횟수, followUp=0.5]\n' + rows.join('\n'));

  for (const name of Object.keys(PATTERNS)) {
    assert.equal(res[name][0].perHour, 0, '0단계는 절대 말하지 않음');
    for (const level of LEVELS.slice(1)) {
      const cap = 60 / (PROACTIVE_TABLE[level].minGapMs / MIN);
      assert.ok(res[name][level].perHour <= cap + 1e-9, `${name} ${level}: 최소 간격 상한 ${cap}/h 초과`);
    }
  }
  const resp = res['항상 대답(1분 뒤)'];
  assert.ok(resp[2.5].perHour < resp[5].perHour && resp[5].perHour < resp[7.5].perHour && resp[7.5].perHour < resp[10].perHour, '단계가 높을수록 더 자주');
  for (const level of LEVELS.slice(1)) {
    assert.ok(res['전혀 대답 안 함'][level].perHour < resp[level].perHour, `무시당하면 빈도가 줄어야 함 (level ${level})`);
  }
  // 대답하지 않는 사용자: 10단계라도 시간당 3회 이하로 물러난다
  assert.ok(res['전혀 대답 안 함'][10].perHour <= 3, `무시 시 10단계 ${res['전혀 대답 안 함'][10].perHour}`);
});

test('추가 확인: 먼저 한 말 하나당 최대 1번, followUp=0이면 없음, 대답하면 없음', () => {
  const never = PATTERNS['전혀 대답 안 함'];
  for (const f of [0, 0.25, 0.5, 1]) {
    const r = simulate({ level: 10, followUp: f, pattern: never, hours: 8 });
    assert.ok(r.followupsPerProactive.every((n) => n <= 1), '같은 말에 두 번 이상 확인하지 않음');
    if (f === 0) assert.equal(r.followup, 0);
    console.log(`[추가 확인] followUp=${f}: 먼저 말 ${r.proactive}회, 추가 확인 ${r.followup}회, 무시 누적 ${r.state.ignoredStreak}`);
  }
  const answered = simulate({ level: 10, followUp: 1, pattern: PATTERNS['항상 대답(1분 뒤)'] });
  assert.equal(answered.followup, 0, '바로 대답하면 추가 확인 없음');
});

test('추가 확인 시점과 그 뒤의 물러남', () => {
  const p = createProactivePolicy({ rng: () => 0 }); // 항상 확률 통과
  const c = (now) => ({ now, tickMs: TICK, level: 10, followUp: 1, focusMode: false, blocked: null, busy: false, hour: 14 });
  let t = 3 * HOUR;
  let a = null;
  while (!a) { t += TICK; a = p.tick(c(t)); }
  assert.equal(a.kind, 'proactive');
  p.onSpoken('proactive', t);
  const spokeAt = t;
  a = null;
  while (!a) { t += TICK; a = p.tick(c(t)); }
  assert.equal(a.kind, 'followup');
  assert.ok(t - spokeAt >= followUpDelayMs(1), '적극 설정이어도 2분은 기다림');
  p.onSpoken('followup', t);
  const fuAt = t;
  // 추가 확인 후에는 새 말도 다른 확인도 하지 않고 기다린다
  let next = null;
  while (!next) { t += TICK; next = p.tick(c(t)); }
  assert.equal(next.kind, 'proactive');
  assert.ok(t - fuAt >= ANSWER_WINDOW_MS, '대답 대기 시간 동안 조용히 기다림');
  assert.equal(p.state().ignoredStreak, 2, '확인에도 대답이 없으면 크게 물러남');
  assert.ok(t - spokeAt >= 4 * PROACTIVE_TABLE[10].minGapMs, '다음 말은 최소 간격의 4배 이후');
});

test('집중 모드·한도 차단·바쁨이면 절대 말하지 않음, 밤에는 줄어듦', () => {
  const pat = PATTERNS['항상 대답(1분 뒤)'];
  assert.equal(simulate({ level: 10, pattern: pat, focusMode: true }).proactive, 0);
  assert.equal(simulate({ level: 10, pattern: pat, blocked: 'rate_limited' }).proactive, 0);
  const day = simulate({ level: 7.5, pattern: pat, hour: 14, seed: 7 }).proactive;
  const night = simulate({ level: 7.5, pattern: pat, hour: 2, seed: 7 }).proactive;
  assert.ok(night < day, `밤 ${night} < 낮 ${day}`);
  const p = createProactivePolicy({ rng: () => 0 });
  assert.equal(p.tick({ now: 5 * HOUR, tickMs: TICK, level: 10, followUp: 1, busy: true, hour: 14 }), null);
});

test('고정 간격이 아님: 발화 간격이 흩어진다', () => {
  const r = simulate({ level: 7.5, pattern: PATTERNS['항상 대답(1분 뒤)'], hours: 24, seed: 11 });
  const gaps = r.times.slice(1).map((x, i) => x - r.times[i]);
  const uniq = new Set(gaps.map((g) => Math.round(g / MIN)));
  assert.ok(uniq.size >= 4, `간격 종류 ${uniq.size}`);
  assert.ok(Math.min(...gaps) >= PROACTIVE_TABLE[7.5].minGapMs);
});
