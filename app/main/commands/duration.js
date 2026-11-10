'use strict';
// 한국어 시간 길이 해석: "10분", "십분", "오 분", "1시간 반", "한 시간 반", "1분 30초", "스물다섯 분".
// 띄어쓰기를 없앤 문자열(compact)을 받는다.

const NATIVE_ONES = { 한: 1, 하나: 1, 두: 2, 둘: 2, 세: 3, 셋: 3, 석: 3, 네: 4, 넷: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9 };
const NATIVE_TENS = { 열: 10, 스물: 20, 스무: 20, 서른: 30, 마흔: 40, 쉰: 50 };
const SINO = { 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 칠: 7, 팔: 8, 구: 9 };

const ONES_ALT = '다섯|여섯|일곱|여덟|아홉|하나|한|두|둘|세|셋|석|네|넷';
const TENS_ALT = '스물|스무|서른|마흔|쉰|열';
// 숫자 하나: 아라비아 숫자 | 한자어 수(일~구, 십, 백) | 고유어 수
const NUM = `(?:\\d+(?:\\.\\d+)?|(?:${TENS_ALT})(?:${ONES_ALT})?|(?:${ONES_ALT})|[일이삼사오육칠팔구십백]+)`;
const UNIT = '(?:시간|분|초)';
// 길이 전체: 숫자+단위(+반)가 한 번 이상
const DURATION_SRC = `(?:${NUM}${UNIT}반?)+`;
const PART_RE = new RegExp(`(${NUM})(${UNIT})(반?)`, 'g');

function parseSino(s) {
  // 예: 십=10, 이십오=25, 백이십=120, 오=5. 잘못된 조합("일이")은 NaN.
  let total = 0;
  let cur = null;
  let lastUnit = Infinity;
  for (const ch of s) {
    if (ch in SINO) {
      if (cur !== null) return NaN;
      cur = SINO[ch];
    } else if (ch === '십' || ch === '백') {
      const u = ch === '십' ? 10 : 100;
      if (u >= lastUnit) return NaN;
      total += (cur === null ? 1 : cur) * u;
      cur = null;
      lastUnit = u;
    } else {
      return NaN;
    }
  }
  if (cur !== null) total += cur;
  return total;
}

function parseNumber(s) {
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = s.match(new RegExp(`^(${TENS_ALT})?(${ONES_ALT})?$`));
  if (m && (m[1] || m[2])) return (m[1] ? NATIVE_TENS[m[1]] : 0) + (m[2] ? NATIVE_ONES[m[2]] : 0);
  return parseSino(s);
}

const UNIT_MS = { 시간: 3_600_000, 분: 60_000, 초: 1000 };

// 문자열 전체가 길이 표현이면 밀리초, 아니면 NaN
function durationToMs(str) {
  if (!new RegExp(`^${DURATION_SRC}$`).test(str)) return NaN;
  let ms = 0;
  let consumed = 0;
  let lastUnitMs = Infinity;
  for (const m of str.matchAll(PART_RE)) {
    const n = parseNumber(m[1]);
    if (!Number.isFinite(n)) return NaN;
    const u = UNIT_MS[m[2]];
    if (u >= lastUnitMs) return NaN; // "10분 1시간"처럼 단위 순서가 거꾸로면 거절
    lastUnitMs = u;
    ms += n * u;
    if (m[3]) ms += u / 2;
    consumed += m[0].length;
  }
  if (consumed !== str.length) return NaN;
  return Math.round(ms);
}

// 사람이 읽는 형식: 1시간 30분, 10분, 1분 30초
function formatDuration(ms) {
  let s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  const out = [];
  if (h) out.push(`${h}시간`);
  if (m) out.push(`${m}분`);
  if (s || !out.length) out.push(`${s}초`);
  return out.join(' ');
}

module.exports = { DURATION_SRC, durationToMs, formatDuration, parseNumber };
