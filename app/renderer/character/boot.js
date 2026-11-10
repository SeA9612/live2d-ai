// 캐릭터 창 마지막 안전장치(묶음 없이 그대로 읽는 파일). Cubism Core나 렌더러 묶음(dist/)이 없으면
// 빈 창 대신 설치 안내를 보여 준다. 채팅·음성은 메인 쪽이라 그대로 동작한다(PM-B B-09).
(function () {
  'use strict';
  var hasCore = typeof window.Live2DCubismCore !== 'undefined';
  var hasBundle = !!window.__l2d;
  if (hasCore && hasBundle) return;
  var box = document.createElement('div');
  box.id = 'setup-notice';
  box.setAttribute('role', 'alert');
  box.textContent = '캐릭터 표시 파일(Cubism SDK)이 없어요. setup.ps1을 실행해 주세요.';
  var sub = document.createElement('small');
  sub.textContent = '그동안 채팅(Ctrl+Alt+C)과 음성은 그대로 쓸 수 있어요.';
  box.appendChild(sub);
  document.body.appendChild(box);
  var api = window.live2dai;
  if (!api) return;
  // 묶음이 없으면 렌더러 준비 알림도 없으므로 대신 보낸다(메인이 알림·대화 연결을 시작하도록)
  if (!hasBundle) api.emit('renderer.ready', { role: 'character', cubismMissing: true });
  api.emit('renderer.error', { code: 'cubism-missing', message: hasBundle ? 'Cubism Core 없음' : '렌더러 묶음(dist/character.js) 없음' });
})();
