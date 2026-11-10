'use strict';
// 메인 프로세스 이벤트 버스. 형식은 docs/설계/00-연결규칙.md 참고.
const { EventEmitter } = require('events');

class Bus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(100);
    this.turnSeq = 0;
    this.currentTurn = 0;
  }

  emitEvent(type, payload = {}) {
    const ev = { type, ts: Date.now(), ...payload };
    try {
      this.emit(type, ev);
      this.emit('*', ev);
    } catch (err) {
      console.error(`[bus] ${type} 처리 오류`, err);
    }
    return ev;
  }

  // 새 대화 차례. 이전 차례의 늦은 결과는 isStale로 걸러낸다.
  newTurn() {
    this.currentTurn = ++this.turnSeq;
    return this.currentTurn;
  }

  isStale(turnId) {
    return turnId !== undefined && turnId !== this.currentTurn;
  }
}

module.exports = new Bus();
