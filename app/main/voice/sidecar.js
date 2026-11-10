'use strict';
// 파이썬 음성 보조 프로세스 실행·감시. 죽으면 점점 길게 기다리며 다시 띄우고,
// 정해진 횟수를 넘으면 포기하고 'failed'를 알린다.
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000];
const STABLE_MS = 60000;         // 이만큼 살아 있었으면 재시작 횟수를 초기화
const LISTEN_TIMEOUT_MS = 30000;

class Sidecar extends EventEmitter {
  constructor({ voiceDir, python, args = [], env = {} }) {
    super();
    this.voiceDir = voiceDir;
    this.python = python || path.join(voiceDir, '.venv', 'Scripts', 'python.exe');
    this.args = args;
    this.env = env;
    this.proc = null;
    this.restarts = 0;
    this.stopping = false;
    this.endpoint = null;
    this.logTail = [];
    this.timer = null;
  }

  available() {
    return fs.existsSync(this.python) && fs.existsSync(path.join(this.voiceDir, 'server.py'));
  }

  start() {
    this.stopping = false;
    if (this.proc) return;
    if (!this.available()) {
      this.emit('failed', new Error(`음성 보조 프로그램이 설치되지 않았습니다(voice/setup.ps1 실행 필요): ${this.python}`));
      return;
    }
    const startedAt = Date.now();
    const proc = spawn(this.python, ['-X', 'utf8', path.join(this.voiceDir, 'server.py'), ...this.args], {
      cwd: this.voiceDir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...this.env },
    });
    this.proc = proc;
    this.emit('starting', { pid: proc.pid });
    let buf = '';
    const listenTimer = setTimeout(() => {
      if (!this.endpoint && this.proc === proc) {
        this.log('시작 응답 없음 → 종료');
        proc.kill();
      }
    }, LISTEN_TIMEOUT_MS);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const m = JSON.parse(line);
          if (m.type === 'listening') {
            clearTimeout(listenTimer);
            this.endpoint = { url: `ws://127.0.0.1:${m.port}`, port: m.port, token: m.token, pid: m.pid };
            this.emit('listening', this.endpoint);
          }
        } catch { this.log(line); }
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { for (const l of String(d).split(/\r?\n/)) if (l) this.log(l); });
    proc.stdin.on('error', () => {});
    proc.on('error', (err) => { this.log(`실행 오류: ${err.message}`); });
    proc.on('exit', (code, signal) => {
      clearTimeout(listenTimer);
      if (this.proc === proc) this.proc = null;
      this.endpoint = null;
      this.emit('exit', { code, signal });
      if (this.stopping) return;
      if (Date.now() - startedAt > STABLE_MS) this.restarts = 0;
      if (this.restarts >= BACKOFF_MS.length) {
        this.emit('failed', new Error(`음성 보조 프로그램이 계속 종료됩니다(코드 ${code}). ${this.logTail.slice(-3).join(' / ')}`));
        return;
      }
      const wait = BACKOFF_MS[this.restarts++];
      this.emit('restarting', { wait, attempt: this.restarts });
      this.timer = setTimeout(() => this.start(), wait);
    });
  }

  log(line) {
    this.logTail.push(line);
    if (this.logTail.length > 80) this.logTail.shift();
    this.emit('log', line);
  }

  // 수동 재시작(설정 화면의 "다시 시도")
  restart() {
    this.restarts = 0;
    clearTimeout(this.timer);
    if (this.proc) { this.proc.kill(); } else this.start();
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.timer);
    const p = this.proc;
    if (!p) return;
    try { p.stdin.end(); } catch { /* 무시 */ }   // stdin이 닫히면 파이썬이 스스로 끝남
    setTimeout(() => { if (p.exitCode === null) p.kill(); }, 1500);
  }
}

module.exports = { Sidecar, BACKOFF_MS };
