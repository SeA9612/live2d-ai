'use strict';
// 3D 캐릭터 5단계(쓰다듬기·클릭·끌기) 시험. 실제 연결 서버에 가짜 몸을 붙여 확인한다.
// 실행: node --test tests/avatar3d/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { createAvatarBridge, PROTO } = require('../../app/main/avatar3d');
const { attachInteract } = require('../../app/main/avatar3d/interact');

const quiet = { info() {}, warn() {}, error() {} };

function makeBus() {
  const bus = new EventEmitter();
  bus.log = [];
  bus.emitEvent = (type, payload = {}) => { const ev = { type, ...payload }; bus.log.push(ev); bus.emit(type, ev); return ev; };
  bus.of = (type) => bus.log.filter((e) => e.type === type);
  return bus;
}

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
  return false;
};

async function connectedBody({ delayMs = 0 } = {}) {
  const bus = makeBus();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'avatar3d-')), 'bridge.json');
  const bridge = createAvatarBridge({ bus, discoveryFile: file, port: await freePort(), log: quiet });
  attachInteract({ bus, bridge, delayMs });
  await bridge.start();
  const { token, port } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ t: 'hello', token, proto: PROTO }));
  await until(() => bridge.status().connected);
  const send = (m) => ws.send(JSON.stringify(m));
  const close = async () => { ws.close(); await bridge.stop(); };
  return { bus, send, close };
}

test('머리 쓰다듬기는 char.clicked(head)로 바뀌어 기존 반응 대사로 이어진다', async () => {
  const { bus, send, close } = await connectedBody();
  send({ t: 'interact', kind: 'pat', region: 'head', source: 'Head' });
  assert.ok(await until(() => bus.of('char.clicked').length === 1));
  assert.deepStrictEqual(
    (({ region, kind, source }) => ({ region, kind, source }))(bus.of('char.clicked')[0]),
    { region: 'head', kind: 'pat', source: 'avatar3d' },
  );
  await close();
});

test('모르는 부위는 body로 본다', async () => {
  const { bus, send, close } = await connectedBody();
  send({ t: 'interact', kind: 'touch', region: 'tail' });
  assert.ok(await until(() => bus.of('char.clicked').length === 1));
  assert.strictEqual(bus.of('char.clicked')[0].region, 'body');
  await close();
});

test('끌기는 Live2D 창을 움직이는 char.dragged가 아니라 avatar3d.dragged로 낸다', async () => {
  const { bus, send, close } = await connectedBody();
  send({ t: 'interact', kind: 'dragStart' });
  send({ t: 'interact', kind: 'dragEnd' });
  assert.ok(await until(() => bus.of('avatar3d.dragged').length === 2));
  assert.deepStrictEqual(bus.of('avatar3d.dragged').map((e) => e.phase), ['start', 'end']);
  assert.strictEqual(bus.of('char.dragged').length, 0);
  await close();
});

test('한국어 대사는 MateEngine 반응 소리 뒤에 나오도록 잠깐 기다리고, 연속 쓰다듬기에는 한 번만', async () => {
  const { bus, send, close } = await connectedBody({ delayMs: 150 });
  send({ t: 'interact', kind: 'pat', region: 'head' });
  send({ t: 'interact', kind: 'pat', region: 'head' });
  await new Promise((r) => setTimeout(r, 60));
  assert.strictEqual(bus.of('char.clicked').length, 0, '바로 내지 않는다');
  assert.ok(await until(() => bus.of('char.clicked').length === 1));
  await new Promise((r) => setTimeout(r, 250));
  assert.strictEqual(bus.of('char.clicked').length, 1, '기다리는 동안 온 쓰다듬기는 합친다');
  await close();
});

test('알 수 없는 종류는 무시한다', async () => {
  const { bus, send, close } = await connectedBody();
  send({ t: 'interact', kind: 'explode' });
  send({ t: 'interact', kind: 'pat', region: 'head' });
  assert.ok(await until(() => bus.of('char.clicked').length === 1));
  assert.strictEqual(bus.log.filter((e) => e.type === 'char.clicked' || e.type === 'avatar3d.dragged').length, 1);
  await close();
});
