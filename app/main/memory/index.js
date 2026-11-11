'use strict';
// 카테고리 5 기억 모듈 진입점. ctx.modules.memory 로 다른 팀이 사용한다.
const { createMemory } = require('./core');
const { parseMemoryIntent } = require('./intent');

function init(ctx) {
  const { bus, paths, ipc } = ctx;
  const mem = createMemory({ paths, bus });
  const stats = mem.start();
  if (stats.corrupt || stats.duplicates) {
    bus.emitEvent('app.notice', { area: 'memory', message: `기억 파일 정리: 손상된 줄 ${stats.corrupt}개 건너뜀, 중복 ${stats.duplicates}개 제거` });
  }
  for (const r of stats.recovered || []) {
    const from = r.from === 'bak' ? '직전 사본(.bak)' : r.from === 'lost' ? '복구할 사본 없음 — 빈 상태로 시작' : `백업(${r.from.slice(7)})`;
    bus.emitEvent('app.notice', {
      area: 'memory',
      message: `기억 파일 손상 복구: ${r.file} ← ${from}. 지우거나 잊은 항목은 삭제 기록에 따라 다시 뺐어요.${r.corruptCopy ? ' 손상본은 .corrupt로 남겨 둠.' : ''}`,
    });
  }

  // 버스 이벤트로도 쓸 수 있다(연결 규칙 §3 기억). 같은 차례를 함수와 이벤트로 이중 저장하지 말 것.
  bus.on('memory.saveTurn', (ev) => {
    try { mem.saveTurn(ev); } catch (err) { bus.emitEvent('app.error', { area: 'memory', message: err.message }); }
  });
  bus.on('memory.remember', (ev) => {
    try {
      const item = mem.remember(ev.text, { sourceTurnId: ev.sourceTurnId || null });
      bus.emitEvent('memory.notice', { kind: 'remembered', item, turnId: ev.turnId });
    } catch (err) {
      bus.emitEvent('memory.notice', { kind: 'error', message: err.message, turnId: ev.turnId });
    }
  });
  bus.on('memory.forget', (ev) => {
    try {
      const r = mem.forget(ev.query, { confirm: ev.confirm === true, ids: ev.ids || null });
      // 확인이 필요하면 지우지 않고 후보만 알린다(P-01). 확인 후 { query, confirm:true, ids? }로 다시 보낸다.
      bus.emitEvent('memory.notice', { kind: r.needClarify ? 'clarifyForget' : r.needConfirm ? 'confirmForget' : 'forgotten', ...r, turnId: ev.turnId });
    } catch (err) {
      bus.emitEvent('memory.notice', { kind: 'error', message: err.message, turnId: ev.turnId });
    }
  });

  if (ipc && ipc.allowToRenderer) {
    ipc.allowToRenderer('memory.locationProblem');
    ipc.allowToRenderer('memory.locationChanged');
    ipc.allowToRenderer('memory.locationOk');
  }

  if (ipc && ipc.handle) {
    ipc.handle('memory.list', () => mem.listLongTerm());
    ipc.handle('memory.update', ({ id, text }) => mem.updateLongTerm(id, text));
    ipc.handle('memory.delete', ({ id }) => mem.deleteLongTerm(id));
    ipc.handle('memory.forgotten', () => mem.listForgotten());
    ipc.handle('memory.previewForget', ({ query }) => mem.previewForget(query));
    ipc.handle('memory.forget', ({ query, confirm, ids }) => mem.forget(query, { confirm: confirm === true, ids: ids || null }));
    ipc.handle('memory.unforget', ({ id }) => mem.unforget(id));
    ipc.handle('memory.recordDates', () => mem.recordDates());
    ipc.handle('memory.deleteRecords', (args) => mem.deleteRecordFiles(args));
    ipc.handle('memory.setLocation', ({ dir }) => mem.setLocation(dir));
    ipc.handle('memory.location', () => mem.location());
    ipc.handle('memory.pickLocation', async () => {
      // 폴더 선택 창(Electron 환경에서만)
      const { dialog } = require('electron');
      const r = await dialog.showOpenDialog({ title: '기억 저장 위치 선택', properties: ['openDirectory', 'createDirectory'] });
      return r.canceled ? null : r.filePaths[0];
    });
  }

  return { ...mem, parseMemoryIntent };
}

module.exports = { init, parseMemoryIntent };
