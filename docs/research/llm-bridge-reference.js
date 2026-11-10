'use strict';
/**
 * llm-bridge-reference.js — Live2D 데스크톱 컴패니언 LLM 연결 참조 구현 (Category 10)
 * Node.js CommonJS, 외부 의존성 없음. Node 18+ (AbortSignal, fs.promises).
 *
 * 원칙 (위반 시 호출 자체를 거부한다):
 *  - 사용자의 ChatGPT Plus / Claude Max "구독 포함 사용량"만 사용한다. 공식 실행 파일(Codex CLI, Claude Code CLI)만 띄운다.
 *  - API 키/외부 토큰 인증 모드를 쓰지 않는다. 자식 프로세스 env 에서 API 키·토큰·대체 프로바이더 변수를 제거한다.
 *  - 인증 파일(~/.codex/auth.json, ~/.claude/.credentials.json)을 읽거나 복사하지 않는다.
 *  - 사용량 한도/레이트리밋/크레딧/추가 사용량(overage) 신호를 보면 즉시 중단하고 서킷 브레이커를 연다. 재시도·유료 폴백 없음.
 *
 * Provider 인터페이스
 *  { name, available(): Promise<bool>, status(): Promise<Status>,
 *    chat({ system, context, messages, images, signal, timeoutMs, onDelta }): Promise<ChatResult>, close() }
 *  Status     = { ok, reason?, plan?, limits?, blockedUntil?, detail? }
 *  ChatResult = { text, usage, latencyMs, firstTokenMs, provider, model }
 *  오류는 BridgeError { kind: 'logged_out'|'rate_limited'|'network'|'timeout'|'cancelled'|'auth_mode_refused'|'unavailable'|'unknown' }
 *
 * 설계 메모
 *  - system(페르소나)은 고정 → 프로세스/스레드 시작 시 1회 주입(프롬프트 캐시 이득).
 *  - context(기억·현재 상태 등 자주 바뀌는 것)는 매 턴 user 메시지 앞에 <context> 블록으로 붙인다.
 *  - messages 는 [{role:'user'|'assistant', content:string}]; 마지막 항목이 이번 user 발화.
 *    세션(스레드/프로세스)이 살아 있으면 마지막 user 발화만 보내고, 새 세션이면 이전 대화를 요약 블록으로 같이 보낸다.
 *  - images: [{ path }] 또는 [{ data: Buffer, mime: 'image/jpeg' }]
 */

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// ───────────────────────── 공통 ─────────────────────────

class BridgeError extends Error {
  constructor(kind, message, extra = {}) { super(message); this.name = 'BridgeError'; this.kind = kind; Object.assign(this, extra); }
}

/** 자식 프로세스에 넘기면 안 되는 환경변수 (API 과금 경로 / 외부 토큰 / 대체 프로바이더) */
const FORBIDDEN_ENV = [
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID', 'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'CLAUDE_CODE_OAUTH_TOKEN', // setup-token 장기 토큰도 쓰지 않는다: 사용자가 /login 한 저장 로그인만 사용
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_SIMPLE',
];
function safeEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (FORBIDDEN_ENV.includes(k.toUpperCase())) delete env[k];
    if (/^(ANTHROPIC|OPENAI)_.*(KEY|TOKEN)$/i.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

function semverCmp(a, b) {
  const pa = String(a).split(/[.\-]/).map(x => (isNaN(+x) ? x : +x));
  const pb = String(b).split(/[.\-]/).map(x => (isNaN(+x) ? x : +x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}
const exists = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const dirs = p => { try { return fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(p, d.name)); } catch { return []; } };
const mtime = p => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };
function whichSync(names) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) for (const n of names) { const f = path.join(dir, n); if (exists(f)) return f; }
  return null;
}
function run(file, args, { timeoutMs = 15000, env = safeEnv() } = {}) {
  return new Promise(resolve => {
    execFile(file, args, { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}
function nowSec() { return Math.floor(Date.now() / 1000); }

/** 이미지 입력 정규화: path 가 없으면 임시 파일로 기록 (Codex 는 localImage 경로, Claude 는 base64) */
function materializeImages(images = []) {
  const tmpFiles = [];
  const list = images.map(img => {
    if (img.path) return { path: img.path, mime: img.mime || guessMime(img.path) };
    const mime = img.mime || 'image/jpeg';
    const f = path.join(os.tmpdir(), `l2d-frame-${process.pid}-${crypto.randomBytes(4).toString('hex')}.${mime.split('/')[1] || 'jpg'}`);
    fs.writeFileSync(f, img.data); tmpFiles.push(f);
    return { path: f, mime, data: img.data };
  });
  return { list, cleanup: () => tmpFiles.forEach(f => fs.unlink(f, () => {})) };
}
function guessMime(p) { const e = path.extname(p).toLowerCase(); return e === '.png' ? 'image/png' : e === '.webp' ? 'image/webp' : e === '.gif' ? 'image/gif' : 'image/jpeg'; }

function composeUserText({ context, messages, includeHistory }) {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') throw new BridgeError('unknown', 'messages 의 마지막은 user 여야 합니다');
  let s = '';
  if (context) s += `<context>\n${context}\n</context>\n`;
  if (includeHistory && messages.length > 1) {
    s += '<history>\n' + messages.slice(0, -1).slice(-20).map(m => `${m.role === 'user' ? '사용자' : '캐릭터'}: ${m.content}`).join('\n') + '\n</history>\n';
  }
  return s + last.content;
}

/** 취소 + 타임아웃 결합 */
function guardSignal(signal, timeoutMs) {
  const ac = new AbortController();
  const onAbort = () => ac.abort(new BridgeError('cancelled', '사용자 취소'));
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  const t = setTimeout(() => ac.abort(new BridgeError('timeout', `응답 시간 초과 (${timeoutMs}ms)`)), timeoutMs);
  return { signal: ac.signal, dispose: () => { clearTimeout(t); signal && signal.removeEventListener('abort', onAbort); } };
}

/** 서킷 브레이커: 한도/로그아웃 시 열림. 자동 재시도 없음. */
class Breaker {
  constructor() { this.kind = null; this.until = 0; this.detail = null; }
  open(kind, untilSec, detail) { this.kind = kind; this.until = untilSec || 0; this.detail = detail || null; }
  check() {
    if (!this.kind) return;
    if (this.kind === 'rate_limited' && this.until && nowSec() >= this.until) { this.kind = null; return; } // 리셋 시각 경과 → status() 재확인 후 사용
    throw new BridgeError(this.kind, `호출 차단 중 (${this.kind})${this.until ? ` ~${new Date(this.until * 1000).toLocaleString()}` : ''}`, { blockedUntil: this.until, detail: this.detail });
  }
  reset() { this.kind = null; this.until = 0; this.detail = null; }
}

// ───────────────────────── 실행 파일 탐색 ─────────────────────────

/** Codex: 데스크톱 앱 번들(버전 해시 폴더, 최신 mtime) > ~/.codex/.sandbox-bin > PATH */
function discoverCodex() {
  if (process.env.L2D_CODEX_EXE && exists(process.env.L2D_CODEX_EXE)) return process.env.L2D_CODEX_EXE;
  const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cands = dirs(path.join(la, 'OpenAI', 'Codex', 'bin')).map(d => path.join(d, 'codex.exe')).filter(exists);
  cands.push(path.join(os.homedir(), '.codex', '.sandbox-bin', 'codex.exe'));
  const found = cands.filter(exists).sort((a, b) => mtime(b) - mtime(a))[0];
  return found || whichSync(process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex']);
}

/** Claude Code: Claude 데스크톱 번들 %LOCALAPPDATA%\Claude-Data\<id>\claude-code\<semver>\<hash>\claude.exe 중 최고 버전 > ~/.local/bin > PATH */
function discoverClaude() {
  if (process.env.L2D_CLAUDE_EXE && exists(process.env.L2D_CLAUDE_EXE)) return process.env.L2D_CLAUDE_EXE;
  const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cands = [];
  for (const inst of dirs(path.join(la, 'Claude-Data'))) {
    for (const ver of dirs(path.join(inst, 'claude-code'))) {
      for (const h of dirs(ver)) { const f = path.join(h, 'claude.exe'); if (exists(f)) cands.push({ f, v: path.basename(ver) }); }
    }
  }
  cands.sort((a, b) => semverCmp(b.v, a.v) || mtime(b.f) - mtime(a.f));
  if (cands[0]) return cands[0].f;
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (exists(local)) return local;
  return whichSync(process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']);
}

// ───────────────────────── JSON 라인 프로세스 헬퍼 ─────────────────────────

function spawnJsonl(file, args, { cwd, onMessage, onExit, onStderr }) {
  const p = spawn(file, args, { env: safeEnv(), cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', d => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      try { onMessage(m); } catch (e) { /* 핸들러 오류는 프로세스를 죽이지 않는다 */ }
    }
  });
  p.stderr.setEncoding('utf8');
  p.stderr.on('data', d => onStderr && onStderr(d));
  p.on('exit', (code, sig) => onExit && onExit(code, sig));
  p.on('error', e => onExit && onExit(-1, String(e)));
  p.stdin.on('error', () => {});
  return p;
}

// ───────────────────────── Codex (app-server JSON-RPC, 상주 프로세스) ─────────────────────────

const CODEX_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'remote_plugin', 'multi_agent', 'image_generation',
  'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'hooks', 'tool_suggest', 'skill_search',
  'goals', 'sleep_tool', 'code_mode_host', 'workspace_dependencies', 'view_image', 'skill_mcp_dependency_install', 'shell_snapshot',
];

class CodexProvider {
  /**
   * @param {object} o
   * @param {string} [o.model='gpt-6-luna']  model/list 로 확인한 모델. Plus 기준 luna 가 5시간당 허용 메시지가 가장 많다.
   * @param {string} [o.effort='low']
   * @param {number} [o.maxUsedPercent=95]  5시간/주간 창 중 하나라도 이 % 이상이면 호출 거부 (한도 직전 정지)
   * @param {string[]} [o.disableMcpServers=['node_repl']]  ~/.codex/config.toml 에 정의된 MCP 서버 이름
   */
  constructor(o = {}) {
    this.name = 'codex';
    this.exe = o.exe || discoverCodex();
    this.model = o.model || 'gpt-6-luna';
    this.effort = o.effort || 'low';
    this.maxUsedPercent = o.maxUsedPercent ?? 95;
    this.disableMcpServers = o.disableMcpServers || ['node_repl'];
    this.cwd = o.cwd || os.tmpdir();
    this.breaker = new Breaker();
    this.proc = null; this.pending = new Map(); this.nextId = 1; this.listeners = new Set();
    this.thread = null; // { id, systemHash }
    this.lastLimits = null;
    this.busy = Promise.resolve();
  }

  async available() { return !!this.exe && exists(this.exe); }

  _args() {
    const a = ['app-server', '--listen', 'stdio://'];
    for (const f of CODEX_DISABLED_FEATURES) a.push('--disable', f);
    for (const s of this.disableMcpServers) a.push('-c', `mcp_servers.${s}.enabled=false`);
    a.push('-c', 'notify=[]', '-c', 'web_search="disabled"', '-c', `model_reasoning_effort="${this.effort}"`);
    // 주의: service_tier(priority/"Fast")는 사용량을 2배 소모 → 절대 지정하지 않는다.
    return a;
  }

  async _ensure() {
    if (this.proc) return;
    if (!(await this.available())) throw new BridgeError('unavailable', 'Codex 실행 파일을 찾을 수 없음');
    this.proc = spawnJsonl(this.exe, this._args(), {
      cwd: this.cwd,
      onMessage: m => this._onMessage(m),
      onExit: (code) => {
        const err = new BridgeError('unknown', `codex app-server 종료 (code ${code})`);
        for (const r of this.pending.values()) r.rej(err);
        this.pending.clear(); this.proc = null; this.thread = null;
        for (const l of this.listeners) l({ method: '__exit__', params: { code } });
      },
    });
    await this._rpc('initialize', { clientInfo: { name: 'live2d_companion', title: 'Live2D Companion', version: '0.1.0' } });
    this._notify('initialized', {});
  }

  _onMessage(m) {
    if (m.id != null && (m.result !== undefined || m.error !== undefined) && this.pending.has(m.id)) {
      const r = this.pending.get(m.id); this.pending.delete(m.id);
      return m.error ? r.rej(classifyCodexRpcError(m.error)) : r.res(m.result);
    }
    if (m.id != null && m.method) {
      // 서버→클라이언트 요청(승인 요청, chatgptAuthTokens 갱신 등)은 전부 거절. 토큰을 다루지 않는다.
      return this.proc.stdin.write(JSON.stringify({ id: m.id, error: { code: -32601, message: 'not supported by companion' } }) + '\n');
    }
    if (m.method === 'account/rateLimits/updated') this._applyLimits(m.params && (m.params.rateLimits || m.params));
    for (const l of this.listeners) l(m);
  }
  _rpc(method, params, timeoutMs = 20000) {
    return new Promise((res, rej) => {
      const id = this.nextId++;
      const t = setTimeout(() => { this.pending.delete(id); rej(new BridgeError('timeout', `${method} 응답 없음`)); }, timeoutMs);
      this.pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
      this.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }
  _notify(method, params) { this.proc && this.proc.stdin.write(JSON.stringify({ method, params }) + '\n'); }

  /** 한도 스냅샷 → 거부 조건이면 브레이커 open. 크레딧이 있어도 '포함 사용량' 밖이면 쓰지 않는다. */
  _applyLimits(rl) {
    if (!rl) return;
    const snap = rl.rateLimits || rl;
    this.lastLimits = { ...snap, ordinaryUsageAllowed: rl.ordinaryUsageAllowed };
    const wins = [snap.primary, snap.secondary].filter(Boolean);
    const hot = wins.find(w => w.usedPercent >= this.maxUsedPercent);
    if (rl.ordinaryUsageAllowed === false || snap.rateLimitReachedType || snap.spendControlReached || hot) {
      const until = Math.max(0, ...wins.filter(w => w.usedPercent >= this.maxUsedPercent || rl.ordinaryUsageAllowed === false).map(w => w.resetsAt || 0));
      this.breaker.open('rate_limited', until || nowSec() + 1800, { ordinaryUsageAllowed: rl.ordinaryUsageAllowed, rateLimitReachedType: snap.rateLimitReachedType, windows: wins });
    }
  }

  /** 모델 호출 없이 상태 확인 (account/read, account/rateLimits/read 는 사용량을 소모하지 않음) */
  async status() {
    try {
      await this._ensure();
      const acct = await this._rpc('account/read', { refreshToken: false });
      if (!acct.account) { this.breaker.open('logged_out'); return { ok: false, reason: 'logged_out', detail: 'ChatGPT 로그인 필요: Codex 앱에서 로그인하세요' }; }
      if (acct.account.type !== 'chatgpt') { this.breaker.open('auth_mode_refused'); return { ok: false, reason: 'auth_mode_refused', detail: `인증 모드 ${acct.account.type} 는 과금 경로라 거부` }; }
      if (this.breaker.kind === 'logged_out' || this.breaker.kind === 'auth_mode_refused') this.breaker.reset();
      const rl = await this._rpc('account/rateLimits/read', null);
      if (this.breaker.kind === 'rate_limited' && this.breaker.until && nowSec() >= this.breaker.until) this.breaker.reset();
      this._applyLimits(rl);
      const s = rl.rateLimits || {};
      return {
        ok: !this.breaker.kind, reason: this.breaker.kind || undefined, plan: acct.account.planType,
        limits: { fiveHourUsedPct: s.primary && s.primary.usedPercent, weeklyUsedPct: s.secondary && s.secondary.usedPercent,
          fiveHourResetsAt: s.primary && s.primary.resetsAt, weeklyResetsAt: s.secondary && s.secondary.resetsAt,
          ordinaryUsageAllowed: rl.ordinaryUsageAllowed, creditsBalance: s.credits && s.credits.balance },
        blockedUntil: this.breaker.until || undefined,
      };
    } catch (e) { return { ok: false, reason: e.kind || 'unknown', detail: e.message }; }
  }

  chat(opts) { const run = this.busy.then(() => this._chat(opts)); this.busy = run.catch(() => {}); return run; }

  async _chat({ system = '', context = '', messages = [], images = [], signal, timeoutMs = 60000, onDelta } = {}) {
    this.breaker.check();
    await this._ensure();
    if (!this.lastLimits) { const st = await this.status(); if (!st.ok) throw new BridgeError(st.reason || 'unknown', st.detail || 'Codex 사용 불가'); }
    this.breaker.check();
    const g = guardSignal(signal, timeoutMs);
    const imgs = materializeImages(images);
    const t0 = Date.now();
    try {
      const sysHash = crypto.createHash('sha1').update(system).digest('hex');
      let fresh = false;
      if (!this.thread || this.thread.systemHash !== sysHash) {
        const th = await this._rpc('thread/start', {
          ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', cwd: this.cwd, model: this.model,
          baseInstructions: system || '너는 사용자의 데스크톱 친구다. 한국어로 짧게 답한다. 도구를 쓰지 않는다.',
        });
        this.thread = { id: th.thread.id, systemHash: sysHash }; fresh = true;
      }
      const threadId = this.thread.id;
      const input = [{ type: 'text', text: composeUserText({ context, messages, includeHistory: fresh }) }];
      for (const im of imgs.list) input.push({ type: 'localImage', path: im.path });

      let text = '', first = null, usage = null, turnId = null;
      const result = await new Promise((resolve, reject) => {
        const onAbort = () => {
          if (turnId) this._rpc('turn/interrupt', { threadId, turnId }).catch(() => {});
          cleanup(); reject(g.signal.reason);
        };
        const listener = m => {
          const p = m.params || {};
          if (m.method === '__exit__') { cleanup(); return reject(new BridgeError('unknown', 'codex 프로세스 종료')); }
          if (p.threadId && p.threadId !== threadId) return;
          if (m.method === 'turn/started') turnId = p.turn && p.turn.id;
          else if (m.method === 'item/agentMessage/delta') { if (first == null) first = Date.now() - t0; text += p.delta || ''; onDelta && onDelta(p.delta || ''); }
          else if (m.method === 'thread/tokenUsage/updated') usage = p.tokenUsage && p.tokenUsage.last;
          else if (m.method === 'error' && p.error && !p.willRetry) { /* turn/completed 에서 최종 판정 */ }
          else if (m.method === 'turn/completed') {
            cleanup();
            const t = p.turn || {};
            if (t.status === 'completed') resolve();
            else if (t.status === 'interrupted') reject(g.signal.reason || new BridgeError('cancelled', '중단됨'));
            else reject(classifyCodexTurnError(t.error, this));
          }
        };
        const cleanup = () => { this.listeners.delete(listener); g.signal.removeEventListener('abort', onAbort); };
        this.listeners.add(listener);
        g.signal.addEventListener('abort', onAbort, { once: true });
        this._rpc('turn/start', { threadId, input, model: this.model, effort: this.effort })
          .then(r => { turnId = turnId || (r.turn && r.turn.id); })
          .catch(e => { cleanup(); reject(e); });
      });
      void result;
      return { text: text.trim(), usage, latencyMs: Date.now() - t0, firstTokenMs: first, provider: 'codex', model: this.model };
    } catch (e) {
      if (e && e.kind === 'rate_limited') this.breaker.open('rate_limited', (e.resetsAt) || nowSec() + 1800, e.message);
      if (e && e.kind === 'logged_out') this.breaker.open('logged_out');
      if (e && (e.kind === 'timeout' || e.kind === 'cancelled')) this.thread = null; // 중단된 턴이 남은 스레드는 버린다
      throw e instanceof BridgeError ? e : new BridgeError('unknown', String(e && e.message || e));
    } finally { g.dispose(); imgs.cleanup(); }
  }

  /** 대화 리셋(새 스레드) */
  resetSession() { this.thread = null; }
  close() { if (this.proc) { try { this.proc.stdin.end(); } catch {} const p = this.proc; setTimeout(() => p.kill(), 1000); this.proc = null; } }
}

function classifyCodexRpcError(err) {
  const msg = (err && err.message) || JSON.stringify(err);
  if (/unauthori|not logged in|login required|401/i.test(msg)) return new BridgeError('logged_out', msg);
  if (/usage limit|rate limit|429|credits/i.test(msg)) return new BridgeError('rate_limited', msg);
  return new BridgeError('unknown', msg);
}
function classifyCodexTurnError(te, provider) {
  const info = te && te.codexErrorInfo; const msg = (te && te.message) || 'turn failed';
  const key = typeof info === 'string' ? info : info && Object.keys(info)[0];
  switch (key) {
    case 'usageLimitExceeded': case 'rateLimitExceeded': case 'sessionBudgetExceeded':
      return new BridgeError('rate_limited', msg, { resetsAt: provider && provider.lastLimits && provider.lastLimits.primary && provider.lastLimits.primary.resetsAt });
    case 'unauthorized': return new BridgeError('logged_out', msg);
    case 'httpConnectionFailed': case 'responseStreamConnectionFailed': case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts': case 'serverOverloaded': case 'internalServerError':
      return new BridgeError('network', msg, { codexErrorInfo: info });
    default: return new BridgeError(/usage limit|rate limit/i.test(msg) ? 'rate_limited' : 'unknown', msg, { codexErrorInfo: info });
  }
}

// ───────────────────────── Claude Code (stream-json 상주 프로세스) ─────────────────────────

class ClaudeCodeProvider {
  /**
   * @param {object} o
   * @param {string} [o.model='haiku']  'haiku' | 'sonnet' | 'opus' 별칭 또는 전체 이름
   * @param {string} [o.effort]         'low' 등 (지정 시 --effort)
   * @param {number} [o.maxUtilization=0.95]  rate_limit_event 의 five_hour/seven_day utilization 이 이 값 이상이면 정지
   */
  constructor(o = {}) {
    this.name = 'claude';
    this.exe = o.exe || discoverClaude();
    this.model = o.model || 'haiku';
    this.effort = o.effort || null;
    this.maxUtilization = o.maxUtilization ?? 0.95;
    this.cwd = o.cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-claude-')); // 빈 폴더: 프로젝트 CLAUDE.md/.mcp.json 로딩 방지
    this.breaker = new Breaker();
    this.proc = null; this.systemHash = null; this.listeners = new Set();
    this.authChecked = false; this.lastRateLimit = null;
    this.busy = Promise.resolve();
  }

  async available() { return !!this.exe && exists(this.exe); }

  /** `claude auth status` (모델 호출 없음). authMethod 가 claude.ai 구독이 아니면 거부. */
  async status() {
    if (!(await this.available())) return { ok: false, reason: 'unavailable', detail: 'Claude Code 실행 파일 없음' };
    const r = await run(this.exe, ['auth', 'status']);
    let s; try { s = JSON.parse(r.stdout); } catch { return { ok: false, reason: 'unknown', detail: r.stderr || r.stdout }; }
    if (!s.loggedIn) { this.breaker.open('logged_out'); return { ok: false, reason: 'logged_out', detail: 'Claude 데스크톱/터미널에서 `claude auth login` 으로 로그인하세요' }; }
    if (s.authMethod !== 'claude.ai' || s.apiProvider !== 'firstParty' || !['pro', 'max', 'ultra'].includes(String(s.subscriptionType).toLowerCase())) {
      this.breaker.open('auth_mode_refused');
      return { ok: false, reason: 'auth_mode_refused', detail: `authMethod=${s.authMethod} apiProvider=${s.apiProvider} subscription=${s.subscriptionType} — 구독 로그인만 허용` };
    }
    if (s.loginExpiresAt && Date.parse(s.loginExpiresAt) < Date.now()) { this.breaker.open('logged_out'); return { ok: false, reason: 'logged_out', detail: '로그인 만료' }; }
    if (this.breaker.kind === 'logged_out' || this.breaker.kind === 'auth_mode_refused') this.breaker.reset();
    this.authChecked = true;
    return { ok: !this.breaker.kind, reason: this.breaker.kind || undefined, plan: `${s.subscriptionType}/${s.planTier || ''}`, loginExpiresAt: s.loginExpiresAt,
      limits: this.lastRateLimit, blockedUntil: this.breaker.until || undefined };
  }

  _args(system) {
    const a = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--model', this.model, '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
      '--setting-sources', '',            // 사용자/프로젝트 settings 무시 (apiKeyHelper 등 유입 차단). 관리형 설정은 여전히 적용됨
      '--permission-mode', 'dontAsk',
      '--system-prompt', system || '너는 사용자의 데스크톱 친구다. 한국어로 짧게 답한다.'];
    // --bare 는 사용 금지: bare 모드는 OAuth(구독 로그인)를 읽지 않고 API 키만 쓴다.
    if (this.effort) a.push('--effort', this.effort);
    return a;
  }

  _spawn(system) {
    this.proc = spawnJsonl(this.exe, this._args(system), {
      cwd: this.cwd,
      onMessage: m => { this._watch(m); for (const l of this.listeners) l(m); },
      onExit: code => { this.proc = null; for (const l of this.listeners) l({ type: '__exit__', code }); },
    });
    this.systemHash = crypto.createHash('sha1').update(system || '').digest('hex');
  }

  /** 모든 이벤트에서 과금/한도 신호 감시 */
  _watch(m) {
    if (m.type === 'system' && m.subtype === 'init' && m.apiKeySource && m.apiKeySource !== 'none') {
      this._kill(); this.breaker.open('auth_mode_refused', 0, `apiKeySource=${m.apiKeySource}`);
    }
    if (m.type === 'rate_limit_event' && m.rate_limit_info) {
      const i = m.rate_limit_info; this.lastRateLimit = i;
      const w = i.unifiedWindows || {};
      const hot = Object.entries(w).find(([, v]) => v && (v.status !== 'allowed' || v.utilization >= this.maxUtilization));
      if (i.status !== 'allowed' || i.isUsingOverage || hot) {
        const until = (hot && hot[1].resetsAt) || i.resetsAt || nowSec() + 1800;
        this.breaker.open('rate_limited', until, i); // 진행 중 턴은 끝까지 받되 다음 호출부터 차단
        if (i.isUsingOverage) this._kill();          // 추가 사용량(과금) 사용 중이면 즉시 중단
      }
    }
    if (m.type === 'system' && m.subtype === 'api_retry') {
      // CLI 자체 재시도를 허용하지 않는다: 한도/인증/결제 오류면 프로세스를 끊는다.
      if (['rate_limit', 'billing_error'].includes(m.error)) { this.breaker.open('rate_limited', nowSec() + 1800, m); this._kill(); }
      if (['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold'].includes(m.error)) { this.breaker.open('logged_out', 0, m); this._kill(); }
    }
  }
  _kill() { if (this.proc) { try { this.proc.kill(); } catch {} this.proc = null; } }

  chat(opts) { const run = this.busy.then(() => this._chat(opts)); this.busy = run.catch(() => {}); return run; }

  async _chat({ system = '', context = '', messages = [], images = [], signal, timeoutMs = 60000, onDelta } = {}) {
    this.breaker.check();
    if (!this.authChecked) { const st = await this.status(); if (!st.ok) throw new BridgeError(st.reason || 'unknown', st.detail || 'Claude 사용 불가'); }
    this.breaker.check();
    const sysHash = crypto.createHash('sha1').update(system || '').digest('hex');
    let fresh = false;
    if (!this.proc || this.systemHash !== sysHash) { this._kill(); this._spawn(system); fresh = true; }
    const g = guardSignal(signal, timeoutMs);
    const imgs = materializeImages(images);
    const t0 = Date.now();
    try {
      const content = [{ type: 'text', text: composeUserText({ context, messages, includeHistory: fresh }) }];
      for (const im of imgs.list) content.push({ type: 'image', source: { type: 'base64', media_type: im.mime, data: (im.data || fs.readFileSync(im.path)).toString('base64') } });
      let text = '', first = null;
      const res = await new Promise((resolve, reject) => {
        const onAbort = () => { cleanup(); this._kill(); reject(g.signal.reason); }; // 취소=프로세스 종료, 다음 호출 때 재기동
        const listener = m => {
          if (m.type === '__exit__') { cleanup(); return reject(this.breaker.kind ? new BridgeError(this.breaker.kind, '한도/인증 신호로 중단') : new BridgeError('unknown', `claude 종료 code ${m.code}`)); }
          if (m.type === 'stream_event' && m.event && m.event.type === 'content_block_delta' && m.event.delta && m.event.delta.type === 'text_delta') {
            if (first == null) first = Date.now() - t0; text += m.event.delta.text; onDelta && onDelta(m.event.delta.text);
          }
          if (m.type === 'result') { cleanup(); m.is_error ? reject(classifyClaudeResult(m)) : resolve(m); }
        };
        const cleanup = () => { this.listeners.delete(listener); g.signal.removeEventListener('abort', onAbort); };
        this.listeners.add(listener);
        g.signal.addEventListener('abort', onAbort, { once: true });
        this.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
      });
      // total_cost_usd 는 클라이언트측 '정가 환산 추정치'이며 구독 사용 시 청구액이 아니다 → 표시/저장하지 않는다.
      return { text: (text || res.result || '').trim(), usage: res.usage, latencyMs: Date.now() - t0, firstTokenMs: first, provider: 'claude', model: this.model };
    } catch (e) {
      const be = e instanceof BridgeError ? e : new BridgeError('unknown', String(e && e.message || e));
      if (be.kind === 'rate_limited' && !this.breaker.kind) this.breaker.open('rate_limited', nowSec() + 1800, be.message);
      if (be.kind === 'logged_out') { this.breaker.open('logged_out'); this.authChecked = false; }
      throw be;
    } finally { g.dispose(); imgs.cleanup(); }
  }

  resetSession() { this._kill(); }
  close() { if (this.proc) { try { this.proc.stdin.end(); } catch {} const p = this.proc; setTimeout(() => { try { p.kill(); } catch {} }, 1000); this.proc = null; } }
}

function classifyClaudeResult(m) {
  const msg = String(m.result || m.subtype || 'error');
  const st = m.api_error_status;
  if (st === 401 || st === 403 || /not logged in|please run \/login|login expired|invalid api key|oauth/i.test(msg)) return new BridgeError('logged_out', msg);
  if (st === 429 || /usage limit|rate limit|limit reached|extra usage|out of (credits|usage)|billing/i.test(msg)) return new BridgeError('rate_limited', msg);
  if ((st && st >= 500) || /overloaded|network|ECONN|ETIMEDOUT|fetch failed/i.test(msg)) return new BridgeError('network', msg);
  return new BridgeError('unknown', msg);
}

// ───────────────────────── 라우터 (역할 분담) ─────────────────────────

/**
 * 역할별 프로바이더 선택. 폴백은 "다른 구독 프로바이더"로만, 그리고 network/unavailable 일 때만.
 * rate_limited / logged_out / auth_mode_refused 는 폴백하지 않고 그대로 사용자에게 알린다(조용한 소모 방지).
 */
function createBridge({ codex = new CodexProvider(), claude = new ClaudeCodeProvider(), roles } = {}) {
  const providers = { codex, claude };
  const table = roles || { chat: ['claude', 'codex'], vision: ['codex', 'claude'], summarize: ['claude'] };
  return {
    providers,
    async status() { const out = {}; for (const [k, p] of Object.entries(providers)) out[k] = await p.status(); return out; },
    async chat(role, opts) {
      let lastErr;
      for (const name of table[role] || []) {
        try { return await providers[name].chat(opts); }
        catch (e) { lastErr = e; if (!['network', 'unavailable'].includes(e.kind)) throw e; }
      }
      throw lastErr || new BridgeError('unavailable', `역할 ${role} 에 쓸 프로바이더 없음`);
    },
    close() { Object.values(providers).forEach(p => p.close()); },
  };
}

module.exports = { BridgeError, CodexProvider, ClaudeCodeProvider, createBridge, discoverCodex, discoverClaude, safeEnv, FORBIDDEN_ENV };

// ───────────────────────── 수동 점검 ─────────────────────────
// node llm-bridge-reference.js status                → 두 프로바이더 상태(모델 호출 없음)
// node llm-bridge-reference.js chat codex|claude [이미지경로]  → 1회 짧은 호출 (구독 사용량 소모)
if (require.main === module) {
  (async () => {
    const [cmd, which, img] = process.argv.slice(2);
    const bridge = createBridge();
    try {
      console.log('codex exe :', bridge.providers.codex.exe);
      console.log('claude exe:', bridge.providers.claude.exe);
      if (cmd === 'chat') {
        const p = bridge.providers[which];
        const r = await p.chat({
          system: '너는 데스크톱 구석에 사는 Live2D 캐릭터 "하루"다. 한국어 반말로 1문장만 답한다.',
          context: '사용자 애칭: 주인님. 사용자는 그림을 좋아한다.',
          messages: [{ role: 'user', content: img ? '화면에 뭐가 보여?' : '안녕! 나 기억해?' }],
          images: img ? [{ path: img }] : [],
          onDelta: d => process.stdout.write(d),
        });
        console.log('\n', JSON.stringify({ latencyMs: r.latencyMs, firstTokenMs: r.firstTokenMs, usage: r.usage }));
      } else {
        console.log(JSON.stringify(await bridge.status(), null, 2));
      }
    } catch (e) { console.error('ERROR', e.kind, e.message); process.exitCode = 1; }
    finally { bridge.close(); setTimeout(() => process.exit(), 1500); }
  })();
}
