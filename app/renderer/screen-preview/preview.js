'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  window.ScreenPreview.attach($('v'), {
    fpsEl: $('fps'),
    onState: (text, active) => {
      $('state').textContent = text;
      $('dot').classList.toggle('on', active);
      if (!active) $('obs').classList.remove('show');
    },
  });
  window.live2dai.on((ev) => {
    if (ev.type === 'screen.observation') {
      $('obs').textContent = `AI 관찰: ${ev.summary}`;
      $('obs').classList.add('show');
    }
  });
})();
