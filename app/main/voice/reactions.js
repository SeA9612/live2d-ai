'use strict';
// 클릭 반응 소리. 머리·몸·다리를 누르면 짧은 소리("읏!", "흐응~")를 낸다.
// 소리는 지금 고른 목소리로 한 번만 만들어 설정 폴더(GitHub 제외)에 저장해 두고, 클릭 때 바로 재생한다.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LINES = {
  head: ['헤헤.', '흐응~', '에헤헤, 쓰다듬어 주는 거야?', '음~ 좋아.'],
  body: ['읏!', '꺄, 깜짝이야!', '훗.', '왜애?'],
  legs: ['으읏, 거긴 안 돼!', '흥!', '앗, 간지러워!', '읏, 장난치지 마.'],
};
const COOLDOWN_MS = 700;

function createReactions({ bus, settings, dir, synthesize, makeEvent, isBusy, log, now = Date.now }) {
  const mem = new Map();          // key → 재생용 결과(r)
  let lastAt = 0;
  let lastIdx = {};
  let building = null;

  const voiceKey = () => `${settings.get('voice.engine') || ''}|${settings.get('voice.voiceId') || ''}`;
  const keyOf = (text) => crypto.createHash('sha1').update(`${voiceKey()}|${text}`).digest('hex').slice(0, 16);
  const fileOf = (key) => path.join(dir, `${key}.json`);

  function load(key) {
    if (mem.has(key)) return mem.get(key);
    try {
      const r = JSON.parse(fs.readFileSync(fileOf(key), 'utf8'));
      if (r && r.wav_b64) { mem.set(key, r); return r; }
    } catch { /* 아직 없음 */ }
    return null;
  }

  // 빠진 소리만 차례로 만든다(이미 만든 것은 다시 만들지 않는다).
  function prepare() {
    if (building) return building;
    building = (async () => {
      let made = 0;
      for (const text of Object.values(LINES).flat()) {
        const key = keyOf(text);
        if (load(key)) continue;
        try {
          const r = await synthesize(text);
          mem.set(key, r);
          // 다른 엔진으로 대신 만든 소리는 저장하지 않는다(원래 목소리가 돌아오면 다시 만든다).
          if (!r.fallback_from) {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(fileOf(key), JSON.stringify(r));
          }
          made += 1;
        } catch (e) {
          log('반응 소리 만들기 실패', text, e.message);
          break;
        }
      }
      if (made) log(`반응 소리 ${made}개 준비`);
    })().finally(() => { building = null; });
    return building;
  }

  function pick(region) {
    const list = LINES[region];
    if (!list) return null;
    let i = Math.floor(Math.random() * list.length);
    if (list.length > 1 && i === lastIdx[region]) i = (i + 1) % list.length;
    lastIdx[region] = i;
    return list[i];
  }

  function onClick(region) {
    if (!settings.get('voice.outputEnabled')) return false;
    if (isBusy()) return false;                 // 대답하는 중에는 끼어들지 않는다
    const t = now();
    if (t - lastAt < COOLDOWN_MS) return false;
    const text = pick(region);
    if (!text) return false;
    const r = load(keyOf(text));
    if (!r) { prepare().catch(() => {}); return false; }
    lastAt = t;
    bus.emitEvent('tts.audio', makeEvent(text, r));
    return true;
  }

  bus.on('char.clicked', (ev) => { onClick(ev && ev.region); });
  bus.on('settings.changed', (ev) => {
    if (ev.key === 'voice.engine' || ev.key === 'voice.voiceId' || ev.key === 'voice.fishApiKey') {
      setTimeout(() => prepare().catch(() => {}), 1500);
    }
  });

  return { prepare, onClick, LINES };
}

module.exports = { createReactions, LINES };
