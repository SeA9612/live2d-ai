'use strict';
// 트레이 메뉴 문구·상태 반영, 아이콘 PNG 검사(Electron 없이)
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const zlib = require('zlib');

// tray/index.js는 electron을 불러오므로 가짜로 바꿔 둔다
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return { app: {}, Tray: class {}, Menu: {}, nativeImage: {} };
  return origLoad.call(this, req, ...rest);
};
const { buildTemplate } = require('../../app/main/tray');
const { iconPng, crc32 } = require('../../app/main/tray/icon');
Module._load = origLoad;

test('메뉴 문구가 상태를 반영', () => {
  const vals = { 'window.hidden': false, 'window.clickThrough': false, 'window.alwaysOnTop': true, 'mic.enabled': true, 'voice.outputEnabled': true, focusMode: false, 'window.roam': false };
  const calls = [];
  const t = buildTemplate((k) => vals[k], (...a) => calls.push(a));
  const by = (id) => t.find((x) => x.id === id);
  assert.equal(by('settings').label, '설정 열기');
  assert.equal(by('hidden').label, '숨기기');
  assert.equal(by('clickThrough').label, '클릭 통과 켜기');
  assert.equal(by('alwaysOnTop').checked, true);
  assert.equal(by('sendToBack').enabled, false);
  assert.equal(by('mic').label, '마이크 끄기');
  assert.equal(by('quit').label, '종료');
  by('roam').click();
  assert.deepEqual(calls[0], ['toggle', 'window.roam']);

  Object.assign(vals, { 'window.hidden': true, 'window.clickThrough': true, 'window.alwaysOnTop': false, 'mic.enabled': false });
  const t2 = buildTemplate((k) => vals[k], () => {});
  const by2 = (id) => t2.find((x) => x.id === id);
  assert.equal(by2('hidden').label, '다시 나오기');
  assert.equal(by2('clickThrough').label, '클릭 통과 끄기');
  assert.equal(by2('mic').label, '마이크 켜기');
  assert.equal(by2('sendToBack').enabled, false); // 숨김 중
  vals['window.hidden'] = false;
  assert.equal(buildTemplate((k) => vals[k], () => {}).find((x) => x.id === 'sendToBack').enabled, true);
});

test('아이콘 PNG 형식', () => {
  assert.equal(crc32(Buffer.from('IEND')), 0xae426082);
  const png = iconPng(16);
  assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
  assert.equal(png.readUInt32BE(16), 16);
  // IDAT 풀어서 크기 확인
  const idatLen = png.readUInt32BE(33);
  const raw = zlib.inflateSync(png.subarray(41, 41 + idatLen));
  assert.equal(raw.length, 16 * (16 * 4 + 1));
});

test('트레이 메뉴 맨 위에 "대화 창 열기"(PM-A D17)', () => {
  const calls = [];
  const t = buildTemplate(() => false, (...a) => calls.push(a));
  assert.equal(t[0].id, 'chat');
  assert.equal(t[0].label, '대화 창 열기');
  t[0].click();
  assert.deepEqual(calls[0], ['openChat']);
});

test('트레이 "대화 창 열기"는 ui.openChat을 낸다', () => {
  const { EventEmitter } = require('events');
  const bus = new EventEmitter();
  const events = [];
  bus.emitEvent = (type, p = {}) => { events.push(type); bus.emit(type, p); };
  let template = null;
  const fake = {
    app: { quit() {} },
    Tray: class { setContextMenu() {} setToolTip() {} on() {} isDestroyed() { return false; } },
    Menu: { buildFromTemplate: (t) => { template = t; return {}; } },
    nativeImage: { createFromBuffer: () => ({ addRepresentation() {} }), createEmpty: () => ({ addRepresentation() {} }) },
  };
  const orig = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? fake : orig.call(this, req, ...rest); };
  const p = require.resolve('../../app/main/tray');
  delete require.cache[p];
  delete require.cache[require.resolve('../../app/main/tray/icon')];
  try {
    const tray = require('../../app/main/tray');
    tray.init({ bus, settings: { get: () => false, set() {} }, modules: {} });
  } finally { Module._load = orig; delete require.cache[p]; }
  template.find((x) => x.id === 'chat').click();
  assert.deepEqual(events, ['ui.openChat']);
});
