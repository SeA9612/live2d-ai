'use strict';
// 화면 함께 보기 설정: 모니터 선택·시작/중지·실시간 미리보기·화면 반응량·최근 관찰
(function () {
  const api = window.live2dai;
  const $ = (id) => document.getElementById(id);
  const LEVELS = [0, 2.5, 5, 7.5, 10];
  let active = false;

  function fmtAgo(ms) {
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}초 전` : `${Math.floor(s / 60)}분 ${s % 60}초 전`;
  }

  async function refresh() {
    const st = await api.rpc('screen.status');
    active = st.active;
    const sel = $('display');
    const cur = sel.value;
    sel.innerHTML = '';
    for (const d of st.displays) {
      const o = document.createElement('option');
      o.value = String(d.id);
      o.textContent = d.name;
      sel.appendChild(o);
    }
    if (st.active) sel.value = String(st.displayId);
    else if (cur && st.displays.some((d) => String(d.id) === cur)) sel.value = cur;
    $('start').disabled = false;
    $('start').textContent = st.active ? '모니터 변경' : '공유 시작';
    $('stop').disabled = !st.active;
    $('state').innerHTML = st.active ? `<span class="live">● 공유 중</span> ${escapeHtml(st.label)}` : '공유 중이 아님';
    if (st.blocked) $('msg').textContent = `AI 연결 문제(${st.blocked})로 화면 분석을 멈췄어요. 로컬 감지와 미리보기는 계속됩니다.`;
    const s = await api.rpc('proactive.getSettings').catch(() => null);
    if (s) {
      const i = Math.max(0, LEVELS.indexOf(s['screen.reactLevel']));
      $('react').value = i; $('reactVal').textContent = LEVELS[i];
    }
    await loadObs();
  }

  function escapeHtml(t) { return String(t || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  async function loadObs() {
    const list = await api.rpc('screen.observations');
    const ul = $('obs');
    ul.innerHTML = '';
    if (!list.length) { ul.innerHTML = '<li class="help">아직 없음</li>'; return; }
    const now = Date.now();
    for (const o of list.slice().reverse()) {
      const li = document.createElement('li');
      li.innerHTML = `<span class="d">${fmtAgo(now - o.t)}</span>${escapeHtml(o.text)}`;
      ul.appendChild(li);
    }
  }

  async function loadStats() {
    if (!$('stats').closest('details').open) return;
    const s = await api.rpc('screen.stats');
    $('stats').textContent = [
      `로컬 캡처 ${s.fps} fps (프레임 ${s.frames}), JPEG ${s.jpegs}장(평균 ${s.avgJpegKB}KB), 링 버퍼 ${s.ringFrames}장`,
      `변화 ${s.changes}(큰 변화 ${s.bigChanges}, 연속 ${s.continuous}), 금방 사라진 변화 ${s.transients}`,
      `AI 분석 ${s.analysesSent}회 + 직접 질문 ${s.directQuestions}회, 간격 중앙값 ${s.intervalMs.median ? Math.round(s.intervalMs.median / 1000) + '초' : '-'}`,
      `변화→관찰 지연 중앙값 ${s.changeToObservationMs.median ? (s.changeToObservationMs.median / 1000).toFixed(1) + '초' : '-'}, 분석 없이 지나간 변화 ${s.coalescedEvents + s.unanalyzedNow}`,
      `캡처 CPU ${s.captureCpuPercent ?? '-'}%`,
    ].join('\n');
  }

  $('start').addEventListener('click', async () => {
    $('msg').textContent = '';
    const displayId = Number($('display').value);
    const r = await api.rpc(active ? 'screen.changeDisplay' : 'screen.start', { displayId });
    if (!r.ok) $('msg').textContent = r.message || `시작하지 못했어요 (${r.reason})`;
    refresh();
  });
  $('stop').addEventListener('click', async () => { await api.rpc('screen.stop'); refresh(); });
  $('popout').addEventListener('click', () => api.rpc('screen.openPreview'));
  $('react').addEventListener('input', (e) => { $('reactVal').textContent = LEVELS[e.target.value]; });
  $('react').addEventListener('change', (e) => api.rpc('proactive.setSetting', { key: 'screen.reactLevel', value: LEVELS[e.target.value] }));

  window.ScreenPreview.attach($('v'), {
    fpsEl: $('fps'),
    onState: (text) => { $('tag').textContent = text; },
  });

  api.on((ev) => {
    if (ev.type === 'screen.status') {
      refresh();
      if (ev.reason === 'display_removed') $('msg').textContent = '공유하던 모니터 연결이 끊어져서 공유를 멈췄어요.';
    }
    if (ev.type === 'screen.observation') loadObs();
    if (ev.type === 'settings.changed' && ev.key === 'screen.reactLevel') refresh();
  });
  setInterval(loadStats, 2000);
  setInterval(loadObs, 5000);
  refresh();
})();
