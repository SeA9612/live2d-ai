'use strict';
// 용도별 서비스 선택 + 사용량 확인 + 대체(폴백) 규칙.
//  - chat/summary/proactive/followup/handoff → llm.chatProvider, screen → llm.screenProvider
//  - 대체는 network/unavailable 일 때만, llm.allowedProviders 안의 다른 구독 서비스로.
//    rate_limited / logged_out / billing_risk 는 절대 대체하지 않는다(조용한 한도 소모·과금 경로 차단). 재시도도 없다.
const { LlmError, asLlmError } = require('./common');
const { evaluate, stateOf } = require('./usage');

const PURPOSES = ['chat', 'summary', 'proactive', 'screen', 'followup', 'handoff'];
const PROVIDERS = ['claude', 'codex'];
const FALLBACK_KINDS = new Set(['network', 'unavailable']);

const DEFAULTS = {
  'llm.chatProvider': 'claude',
  'llm.screenProvider': 'claude',
  'llm.allowedProviders': ['claude', 'codex'],
};

function readSetting(settings, key) {
  let v;
  try { v = settings && settings.get ? settings.get(key) : undefined; } catch { v = undefined; }
  return v === undefined || v === null ? DEFAULTS[key] : v;
}

function routeFor(purpose, settings) {
  let allowed = readSetting(settings, 'llm.allowedProviders');
  if (!Array.isArray(allowed)) allowed = DEFAULTS['llm.allowedProviders'];
  allowed = allowed.filter((p) => PROVIDERS.includes(p));
  const key = purpose === 'screen' ? 'llm.screenProvider' : 'llm.chatProvider';
  let primary = readSetting(settings, key);
  if (!PROVIDERS.includes(primary)) primary = DEFAULTS[key];
  if (!allowed.length) return [];
  if (!allowed.includes(primary)) primary = allowed[0];
  return [primary, ...allowed.filter((p) => p !== primary)];
}

/**
 * @param {object} o
 * @param {{claude, codex}} o.providers  prepare()/getUsage()/chat()/status()/close() 를 가진 객체
 * @param {object} o.settings
 * @param {(ev) => void} [o.emitStatus]  llm.status 이벤트
 */
function createRouter({ providers, settings, emitStatus = () => {} }) {
  const last = {}; // provider → 직전 상태 JSON (변경 시에만 이벤트)
  const lastErr = {};

  function publish(name, extra = {}) {
    const p = providers[name];
    if (!p) return;
    const auth = name === 'claude' ? p.auth : p.account;
    const usage = p.getUsage ? p.getUsage() : null;
    const ev = {
      provider: name,
      state: stateOf({ loggedIn: auth ? auth.loggedIn : undefined, usage, error: lastErr[name] }),
      usage: usage ? {
        windowPct: usage.windowPct, weeklyPct: usage.weeklyPct,
        windowResetsAt: usage.windowResetsAt, weeklyResetsAt: usage.weeklyResetsAt,
        hardLimited: usage.hardLimited, billingRisk: usage.billingRisk, reason: usage.reason,
      } : null,
      ...extra,
    };
    if (auth && auth.ok === false && auth.kind === 'billing_risk') ev.state = 'limited';
    const key = JSON.stringify({ s: ev.state, u: ev.usage, e: lastErr[name] || null });
    if (last[name] === key) return;
    last[name] = key;
    emitStatus(ev);
  }

  async function chat(opts = {}) {
    const purpose = PURPOSES.includes(opts.purpose) ? opts.purpose : 'chat';
    const order = routeFor(purpose, settings).filter((n) => providers[n]);
    if (!order.length) throw new LlmError('unavailable', '사용하도록 허용된 AI 서비스가 없어요(설정 > AI 연결)');
    let lastError = null;
    for (let i = 0; i < order.length; i++) {
      const name = order[i];
      const p = providers[name];
      try {
        if (opts.signal && opts.signal.aborted) throw new LlmError('cancelled', '요청 취소됨');
        await p.prepare();
        const refusal = evaluate(p.getUsage(), purpose);
        if (refusal) throw new LlmError(refusal.kind, refusal.message, { soft: refusal.soft, provider: name });
        const res = await p.chat({ system: opts.system, messages: opts.messages, images: opts.images, signal: opts.signal, timeoutMs: opts.timeoutMs });
        lastErr[name] = null;
        publish(name);
        return { text: res.text, provider: res.provider || name, model: res.model, usage: res.usage, fallbackFrom: i > 0 ? order[0] : undefined };
      } catch (e) {
        const err = asLlmError(e);
        if (!err.provider) err.provider = name;
        if (opts.signal && opts.signal.aborted && err.kind !== 'timeout') {
          const r = opts.signal.reason;
          throw new LlmError(r === 'timeout' || (r && r.kind === 'timeout') ? 'timeout' : 'cancelled', err.message, { provider: name });
        }
        if (!['cancelled', 'timeout'].includes(err.kind) && !err.soft) lastErr[name] = err.kind;
        publish(name);
        lastError = err;
        if (i < order.length - 1 && FALLBACK_KINDS.has(err.kind)) continue;
        throw err;
      }
    }
    throw lastError || new LlmError('unavailable', 'AI 서비스 없음');
  }

  return { chat, publish, routeFor: (purpose) => routeFor(purpose, settings) };
}

module.exports = { createRouter, routeFor, PURPOSES, PROVIDERS, DEFAULTS };
