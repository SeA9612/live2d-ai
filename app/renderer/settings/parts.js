'use strict';
// 외형·움직임 설정 화면(카테고리 1·2·12). rpc: parts.list / parts.select / parts.check / parts.import / parts.loadInfo
//   조합: parts.comboSave / parts.comboApply / parts.comboDelete (페르소나·기억은 조합에 넣지 않는다)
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
  const ex = $('exprs');
  ex.innerHTML = '';
  const auto = el('div', `item${!state.selected.expressions ? ' on' : ''}`);
  auto.appendChild(el('div', 'name', '자동'));
  auto.appendChild(el('small', null, '움직임 묶음과 같은 이름의 표정 묶음을 씁니다.'));
  auto.onclick = () => select({ expressions: '' });
  ex.appendChild(auto);
  for (const x of state.expressions || []) {
    const d = el('div', `item${x.id === state.selected.expressions ? ' on' : ''}`);
    d.appendChild(el('div', 'name', x.id));
    d.appendChild(el('small', null, `표정 ${x.names.length}개: ${x.names.slice(0, 8).join(', ')}${x.names.length > 8 ? ' …' : ''}`));
    d.onclick = () => select({ expressions: x.id });
    ex.appendChild(d);
  }
  renderCombos(state.combos || []);
  await refreshSingles();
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

// ───── 개별 동작·표정 ─────
const SG_LEVEL = { full: '완전 호환', partial: '일부 호환', incompatible: '호환 안 됨', unknown: '검사 불가' };
const SG_BADGE = { full: 'full', partial: 'partial', incompatible: 'invalid', unknown: 'needs-setup' };
let sg = null;

async function refreshSingles() {
  sg = await api.rpc('parts.singleList');
  const dl = $('sgTagList');
  dl.innerHTML = '';
  for (const t of [...sg.knownTags, ...sg.expressionNames]) { const o = document.createElement('option'); o.value = t; dl.appendChild(o); }
  const ov = $('sgOverrides');
  ov.innerHTML = '';
  const rows = [...Object.entries(sg.overrides.tags).map(([k, id]) => ['tag', k, id]), ...Object.entries(sg.overrides.expressions).map(([k, id]) => ['expression', k, id])];
  if (!rows.length) ov.textContent = '배정된 개별 항목 없음(모두 움직임 묶음 기본값).';
  for (const [kind, key, id] of rows) {
    const d = el('div', null, `${kind === 'tag' ? '동작' : '표정'} ${key} → ${id} `);
    const b = el('button', 'btn', '해제');
    b.style.padding = '2px 8px';
    b.onclick = async () => { await api.rpc('parts.singleAssign', kind === 'tag' ? { tag: key, id: null } : { expression: key, id: null }); await refreshSingles(); };
    d.appendChild(b);
    ov.appendChild(d);
  }
  const box = $('singles');
  box.innerHTML = '';
  for (const it of sg.items) {
    const d = el('div', 'item');
    d.style.cursor = 'default';
    const n = el('div', 'name', `${it.name} `);
    n.appendChild(el('span', `badge ${SG_BADGE[it.compat.level]}`, SG_LEVEL[it.compat.level] || it.compat.level));
    d.appendChild(n);
    const what = it.kind === 'motion' ? `동작 · 태그 ${it.tags.join(', ')} · ${it.duration ? `${it.duration.toFixed(1)}초` : ''}` : `표정 · ${it.exprName}`;
    d.appendChild(el('small', null, `${it.id} · ${what}${it.compat.reason ? ` · ${it.compat.reason}` : ''}`));
    const row = el('div', null);
    row.style.marginTop = '6px';
    const pv = el('button', 'btn', '미리보기');
    pv.onclick = async () => {
      const f = await api.rpc('parts.singleFile', { id: it.id });
      const okp = window.L2DPreview && window.L2DPreview.playSingle ? await window.L2DPreview.playSingle($('pv'), f) : false;
      $('sgMsg').textContent = okp ? `${it.name} 미리보기 중` : '미리보기를 하지 못했어요(외형이 없거나 파일 문제)';
    };
    row.appendChild(pv);
    const sel = document.createElement('select');
    sel.style.marginLeft = '6px';
    for (const t of it.kind === 'motion' ? [...new Set([...it.tags, ...sg.knownTags])] : [...new Set([it.exprName, ...sg.expressionNames])]) {
      const o = document.createElement('option'); o.value = t; o.textContent = t; sel.appendChild(o);
    }
    row.appendChild(sel);
    const as = el('button', 'btn', '이 동작에 배정');
    as.style.marginLeft = '4px';
    as.disabled = it.compat.level === 'incompatible';
    as.onclick = async () => {
      const r = await api.rpc('parts.singleAssign', it.kind === 'motion' ? { tag: sel.value, id: it.id } : { expression: sel.value, id: it.id });
      $('sgMsg').textContent = r.ok ? `${sel.value}에 ${it.name}을(를) 배정했어요.` : `배정하지 못했어요: ${r.message}`;
      await refreshSingles();
    };
    row.appendChild(as);
    const del = el('button', 'btn danger', '삭제');
    del.style.marginLeft = '6px';
    del.onclick = async () => {
      if (!confirm(`"${it.name}" 개별 항목을 지울까요? 배정된 곳은 묶음 기본값으로 돌아가요.`)) return;
      const r = await api.rpc('parts.singleRemove', { id: it.id });
      $('sgMsg').textContent = r.ok ? '지웠어요.' : `지우지 못했어요: ${r.message}`;
      await refreshSingles();
    };
    row.appendChild(del);
    d.appendChild(row);
    box.appendChild(d);
  }
  if (!sg.items.length) box.appendChild(el('p', 'desc', '등록된 개별 동작·표정이 없어요.'));
}

$('sgImport').onclick = async () => {
  const srcFile = $('sgSrc').value.trim();
  if (!srcFile) { $('sgMsg').textContent = '파일 경로를 넣어 주세요.'; return; }
  const isExpr = /\.exp3\.json$/i.test(srcFile);
  const t = $('sgTags').value.trim();
  const r = await api.rpc('parts.singleImport', { srcFile, id: $('sgId').value.trim() || undefined, tags: isExpr ? undefined : t, exprName: isExpr ? (t || undefined) : undefined, assign: $('sgAssign').checked });
  if (!r.ok) { $('sgMsg').textContent = `등록하지 못했어요: ${r.message}`; return; }
  let msg = `${r.replaced ? '교체' : '등록'}했어요: ${r.id} (${SG_LEVEL[r.compat.level] || r.compat.level})`;
  if (r.assigned === true) msg += ' · 배정함';
  else if (r.assigned === false) msg += ` · 배정 못 함: ${r.assignMessage}`;
  $('sgMsg').textContent = msg;
  await refreshSingles();
};

function renderCombos(list) {
  const box = $('combos');
  box.innerHTML = '';
  if (!list.length) { box.appendChild(el('p', 'desc', '저장된 조합이 없어요.')); return; }
  for (const c of list) {
    const d = el('div', 'item');
    d.style.cursor = 'default';
    const n = el('div', 'name', c.name);
    d.appendChild(n);
    const parts = [`외형 ${c.appearance || '없음'}`, `움직임 ${c.motionSet || '없음'}`, `표정 ${c.expressions || '자동'}`];
    if (c.voice) parts.push(`목소리 ${c.voice.engine || '-'}${c.voice.voiceId ? `/${c.voice.voiceId}` : ''}`);
    if (c.overrides) parts.push(`개별 배정 ${Object.keys(c.overrides.tags).length + Object.keys(c.overrides.expressions).length}개`);
    d.appendChild(el('small', null, parts.join(' · ')));
    const row = el('div', null);
    row.style.marginTop = '6px';
    const apply = el('button', 'btn', '불러오기');
    apply.onclick = async () => {
      const r = await api.rpc('parts.comboApply', { id: c.id });
      $('comboMsg').textContent = r.ok ? `"${c.name}" 조합을 불러왔어요${r.voiceApplied ? '(목소리 포함)' : ''}. 성격과 기억은 그대로예요.` : `불러오지 못했어요: ${r.message}`;
      await refresh();
    };
    const del = el('button', 'btn danger', '삭제');
    del.style.marginLeft = '6px';
    del.onclick = async () => {
      if (!confirm(`"${c.name}" 조합을 지울까요? (외형·움직임 파일은 지우지 않아요)`)) return;
      const r = await api.rpc('parts.comboDelete', { id: c.id });
      $('comboMsg').textContent = r.ok ? `"${c.name}" 조합을 지웠어요.` : `지우지 못했어요: ${r.message}`;
      await refresh();
    };
    row.appendChild(apply);
    row.appendChild(del);
    d.appendChild(row);
    box.appendChild(d);
  }
}

$('comboSave').onclick = async () => {
  const name = $('comboName').value.trim();
  if (!name) { $('comboMsg').textContent = '조합 이름을 넣어 주세요.'; return; }
  const exists = (state.combos || []).some((c) => c.name === name);
  if (exists && !confirm(`"${name}" 조합이 이미 있어요. 지금 조합으로 바꿀까요?`)) return;
  const r = await api.rpc('parts.comboSave', { name, includeVoice: $('comboVoice').checked });
  $('comboMsg').textContent = r.ok ? `"${name}" 조합을 저장했어요.` : `저장하지 못했어요: ${r.message}`;
  if (r.ok) $('comboName').value = '';
  await refresh();
};
$('recheck').onclick = check;
$('impApp').onclick = () => doImport('appearance');
$('impMotion').onclick = () => doImport('motionSet');
for (const b of document.querySelectorAll('[data-pose]')) b.onclick = () => window.L2DPreview && window.L2DPreview.pose($('pv'), b.dataset.pose);
refresh();
