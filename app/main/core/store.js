'use strict';
// 원자적 파일 저장: 임시 파일에 쓰고 이름을 바꾼다. 직전본은 .bak으로 남긴다.
const fs = require('fs');
const path = require('path');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, `${file}.bak`); } catch { /* 백업 실패는 저장을 막지 않음 */ }
  }
  fs.renameSync(tmp, file);
}

function writeJson(file, obj) {
  writeAtomic(file, JSON.stringify(obj, null, 2));
}

// 본 파일이 손상되었으면 .bak에서 복구한다. 둘 다 없으면 fallback.
// 메모장 등으로 고치며 붙은 UTF-8 BOM은 무시한다.
function readJson(file, fallback) {
  for (const f of [file, `${file}.bak`]) {
    try {
      if (!fs.existsSync(f)) continue;
      const obj = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
      if (f !== file) {
        try { writeJson(file, obj); } catch { /* 복구 기록 실패 무시 */ }
      }
      return obj;
    } catch { /* 다음 후보 */ }
  }
  return fallback;
}

// 남아 있는 임시 파일(강제 종료 흔적) 정리
function cleanupTemps(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.tmp')) fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch { /* 폴더 없음 */ }
}

function canWrite(dir) {
  try {
    ensureDir(dir);
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
    return true;
  } catch {
    return false;
  }
}

module.exports = { ensureDir, writeAtomic, writeJson, readJson, cleanupTemps, canWrite };
