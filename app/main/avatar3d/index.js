'use strict';
// 3D 캐릭터(MateEngine 포크) 연결. 설계: docs/설계/01-3D-캐릭터-연결.md
// 두뇌가 127.0.0.1에서만 WebSocket 서버를 열고, MateEngine이 찾기 파일(bridge.json)을 읽어 접속한다.
// 1단계: 연결만(hello → welcome → ready). 말풍선·입 모양 등은 다음 단계에서 이 모듈에 붙인다.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PROTO = 1;
const DEFAULT_PORT = 47321;
const PORT_TRIES = 10;
const AVOID_PORTS = new Set([32145, 13333]); // MateEngine 마인크래프트 UDP, LLMUnity
const HELLO_TIMEOUT_MS = 3000;
const PING_MS = 15000;
const MAX_MESSAGE = 256 * 1024;

function defaultDiscoveryFile() {
  const base = process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming');
  return path.join(base, 'live2d-ai', 'bridge.json');
}

// 토큰이 든 파일이라 .bak을 남기지 않고 임시 파일 → 이름 바꾸기만 한다.
function writeDiscovery(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function cleanAvatar(a) {
  if (!a || typeof a !== 'object') return null;
  const name = typeof a.name === 'string' ? a.name.slice(0, 120) : '';
  const vrm = a.vrm === '0' || a.vrm === '1' ? a.vrm : 'unknown';
  return { name, vrm };
}

function cleanList(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 100).map((x) => x.slice(0, 60)) : [];
}

function createAvatarBridge({
  bus,
  discoveryFile = defaultDiscoveryFile(),
  port = DEFAULT_PORT,
  helloTimeoutMs = HELLO_TIMEOUT_MS,
  pingMs = PING_MS,
  log = console,
} = {}) {
  let wss = null;
  let token = null;
  let boundPort = null;
  let client = null; // 인증을 마친 MateEngine 접속(몸은 하나)
  let info = { avatar: null, expressions: [], motions: [], app: null };
  let pingTimer = null;
  const handlers = new Map(); // 몸 → 두뇌 메시지 종류별 처리기(단계별 모듈이 등록)

  // 단계별 모듈이 몸에서 오는 메시지를 받는다. 예: on('interact', (msg) => ...)
  function on(t, fn) {
    if (!handlers.has(t)) handlers.set(t, []);
    handlers.get(t).push(fn);
  }

  function status() {
    return {
      running: !!wss,
      port: boundPort,
      connected: !!client,
      avatar: info.avatar,
      expressions: info.expressions,
      motions: info.motions,
      app: info.app,
    };
  }

  function emitStatus() {
    bus.emitEvent('avatar3d.status', status());
  }

  function send(t, payload = {}) {
    if (!client || client.readyState !== client.OPEN) return false;
    client.send(JSON.stringify({ t, ...payload }));
    return true;
  }

  function listenOn(p) {
    return new Promise((resolve, reject) => {
      const server = new WebSocketServer({ host: '127.0.0.1', port: p, maxPayload: MAX_MESSAGE });
      const onError = (err) => { server.close(); reject(err); };
      server.once('error', onError);
      server.once('listening', () => { server.off('error', onError); resolve(server); });
    });
  }

  async function start() {
    if (wss) return status();
    let lastErr = null;
    for (let i = 0, p = port; i < PORT_TRIES; i++, p++) {
      if (AVOID_PORTS.has(p)) continue;
      try {
        wss = await listenOn(p);
        boundPort = wss.address().port;
        break;
      } catch (err) {
        lastErr = err;
        if (err.code !== 'EADDRINUSE') break;
      }
    }
    if (!wss) throw new Error(`3D 캐릭터 연결 서버를 열 수 없어요: ${lastErr && lastErr.message}`);

    token = crypto.randomBytes(24).toString('hex');
    wss.on('connection', onConnection);
    wss.on('error', (err) => log.error('[avatar3d] 서버 오류', err));
    writeDiscovery(discoveryFile, { port: boundPort, token, pid: process.pid, proto: PROTO });
    pingTimer = setInterval(heartbeat, pingMs);
    log.info(`[avatar3d] 연결 대기: 127.0.0.1:${boundPort}`);
    emitStatus();
    return status();
  }

  function heartbeat() {
    if (!wss) return;
    for (const ws of wss.clients) {
      if (ws.__alive === false) { ws.terminate(); continue; }
      ws.__alive = false;
      try { ws.ping(); } catch { /* 닫히는 중 */ }
    }
  }

  function onConnection(ws) {
    ws.__alive = true;
    ws.__authed = false;
    ws.on('pong', () => { ws.__alive = true; });
    const helloTimer = setTimeout(() => {
      if (!ws.__authed) ws.close(4001, 'hello timeout');
    }, helloTimeoutMs);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
      if (!ws.__authed) {
        clearTimeout(helloTimer);
        onHello(ws, msg);
        return;
      }
      if (ws !== client) return;
      onMessage(msg);
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (ws === client) {
        client = null;
        log.info('[avatar3d] 연결 끊김');
        emitStatus();
      }
    });
    ws.on('error', () => { /* close에서 정리 */ });
  }

  function onHello(ws, msg) {
    if (msg.t !== 'hello' || !safeEqual(msg.token, token)) {
      ws.close(4003, 'unauthorized');
      return;
    }
    if (msg.proto !== PROTO) log.warn(`[avatar3d] 다른 규격 버전: ${msg.proto} (두뇌 ${PROTO})`);
    ws.__authed = true;
    if (client && client !== ws) {
      const old = client;
      client = null;
      old.close(4000, 'replaced');
    }
    client = ws;
    info = {
      avatar: null, expressions: [], motions: [],
      app: { name: typeof msg.app === 'string' ? msg.app.slice(0, 40) : '', version: typeof msg.version === 'string' ? msg.version.slice(0, 40) : '' },
    };
    send('welcome', { proto: PROTO });
    log.info('[avatar3d] 연결됨');
    emitStatus();
  }

  function onMessage(msg) {
    switch (msg.t) {
      case 'ready':
        info.avatar = cleanAvatar(msg.avatar);
        info.expressions = cleanList(msg.expressions);
        info.motions = cleanList(msg.motions);
        log.info(`[avatar3d] 준비됨: ${info.avatar ? info.avatar.name : '(이름 없음)'}`);
        emitStatus();
        break;
      case 'avatarChanged':
        info.avatar = cleanAvatar(msg.avatar);
        emitStatus();
        break;
      case 'log': {
        const text = typeof msg.message === 'string' ? msg.message.slice(0, 500) : '';
        if (text) (msg.level === 'error' ? log.error : log.info)(`[avatar3d/몸] ${text}`);
        break;
      }
      default:
        for (const fn of handlers.get(msg.t) || []) {
          try { fn(msg); } catch (err) { log.error(`[avatar3d] ${msg.t} 처리 오류`, err); }
        }
        break;
    }
  }

  async function stop() {
    clearInterval(pingTimer);
    pingTimer = null;
    try { if (fs.existsSync(discoveryFile)) fs.unlinkSync(discoveryFile); } catch { /* 이미 지워짐 */ }
    if (!wss) return;
    const server = wss;
    wss = null;
    client = null;
    // 정상 종료 인사(1001)를 보내고, 0.5초 안에 닫히지 않으면 강제로 끊는다
    for (const ws of server.clients) {
      try { ws.close(1001, 'brain stopping'); } catch { /* 이미 닫힘 */ }
      setTimeout(() => { try { ws.terminate(); } catch { /* 이미 닫힘 */ } }, 500).unref();
    }
    await new Promise((resolve) => server.close(() => resolve()));
    boundPort = null;
    token = null;
    emitStatus();
  }

  return { start, stop, status, send, on };
}

// 앱 연결: character.display가 'mateengine'일 때만 서버를 연다.
function init(ctx) {
  const { bus, settings } = ctx;
  const bridge = createAvatarBridge({ bus });
  require('./speech').attachSpeech({ bus, settings, bridge });
  require('./mouth').attachMouth({ bus, bridge });
  require('./face').attachFace({ bus, bridge });
  require('./interact').attachInteract({ bus, bridge });
  require('./state').attachState({ bus, bridge });

  async function apply() {
    const want = settings.get('character.display') === 'mateengine';
    try {
      if (want) await bridge.start();
      else await bridge.stop();
    } catch (err) {
      console.error('[avatar3d]', err);
      bus.emitEvent('app.error', { area: 'avatar3d', message: err.message });
    }
  }

  bus.on('settings.changed', (ev) => { if (ev.key === 'character.display') apply(); });
  bus.on('app.quitting', () => { bridge.stop(); });
  apply();
  return bridge;
}

module.exports = { init, createAvatarBridge, defaultDiscoveryFile, PROTO };
