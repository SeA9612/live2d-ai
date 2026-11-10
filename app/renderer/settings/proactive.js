'use strict';
// 먼저 말 걸기·화면 반응량·추가 확인·집중 모드 설정 화면
(function () {
  const api = window.live2dai;
  const $ = (id) => document.getElementById(id);
  const LEVELS = [0, 2.5, 5, 7.5, 10];
  const PRO_DESC = {
    0: '먼저 말을 걸지 않습니다.',
    2.5: '아주 가끔(최소 45분 간격, 오래 조용할 때만).',
    5: '가끔(최소 20분 간격).',
    7.5: '자주(최소 10분 간격).',
    10: '수다스럽게(최소 4분 간격). 대답이 없으면 스스로 줄입니다.',
  };
  const REACT_DESC = {
    0: '화면에 먼저 반응하지 않습니다. 대화 중일 때만 큰 화면 변화를 가끔 살펴 둡니다.',
    2.5: '눈에 띄는 일에만 가끔 반응(반응 간격 최소 20분, 화면 분석 시간당 최대 12회).',
    5: '흥미로운 변화에 반응(최소 10분, 분석 시간당 최대 18회).',
    7.5: '자주 반응(최소 5분, 분석 시간당 최대 24회).',
    10: '적극적으로 반응(최소 2분 30초, 분석 시간당 최대 30회).',
  };

  function followDesc(f) {
    if (f === 0) return '대답이 없어도 다시 묻지 않습니다.';
    const delay = Math.round(6 - 4 * f);
    return `대답이 없으면 약 ${delay}분 뒤 ${Math.round(f * 80)}% 확률로 한 번만 확인합니다. 그래도 없으면 더 오래 기다립니다.`;
  }

  async function set(key, value) {
    try {
      await api.rpc('proactive.setSetting', { key, value });
      $('note').textContent = '';
    } catch (err) {
      $('note').textContent = `저장 실패: ${err.message}`;
    }
  }

  function render(s) {
    $('focus').checked = Boolean(s.focusMode);
    $('focusCard').classList.toggle('focus-on', Boolean(s.focusMode));
    const pi = Math.max(0, LEVELS.indexOf(s['proactive.level']));
    const ri = Math.max(0, LEVELS.indexOf(s['screen.reactLevel']));
    $('proactive').value = pi; $('proactiveVal').textContent = LEVELS[pi]; $('proactiveDesc').textContent = PRO_DESC[LEVELS[pi]];
    $('react').value = ri; $('reactVal').textContent = LEVELS[ri]; $('reactDesc').textContent = REACT_DESC[LEVELS[ri]];
    const f = typeof s['proactive.followUp'] === 'number' ? s['proactive.followUp'] : 0.5;
    $('followUp').value = Math.round(f * 100);
    $('followUpDesc').textContent = followDesc(f);
    const notes = [];
    if (s.voiceOutputEnabled === false || s['voice.outputEnabled'] === false) notes.push('음성 출력이 꺼져 있어 먼저 하는 말은 글(말풍선·채팅)로만 나옵니다.');
    if (s.blocked) notes.push(`AI 사용 한도/연결 문제(${s.blocked})로 먼저 말하기가 잠시 멈춰 있습니다. 추가 결제 없이 기다립니다.`);
    $('note').textContent = notes.join(' ');
  }

  async function load() { render(await api.rpc('proactive.getSettings')); }

  $('focus').addEventListener('change', (e) => set('focusMode', e.target.checked));
  $('proactive').addEventListener('input', (e) => { const v = LEVELS[e.target.value]; $('proactiveVal').textContent = v; $('proactiveDesc').textContent = PRO_DESC[v]; });
  $('proactive').addEventListener('change', (e) => set('proactive.level', LEVELS[e.target.value]));
  $('react').addEventListener('input', (e) => { const v = LEVELS[e.target.value]; $('reactVal').textContent = v; $('reactDesc').textContent = REACT_DESC[v]; });
  $('react').addEventListener('change', (e) => set('screen.reactLevel', LEVELS[e.target.value]));
  $('followUp').addEventListener('input', (e) => { $('followUpDesc').textContent = followDesc(e.target.value / 100); });
  $('followUp').addEventListener('change', (e) => set('proactive.followUp', Number(e.target.value) / 100));

  api.on((ev) => {
    if (ev.type === 'settings.changed' && ['focusMode', 'proactive.level', 'proactive.followUp', 'screen.reactLevel', 'voice.outputEnabled'].includes(ev.key)) load();
    if (ev.type === 'proactive.status') load();
  });
  load();
})();
