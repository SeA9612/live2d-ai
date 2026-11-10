'use strict';
// 실행 파일 탐색 테스트 (가짜 폴더 구조)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { discoverClaude, discoverCodex, cachedFinder, semverCmp } = require('../../app/main/llm/discover');

function touch(f) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); }

test('semverCmp', () => {
  assert.ok(semverCmp('2.1.321', '2.1.317') > 0);
  assert.ok(semverCmp('2.10.0', '2.9.9') > 0);
  assert.strictEqual(semverCmp('1.0.0', '1.0.0'), 0);
});

test('Claude: Claude-Data 아래 최고 버전 선택, 업데이트(새 버전 폴더)를 실행 중에 반영', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-disc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: path.join(root, 'la'), USERPROFILE: path.join(root, 'home'), PATH: '' };
  touch(path.join(env.LOCALAPPDATA, 'Claude-Data', 'claude_x', 'claude-code', '2.1.317', 'aaa', 'claude.exe'));
  touch(path.join(env.LOCALAPPDATA, 'Claude-Data', 'claude_x', 'claude-code', '2.1.321', 'bbb', 'claude.exe'));
  const find = cachedFinder(() => discoverClaude(env), 60_000);
  assert.strictEqual(find().version, '2.1.321');
  // 앱 업데이트: 새 버전 생기고 옛 버전 삭제 → 캐시된 경로가 사라지면 즉시 다시 찾음
  touch(path.join(env.LOCALAPPDATA, 'Claude-Data', 'claude_x', 'claude-code', '2.2.0', 'ccc', 'claude.exe'));
  fs.rmSync(path.join(env.LOCALAPPDATA, 'Claude-Data', 'claude_x', 'claude-code', '2.1.321'), { recursive: true });
  assert.strictEqual(find().version, '2.2.0');
});

test('Claude: 없으면 PATH 의 claude.exe, 그것도 없으면 null', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-disc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const env = { LOCALAPPDATA: path.join(root, 'la'), USERPROFILE: path.join(root, 'home'), PATH: bin };
  assert.strictEqual(discoverClaude(env), null);
  touch(path.join(bin, process.platform === 'win32' ? 'claude.exe' : 'claude'));
  assert.strictEqual(discoverClaude(env).source, 'PATH');
});

test('Codex: .codex/.sandbox-bin 우선, 없으면 PATH', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2d-disc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const env = { LOCALAPPDATA: path.join(root, 'la'), USERPROFILE: path.join(root, 'home'), PATH: bin };
  touch(path.join(bin, exe));
  assert.strictEqual(discoverCodex(env).source, 'PATH');
  touch(path.join(env.USERPROFILE, '.codex', '.sandbox-bin', exe));
  assert.strictEqual(discoverCodex(env).source, 'sandbox-bin');
});
