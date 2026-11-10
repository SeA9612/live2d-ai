'use strict';
// 기억 관리 화면: 장기 기억 확인·수정·삭제, 잊은 항목, 저장 위치, 대화 기록 파일 삭제
(function () {
  const api = window.live2dai;
  const $ = (id) => document.getElementById(id);
  const msg = (t) => { $('msg').textContent = t; };
  const fmt = (ts) => (ts ? new Date(ts).toLocaleString('ko-KR') : '');

  function el(tag, props = {}, ...children) {
    const e = document.createElement(tag);
    Object.assign(e, props);
    for (const c of children) e.append(c);
    return e;
  }

  // 확인 창. 확인하면 true
  function ask(text) {
    return new Promise((resolve) => {
      $('confirmText').textContent = text;
      $('confirm').classList.add('show');
      const done = (v) => {
        $('confirm').classList.remove('show');
        $('cYes').onclick = null; $('cNo').onclick = null;
        resolve(v);
      };
      $('cYes').onclick = () => done(true);
      $('cNo').onclick = () => done(false);
      $('cNo').focus();
    });
  }

  async function loadItems() {
    const list = await api.rpc('memory.list');
    const ul = $('items');
    ul.replaceChildren();
    if (!list.length) { ul.append(el('li', { className: 'empty', textContent: '저장된 장기 기억이 없습니다' })); return; }
    for (const it of list) {
      const t = el('span', { className: 't', textContent: it.text });
      const d = el('span', { className: 'd', textContent: fmt(it.updatedAt) });
      const edit = el('button', { textContent: '수정' });
      const del = el('button', { textContent: '삭제' });
      const li = el('li', {}, t, d, edit, del);
      edit.onclick = () => {
        const input = el('input', { value: it.text });
        const save = el('button', { className: 'primary', textContent: '저장' });
        const cancel = el('button', { textContent: '취소' });
        li.replaceChildren(input, save, cancel);
        input.focus();
        save.onclick = async () => {
          try { await api.rpc('memory.update', { id: it.id, text: input.value }); msg('수정했습니다'); } catch (e) { msg(`수정 실패: ${e.message}`); }
          loadItems();
        };
        cancel.onclick = loadItems;
      };
      del.onclick = async () => {
        if (!(await ask(`"${it.text}" 기억을 삭제할까요?`))) return;
        await api.rpc('memory.delete', { id: it.id });
        msg('삭제했습니다');
        loadItems();
      };
      ul.append(li);
    }
  }

  async function loadForgotten() {
    const list = await api.rpc('memory.forgotten');
    const ul = $('forgotten');
    ul.replaceChildren();
    if (!list.length) { ul.append(el('li', { className: 'empty', textContent: '잊은 항목이 없습니다' })); return; }
    for (const f of list) {
      const back = el('button', { textContent: '되돌리기' });
      back.onclick = async () => {
        await api.rpc('memory.unforget', { id: f.id });
        msg(`"${f.query}"를 다시 대화에 쓰도록 했습니다`);
        loadForgotten();
      };
      ul.append(el('li', {}, el('span', { className: 't', textContent: f.query }), el('span', { className: 'd', textContent: fmt(f.createdAt) }), back));
    }
  }

  async function loadLocation() {
    const loc = await api.rpc('memory.location');
    $('loc').value = loc.dir;
    const p = $('problem');
    if (loc.problem) {
      p.textContent = `기억을 저장할 수 없습니다(${loc.problem.error}). 기록 ${loc.queued}건을 보관 중입니다. 쓸 수 있는 위치를 골라 옮겨 주세요.`;
      p.classList.add('show');
    } else {
      p.classList.remove('show');
    }
  }

  async function loadDates() {
    const dates = await api.rpc('memory.recordDates');
    const sel = $('dates');
    sel.replaceChildren(...dates.slice().reverse().map((d) => el('option', { value: d, textContent: d })), el('option', { value: '__all', textContent: '전체' }));
    $('delRecords').disabled = !dates.length;
  }

  $('pick').onclick = async () => {
    const dir = await api.rpc('memory.pickLocation');
    if (dir) $('loc').value = dir;
  };
  $('move').onclick = async () => {
    try {
      await api.rpc('memory.setLocation', { dir: $('loc').value.trim() });
      msg('저장 위치를 옮겼습니다');
    } catch (e) { msg(`옮기기 실패: ${e.message}`); }
    refreshAll();
  };
  $('delRecords').onclick = async () => {
    const v = $('dates').value;
    const all = v === '__all';
    const ok = await ask(all
      ? '모든 대화 기록·요약 파일을 컴퓨터에서 지웁니다. 되돌릴 수 없습니다. 계속할까요?'
      : `${v} 대화 기록·요약 파일을 컴퓨터에서 지웁니다. 되돌릴 수 없습니다. 계속할까요?`);
    if (!ok) return;
    try {
      const r = await api.rpc('memory.deleteRecords', all ? { all: true, confirm: true } : { date: v, confirm: true });
      msg(`파일 ${r.removedFiles.length}개, 대화 ${r.removedRecords}건을 지웠습니다`);
    } catch (e) { msg(`삭제 실패: ${e.message}`); }
    loadDates();
  };

  function refreshAll() {
    return Promise.all([loadItems(), loadForgotten(), loadLocation(), loadDates()]).catch((e) => msg(`불러오기 실패: ${e.message}`));
  }

  if (api.on) {
    api.on((ev) => {
      if (ev.type && ev.type.startsWith('memory.')) refreshAll();
    });
  }
  refreshAll();
})();
