'use strict';
// Claude Code CLI 연결 (Claude Max/Pro 구독 로그인 전용).
//
// 방식: `claude -p --input-format stream-json --output-format stream-json` 프로세스를 "요청 1건 = 프로세스 1개"로 쓰고,
//       다음 요청용 프로세스 하나를 미리 띄워 둔다(예비 프로세스). 실행 파일 기동(약 1~1.5초)이 응답 시간에서 빠진다.
//  - 요청마다 독립이라 취소 = 그 프로세스 종료. 늦게 나온 출력이 다음 요청에 섞일 수 없다(프로세스가 다르다).
//  - 시스템 프롬프트는 고정 안내문(CLAUDE_WRAPPER_SYSTEM). 요청별 지시는 메시지 안 <system_instructions>로 보낸다.
//  - --bare 는 쓰지 않는다: bare 모드는 구독 로그인(OAuth)을 읽지 않고 API 키만 쓴다(과금 경로).
//  - --tools "" / --strict-mcp-config / --setting-sources "" : 도구·MCP·사용자 설정(apiKeyHelper 등) 유입 차단.
//  - cwd 는 빈 임시 폴더: 프로젝트 CLAUDE.md 등을 읽지 않는다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LlmError, asLlmError, safeEnv, spawnJsonl, runFile, combineSignal } = require('./common');
const { CLAUDE_WRAPPER_SYSTEM, composeClaudeText, checkImages } = require('./prompt');
const { fromClaudeRateLimit } = require('./usage');

const AUTH_TTL_MS = 30 * 60_000;
const SPARE_IDLE_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 90_000;
const ALLOWED_SUBSCRIPTIONS = ['pro', 'max', 'ultra', 'team', 'enterprise'];

function classifyClaudeResult(m) {
  const msg = String(m.result || (m.errors && m.errors.join(' ')) || m.subtype || 'error');
  const st = m.api_error_status;
  if (st === 401 || st === 403 || /not logged in|please run \/login|login expired|invalid api key|oauth|authentication/i.test(msg)) return new LlmError('logged_out', msg);
  if (/extra usage|overage|billing|credit balance|purchase/i.test(msg)) return new LlmError('billing_risk', msg);
  if (st === 429 || /usage limit|rate limit|limit reached|out of usage|hit your limit/i.test(msg)) return new LlmError('rate_limited', msg);
  if ((st && st >= 500) || st === 529 || /overloaded|network|ECONN|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up|connection/i.test(msg)) return new LlmError('network', msg);
  return new LlmError('unknown', msg);
}

function classifyStderr(text, code) {
  const t = String(text || '');
  if (/not logged in|please run \/login|login expired/i.test(t)) return new LlmError('logged_out', t.trim().slice(0, 500));
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|fetch failed/i.test(t)) return new LlmError('network', t.trim().slice(0, 500));
  return new LlmError('unknown', `Claude 프로세스가 답 없이 종료됨 (code ${code})${t.trim() ? `: ${t.trim().slice(0, 300)}` : ''}`);
}

class ClaudeProvider {
  /**
   * @param {object} o
   * @param {() => ({path,version,source}|null)} o.find  실행 파일 탐색
   * @param {() => string} [o.getModel]  'haiku' 등
   * @param {Function} [o.spawnFn]  테스트용 child_process.spawn 대체
   * @param {Function} [o.runFn]    테스트용 runFile 대체 (auth status)
   * @param {(usage) => void} [o.onUsage]
   * @param {(kind, text) => void} [o.onLimitText]  처음 보는 한도 오류 원문 기록
   */
  constructor(o) {
    this.name = 'claude';
    this.find = o.find;
    this.getModel = o.getModel || (() => 'haiku');
    this.spawnFn = o.spawnFn;
    this.runFn = o.runFn || runFile;
    this.onUsage = o.onUsage || (() => {});
    this.onLimitText = o.onLimitText || (() => {});
    this.baseEnv = o.env || process.env;
    this.spareIdleMs = o.spareIdleMs ?? SPARE_IDLE_MS;
    this.prewarm = o.prewarm !== false;
    this.cwd = null;
    this.usage = null;
    this.auth = null;      // { loggedIn, ok, method, plan, expiresAt, detail, checkedAt }
    this.spare = null;     // { key, h, timer }
    this.live = new Set(); // 사용 중인 프로세스 핸들
    this.closed = false;
    this.used = false;
    this.lastError = null;
  }

  _cwd() {
    if (this.cwd && fs.existsSync(this.cwd)) return this.cwd;
    this.cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-claude-'));
    return this.cwd;
  }

  exe() { return this.find(); }

  /** `claude auth status` (모델 호출 없음). 구독 로그인(claude.ai)만 허용. 인증 파일은 읽지 않는다. */
  async checkAuth(force = false) {
    if (!force && this.auth && Date.now() - this.auth.checkedAt < AUTH_TTL_MS) return this.auth;
    const exe = this.exe();
    if (!exe) {
      this.auth = { loggedIn: null, ok: false, kind: 'unavailable', detail: 'Claude Code 실행 파일을 찾지 못함', checkedAt: Date.now() };
      return this.auth;
    }
    const r = await this.runFn(exe.path, ['auth', 'status'], { env: safeEnv(this.baseEnv), cwd: this._cwd(), timeoutMs: 20_000 });
    let s = null;
    try { s = JSON.parse(r.stdout); } catch { /* 아래 처리 */ }
    const a = { checkedAt: Date.now() };
    if (!s) {
      Object.assign(a, { loggedIn: null, ok: false, kind: r.error === 'ENOENT' ? 'unavailable' : 'unknown', detail: `로그인 상태 확인 실패: ${(r.stderr || r.stdout || '').trim().slice(0, 200)}` });
    } else if (!s.loggedIn) {
      Object.assign(a, { loggedIn: false, ok: false, kind: 'logged_out', detail: '로그인 필요' });
    } else {
      const sub = String(s.subscriptionType || '').toLowerCase();
      a.loggedIn = true;
      a.method = s.authMethod;
      a.plan = [s.subscriptionType, s.planTier].filter(Boolean).join(' / ');
      a.expiresAt = s.loginExpiresAt || null;
      if (s.authMethod !== 'claude.ai' || (s.apiProvider && s.apiProvider !== 'firstParty') || !ALLOWED_SUBSCRIPTIONS.includes(sub)) {
        Object.assign(a, { ok: false, kind: 'billing_risk', detail: `구독 로그인이 아님(authMethod=${s.authMethod}, provider=${s.apiProvider}, plan=${s.subscriptionType}) — API 과금 경로라 사용하지 않음` });
      } else if (a.expiresAt && Date.parse(a.expiresAt) < Date.now()) {
        Object.assign(a, { loggedIn: false, ok: false, kind: 'logged_out', detail: '로그인 만료' });
      } else {
        a.ok = true;
      }
    }
    this.auth = a;
    return a;
  }

  /** 호출 전 준비: 실행 파일·로그인 확인. 실패면 LlmError */
  async prepare() {
    if (!this.exe()) throw new LlmError('unavailable', 'Claude Code가 설치되어 있지 않아요');
    const a = await this.checkAuth();
    if (!a.ok) throw new LlmError(a.kind || 'unknown', a.detail || 'Claude 사용 불가');
  }

  getUsage() { return this.usage; }

  _args(model) {
    return ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--model', model, '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
      '--setting-sources', '', '--permission-mode', 'dontAsk',
      '--system-prompt', CLAUDE_WRAPPER_SYSTEM];
  }

  /** 프로세스 하나 띄우기. 메시지는 handle.listener 로 전달(요청마다 자기 프로세스만 듣는다). */
  _spawn() {
    const exe = this.exe();
    if (!exe) throw new LlmError('unavailable', 'Claude Code 실행 파일을 찾지 못함');
    const model = this.getModel() || 'haiku';
    const handle = { key: `${exe.path}|${model}`, model, listener: null, stderr: '', exited: null, startedAt: Date.now() };
    handle.h = spawnJsonl(this.spawnFn, exe.path, this._args(model), {
      cwd: this._cwd(),
      env: safeEnv(this.baseEnv),
      onMessage: (m) => { if (handle.listener) handle.listener(m); },
      onStderr: (t) => { handle.stderr = (handle.stderr + t).slice(-4000); },
      onExit: (code, sig) => {
        handle.exited = { code, sig };
        if (this.spare && this.spare.handle === handle) this._dropSpare(false);
        if (handle.listener) handle.listener({ type: '__exit__', code, sig });
      },
    });
    return handle;
  }

  _takeSpare() {
    const exe = this.exe();
    const key = exe ? `${exe.path}|${this.getModel() || 'haiku'}` : null;
    const s = this.spare;
    if (s && s.handle.key === key && s.handle.h.alive() && !s.handle.exited) {
      clearTimeout(s.timer);
      this.spare = null;
      return s.handle;
    }
    this._dropSpare(true);
    return null;
  }

  _dropSpare(kill) {
    const s = this.spare;
    if (!s) return;
    clearTimeout(s.timer);
    this.spare = null;
    if (kill) { s.handle.h.end(); s.handle.h.kill(); }
  }

  _prewarmSpare() {
    if (!this.prewarm || this.closed || this.spare) return;
    if (this.auth && !this.auth.ok) return;
    try {
      const handle = this._spawn();
      const timer = setTimeout(() => this._dropSpare(true), this.spareIdleMs);
      if (timer.unref) timer.unref();
      this.spare = { handle, timer };
    } catch { /* 다음 요청 때 다시 시도 */ }
  }

  _retire(handle) {
    this.live.delete(handle);
    handle.listener = null;
    handle.h.end();
    // stdin 을 닫으면 정상 종료한다. 남아 있으면 정리.
    const t = setTimeout(() => handle.h.kill(), 1500);
    if (t.unref) t.unref();
  }

  async chat({ system = '', messages = [], images = [], signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (this.closed) throw new LlmError('unavailable', '종료 중');
    const imgs = checkImages(images);
    const g = combineSignal(signal, timeoutMs);
    if (g.signal.aborted) { g.dispose(); throw g.signal.reason; }
    this.used = true;
    let handle;
    try {
      handle = this._takeSpare() || this._spawn();
    } catch (e) { g.dispose(); throw asLlmError(e); }
    this.live.add(handle);
    const t0 = Date.now();
    const content = [{ type: 'text', text: composeClaudeText({ system, messages }) }];
    imgs.forEach((im, i) => {
      // 화면 팀: 이미지마다 이름표(예: "지금 화면", "변화 직전 화면")를 바로 앞 글 블록으로 붙인다
      const label = images[i] && images[i].label;
      if (label) content.push({ type: 'text', text: `[이미지 ${i + 1}: ${String(label).slice(0, 80)}]` });
      content.push({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.base64 } });
    });

    try {
      const out = await new Promise((resolve, reject) => {
        let text = '';
        let firstTokenMs = null;
        let done = false;
        const finish = (fn, v) => {
          if (done) return;
          done = true;
          g.signal.removeEventListener('abort', onAbort);
          handle.listener = null;
          fn(v);
        };
        const fail = (err) => { handle.h.kill(); finish(reject, err); };
        const onAbort = () => fail(g.signal.reason || new LlmError('cancelled', '요청 취소됨'));
        g.signal.addEventListener('abort', onAbort, { once: true });

        handle.listener = (m) => {
          if (m.type === '__exit__') {
            return finish(reject, m.sig === 'ENOENT'
              ? new LlmError('unavailable', 'Claude Code 실행 파일을 실행하지 못함')
              : classifyStderr(handle.stderr, m.code));
          }
          if (m.type === 'system' && m.subtype === 'init') {
            if (m.apiKeySource && m.apiKeySource !== 'none') {
              this.onLimitText('billing_risk', `apiKeySource=${m.apiKeySource}`);
              return fail(new LlmError('billing_risk', `API 키 인증(${m.apiKeySource})이 감지되어 중지했어요. 구독 로그인만 사용합니다.`));
            }
            const fast = m.fast_mode_state;
            if (fast && /^(on|enabled|active)$/i.test(String(fast))) {
              this.onLimitText('billing_risk', `fast_mode_state=${fast}`);
              return fail(new LlmError('billing_risk', 'Fast 모드가 켜져 있어 중지했어요(추가 사용량 과금 가능).'));
            }
            return undefined;
          }
          if (m.type === 'rate_limit_event' && m.rate_limit_info) {
            this.usage = fromClaudeRateLimit(m.rate_limit_info, this.usage);
            this.onUsage(this.usage);
            if (this.usage.billingRisk) {
              this.onLimitText('billing_risk', JSON.stringify(m.rate_limit_info));
              return fail(new LlmError('billing_risk', `추가 비용 위험으로 중지: ${this.usage.reason}`));
            }
            if (this.usage.hardLimited) this.onLimitText('rate_limited', JSON.stringify(m.rate_limit_info));
            return undefined;
          }
          if (m.type === 'system' && m.subtype === 'api_retry') {
            // CLI 자체 재시도: 한도·결제·인증 오류는 재시도하지 않게 끊는다.
            const err = String(m.error || '');
            if (/rate_limit|billing/.test(err)) {
              this.onLimitText(err.includes('billing') ? 'billing_risk' : 'rate_limited', JSON.stringify(m).slice(0, 2000));
              return fail(new LlmError(err.includes('billing') ? 'billing_risk' : 'rate_limited', `한도/결제 오류(${err})로 중지`));
            }
            if (/authentication|oauth|account_on_hold|permission/.test(err)) return fail(new LlmError('logged_out', `인증 오류(${err})`));
            return undefined;
          }
          if (m.type === 'stream_event' && m.event && m.event.type === 'content_block_delta' && m.event.delta && m.event.delta.type === 'text_delta') {
            if (firstTokenMs == null) firstTokenMs = Date.now() - t0;
            text += m.event.delta.text || '';
            return undefined;
          }
          if (m.type === 'result') {
            if (m.is_error) {
              const e = classifyClaudeResult(m);
              if (e.kind === 'rate_limited' || e.kind === 'billing_risk') this.onLimitText(e.kind, e.message);
              return finish(reject, e);
            }
            return finish(resolve, {
              text: String(text || m.result || '').trim(),
              usage: m.usage ? {
                inputTokens: (m.usage.input_tokens || 0) + (m.usage.cache_read_input_tokens || 0) + (m.usage.cache_creation_input_tokens || 0),
                outputTokens: m.usage.output_tokens || 0,
                latencyMs: Date.now() - t0,
                firstTokenMs,
              } : { latencyMs: Date.now() - t0, firstTokenMs },
            });
          }
          return undefined;
        };

        if (handle.exited) return handle.listener({ type: '__exit__', ...handle.exited });
        if (!handle.h.write({ type: 'user', message: { role: 'user', content } })) {
          return finish(reject, new LlmError('unavailable', 'Claude 프로세스에 보내지 못함'));
        }
        return undefined;
      });
      this.lastError = null;
      if (out.usage && this.usage) out.usage.limits = { windowPct: this.usage.windowPct, weeklyPct: this.usage.weeklyPct };
      return { text: out.text, provider: 'claude', model: handle.model, usage: out.usage };
    } catch (e) {
      const err = asLlmError(e);
      if (err.kind === 'logged_out') this.auth = null; // 다음 호출 때 다시 확인
      if (err.kind !== 'cancelled' && err.kind !== 'timeout') this.lastError = { kind: err.kind, message: err.message, at: Date.now() };
      throw err;
    } finally {
      g.dispose();
      this._retire(handle);
      // 요청 1건 = 프로세스 1개. 다음 요청을 위해 하나 미리 띄운다.
      setImmediate(() => this._prewarmSpare());
    }
  }

  async status({ refresh = false } = {}) {
    const exe = this.exe();
    const auth = exe ? await this.checkAuth(refresh) : null;
    return {
      provider: 'claude',
      installed: Boolean(exe),
      path: exe ? exe.path : null,
      version: exe ? exe.version : null,
      login: auth ? { loggedIn: auth.loggedIn, ok: auth.ok, method: auth.method || null, plan: auth.plan || null, expiresAt: auth.expiresAt || null, detail: auth.detail || null } : null,
      usage: this.usage,
      usageNote: this.usage ? null : 'Claude는 응답할 때만 사용량을 알려 줘요(조회 전용 방법 없음).',
      model: this.getModel(),
      lastError: this.lastError,
    };
  }

  close() {
    this.closed = true;
    this._dropSpare(true);
    for (const h of this.live) { h.listener = null; h.h.end(); h.h.kill(); }
    this.live.clear();
  }
}

module.exports = { ClaudeProvider, classifyClaudeResult };
