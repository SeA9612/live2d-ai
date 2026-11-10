'use strict';
// 실행 폴더 기준 경로. 개발 중에는 프로젝트 루트, 배포 시 실행 파일 폴더.
const path = require('path');
const fs = require('fs');

let app = null;
try { ({ app } = require('electron')); } catch { /* 테스트 환경 */ }

function baseDir() {
  if (process.env.LIVE2D_AI_BASE) return process.env.LIVE2D_AI_BASE;
  if (app && app.isPackaged) return path.dirname(process.execPath);
  return path.resolve(__dirname, '..', '..', '..');
}

function settingsDir() { return path.join(baseDir(), '설정'); }

// 기억 위치는 사용자가 바꿀 수 있다(실행 폴더에 쓸 수 없을 때). 위치 정보는 설정 폴더에 둔다.
function memoryDir() {
  const loc = path.join(settingsDir(), 'memory-location.json');
  try {
    const { dir } = JSON.parse(fs.readFileSync(loc, 'utf8'));
    if (dir) return dir;
  } catch { /* 기본 위치 */ }
  return path.join(baseDir(), '기억');
}

function setMemoryDir(dir) {
  fs.mkdirSync(settingsDir(), { recursive: true });
  fs.writeFileSync(path.join(settingsDir(), 'memory-location.json'), JSON.stringify({ dir }, null, 2));
}

function partsDir() { return path.join(baseDir(), 'parts'); }
function vendorDir() { return path.join(baseDir(), 'vendor'); }

module.exports = { baseDir, settingsDir, memoryDir, setMemoryDir, partsDir, vendorDir };
