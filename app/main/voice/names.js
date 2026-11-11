'use strict';
// 캐릭터 이름 오인식 변형(음성 인식이 "히요리"를 "희요리·이요리·히오리·희유리"로 적는 경우).
// voice/voice_core/text.py name_forms/name_variants 와 같은 규칙. 명령 해석기 이름 떼기에 쓸 수 있다.
//   const { nameForms, nameVariants } = require('../voice/names');
//   nameVariants(settings.get('character.name'))  // 변형 × (없음|야|아|씨|의|이)

const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const JUNG = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ';
const VOWEL_CONF = { 'ㅣ': 'ㅢ', 'ㅢ': 'ㅣ', 'ㅛ': 'ㅗㅠ', 'ㅗ': 'ㅛ', 'ㅠ': 'ㅛㅜ', 'ㅜ': 'ㅠ', 'ㅔ': 'ㅐ', 'ㅐ': 'ㅔ', 'ㅖ': 'ㅔ', 'ㅒ': 'ㅐ' };
const CHO_CONF = { 'ㅎ': 'ㅇ', 'ㄱ': 'ㅋ', 'ㅋ': 'ㄱ', 'ㄷ': 'ㅌ', 'ㅌ': 'ㄷ', 'ㅂ': 'ㅍ', 'ㅍ': 'ㅂ', 'ㅈ': 'ㅊ', 'ㅊ': 'ㅈ' };
const NAME_SUFFIXES = ['', '야', '아', '씨', '의', '이'];

function normalize(s) {
  return String(s || '').replace(/[\s.,!?~…·'"“”‘’\-_()[\]{}:;]+/g, '').toLowerCase();
}

function sylAlts(ch, vowelsOnly) {
  const code = ch.charCodeAt(0) - 0xac00;
  if (code < 0 || code >= 11172) return [];
  const cho = Math.floor(code / 588);
  const jung = Math.floor((code % 588) / 28);
  const jong = code % 28;
  const out = [];
  for (const v of VOWEL_CONF[JUNG[jung]] || '') out.push(String.fromCharCode(0xac00 + cho * 588 + JUNG.indexOf(v) * 28 + jong));
  if (!vowelsOnly) for (const c of CHO_CONF[CHO[cho]] || '') out.push(String.fromCharCode(0xac00 + CHO.indexOf(c) * 588 + jung * 28 + jong));
  return out;
}

function edits(word, vowelsOnly) {
  const out = new Set();
  const chars = [...word];
  chars.forEach((ch, i) => {
    for (const alt of sylAlts(ch, vowelsOnly)) out.add(chars.slice(0, i).join('') + alt + chars.slice(i + 1).join(''));
  });
  return out;
}

// 이름 + 자모 1개(모음·첫 자음), 모음 2개, 첫 ㅎ 탈락 + 모음 1개가 바뀐 형태. 첫 항목은 원래 이름.
function nameForms(name) {
  const n = normalize(name);
  if (!n) return [];
  const forms = new Set(edits(n, false));
  for (const w of edits(n, true)) for (const x of edits(w, true)) forms.add(x);
  // 첫 ㅎ 탈락 + 모음 1개 (히요리 → 이유리·이오리)
  const first = n.charCodeAt(0) - 0xac00;
  if (first >= 0 && first < 11172 && Math.floor(first / 588) === CHO.indexOf('ㅎ')) {
    const dropped = String.fromCharCode(0xac00 + CHO.indexOf('ㅇ') * 588 + (first % 588)) + [...n].slice(1).join('');
    for (const x of edits(dropped, true)) forms.add(x);
  }
  forms.delete(n);
  return [n, ...[...forms].sort()];
}

function nameVariants(name) {
  const out = [];
  for (const f of nameForms(name)) for (const s of NAME_SUFFIXES) out.push(f + s);
  return out;
}

module.exports = { nameForms, nameVariants, NAME_SUFFIXES };
