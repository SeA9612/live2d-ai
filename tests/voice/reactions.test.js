'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createReactions, LINES } = require('../../app/main/voice/reactions');

function setup({ busy = false, output = true, fail = false } = {}) {
  const ee = new EventEmitter();
  const emitted = [];
  const bus = { on: (t, f) => ee.on(t, f), emitEvent: (t, p) => { emitted.push({ t, p }); ee.emit(t, p); } };
  const vals = { 'voice.engine': 'fish_audio', 'voice.voiceId': 'v1', 'voice.outputEnabled': output };
  const settings = { get: (k) => vals[k] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-react-'));
  let calls = 0;
  let clock = 0;
  const r = createReactions({
    bus, settings, dir, log: () => {},
    synthesize: async (text) => { calls += 1; if (fail) throw new Error('x'); return { wav_b64: 'AA', text }; },
    makeEvent: (text, res) => ({ text, wav: res.wav_b64, preview: true }),
    isBusy: () => busy,
    now: () => clock,
  });
  return { r, ee, emitted, dir, vals, calls: () => calls, tick: (ms) => { clock += ms; } };
}

test('반응 소리: 한 번 만들어 저장하고, 다시 만들지 않는다', async () => {
  const s = setup();
  await s.r.prepare();
  const total = Object.values(LINES).flat().length;
  assert.strictEqual(s.calls(), total);
  assert.strictEqual(fs.readdirSync(s.dir).length, total);
  await s.r.prepare();
  assert.strictEqual(s.calls(), total);
});

test('반응 소리: 클릭하면 그 부위 소리를 재생하고, 너무 빠른 연타는 건너뛴다', async () => {
  const s = setup();
  await s.r.prepare();
  s.tick(10000);
  s.ee.emit('char.clicked', { region: 'head' });
  assert.strictEqual(s.emitted.length, 1);
  assert.ok(LINES.head.includes(s.emitted[0].p.text));
  s.tick(100);
  s.ee.emit('char.clicked', { region: 'body' });
  assert.strictEqual(s.emitted.length, 1);
  s.tick(1000);
  s.ee.emit('char.clicked', { region: 'legs' });
  assert.ok(LINES.legs.includes(s.emitted[1].p.text));
});

test('반응 소리: 대답 중이거나 목소리가 꺼져 있으면 내지 않는다', async () => {
  for (const opt of [{ busy: true }, { output: false }]) {
    const s = setup(opt);
    await s.r.prepare();
    s.tick(10000);
    assert.strictEqual(s.r.onClick('head'), false);
    assert.strictEqual(s.emitted.length, 0);
  }
});

test('반응 소리: 만들기에 실패하면 소리 없이 넘어간다', async () => {
  const s = setup({ fail: true });
  await s.r.prepare();
  s.tick(10000);
  assert.strictEqual(s.r.onClick('head'), false);
  assert.strictEqual(fs.readdirSync(s.dir).length, 0);
});
