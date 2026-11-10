'use strict';
// 한국어 텍스트 정리·핵심어 추출·문자 n-gram. 기억 검색과 "잊어줘" 판정에 쓴다.

// 끝에 붙는 조사 (긴 것부터 검사)
const PARTICLES = [
  '이라고', '에서는', '에게서', '한테서', '으로는', '이랑은',
  '에서', '에게', '한테', '으로', '이랑', '하고', '까지', '부터', '처럼', '보다', '라고', '이란', '이나',
  '은', '는', '이', '가', '을', '를', '에', '의', '도', '만', '랑', '와', '과', '로', '께', '요', '야', '란', '나',
];

const STOPWORDS = new Set([
  '내', '나', '제', '저', '우리', '너', '네', '그', '이', '저것', '그것', '이것', '그거', '이거', '저거', '이건', '그건',
  '것', '거', '좀', '꼭', '다', '전부', '모두', '관련', '관련된', '관한', '대한', '대해', '얘기', '이야기', '내용',
  '기억', '기록', '했던', '했던거', '말한', '말했던', '있던', '그런', '이런', '저런', '부분',
]);

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// 띄어쓰기를 없앤 형태. "생일은" 안의 "생일"처럼 포함 여부 검사에 쓴다.
function compact(text) {
  return normalize(text).replace(/\s/g, '');
}

function stripParticle(word) {
  // 숫자+단위("3월", "5일")는 그대로 둔다.
  if (/^\d/.test(word)) return word;
  for (const p of PARTICLES) {
    if (word.length > p.length + 0 && word.endsWith(p) && word.length - p.length >= 1) {
      const base = word.slice(0, -p.length);
      if (base.length >= 1) return base;
    }
  }
  return word;
}

// 핵심어: 조사·불용어를 뺀 단어. 한 글자 단어는 다른 핵심어가 없을 때만 남긴다.
function keyTerms(text) {
  const words = normalize(text).split(' ').filter(Boolean);
  const out = [];
  for (const w of words) {
    if (STOPWORDS.has(w)) continue;
    const s = stripParticle(w);
    if (!s || STOPWORDS.has(s)) continue;
    if (!out.includes(s)) out.push(s);
  }
  const long = out.filter((t) => t.length >= 2);
  return long.length ? long : out;
}

// 숫자가 들어간 연속 단어 묶음("3월 5일", "010 1234"). 잊은 장기 기억의 구체적 값을 찾는 데 쓴다.
function numberPhrases(text) {
  const words = normalize(text).split(' ').filter(Boolean);
  const phrases = [];
  let cur = [];
  for (const w of words) {
    if (/\d/.test(w)) cur.push(stripParticle(w));
    else { if (cur.length) phrases.push(cur); cur = []; }
  }
  if (cur.length) phrases.push(cur);
  // 너무 흔한 값(숫자 한 묶음 2글자 이하, 예: "3월")은 제외
  return phrases
    .map((p) => p.join(' '))
    .filter((p) => p.replace(/\s/g, '').length >= 3);
}

function ngrams(text, n = 2) {
  const set = new Set();
  for (const w of normalize(text).split(' ')) {
    if (!w) continue;
    if (w.length < n) { set.add(w); continue; }
    for (let i = 0; i + n <= w.length; i++) set.add(w.slice(i, i + n));
  }
  return set;
}

module.exports = { normalize, compact, stripParticle, keyTerms, numberPhrases, ngrams };
