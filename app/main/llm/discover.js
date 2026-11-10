'use strict';
// 실행 파일 찾기. 앱 업데이트로 버전 폴더가 바뀌므로 매번(짧은 캐시) 다시 찾는다.
// 직접 지정: 환경변수 L2D_CLAUDE_EXE / L2D_CODEX_EXE (테스트·문제 해결용)
const fs = require('fs');
const os = require('os');
const path = require('path');

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const subdirs = (p) => {
  try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name)); } catch { return []; }
};
const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };

function semverCmp(a, b) {
  const pa = String(a).split(/[.\-+]/).map((x) => (Number.isNaN(+x) ? x : +x));
  const pb = String(b).split(/[.\-+]/).map((x) => (Number.isNaN(+x) ? x : +x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

// .cmd/.bat 은 셸 없이 실행할 수 없어 쓰지 않는다(.exe만).
function onPath(names, env = process.env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  for (const dir of String((key && env[key]) || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const f = path.join(dir.replace(/^"|"$/g, ''), n);
      if (isFile(f)) return f;
    }
  }
  return null;
}

/** Claude Code: %LOCALAPPDATA%\Claude-Data\*\claude-code\<semver>\*\claude.exe 중 최고 버전 → ~/.local/bin → PATH */
function discoverClaude(env = process.env) {
  if (env.L2D_CLAUDE_EXE && isFile(env.L2D_CLAUDE_EXE)) return { path: env.L2D_CLAUDE_EXE, version: null, source: 'env' };
  const la = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cands = [];
  for (const inst of subdirs(path.join(la, 'Claude-Data'))) {
    for (const ver of subdirs(path.join(inst, 'claude-code'))) {
      for (const h of subdirs(ver)) {
        const f = path.join(h, 'claude.exe');
        if (isFile(f)) cands.push({ path: f, version: path.basename(ver), m: mtime(f) });
      }
    }
  }
  cands.sort((a, b) => semverCmp(b.version, a.version) || b.m - a.m);
  if (cands[0]) return { path: cands[0].path, version: cands[0].version, source: 'claude-desktop' };
  const home = env.USERPROFILE || os.homedir();
  const local = path.join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (isFile(local)) return { path: local, version: null, source: 'local' };
  const p = onPath(process.platform === 'win32' ? ['claude.exe'] : ['claude'], env);
  return p ? { path: p, version: null, source: 'PATH' } : null;
}

/** Codex: %USERPROFILE%\.codex\.sandbox-bin\codex.exe → PATH → (보조) Codex 데스크톱 앱 번들 최신본 */
function discoverCodex(env = process.env) {
  if (env.L2D_CODEX_EXE && isFile(env.L2D_CODEX_EXE)) return { path: env.L2D_CODEX_EXE, version: null, source: 'env' };
  const home = env.USERPROFILE || os.homedir();
  const sandbox = path.join(home, '.codex', '.sandbox-bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
  if (isFile(sandbox)) return { path: sandbox, version: null, source: 'sandbox-bin' };
  const p = onPath(process.platform === 'win32' ? ['codex.exe'] : ['codex'], env);
  if (p) return { path: p, version: null, source: 'PATH' };
  const la = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const bundle = subdirs(path.join(la, 'OpenAI', 'Codex', 'bin'))
    .map((d) => path.join(d, 'codex.exe')).filter(isFile)
    .sort((a, b) => mtime(b) - mtime(a))[0];
  return bundle ? { path: bundle, version: null, source: 'codex-desktop' } : null;
}

/** 짧게 캐시하는 탐색기. 업데이트로 경로가 사라지면 즉시 다시 찾는다. */
function cachedFinder(fn, ttlMs = 60_000) {
  let hit = null;
  let at = 0;
  return function find(force = false) {
    if (!force && hit && Date.now() - at < ttlMs && isFile(hit.path)) return hit;
    hit = fn();
    at = Date.now();
    return hit;
  };
}

module.exports = { discoverClaude, discoverCodex, cachedFinder, semverCmp, onPath };
