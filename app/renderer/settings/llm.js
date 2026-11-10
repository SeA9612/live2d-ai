'use strict';
// AI 연결 설정 화면: 서비스별 설치·로그인·사용량 표시, 서비스 선택, 로그인 안내(명령만 보여 줌).
(function () {
  const api = window.live2dai;
  const $ = (id) => document.getElementById(id);
  const NAMES = { claude: 'Claude (Claude Code)', codex: 'ChatGPT (Codex)' };
  const msg = (t) => { $('msg').textContent = t || ''; };
  let lastStatus = null;

  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
    }
    for (const k of kids) if (k != null) e.append(k.nodeType ? k : String(k));
    return e;
  };

  const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

  function meter(pctVal, hotAt) {
    if (pctVal == null) return '알 수 없음';
    const m = el('span', { class: `meter${pctVal >= hotAt ? ' hot' : pctVal >= 50 ? ' warn' : ''}` }, el('i'));
    m.firstChild.style.width = `${Math.min(100, pctVal)}%`;
    return el('span', {}, m, `${pctVal}%`);
  }

  function loginText(p) {
    const l = p.login;
    if (!p.installed) return ['설치되지 않음', false];
    if (!l) return ['확인 전 — "다시 확인"을 눌러 주세요', null];
    if (l.loggedIn === false) return [`로그인 필요${l.detail ? ` (${l.detail})` : ''}`, false];
    if (!l.ok) return [l.detail || '사용할 수 없음', false];
    const how = l.method === 'claude.ai' || l.method === 'chatgpt' ? '구독 로그인' : l.method;
    return [`${how} · ${l.plan || ''}${l.expiresAt ? ` · 만료 ${fmtTime(Date.parse(l.expiresAt))}` : ''}`, true];
  }

  function card(name, p) {
    const [lt, ok] = loginText(p);
    const u = p.usage;
    const state = !p.installed ? ['미설치', 'bad'] : ok === false ? ['사용 불가', 'bad']
      : u && (u.billingRisk || u.hardLimited) ? ['멈춤', 'bad'] : ok ? ['사용 가능', 'ok'] : ['확인 전', ''];
    const dl = el('dl', {},
      el('dt', {}, '실행 파일'), el('dd', {}, p.path ? `${p.path}${p.version ? ` (v${p.version})` : ''}` : '찾지 못함'),
      el('dt', {}, '로그인'), el('dd', {}, lt),
      el('dt', {}, '모델'), el('dd', {}, p.model || ''),
      el('dt', {}, '5시간 사용량'), el('dd', {}, u ? meter(u.windowPct, 95) : (p.usageNote || '알 수 없음'), u && u.windowResetsAt ? ` · 초기화 ${fmtTime(u.windowResetsAt)}` : ''),
      el('dt', {}, '주간 사용량'), el('dd', {}, u ? meter(u.weeklyPct, 80) : '알 수 없음', u && u.weeklyResetsAt ? ` · 초기화 ${fmtTime(u.weeklyResetsAt)}` : ''),
    );
    if (u && u.credits) dl.append(el('dt', {}, '크레딧'), el('dd', {}, u.credits.hasCredits ? `있음(${u.credits.balance}) — 한도 근처에서 자동 정지` : '없음(추가 과금 경로 없음)'));
    if (u && u.overage) dl.append(el('dt', {}, '추가 사용량'), el('dd', {}, u.overage.status === 'rejected' ? '꺼짐(안전)' : `${u.overage.status} — 켜져 있으면 한도 근처에서 자동 정지`));
    if (u && u.reason) dl.append(el('dt', {}, '멈춘 이유'), el('dd', { class: 'status-bad' }, u.reason));
    if (p.lastError) dl.append(el('dt', {}, '최근 오류'), el('dd', { class: 'status-bad' }, `${p.lastError.kind}: ${p.lastError.message}`));

    const guide = el('div', { class: 'guide' });
    const bar = el('div', { class: 'bar' },
      el('button', { class: 'btn', onclick: () => showGuide(name, guide) }, '로그인 안내'),
      el('button', { class: 'btn primary', onclick: () => recheck() }, '다시 확인'));
    return el('div', { class: 'card' },
      el('h3', {}, NAMES[name] || name, el('span', { class: `badge ${state[1]}` }, state[0])),
      dl, bar, guide);
  }

  async function showGuide(name, box) {
    if (box.classList.contains('show')) { box.classList.remove('show'); return; }
    try {
      const g = await api.rpc('llm.loginGuide', { provider: name });
      box.replaceChildren(
        el('div', {}, '아래 명령을 직접 실행해 주세요. 이 앱은 비밀번호나 로그인 정보를 다루지 않습니다.'),
        el('code', {}, g.command),
        el('ol', {}, ...g.steps.map((s) => el('li', {}, s))),
      );
      box.classList.add('show');
    } catch (err) { msg(`안내를 불러오지 못했어요: ${err.message}`); }
  }

  function render(s) {
    lastStatus = s;
    $('cards').replaceChildren(...['claude', 'codex'].map((n) => card(n, s.providers[n] || { installed: false })));
    $('chatProvider').value = s.selected.chat || 'claude';
    $('screenProvider').value = s.selected.screen || 'claude';
    const allowed = s.selected.allowed || [];
    $('allowClaude').checked = allowed.includes('claude');
    $('allowCodex').checked = allowed.includes('codex');
    $('handoffTarget').value = s.selected.handoffTarget || 'chatgpt';
  }

  async function load() { render(await api.rpc('llm.status')); }

  async function recheck() {
    msg('확인하는 중… (모델을 부르지 않는 조회만 합니다)');
    try { render(await api.rpc('llm.recheck')); msg('확인했어요.'); } catch (err) { msg(`확인 실패: ${err.message}`); }
  }

  async function set(key, value) {
    try {
      await api.rpc('settings.set', { key, value });
      msg('저장했어요.');
      await load();
    } catch (err) {
      msg(`저장하지 못했어요: ${err.message}`);
      if (lastStatus) render(lastStatus);
    }
  }

  $('chatProvider').addEventListener('change', (e) => set('llm.chatProvider', e.target.value));
  $('screenProvider').addEventListener('change', (e) => set('llm.screenProvider', e.target.value));
  $('handoffTarget').addEventListener('change', (e) => set('llm.handoffTarget', e.target.value));
  const allowChange = () => {
    const v = [];
    if ($('allowClaude').checked) v.push('claude');
    if ($('allowCodex').checked) v.push('codex');
    if (!v.length) { msg('하나 이상은 허용해야 대화할 수 있어요.'); if (lastStatus) render(lastStatus); return; }
    set('llm.allowedProviders', v);
  };
  $('allowClaude').addEventListener('change', allowChange);
  $('allowCodex').addEventListener('change', allowChange);
  $('tryOpen').addEventListener('click', async () => {
    try {
      const r = await api.rpc('llm.handoffOpen', { target: $('handoffTarget').value });
      msg(r.message);
    } catch (err) { msg(`열지 못했어요: ${err.message}`); }
  });

  api.on((ev) => {
    if (ev.type === 'llm.status' && ev.provider) load().catch(() => {});
  });

  load().catch((err) => msg(`불러오기 실패: ${err.message}`));
})();
