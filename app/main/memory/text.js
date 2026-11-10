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

// ---------- 값 낱말 어간 (잊어줘 값 가리기용) ----------
// 받침 여부: 한글 음절의 종성이 있으면 true
function hasBatchim(ch) {
  const c = String(ch || '').charCodeAt(0) - 0xac00;
  return c >= 0 && c < 11172 && c % 28 !== 0;
}

// 서술(계사·어미) 꼴: "민준이야", "나비예요", "망원동이다", "초코고", "부산이래" 등. 긴 것부터.
const COPULA = [
  '이었어요', '이었어', '이었다', '이에요', '이예요', '이랍니다', '입니다', '이라고', '이라서', '이래요',
  '였어요', '였어', '였다', '예요', '에요', '라고', '라서', '이래', '래요', '이야', '이다', '이고', '이라', '이지', '이죠', '이네',
  '래', '야', '다', '고', '라', '지', '죠', '네', '임',
];
// 조사(받침에 따라 바뀌는 꼴 포함). '이'(주격·받침 뒤 덧붙는 이)와 '아'(부름)는 받침 뒤에서만 뗀다.
const JOSA = [
  '에게서', '한테서', '으로는', '에서는', '이랑은', '이한테', '이에게', '이처럼', '이보다', '이까지', '이부터',
  '에서', '에게', '한테', '으로', '이랑', '하고', '까지', '부터', '처럼', '보다', '이나', '이든', '이도', '이는', '이가',
  '이를', '이의', '이와', '이만', '이란', '이요',
  '랑', '나', '든', '도', '만', '은', '는', '가', '을', '를', '의', '와', '과', '에', '로', '께', '란', '요',
];
const AFTER_BATCHIM = ['이', '아'];

function endsWithCopula(word) {
  return COPULA.some((s) => word.length > s.length && word.endsWith(s));
}

// 낱말에서 조사·계사·어미를 한두 겹 떼어 낸 모든 후보(원래 낱말 포함). 예:
// "민준이야"→{민준이야, 민준이, 민준}, "민준이랑"→{…, 민준}, "민준아"→{민준아, 민준}, "나비예요"→{…, 나비}
function koreanStems(word) {
  const out = new Set([word]);
  if (!word || /^\d/.test(word)) return out;
  let frontier = [word];
  for (let depth = 0; depth < 3 && frontier.length; depth++) {
    const next = [];
    const add = (r) => { if (r && !out.has(r)) { out.add(r); next.push(r); } };
    for (const w of frontier) {
      for (const s of COPULA) if (w.length > s.length && w.endsWith(s)) add(w.slice(0, -s.length));
      for (const s of JOSA) if (w.length > s.length && w.endsWith(s)) add(w.slice(0, -s.length));
      for (const s of AFTER_BATCHIM) {
        if (w.length >= 2 && w.endsWith(s) && hasBatchim(w[w.length - 2])) add(w.slice(0, -1));
      }
      const sp = stripParticle(w);
      if (sp !== w) add(sp);
    }
    frontier = next;
  }
  return out;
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

module.exports = { normalize, compact, stripParticle, keyTerms, numberPhrases, ngrams, koreanStems, endsWithCopula, hasBatchim };
