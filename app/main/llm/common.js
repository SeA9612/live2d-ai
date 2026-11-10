'use strict';
// LLM 연결 공통 도구: 오류 분류, 환경변수 정리, 자식 프로세스(JSON 줄) 실행, 신호 결합.
// 원칙: 구독 포함 사용량만 쓴다. API 키·외부 토큰 경로는 자식 프로세스 환경에서 지운다.
const { spawn, execFile } = require('child_process');

// conversation 팀과 약속한 오류 종류
const KINDS = ['logged_out', 'rate_limited', 'network', 'timeout', 'billing_risk', 'unavailable', 'cancelled', 'unknown'];

class LlmError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'LlmError';
    this.kind = KINDS.includes(kind) ? kind : 'unknown';
    Object.assign(this, extra);
  }
}

function asLlmError(e) {
  if (e instanceof LlmError) return e;
  if (e && KINDS.includes(e.kind)) return new LlmError(e.kind, e.message || String(e), { cause: e });
  return new LlmError('unknown', String((e && e.message) || e), { cause: e });
}

// 자식 프로세스에 넘기면 안 되는 환경변수: API 과금 경로 / 외부 토큰 / 대체 프로바이더
const FORBIDDEN_ENV = [
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'OPENAI_ORGANIZATION',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_PROFILE', 'ANTHROPIC_MODEL',
  'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID', 'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_VERTEX_PROJECT_ID',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_SIMPLE',
  'AWS_BEARER_TOKEN_BEDROCK', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_HOME_OVERRIDE',
];

function safeEnv(base = process.env, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    const K = k.toUpperCase();
    if (FORBIDDEN_ENV.includes(K)) continue;
    if (/^(ANTHROPIC|OPENAI|CODEX|AZURE_OPENAI)_.*(KEY|TOKEN|SECRET)$/.test(K)) continue;
    if (/^CLAUDE_CODE_USE_/.test(K)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/**
 * JSON 줄 단위로 통신하는 자식 프로세스. spawnFn은 테스트에서 가짜로 바꾼다.
 * 반환: { proc, write(obj), end(), kill(), alive() }
 */
function spawnJsonl(spawnFn, file, args, { cwd, env, onMessage, onExit, onStderr }) {
  const proc = (spawnFn || spawn)(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let alive = true;
  let buf = '';
  let exited = false;
  const finish = (code, sig) => {
    if (exited) return;
    exited = true;
    alive = false;
    if (onExit) onExit(code, sig);
  };
  proc.stdout.setEncoding && proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      try { onMessage(m); } catch (err) { console.error('[llm] 메시지 처리 오류', err); }
    }
  });
  if (proc.stderr) {
    proc.stderr.setEncoding && proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => onStderr && onStderr(String(d)));
  }
  proc.on('exit', (code, sig) => finish(code, sig));
  proc.on('error', (err) => finish(-1, err && err.code === 'ENOENT' ? 'ENOENT' : String(err && err.message)));
  if (proc.stdin) proc.stdin.on('error', () => {});
  return {
    proc,
    write(obj) {
      if (!alive) return false;
      try { proc.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
    },
    end() { try { proc.stdin.end(); } catch { /* 이미 닫힘 */ } },
    kill() {
      alive = false;
      try { proc.kill(); } catch { /* 이미 종료 */ }
    },
    alive: () => alive,
  };
}

function runFile(file, args, { timeoutMs = 15000, env = safeEnv(), cwd } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { env, cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err && err.code });
    });
  });
}

/** 호출자 신호 + 내부 시간 제한을 하나로. 이유는 LlmError(cancelled|timeout). */
function combineSignal(signal, timeoutMs) {
  const ac = new AbortController();
  const onAbort = () => {
    const r = signal.reason;
    const kind = r === 'timeout' || (r && r.kind === 'timeout') ? 'timeout' : 'cancelled';
    ac.abort(new LlmError(kind, kind === 'timeout' ? '응답 시간 초과' : '요청 취소됨'));
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const t = timeoutMs ? setTimeout(() => ac.abort(new LlmError('timeout', `응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`)), timeoutMs) : null;
  return {
    signal: ac.signal,
    dispose() {
      if (t) clearTimeout(t);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

const nowSec = () => Math.floor(Date.now() / 1000);

module.exports = { KINDS, LlmError, asLlmError, FORBIDDEN_ENV, safeEnv, spawnJsonl, runFile, combineSignal, nowSec };
