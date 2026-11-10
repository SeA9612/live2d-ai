'use strict';
// 가짜 자식 프로세스: Claude stream-json / Codex app-server 흉내. 실제 모델 호출 없음.
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');

class FakeChild extends EventEmitter {
  constructor(file, args, opts, onLine) {
    super();
    this.file = file;
    this.args = args;
    this.opts = opts;
    this.killed = false;
    this.lines = [];
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    const self = this;
    let buf = '';
    this.stdin = new Writable({
      write(chunk, _enc, cb) {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let m;
          try { m = JSON.parse(line); } catch { m = line; }
          self.lines.push(m);
          if (!self.killed) onLine(m, self);
        }
        cb();
      },
      final(cb) { self.emit('stdinEnd'); cb(); },
    });
  }

  send(obj) { if (!this.killed) this.stdout.write(JSON.stringify(obj) + '\n'); }

  kill() {
    if (this.killed) return;
    this.killed = true;
    setImmediate(() => this.emit('exit', null, 'SIGTERM'));
  }
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/**
 * Claude 가짜. behavior(msg, child, n) 가 이벤트를 보낸다. n = 이 가짜 집합에서 몇 번째 요청인지.
 * 반환: { spawnFn, children }
 */
function fakeClaude(behavior) {
  const children = [];
  let n = 0;
  const spawnFn = (file, args, opts) => {
    const c = new FakeChild(file, args, opts, (m, child) => {
      if (m && m.type === 'user') behavior(m, child, n++);
    });
    children.push(c);
    return c;
  };
  return { spawnFn, children };
}

function claudeOk(text, { rateLimit, apiKeySource = 'none', delayMs = 0, fast } = {}) {
  return async (_m, c) => {
    c.send({ type: 'system', subtype: 'init', apiKeySource, model: 'claude-haiku-test', fast_mode_state: fast });
    if (rateLimit) c.send({ type: 'rate_limit_event', rate_limit_info: rateLimit });
    for (const ch of [...text]) {
      if (delayMs) await tick(delayMs);
      c.send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ch } } });
    }
    if (delayMs) await tick(delayMs);
    c.send({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 10, output_tokens: 5 } });
  };
}

function okAuth(over = {}) {
  return async () => ({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max', planTier: 'max_5x', loginExpiresAt: new Date(Date.now() + 864e5).toISOString(), ...over }), stderr: '' });
}

/**
 * Codex app-server 가짜.
 * opts.rateLimits: account/rateLimits/read 응답, opts.account: account/read 응답
 * opts.onTurn(threadId, turnId, child, params, n): 턴 진행 흉내
 */
function fakeCodex(opts = {}) {
  const children = [];
  const calls = [];
  let threadN = 0;
  let turnN = 0;
  const spawnFn = (file, args, sopts) => {
    const c = new FakeChild(file, args, sopts, (m, child) => {
      if (!m || !m.method) return;
      calls.push(m);
      const reply = (result) => child.send({ id: m.id, result });
      switch (m.method) {
        case 'initialize': return reply({ userAgent: 'fake' });
        case 'initialized': return undefined;
        case 'account/read': return reply(opts.account || { account: { type: 'chatgpt', planType: 'plus', email: 'x@y.z' }, requiresOpenaiAuth: true });
        case 'account/rateLimits/read': return reply(opts.rateLimits || { rateLimits: { primary: { usedPercent: 10, resetsAt: 9999999999 }, secondary: { usedPercent: 20, resetsAt: 9999999999 }, credits: { hasCredits: false, unlimited: false, balance: '0' } }, ordinaryUsageAllowed: true });
        case 'thread/start': {
          const id = `th-${++threadN}`;
          return reply({ thread: { id }, serviceTier: opts.serviceTier ?? null });
        }
        case 'turn/start': {
          const turnId = `tu-${++turnN}`;
          reply({ turn: { id: turnId, status: 'inProgress' } });
          const n = turnN - 1;
          setImmediate(() => {
            child.send({ method: 'turn/started', params: { threadId: m.params.threadId, turn: { id: turnId } } });
            (opts.onTurn || codexTurnOk('응답'))(m.params.threadId, turnId, child, m.params, n);
          });
          return undefined;
        }
        case 'turn/interrupt': return reply({});
        default: return child.send({ id: m.id, error: { code: -32601, message: `unknown ${m.method}` } });
      }
    });
    children.push(c);
    return c;
  };
  return { spawnFn, children, calls };
}

function codexTurnOk(text, { delayMs = 0 } = {}) {
  return async (threadId, turnId, c) => {
    for (const ch of [...text]) {
      if (delayMs) await tick(delayMs);
      c.send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: ch } });
    }
    c.send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  };
}

function settingsOf(values = {}) {
  return { get: (k) => values[k], values };
}

module.exports = { FakeChild, fakeClaude, claudeOk, okAuth, fakeCodex, codexTurnOk, settingsOf, tick };
