'use strict';
// JSONL 파일 읽기/추가. 추가는 fsync까지 한다. 읽을 때 손상된 줄(강제 종료로 잘린 끝 줄 등)은
// 건너뛰고 원본을 .corrupt로 남긴 뒤 깨끗한 내용으로 다시 쓴다.
const fs = require('fs');
const store = require('../core/store');

function appendLine(file, obj) {
  store.ensureDir(require('path').dirname(file));
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(obj) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function appendLines(file, objs) {
  if (!objs.length) return;
  store.ensureDir(require('path').dirname(file));
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, objs.map((o) => JSON.stringify(o)).join('\n') + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// seen: 이미 읽은 id 집합(파일 간 중복 제거). 반환 { items, corrupt, duplicates }
function readLines(file, seen = new Set()) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { items: [], corrupt: 0, duplicates: 0 }; }
  const lines = raw.split('\n');
  const items = [];
  let corrupt = 0;
  let duplicates = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { corrupt++; continue; }
    if (!obj || typeof obj !== 'object' || !obj.id) { corrupt++; continue; }
    if (seen.has(obj.id)) { duplicates++; continue; }
    seen.add(obj.id);
    items.push(obj);
  }
  const missingNewline = raw.length > 0 && !raw.endsWith('\n');
  if (corrupt || duplicates || missingNewline) {
    try {
      if (corrupt) {
        let dest = `${file}.corrupt`;
        if (fs.existsSync(dest)) dest = `${file}.${Date.now()}.corrupt`;
        fs.copyFileSync(file, dest);
      }
      store.writeAtomic(file, items.map((o) => JSON.stringify(o)).join('\n') + (items.length ? '\n' : ''));
    } catch { /* 쓸 수 없는 위치: 메모리에서만 정리 */ }
  }
  return { items, corrupt, duplicates };
}

module.exports = { appendLine, appendLines, readLines };
