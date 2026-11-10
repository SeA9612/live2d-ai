'use strict';
// 메인 ↔ 음성 보조 프로세스 WebSocket 연결(role: bridge). 요청/응답(rpc)과 이벤트 수신.
const { EventEmitter } = require('events');
const WebSocket = require('ws');

class VoiceClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.ready = false;
  }

  connect({ url, token }) {
    this.close();
    const ws = new WebSocket(url, { maxPayload: 32 * 1024 * 1024 });
    this.ws = ws;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token, role: 'bridge', proto: 1 })));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m;
      try { m = JSON.parse(String(data)); } catch { return; }
      if (m.type === 'hello_ok') { this.ready = true; this.emit('open', m); return; }
      if (m.type === 'rpc_result') {
        const p = this.pending.get(m.req_id);
        if (!p) return;
        this.pending.delete(m.req_id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.result);
        else p.reject(Object.assign(new Error(m.error && m.error.message), { code: m.error && m.error.code }));
        return;
      }
      this.emit('message', m);
    });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ready = false;
      this.failAll(new Error('음성 보조 프로그램 연결 끊김'));
      this.emit('close');
    });
    ws.on('error', (err) => this.emit('wsError', err));
  }

  failAll(err) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }

  rpc(method, params = {}, timeoutMs = 20000) {
    if (!this.ws || !this.ready) return Promise.reject(new Error('음성 보조 프로그램이 준비되지 않았습니다'));
    const req_id = `m${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req_id);
        reject(new Error(`음성 보조 프로그램 응답 시간 초과: ${method}`));
      }, timeoutMs);
      this.pending.set(req_id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ type: 'rpc', req_id, method, params }));
    });
  }

  close() {
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    this.failAll(new Error('연결 닫음'));
    if (ws) { try { ws.close(); } catch { /* 무시 */ } }
  }
}

module.exports = { VoiceClient };
