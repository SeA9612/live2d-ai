'use strict';
// 페르소나 편집 화면. 적용 전에는 메인의 현재 페르소나가 바뀌지 않는다.
(function () {
  const api = window.live2dai;
  const $ = (id) => document.getElementById(id);
  const ta = $('text');
  const applyBtn = $('apply');
  const status = $('status');
  const modal = $('confirm');

  let applied = ''; // 편집창 기준 적용된 내용(기본 페르소나면 빈 문자열)
  let leaving = false;

  const isDirty = () => ta.value.trim() !== applied.trim();

  function render(p) {
    // 기본 페르소나는 빈 칸으로 보여 주고, 안내 문구로 내용을 보여 준다.
    applied = p.isDefault ? '' : p.text;
    ta.value = applied;
    ta.placeholder = p.defaultText;
    refresh();
    const when = p.appliedAt ? new Date(p.appliedAt).toLocaleString('ko-KR') : '';
    status.textContent = `${p.isDefault ? '기본 성격 사용 중' : '사용자 성격 사용 중'}${when ? ` · 적용 ${when}` : ''}${p.unsaved ? ' · 파일 저장 실패(기억 위치 확인)' : ''}`;
  }

  function refresh() {
    const dirty = isDirty();
    applyBtn.disabled = !dirty;
    status.classList.toggle('dirty', dirty);
    if (dirty) status.textContent = '적용하지 않은 변경이 있습니다';
  }

  async function load() { render(await api.rpc('persona.get')); }

  async function apply() {
    try {
      render(await api.rpc('persona.apply', { text: ta.value }));
      return true;
    } catch (err) {
      status.textContent = `적용 실패: ${err.message}`;
      return false;
    }
  }

  // 설정 창 안(iframe)에서는 바깥 틀에 "떠나도 됨"을 알려 원래 하려던 동작(다른 화면 열기·창 닫기)을 이어 가게 한다.
  function closeNow() {
    leaving = true;
    if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'l2d-leave-ok' }, '*');
    else window.close();
  }

  ta.addEventListener('input', refresh);
  applyBtn.addEventListener('click', apply);
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.key === 'Enter' && isDirty()) apply();
  });

  // 미적용 변경이 있으면 닫기를 막고 세 가지 선택지를 보여 준다.
  window.addEventListener('beforeunload', (e) => {
    if (leaving || !isDirty()) return;
    e.preventDefault();
    e.returnValue = '';
    modal.classList.add('show');
    $('cApply').focus();
  });
  $('cApply').addEventListener('click', async () => { if (await apply()) closeNow(); });
  $('cDiscard').addEventListener('click', () => { ta.value = applied; closeNow(); });
  // 계속 편집: 바깥 틀이 기억해 둔 이동(다른 화면 열기)을 취소한다.
  $('cKeep').addEventListener('click', () => {
    modal.classList.remove('show');
    ta.focus();
    if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'l2d-leave-cancel' }, '*');
  });

  load().catch((err) => { status.textContent = `불러오기 실패: ${err.message}`; });
})();
