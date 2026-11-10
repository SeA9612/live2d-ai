'use strict';
// 실제 파이썬 보조 프로세스(TTS만, --no-stt)를 띄워 연결·합성·강제 종료 후 자동 재시작을 확인한다.
// voice/.venv가 없으면 건너뛴다. 실행: node --test tests/voice/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Sidecar } = require('../../app/main/voice/sidecar');
const { VoiceClient } = require('../../app/main/voice/client');

const VOICE = path.join(__dirname, '..', '..', 'voice');
const PY = path.join(VOICE, '.venv', 'Scripts', 'python.exe');
const once = (em, ev, ms = 20000) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`시간 초과: ${ev}`)), ms);
  em.once(ev, (v) => { clearTimeout(t); res(v); });
});

test('실제 보조 프로세스: 인증·합성·재시작', { skip: !fs.existsSync(PY), timeout: 90000 }, async () => {
  const sc = new Sidecar({ voiceDir: VOICE, args: ['--no-stt'] });
  const cl = new VoiceClient();
  try {
    sc.start();
    const ep = await once(sc, 'listening');
    assert.match(ep.url, /^ws:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(ep.token.length >= 20);

    cl.connect(ep);
    const hello = await once(cl, 'open');
    assert.strictEqual(hello.role, 'bridge');

    // 잘못된 토큰은 거부
    const bad = new VoiceClient();
    bad.connect({ url: ep.url, token: 'nope' });
    await once(bad, 'close');
    assert.strictEqual(bad.ready, false);

    const engines = await cl.rpc('list_engines');
    assert.ok(engines.find((e) => e.id === 'winrt_onecore' && e.available));
    const voices = await cl.rpc('list_voices', { engine: 'winrt_onecore' });
    assert.ok(voices.voices.some((v) => /Heami/.test(v.name)), '한국어 Heami 음성 있음');

    const r = await cl.rpc('synthesize', { text: '안녕! 오늘 하루는 어땠어?', engine: 'sapi', rate: 1, volume: 1 });
    assert.strictEqual(r.engine, 'sapi5');                    // 설정 기본값 'sapi' 별칭 처리
    const wav = Buffer.from(r.wav_b64, 'base64');
    assert.strictEqual(wav.toString('ascii', 0, 4), 'RIFF');
    assert.ok(r.envelope.length > 60 && r.duration_ms > 1000);

    // 강제 종료 → 1초 뒤 재시작, 새 포트/토큰
    const restarting = once(sc, 'restarting');
    process.kill(ep.pid);
    const rs = await restarting;
    assert.strictEqual(rs.attempt, 1);
    const ep2 = await once(sc, 'listening');
    assert.notStrictEqual(ep2.token, ep.token);
    cl.connect(ep2);
    await once(cl, 'open');
    const r2 = await cl.rpc('synthesize', { text: '다시 연결됐어', engine: 'winrt_onecore' });
    assert.ok(r2.words.length >= 1, 'WinRT 단어 경계');
  } finally {
    cl.close();
    const exited = sc.proc ? once(sc, 'exit', 5000).catch(() => {}) : Promise.resolve();
    sc.stop();
    await exited;
  }
});
