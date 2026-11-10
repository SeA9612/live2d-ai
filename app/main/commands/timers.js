'use strict';
// 타이머 관리. 프로그램이 켜져 있는 동안만 유지된다(저장하지 않음 — 다시 켜면 사라짐).
// deps: { now, setTimeout, clearTimeout, onFire(timer) }
const { formatDuration } = require('./duration');

const MAX_TIMERS = 20;
const MAX_MS = 24 * 3_600_000;
const MIN_MS = 1000;

function createTimers({ now = Date.now, setTimeout: st = setTimeout, clearTimeout: ct = clearTimeout, onFire = () => {} } = {}) {
  const timers = new Map(); // id → { id, ms, label, endsAt, handle }
  let seq = 0;

  function pub(t) {
    return { id: t.id, ms: t.ms, label: t.label, endsAt: t.endsAt, remainingMs: Math.max(0, t.endsAt - now()), text: describe(t) };
  }

  function describe(t) {
    return t.label ? `${t.label} ${formatDuration(t.ms)}` : formatDuration(t.ms);
  }

  function add(ms, label = null) {
    if (!Number.isFinite(ms) || ms < MIN_MS) throw Object.assign(new Error('너무 짧은 시간이에요'), { code: 'too_short' });
    if (ms > MAX_MS) throw Object.assign(new Error('24시간까지만 맞출 수 있어요'), { code: 'too_long' });
    if (timers.size >= MAX_TIMERS) throw Object.assign(new Error(`타이머는 ${MAX_TIMERS}개까지예요`), { code: 'too_many' });
    const id = `t${++seq}`;
    const t = { id, ms, label: label || null, endsAt: now() + ms, handle: null };
    t.handle = st(() => {
      timers.delete(id);
      try { onFire(pub(t)); } catch (err) { console.error('[commands] 타이머 알림 실패', err); }
    }, ms);
    if (t.handle && typeof t.handle.unref === 'function') t.handle.unref();
    timers.set(id, t);
    return pub(t);
  }

  function cancel(id) {
    const t = timers.get(id);
    if (!t) return null;
    ct(t.handle);
    timers.delete(id);
    return pub(t);
  }

  function cancelAll() {
    const out = [];
    for (const id of [...timers.keys()]) out.push(cancel(id));
    return out;
  }

  // 길이·이름으로 찾기
  function find({ ms = null, label = null } = {}) {
    return list().filter((t) => (ms == null || t.ms === ms) && (!label || (t.label && t.label.includes(label))));
  }

  function list() {
    return [...timers.values()].sort((a, b) => a.endsAt - b.endsAt).map(pub);
  }

  return { add, cancel, cancelAll, find, list, describe: (t) => t.text, size: () => timers.size };
}

module.exports = { createTimers, MAX_TIMERS, MAX_MS };
