'use strict';
// 카테고리 10b: 어려운 요청을 사용자가 설치한 ChatGPT / Claude 데스크톱 앱으로 넘기기.
//  - open(target): 앱 실행(explorer.exe shell:AppsFolder\<AppID>), 없으면 웹 주소를 기본 브라우저로.
//  - prepare({request, recentTurns}): 그 앱에 붙여넣을 "혼자 읽어도 이해되는" 한국어 질문을 만들어 클립보드에 복사.
//  - 자동 붙여넣기·자동 전송은 절대 하지 않는다. 사용자가 직접 붙여넣고 보낸다.
// ctx.modules.llm.handoff 로 노출된다(명령 팀이 호출).
const { spawn } = require('child_process');
const { runFile } = require('../llm/common');

// 대상 표. 설정 llm.handoffApps 로 항목별 덮어쓰기 가능: { claude: { appIds: [...], url }, ... }
const DEFAULT_TARGETS = {
  chatgpt: {
    label: 'ChatGPT',
    spoken: 'GPT',
    // 시작 메뉴에서 "ChatGPT"로 보이는 앱이 Codex 패키지, "ChatGPT Classic"이 기존 앱
    appIds: ['OpenAI.Codex_2p2nqsd0c76g0!App', 'OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0!ChatGPT'],
    url: 'https://chatgpt.com/',
  },
  claude: {
    label: 'Claude',
    spoken: '클로드',
    appIds: ['Claude_pzs8sxrjxfjjc!Claude'],
    url: 'https://claude.ai/new',
  },
};

const APPID_RE = /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;
const INSTALLED_TTL_MS = 10 * 60_000;

const HANDOFF_SYSTEM = [
  '너는 사용자가 다른 AI 채팅 앱(ChatGPT 또는 Claude)에 붙여넣을 질문 글을 대신 정리해 주는 도우미다.',
  '출력은 붙여넣을 질문 본문만 쓴다. 앞뒤 설명·인사·서명·따옴표·코드 블록 감싸기 없이.',
  '한국어로, 그 글만 읽어도 이해되도록 쓴다: 무엇을 원하는지, 필요한 배경, 지금까지 시도한 것, 조건·제약, 원하는 결과 형식.',
  '최근 대화에서 이 요청과 관련된 내용만 골라 요약해 넣는다. 관련 없는 잡담은 뺀다.',
  '이름·연락처·주소·계정·비밀번호·API 키·토큰·주민번호·카드번호 같은 개인 정보와 비밀은 절대 넣지 않는다. 필요하면 "<내 계정>"처럼 자리표시로 쓴다.',
  '캐릭터 말투, 감정·동작 태그([감정:...] 등), 이모지는 쓰지 않는다. 담백한 존댓말 질문으로 쓴다.',
].join('\n');

// 결과에 섞여 들어간 비밀처럼 보이는 문자열을 가린다(이중 안전장치).
const SECRET_PATTERNS = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /\b\d{6}-[1-4]\d{6}\b/g,                // 주민등록번호
  /\b(?:\d{4}[- ]?){3}\d{4}\b/g,          // 카드번호
  /\b01[016789]-?\d{3,4}-?\d{4}\b/g,       // 휴대전화
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, // 이메일
  /\b(?:password|passwd|pwd|비밀번호)\s*[:=]\s*\S+/gi,
];
function scrubSecrets(text) {
  let out = String(text || '');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[가림]');
  return out;
}

function stripWrapping(text) {
  let t = String(text || '').trim();
  const fence = t.match(/^```[a-z]*\n([\s\S]*?)\n```$/i);
  if (fence) t = fence[1].trim();
  return t.replace(/\[(감정|동작|emotion|gesture)\s*:[^\]]*\]/gi, '').trim();
}

const josa = (word, withBatchim, without) => {
  const c = String(word).charCodeAt(String(word).length - 1);
  if (c >= 0xac00 && c <= 0xd7a3) return (c - 0xac00) % 28 ? withBatchim : without;
  return without; // 영문 약어(GPT 등)는 모음 끝 발음으로 본다
};

/**
 * @param {object} o
 * @param {(opts) => Promise<{text}>} o.chat   llm.chat
 * @param {object} o.settings
 * @param {{writeText}} [o.clipboard]  electron clipboard
 * @param {{openExternal}} [o.shell]   electron shell
 */
function createHandoff({ chat, settings, clipboard, shell, spawnFn = spawn, runFn = runFile, platform = process.platform }) {
  const installedCache = { at: 0, ids: null };

  function targets() {
    let over = null;
    try { over = settings && settings.get ? settings.get('llm.handoffApps') : null; } catch { over = null; }
    const out = {};
    for (const [k, v] of Object.entries(DEFAULT_TARGETS)) out[k] = { ...v, appIds: [...v.appIds] };
    if (over && typeof over === 'object') {
      for (const [k, v] of Object.entries(over)) {
        if (!v || typeof v !== 'object') continue;
        out[k] = { ...(out[k] || { label: k, spoken: k }), ...v };
        if (!Array.isArray(out[k].appIds)) out[k].appIds = [];
      }
    }
    for (const t of Object.values(out)) {
      t.appIds = t.appIds.filter((id) => APPID_RE.test(String(id)));
      if (t.url && !/^https:\/\//i.test(t.url)) t.url = null;
    }
    return out;
  }

  function defaultTarget() {
    let v;
    try { v = settings && settings.get ? settings.get('llm.handoffTarget') : undefined; } catch { v = undefined; }
    return v || 'chatgpt';
  }

  /** 설치된 앱의 AppID 목록 (Get-StartApps, 10분 캐시) */
  async function installedAppIds(force = false) {
    if (platform !== 'win32') return new Set();
    if (!force && installedCache.ids && Date.now() - installedCache.at < INSTALLED_TTL_MS) return installedCache.ids;
    const all = [...new Set(Object.values(targets()).flatMap((t) => t.appIds))];
    if (!all.length) return new Set();
    const list = all.map((id) => `'${id}'`).join(',');
    const r = await runFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-StartApps | Where-Object { @(${list}) -contains $_.AppID } | ForEach-Object { $_.AppID }`], { timeoutMs: 15_000, env: process.env });
    const ids = new Set(String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    installedCache.ids = ids;
    installedCache.at = Date.now();
    return ids;
  }

  function launchApp(appId) {
    // explorer.exe 는 성공해도 종료 코드 1을 돌려준다 → 실행 여부는 설치 확인(Get-StartApps)으로 판단.
    const p = spawnFn('explorer.exe', [`shell:AppsFolder\\${appId}`], { detached: true, stdio: 'ignore', windowsHide: false });
    if (p && p.on) p.on('error', () => {});
    if (p && p.unref) p.unref();
  }

  /** 앱(없으면 웹) 열기. 반환 { ok, target, via:'app'|'web'|null, label, appId?, url?, message } */
  async function open(target) {
    const name = target || defaultTarget();
    const t = targets()[name];
    if (!t) return { ok: false, target: name, via: null, message: `알 수 없는 대상이에요: ${name}` };
    try {
      const ids = await installedAppIds();
      const appId = t.appIds.find((id) => ids.has(id));
      if (appId) {
        launchApp(appId);
        return { ok: true, target: name, via: 'app', appId, label: t.label, spoken: t.spoken, message: `${t.spoken}${josa(t.spoken, '을', '를')} 열었어.` };
      }
    } catch { /* 웹으로 */ }
    if (t.url && shell && shell.openExternal) {
      await shell.openExternal(t.url);
      return { ok: true, target: name, via: 'web', url: t.url, label: t.label, spoken: t.spoken, message: `${t.spoken} 앱이 없어서 웹페이지를 열었어.` };
    }
    return { ok: false, target: name, via: null, label: t.label, message: `${t.spoken}${josa(t.spoken, '을', '를')} 열지 못했어.` };
  }

  function turnsText(recentTurns) {
    const list = Array.isArray(recentTurns) ? recentTurns.slice(-12) : [];
    return list
      .map((t) => ({ role: t && t.role, text: String((t && (t.text ?? t.content)) || '').trim() }))
      .filter((t) => t.text && (t.role === 'user' || t.role === 'assistant'))
      .map((t) => `${t.role === 'user' ? '사용자' : '캐릭터'}: ${t.text.slice(0, 1500)}`)
      .join('\n');
  }

  /** 질문 글 만들기 + 클립보드 복사. LLM을 못 쓰면 요청 원문으로 간단히 만든다. */
  async function prepare({ request, recentTurns, signal } = {}) {
    const req = String(request || '').trim();
    const ctxText = turnsText(recentTurns);
    let text = '';
    let composedBy = 'llm';
    let error = null;
    try {
      const res = await chat({
        purpose: 'handoff',
        system: HANDOFF_SYSTEM,
        messages: [{ role: 'user', content: `[사용자 요청]\n${req || '(최근 대화의 주제)'}\n\n[최근 대화]\n${ctxText || '(없음)'}\n\n위 내용을 다른 AI에게 그대로 붙여넣을 질문 글로 정리해 줘.` }],
        signal,
      });
      text = stripWrapping(res && res.text);
    } catch (e) {
      error = { kind: e.kind || 'unknown', message: e.message };
    }
    if (!text) {
      composedBy = 'fallback';
      text = [req || '아래 대화 주제를 도와주세요.', ctxText ? `\n참고(최근 대화):\n${ctxText}` : ''].join('\n').trim();
    }
    text = scrubSecrets(text);
    let copied = false;
    if (clipboard && clipboard.writeText) {
      try { clipboard.writeText(text); copied = true; } catch { copied = false; }
    }
    return { text, copied, composedBy, error };
  }

  /** 명령 팀용 한 번에: 앱 열기 + 질문 복사(동시에). 결과 문구를 돌려준다. */
  async function run({ target, request, recentTurns, signal } = {}) {
    const [opened, prepared] = await Promise.all([open(target), prepare({ request, recentTurns, signal })]);
    let message;
    if (opened.ok && prepared.copied) {
      message = `${opened.message.replace(/\.$/, '')}. 질문은 클립보드에 복사해 뒀으니 붙여넣고 보내 줘. 여기서 같이 해결해보자!`;
    } else if (opened.ok) {
      message = `${opened.message} 질문을 복사하지 못했으니 직접 적어 줘. 여기서 같이 해결해보자!`;
    } else if (prepared.copied) {
      message = `${opened.message} 질문은 클립보드에 복사해 뒀어.`;
    } else {
      message = `${opened.message} 질문도 복사하지 못했어.`;
    }
    return { ok: opened.ok, message, opened, text: prepared.text, copied: prepared.copied, composedBy: prepared.composedBy };
  }

  return { open, prepare, run, targets, installedAppIds, defaultTarget };
}

module.exports = { createHandoff, DEFAULT_TARGETS, HANDOFF_SYSTEM, scrubSecrets };
