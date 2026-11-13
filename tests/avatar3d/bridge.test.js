'use strict';
// 3D 캐릭터 연결(1단계: 연결만) 시험. 가짜 MateEngine 클라이언트로 인증·교체·찾기 파일을 확인한다.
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

function makeBus() {
  const bus = new EventEmitter();
  bus.log = [];
  bus.emitEvent = (type, payload = {}) => {
    const ev = { type, ts: Date.now(), ...payload };
    bus.log.push(ev); bus.emit(type, ev); bus.emit('*', ev);
    return ev;
  };
  bus.of = (type) => bus.log.filter((e) => e.type === type);
  return bus;
}

const quiet = { info() {}, warn() {}, error() {} };

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar3d-'));
  return path.join(dir, 'bridge.json');
}

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function setup(opts = {}) {
  const bus = makeBus();
  const file = tmpFile();
  const bridge = createAvatarBridge({ bus, discoveryFile: file, port: await freePort(), log: quiet, ...opts });
  await bridge.start();
  return { bus, file, bridge };
}

// 접속해서 받은 메시지·종료 코드를 모은다
function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const got = [];
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  ws.on('message', (d) => got.push(JSON.parse(d.toString())));
  const opened = new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  return { ws, got, closed, opened };
}

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
};

test('찾기 파일에 포트·토큰을 쓰고, 멈추면 지운다', async () => {
  const { file, bridge } = await setup();
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(d.port, bridge.status().port);
  assert.strictEqual(typeof d.token, 'string');
  assert.ok(d.token.length >= 32);
  assert.strictEqual(d.proto, PROTO);
  assert.ok(!fs.existsSync(`${file}.bak`), '토큰 파일의 백업을 남기지 않는다');
  await bridge.stop();
  assert.ok(!fs.existsSync(file));
});

test('올바른 hello에는 welcome, ready로 아바타 정보를 기록한다', async () => {
  const { bus, file, bridge } = await setup();
  const { token, port } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = connect(port);
  await c.opened;
  c.ws.send(JSON.stringify({ t: 'hello', token, proto: PROTO, app: 'mateengine', version: 'test' }));
  assert.ok(await until(() => c.got.some((m) => m.t === 'welcome')));
  assert.strictEqual(c.got.find((m) => m.t === 'welcome').proto, PROTO);
  assert.strictEqual(bridge.status().connected, true);

  c.ws.send(JSON.stringify({ t: 'ready', avatar: { name: 'Nina', vrm: '0' }, expressions: ['joy', 7], motions: ['headPat'] }));
  assert.ok(await until(() => bridge.status().avatar !== null));
  assert.deepStrictEqual(bridge.status().avatar, { name: 'Nina', vrm: '0' });
  assert.deepStrictEqual(bridge.status().expressions, ['joy'], '문자열이 아닌 값은 버린다');
  assert.ok(bus.of('avatar3d.status').some((e) => e.connected && e.avatar && e.avatar.name === 'Nina'));

  assert.strictEqual(bridge.send('say.text', { text: '안녕' }), true);
  assert.ok(await until(() => c.got.some((m) => m.t === 'say.text' && m.text === '안녕')));

  c.ws.close();
  await c.closed;
  assert.ok(await until(() => bridge.status().connected === false));
  await bridge.stop();
});

test('토큰이 틀리면 바로 끊는다', async () => {
  const { file, bridge } = await setup();
  const { port } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = connect(port);
  await c.opened;
  c.ws.send(JSON.stringify({ t: 'hello', token: 'wrong', proto: PROTO }));
  assert.strictEqual(await c.closed, 4003);
  assert.strictEqual(bridge.status().connected, false);
  assert.strictEqual(c.got.length, 0);
  await bridge.stop();
});

test('hello 없이 시간이 지나면 끊는다', async () => {
  const { file, bridge } = await setup({ helloTimeoutMs: 100 });
  const { port } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = connect(port);
  await c.opened;
  assert.strictEqual(await c.closed, 4001);
  await bridge.stop();
});

test('인증 전에는 다른 메시지를 받지 않는다', async () => {
  const { file, bridge } = await setup();
  const { port } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = connect(port);
  await c.opened;
  c.ws.send(JSON.stringify({ t: 'ready', avatar: { name: 'X', vrm: '1' } }));
  assert.strictEqual(await c.closed, 4003);
  assert.strictEqual(bridge.status().avatar, null);
  await bridge.stop();
});

test('새 몸이 접속하면 이전 접속을 닫는다', async () => {
  const { file, bridge } = await setup();
  const { token, port } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const a = connect(port);
  await a.opened;
  a.ws.send(JSON.stringify({ t: 'hello', token, proto: PROTO }));
  assert.ok(await until(() => a.got.some((m) => m.t === 'welcome')));

  const b = connect(port);
  await b.opened;
  b.ws.send(JSON.stringify({ t: 'hello', token, proto: PROTO }));
  assert.strictEqual(await a.closed, 4000);
  assert.ok(await until(() => b.got.some((m) => m.t === 'welcome')));
  assert.strictEqual(bridge.status().connected, true, '이전 접속이 닫혀도 새 접속은 유지');

  // 이전 접속이 보낸 메시지는 무시된다(이미 닫힘) / 새 접속의 ready는 반영
  b.ws.send(JSON.stringify({ t: 'ready', avatar: { name: 'B', vrm: '1' } }));
  assert.ok(await until(() => bridge.status().avatar && bridge.status().avatar.name === 'B'));
  b.ws.close();
  await b.closed;
  await bridge.stop();
});

test('포트가 사용 중이면 다음 포트로 연다', async () => {
  const port = await freePort();
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(port, '127.0.0.1', r));
  const bus = makeBus();
  const file = tmpFile();
  const bridge = createAvatarBridge({ bus, discoveryFile: file, port, log: quiet });
  try {
    await bridge.start();
    assert.notStrictEqual(bridge.status().port, port);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).port, bridge.status().port);
  } finally {
    await bridge.stop();
    blocker.close();
  }
});
