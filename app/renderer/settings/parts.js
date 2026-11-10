'use strict';
// 외형·움직임 설정 화면(카테고리 1·2). rpc: parts.list / parts.select / parts.check / parts.import / parts.loadInfo
const api = window.live2dai;
const $ = (id) => document.getElementById(id);
const LEVEL = { full: '완전 호환', partial: '일부 호환', 'needs-setup': '설정 필요', invalid: '사용 불가' };
let state = null;

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

async function refresh() {
  state = await api.rpc('parts.list');
  const apps = $('apps');
  apps.innerHTML = '';
  const none = el('div', `item${!state.selected.appearance ? ' on' : ''}`);
  none.appendChild(el('div', 'name', '외형 없음'));
  none.appendChild(el('small', null, '캐릭터 그림 없이 작은 표시만 보여 줍니다.'));
  none.onclick = () => select({ appearance: '' });
  apps.appendChild(none);
  for (const a of state.appearances) {
    const d = el('div', `item${a.id === state.selected.appearance ? ' on' : ''}`);
    const n = el('div', 'name', a.name);
    if (!a.ok) n.appendChild(el('span', 'badge invalid', '파일 문제'));
    d.appendChild(n);
    d.appendChild(el('small', null, a.ok ? `${a.id} · 기능: ${(a.capabilities || []).join(', ')}` : a.errors.join(' / ')));
    d.onclick = () => a.ok && select({ appearance: a.id });
    apps.appendChild(d);
  }
  const ms = $('motions');
  ms.innerHTML = '';
  for (const m of state.motionSets) {
    const d = el('div', `item${m.id === state.selected.motionSet ? ' on' : ''}`);
    d.appendChild(el('div', 'name', m.name));
    d.appendChild(el('small', null, m.ok ? `${m.id} · 모션 ${m.motions}개${m.targetAppearance.length ? ` · 대상 ${m.targetAppearance.join(', ')}` : ''}` : m.errors.join(' / ')));
    d.onclick = () => m.ok && select({ motionSet: m.id });
    ms.appendChild(d);
  }
  if (!$('src').value) $('src').value = state.sourceDir || '';
  await check();
  await preview();
}

async function select(args) {
  const r = await api.rpc('parts.select', args);
  if (!r.ok) alert(r.message);
  await refresh();
}

async function check() {
  if (!state.selected.appearance) { $('checkSummary').textContent = '외형 없음'; $('checkDetail').textContent = ''; return; }
  const c = await api.rpc('parts.check', {});
  const s = $('checkSummary');
  s.innerHTML = '';
  s.appendChild(document.createTextNode(`점수 ${Math.round((c.score || 0) * 100)}%`));
  s.appendChild(el('span', `badge ${c.level}`, LEVEL[c.level] || c.level));
  const lines = [];
  if (c.errors) lines.push(...c.errors);
  for (const d of c.disabled || []) lines.push(`꺼짐: ${d.id} — ${d.reason}`);
  for (const w of c.warnings || []) lines.push(`참고: ${w}`);
  if (c.states) lines.push(`상태: ${Object.entries(c.states).map(([k, v]) => `${k}=${v === 'motion' ? '모션' : '기본동작'}`).join(', ')}`);
  $('checkDetail').textContent = lines.join('\n') || '문제 없음';
}

async function preview() {
  if (!window.L2DPreview) return;
  try {
    const info = await api.rpc('parts.loadInfo');
    await window.L2DPreview.show($('pv'), info);
  } catch (err) { console.warn('미리보기 실패', err); }
}

async function doImport(kind) {
  const src = $('src').value.trim();
  const id = $('newId').value.trim() || undefined;
  $('impMsg').textContent = '가져오는 중…';
  const r = await api.rpc('parts.import', { kind, srcDir: src, id, name: id });
  $('impMsg').textContent = r.ok ? `등록됨: ${r.id}${r.check ? ` (${LEVEL[r.check.level] || r.check.level})` : ''}` : `실패: ${r.message}`;
  await refresh();
}

$('recheck').onclick = check;
$('impApp').onclick = () => doImport('appearance');
$('impMotion').onclick = () => doImport('motionSet');
for (const b of document.querySelectorAll('[data-pose]')) b.onclick = () => window.L2DPreview && window.L2DPreview.pose($('pv'), b.dataset.pose);
refresh();
