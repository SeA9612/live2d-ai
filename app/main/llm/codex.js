'use strict';
// Codex CLI 연결 (ChatGPT 구독 로그인 전용) — `codex app-server` (stdio JSON-RPC) 상주 프로세스.
//  - 기능·플러그인·MCP·웹검색·알림을 끄고 baseInstructions 로 시스템 프롬프트를 교체(오버헤드 ~70% 감소).
//  - 요청마다 새 ephemeral 스레드: 요청 간 상태 없음. 취소 = turn/interrupt + 그 스레드 출력 무시.
//  - 사용량은 account/rateLimits/read(모델 호출 없음)로 5분마다 갱신.
//  - 서비스 등급: turn 마다 serviceTierForTurn:"default"(표준 속도). Fast/priority 는 사용량 2배라 쓰지 않는다.
//  - 금지 호출: account/login/start(apiKey), account/rateLimitResetCredit/consume, 크레딧 구매 관련 전부.
//  - 이미지: Codex 는 파일 경로(localImage)를 요구 → os.tmpdir()에 임의 이름 임시 파일을 만들고 호출이 끝나면(finally) 즉시 지운다.
//    이 파일은 전달용 임시물이지 기록이 아니다. 프로젝트·기억 폴더에는 절대 쓰지 않는다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { LlmError, asLlmError, safeEnv, spawnJsonl, combineSignal } = require('./common');
const { composeCodexText, checkImages } = require('./prompt');
const { fromCodexRateLimits } = require('./usage');

const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'remote_plugin', 'multi_agent', 'image_generation',
  'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'hooks', 'tool_suggest', 'skill_search',
  'goals', 'sleep_tool', 'code_mode_host', 'workspace_dependencies', 'view_image', 'skill_mcp_dependency_install', 'shell_snapshot',
];
const USAGE_TTL_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 90_000;
const FORBIDDEN_METHODS = /rateLimitResetCredit|AddCredits|login\/start|chatgptAuthTokens/i;
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

function classifyRpcError(err) {
  const msg = (err && err.message) || JSON.stringify(err);
  if (/unauthori|not logged in|login required|401/i.test(msg)) return new LlmError('logged_out', msg);
  if (/credit|billing|purchase/i.test(msg)) return new LlmError('billing_risk', msg);
  if (/usage limit|rate limit|429/i.test(msg)) return new LlmError('rate_limited', msg);
  return new LlmError('unknown', msg);
}

function classifyTurnError(te) {
  const info = te && te.codexErrorInfo;
  const msg = (te && te.message) || 'Codex 응답 실패';
  const key = typeof info === 'string' ? info : info && Object.keys(info)[0];
  switch (key) {
    case 'usageLimitExceeded': case 'rateLimitExceeded': case 'sessionBudgetExceeded':
      return new LlmError('rate_limited', msg, { codexErrorInfo: info });
    case 'unauthorized': return new LlmError('logged_out', msg);
    case 'httpConnectionFailed': case 'responseStreamConnectionFailed': case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts': case 'serverOverloaded': case 'internalServerError':
      return new LlmError('network', msg, { codexErrorInfo: info });
    default:
      if (/credit|billing/i.test(msg)) return new LlmError('billing_risk', msg, { codexErrorInfo: info });
      if (/usage limit|rate limit/i.test(msg)) return new LlmError('rate_limited', msg, { codexErrorInfo: info });
      return new LlmError('unknown', msg, { codexErrorInfo: info });
  }
}

const riskyTier = (t) => Boolean(t) && /priority|fast/i.test(String(t));

class CodexProvider {
  /**
   * @param {object} o
   * @param {() => ({path,version,source}|null)} o.find
   * @param {() => string} [o.getModel]   기본 gpt-6-luna
   * @param {() => string} [o.getEffort]  기본 low
   * @param {string[]} [o.disableMcpServers]  ~/.codex/config.toml 에 정의된 MCP 서버(플러그인 제공 서버는 features.plugins=false 로 꺼짐)
   */
  constructor(o) {
    this.name = 'codex';
    this.find = o.find;
    this.getModel = o.getModel || (() => 'gpt-6-luna');
    this.getEffort = o.getEffort || (() => 'low');
    this.spawnFn = o.spawnFn;
    this.baseEnv = o.env || process.env;
    this.onUsage = o.onUsage || (() => {});
    this.onLimitText = o.onLimitText || (() => {});
    this.disableMcpServers = o.disableMcpServers || ['node_repl'];
    this.tmpDir = o.tmpDir || os.tmpdir();
    this.usageTtlMs = o.usageTtlMs ?? USAGE_TTL_MS;
    this.rpcTimeoutMs = o.rpcTimeoutMs ?? 20_000;
    this.h = null;
    this.starting = null;
    this.pending = new Map();
    this.nextId = 1;
    this.threadListeners = new Map(); // threadId → fn
    this.usage = null;
    this.account = null; // { loggedIn, ok, type, plan, kind, detail, checkedAt }
    this.closed = false;
    this.lastError = null;
    this.refreshTimer = null;
    this.exePath = null;
  }

  exe() { return this.find(); }

  _args() {
    const a = ['app-server', '--listen', 'stdio://'];
    for (const f of DISABLED_FEATURES) a.push('--disable', f);
    for (const s of this.disableMcpServers) a.push('-c', `mcp_servers.${s}.enabled=false`);
    a.push('-c', 'notify=[]', '-c', 'web_search="disabled"');
    return a;
  }

  async _ensure() {
    if (this.h && this.h.alive()) return;
    if (this.starting) return this.starting;
    if (this.closed) throw new LlmError('unavailable', '종료 중');
    const exe = this.exe();
    if (!exe) throw new LlmError('unavailable', 'Codex가 설치되어 있지 않아요');
    this.starting = (async () => {
      let stderr = '';
      const h = spawnJsonl(this.spawnFn, exe.path, this._args(), {
        cwd: this.tmpDir,
        env: safeEnv(this.baseEnv),
        onMessage: (m) => this._onMessage(m),
        onStderr: (t) => { stderr = (stderr + t).slice(-4000); },
        onExit: (code, sig) => {
          const err = sig === 'ENOENT'
            ? new LlmError('unavailable', 'Codex 실행 파일을 실행하지 못함')
            : new LlmError('unavailable', `codex app-server 종료 (code ${code})${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''}`);
          for (const r of this.pending.values()) r.rej(err);
          this.pending.clear();
          for (const fn of [...this.threadListeners.values()]) fn({ method: '__exit__', params: {}, error: err });
          this.threadListeners.clear();
          if (this.h === h) this.h = null;
          clearInterval(this.refreshTimer);
          this.refreshTimer = null;
        },
      });
      this.h = h;
      this.exePath = exe.path;
      await this._rpc('initialize', { clientInfo: { name: 'live2d_ai', title: 'Live2D AI', version: '0.1.0' } });
      this._notify('initialized', {});
      // 사용량 주기 갱신(모델 호출 없음). 프로세스가 살아 있는 동안만.
      this.refreshTimer = setInterval(() => { this.refreshUsage(true).catch(() => {}); }, this.usageTtlMs);
      if (this.refreshTimer.unref) this.refreshTimer.unref();
    })();
    try { await this.starting; } catch (e) {
      if (this.h) this.h.kill();
      this.h = null;
      throw asLlmError(e);
    } finally { this.starting = null; }
    return undefined;
  }

  _onMessage(m) {
    if (m.id != null && (m.result !== undefined || m.error !== undefined) && !m.method) {
      const r = this.pending.get(m.id);
      if (!r) return;
      this.pending.delete(m.id);
      if (m.error) r.rej(classifyRpcError(m.error)); else r.res(m.result);
      return;
    }
    if (m.id != null && m.method) {
      // 서버→클라이언트 요청(승인, 토큰 갱신 등)은 모두 거절. 토큰·자격 증명을 다루지 않는다.
      if (this.h) this.h.write({ id: m.id, error: { code: -32601, message: 'not supported by live2d-ai' } });
      return;
    }
    if (m.method === 'account/rateLimits/updated') {
      this._setUsage(m.params);
      return;
    }
    const p = m.params || {};
    const tid = p.threadId || (p.thread && p.thread.id) || (p.turn && p.turn.threadId);
    if (tid && this.threadListeners.has(tid)) this.threadListeners.get(tid)(m);
  }

  _rpc(method, params, timeoutMs = this.rpcTimeoutMs) {
    if (FORBIDDEN_METHODS.test(method)) return Promise.reject(new LlmError('billing_risk', `금지된 호출: ${method}`));
    return new Promise((res, rej) => {
      if (!this.h || !this.h.alive()) { rej(new LlmError('unavailable', 'codex app-server 꺼짐')); return; }
      const id = this.nextId++;
      const t = setTimeout(() => { this.pending.delete(id); rej(new LlmError('timeout', `${method} 응답 없음`)); }, timeoutMs);
      this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.h.write({ id, method, params });
    });
  }

  _notify(method, params) { if (this.h) this.h.write({ method, params }); }

  _setUsage(rl) {
    const u = fromCodexRateLimits(rl);
    if (!u) return;
    this.usage = u;
    if (u.hardLimited || u.billingRisk) this.onLimitText(u.billingRisk ? 'billing_risk' : 'rate_limited', JSON.stringify(rl).slice(0, 2000));
    this.onUsage(u);
  }

  /** account/read + account/rateLimits/read (둘 다 모델 호출 아님) */
  async refreshUsage(force = false) {
    if (!force && this.usage && this.account && Date.now() - this.usage.updatedAt < this.usageTtlMs) return this.usage;
    await this._ensure();
    const acct = await this._rpc('account/read', { refreshToken: false });
    const a = { checkedAt: Date.now() };
    if (!acct || !acct.account) Object.assign(a, { loggedIn: false, ok: false, kind: 'logged_out', detail: 'ChatGPT 로그인 필요' });
    else if (acct.account.type !== 'chatgpt') Object.assign(a, { loggedIn: true, ok: false, type: acct.account.type, kind: 'billing_risk', detail: `인증 방식 ${acct.account.type}는 API 과금 경로라 사용하지 않음` });
    else Object.assign(a, { loggedIn: true, ok: true, type: 'chatgpt', plan: acct.account.planType || null }); // 이메일은 보관하지 않는다
    this.account = a;
    if (a.ok) this._setUsage(await this._rpc('account/rateLimits/read', null));
    return this.usage;
  }

  async prepare() {
    if (!this.exe()) throw new LlmError('unavailable', 'Codex가 설치되어 있지 않아요');
    await this.refreshUsage(false);
    const a = this.account;
    if (!a || !a.ok) throw new LlmError((a && a.kind) || 'unknown', (a && a.detail) || 'Codex 사용 불가');
  }

  getUsage() { return this.usage; }

  _writeTempImages(imgs) {
    const files = [];
    try {
      for (const im of imgs) {
        const f = path.join(this.tmpDir, `l2d-img-${crypto.randomBytes(12).toString('hex')}.${EXT[im.mime] || 'jpg'}`);
        fs.writeFileSync(f, Buffer.from(im.base64, 'base64'), { flag: 'wx' });
        files.push(f);
      }
    } catch (e) {
      for (const f of files) { try { fs.rmSync(f, { force: true }); } catch { /* 무시 */ } }
      throw new LlmError('unknown', `이미지 임시 파일 생성 실패: ${e.message}`);
    }
    return files;
  }

  async chat({ system = '', messages = [], images = [], signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (this.closed) throw new LlmError('unavailable', '종료 중');
    const imgs = checkImages(images);
    const g = combineSignal(signal, timeoutMs);
    let files = [];
    let threadId = null;
    const model = this.getModel() || 'gpt-6-luna';
    const effort = this.getEffort() || 'low';
    const t0 = Date.now();
    try {
      if (g.signal.aborted) throw g.signal.reason;
      await this._ensure();
      const th = await this._rpc('thread/start', {
        ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', cwd: this.tmpDir, model,
        baseInstructions: system || '너는 사용자의 데스크톱 친구다. 한국어로 짧게 답한다. 도구를 쓰지 않는다.',
      });
      threadId = th && th.thread && th.thread.id;
      if (!threadId) throw new LlmError('unknown', 'Codex 스레드를 만들지 못함');
      if (riskyTier(th.serviceTier)) {
        this.onLimitText('billing_risk', `serviceTier=${th.serviceTier}`);
        throw new LlmError('billing_risk', `Codex가 빠른 등급(${th.serviceTier})으로 설정되어 있어 중지했어요(사용량 2배).`);
      }
      if (g.signal.aborted) throw g.signal.reason;
      files = this._writeTempImages(imgs);
      const input = [{ type: 'text', text: composeCodexText({ messages }) }];
      files.forEach((f, i) => {
        // 화면 팀: 이미지 이름표를 이미지 바로 앞 글로 붙인다
        const label = images[i] && images[i].label;
        if (label) input.push({ type: 'text', text: `[이미지 ${i + 1}: ${String(label).slice(0, 80)}]` });
        input.push({ type: 'localImage', path: f });
      });

      const out = await new Promise((resolve, reject) => {
        let text = '';
        let firstTokenMs = null;
        let usage = null;
        let turnId = null;
        let done = false;
        let interruptWanted = false;
        const interrupt = () => {
          if (turnId) this._rpc('turn/interrupt', { threadId, turnId }, 5000).catch(() => {});
          else interruptWanted = true;
        };
        const finish = (fn, v) => {
          if (done) return;
          done = true;
          // 이 스레드의 이후 출력은 버린다(재사용하지 않으므로 다음 요청에 섞이지 않음).
          this.threadListeners.delete(threadId);
          g.signal.removeEventListener('abort', onAbort);
          fn(v);
        };
        const onAbort = () => { interrupt(); finish(reject, g.signal.reason || new LlmError('cancelled', '요청 취소됨')); };
        g.signal.addEventListener('abort', onAbort, { once: true });
        this.threadListeners.set(threadId, (m) => {
          const p = m.params || {};
          if (m.method === '__exit__') return finish(reject, m.error || new LlmError('unavailable', 'codex 프로세스 종료'));
          if (m.method === 'turn/started') {
            turnId = (p.turn && p.turn.id) || turnId;
            if (interruptWanted) interrupt();
          } else if (m.method === 'item/agentMessage/delta') {
            if (firstTokenMs == null) firstTokenMs = Date.now() - t0;
            text += p.delta || '';
          } else if (m.method === 'thread/tokenUsage/updated') {
            usage = p.tokenUsage && (p.tokenUsage.last || p.tokenUsage.total);
          } else if (m.method === 'turn/completed') {
            const t = p.turn || {};
            if (t.status === 'completed') return finish(resolve, { text, firstTokenMs, usage });
            if (t.status === 'interrupted') return finish(reject, new LlmError('cancelled', '중단됨'));
            const e = classifyTurnError(t.error);
            if (e.kind === 'rate_limited' || e.kind === 'billing_risk') this.onLimitText(e.kind, JSON.stringify(t.error || {}).slice(0, 2000));
            return finish(reject, e);
          }
          return undefined;
        });
        this._rpc('turn/start', { threadId, input, model, effort, serviceTierForTurn: 'default' })
          .then((r) => {
            turnId = turnId || (r && r.turn && r.turn.id) || null;
            if (interruptWanted && turnId) interrupt();
          })
          .catch((e) => finish(reject, asLlmError(e)));
      });
      this.lastError = null;
      return {
        text: String(out.text || '').trim(),
        provider: 'codex',
        model,
        usage: {
          inputTokens: out.usage ? out.usage.inputTokens ?? out.usage.input_tokens ?? null : null,
          outputTokens: out.usage ? out.usage.outputTokens ?? out.usage.output_tokens ?? null : null,
          latencyMs: Date.now() - t0,
          firstTokenMs: out.firstTokenMs,
          limits: this.usage ? { windowPct: this.usage.windowPct, weeklyPct: this.usage.weeklyPct } : undefined,
        },
      };
    } catch (e) {
      const err = asLlmError(e);
      if (err.kind === 'logged_out') this.account = null;
      if (err.kind !== 'cancelled' && err.kind !== 'timeout') this.lastError = { kind: err.kind, message: err.message, at: Date.now() };
      throw err;
    } finally {
      g.dispose();
      if (threadId) this.threadListeners.delete(threadId);
      // 이미지 임시 파일은 호출이 끝나면 바로 지운다(기록 아님).
      for (const f of files) { try { fs.rmSync(f, { force: true }); } catch { /* 무시 */ } }
    }
  }

  async status({ refresh = false } = {}) {
    const exe = this.exe();
    let err = null;
    if (exe && (refresh || this.h)) {
      try { await this.refreshUsage(refresh); } catch (e) { err = asLlmError(e); }
    }
    const a = this.account;
    return {
      provider: 'codex',
      installed: Boolean(exe),
      path: exe ? exe.path : null,
      version: exe ? exe.version : null,
      running: Boolean(this.h && this.h.alive()),
      login: a ? { loggedIn: a.loggedIn, ok: a.ok, method: a.type || null, plan: a.plan || null, detail: a.detail || null } : null,
      usage: this.usage,
      usageNote: !this.h && !this.usage ? '아직 연결하지 않았어요. "다시 확인"을 누르면 사용량을 조회해요(모델 호출 없음).' : null,
      model: this.getModel(),
      lastError: err ? { kind: err.kind, message: err.message } : this.lastError,
    };
  }

  close() {
    this.closed = true;
    clearInterval(this.refreshTimer);
    const h = this.h;
    this.h = null;
    if (h) {
      h.end();
      const t = setTimeout(() => h.kill(), 1000);
      if (t.unref) t.unref();
    }
  }
}

module.exports = { CodexProvider, classifyTurnError, classifyRpcError, DISABLED_FEATURES };
