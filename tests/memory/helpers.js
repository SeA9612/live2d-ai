'use strict';
// 테스트 공용: 임시 실행 폴더(LIVE2D_AI_BASE)와 가짜 버스
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

function tempBase(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live2dai-test-'));
  process.env.LIVE2D_AI_BASE = dir;
  if (t && t.after) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeBus() {
  const bus = new EventEmitter();
  bus.events = [];
  bus.emitEvent = (type, payload = {}) => {
    const ev = { type, ts: Date.now(), ...payload };
    bus.events.push(ev);
    bus.emit(type, ev);
    return ev;
  };
  return bus;
}

function fakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(name, fn) { if (handlers.has(name)) throw new Error(`중복 ${name}`); handlers.set(name, fn); },
    allowToRenderer() {},
    call(name, args) { return handlers.get(name)(args || {}); },
  };
}

module.exports = { tempBase, fakeBus, fakeIpc };
