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
  '출력은 붙여넣을 질문 본문만 쓴다. 첫 줄부터 바로 질문 내용으로 시작하고, 앞뒤 설명("다음은 …입니다" 등)·인사·서명·따옴표·코드 블록 감싸기는 쓰지 않는다.',
  '[가림]으로 표시된 부분은 가려진 비밀이다. 그 자리는 "<API 키>"처럼 자리표시로 쓴다.',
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
  /\b0\d{1,2}-\d{3,4}-\d{4}\b/g,          // 유선 전화
  // 한글 앞에서는 \b 가 동작하지 않아 경계 없이 쓴다
  // 값만 가린다(R-04): "비밀번호: x", "비밀번호는 x", "password=x" — "암호화폐", "비밀번호를 잊었어" 같은 주제 단어는 그대로.
  /(?:password|passwd|pwd|비밀번호|패스워드|암호)(?:\s*[:=]\s*|(?:는|은)\s+)(?!(?:뭐|뭘|무엇|어떻게|잊|까먹|바꾸|바꿔|모르|틀려|틀렸)[가-힣]*)\S+/gi,
  // "키: 180cm"(키=신장)는 가리지 않는다. API 키·인증키·비밀키·토큰 값만.
  /(?:api[_ -]?key|secret[_ -]?key|client[_ -]?secret|secret|access[_ -]?token|token|토큰|인증\s?키|비밀\s?키|API\s?키|액세스\s?키)\s*[:=]\s*\S+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/g,
  // 긴 토큰류(영문+숫자 섞인 32자 이상). 소문자 16진수만으로 된 것(git 커밋 해시·체크섬)은 제외.
  /\b(?![0-9a-f]{32,}\b)(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g,
  // 주소: "101동 202호"(먼저), "OO시/도 OO구/군/시 (OO구) OO로/길/동 123-4"
  /\d{1,4}동\s*\d{1,4}호/g,
  /[가-힣]{2,}(?:특별시|광역시|특별자치시|특별자치도|시|도)\s+[가-힣]+(?:시|군|구)(?:\s+[가-힣]+(?:구|읍|면))?\s+[가-힣0-9]+(?:로|길|동|리)\s*\d+(?:-\d+)?(?:번길)?(?:\s*\d+(?:-\d+)?)?/g, // 번지 숫자가 있는 주소만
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
  t = t.replace(/\[(감정|동작|emotion|gesture)\s*:[^\]]*\]/gi, '').trim();
  // 모델이 앞에 붙이는 설명 한 줄("다음은 정리한 질문입니다:", "질문 본문만 출력한다." 등)을 뗀다.
  const META = /^(다음은|아래는|정리한|정리된|순수하게|붙여넣을|질문 (글|본문)|여기|here)[^\n]{0,60}$|^[^\n]{0,60}(출력한다|출력합니다|정리했습니다|정리했어요|입니다:|입니다\.?:)\s*$/i;
  const lines = t.split('\n');
  while (lines.length > 1 && META.test(lines[0].trim()) && lines[0].trim().length <= 80) {
    lines.shift();
    while (lines.length > 1 && !lines[0].trim()) lines.shift();
  }
  return lines.join('\n').trim();
}

function reason(err) {
  switch (err && err.kind) {
    case 'rate_limited': return '구독 사용 한도에 닿았어';
    case 'logged_out': return 'AI 연결에 로그인이 필요해';
    case 'network': return '인터넷 연결이 불안정해';
    case 'timeout': return '시간이 너무 오래 걸렸어';
    case 'billing_risk': return '추가 비용 위험이 있어서 멈췄어';
    case 'unavailable': return 'AI 연결이 준비되지 않았어';
    default: return '문제가 생겼어';
  }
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
function createHandoff({ chat, settings, clipboard, shell, spawnFn = spawn, runFn = runFile, platform = process.platform, getMemory }) {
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

  // 최근 대화: 잊은 기억을 걸러 주는 memory.getContext 를 우선 쓴다(F7). 기억 원본 파일은 읽지 않는다.
  // 기억 모듈이 없을 때만 호출자가 준 recentTurns 를 쓴다.
  async function loadTurns(recentTurns) {
    const mem = typeof getMemory === 'function' ? getMemory() : null;
    if (mem && mem.getContext) {
      try {
        const c = await mem.getContext({ query: '', maxChars: 4000 });
        if (c && Array.isArray(c.recentTurns)) return c.recentTurns.map((t) => ({ role: t.role, text: t.text }));
      } catch { /* 아래 */ }
    }
    return Array.isArray(recentTurns) ? recentTurns : [];
  }

  // 비밀·개인 식별 정보는 LLM 에 보내기 "전에" 가린다(F7). 결과에도 한 번 더 가린다.
  function turnsText(list) {
    return list.slice(-12)
      .map((t) => ({ role: t && t.role, text: String((t && (t.text ?? t.content)) || '').trim() }))
      .filter((t) => t.text && (t.role === 'user' || t.role === 'assistant'))
      .map((t) => `${t.role === 'user' ? '사용자' : '캐릭터'}: ${scrubSecrets(t.text.slice(0, 1500))}`)
      .join('\n');
  }

  function copy(text) {
    if (!clipboard || !clipboard.writeText) return false;
    try { clipboard.writeText(text); return true; } catch { return false; }
  }

  /** 질문 글 만들기 + 클립보드 복사. LLM을 못 쓰면 가린 요청 원문으로 만든다. 자동 붙여넣기·전송 없음. */
  async function prepare({ request, recentTurns, signal } = {}) {
    const req = scrubSecrets(String(request || '').trim());
    const ctxText = turnsText(await loadTurns(recentTurns));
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
    const copied = copy(text);
    return { ok: copied, text, copied, composedBy, error, message: copied ? '' : '클립보드에 복사하지 못했어.' };
  }

  /**
   * 명령 팀용(F6): 앱을 "먼저" 열고(onOpened 로 바로 안내 가능), 질문 정리는 동시에 진행 → 준비되면 복사하고 최종 문구.
   * 정리에 실패해도 앱은 열린 채로 이유를 알려 준다. 자동 붙여넣기·전송 없음.
   * @param {(info:{opened, message}) => void} [onOpened]  앱을 연 직후 호출(중간 안내용)
   */
  async function run({ target, request, recentTurns, signal, onOpened } = {}) {
    const preparing = prepare({ request, recentTurns, signal })
      .catch((e) => ({ ok: false, copied: false, text: '', error: { kind: e.kind || 'unknown', message: e.message } }));
    const opened = await open(target);
    const name = opened.spoken || opened.label || target || '앱';
    const where = opened.via === 'web' ? `${name} 웹페이지` : name;
    if (onOpened) {
      try {
        onOpened({ opened, message: opened.ok ? `${where}${josa(where, '을', '를')} 열었어. 질문 정리해서 복사할게, 잠깐만!` : opened.message });
      } catch { /* 안내 실패는 무시 */ }
    }
    const prepared = await preparing;
    let message;
    if (opened.ok && prepared.copied) {
      message = `${opened.message.replace(/\.$/, '')}. 질문 정리해서 복사했어, 붙여넣고 보내 줘. 여기서 같이 해결해보자!`;
    } else if (opened.ok) {
      const why = prepared.error ? `질문을 정리하지 못했어(${reason(prepared.error)}).` : '질문을 클립보드에 복사하지 못했어.';
      message = `${where}${josa(where, '은', '는')} 열어 뒀어. 그런데 ${why} 물어볼 내용을 직접 적어 줘. 여기서 같이 해결해보자!`;
    } else if (prepared.copied) {
      message = `${opened.message} 질문은 정리해서 복사해 뒀으니 직접 열어서 붙여넣어 줘.`;
    } else {
      message = `${opened.message} 질문도 복사하지 못했어.`;
    }
    return { ok: opened.ok, message, opened, text: prepared.text, copied: !!prepared.copied, composedBy: prepared.composedBy, error: prepared.error || null };
  }

  return { open, prepare, run, targets, installedAppIds, defaultTarget };
}

module.exports = { createHandoff, DEFAULT_TARGETS, HANDOFF_SYSTEM, scrubSecrets };
