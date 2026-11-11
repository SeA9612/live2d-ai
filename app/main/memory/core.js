'use strict';
// 기억 저장소 본체. Electron 없이 동작한다(테스트 가능).
// 폴더: 대화기록/ 대화요약/ 장기기억/ 잊은항목/ 백업/  (페르소나/는 persona 모듈 소유)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('../core/store');
const jsonl = require('./jsonl');
const text = require('./text');
const { parseMemoryIntent } = require('./intent');

const DIRS = { records: '대화기록', summaries: '대화요약', longTerm: '장기기억', forgotten: '잊은항목', backup: '백업', persona: '페르소나' };
const LONG_FILE = path.join(DIRS.longTerm, 'items.json');
const TOMB_FILE = path.join(DIRS.forgotten, 'tombstones.json');
// 삭제·잊기 이력(추가 전용, fsync). 손상 복구(.bak·백업/) 뒤 다시 적용해 지운 항목이 되살아나지 않게 한다.
// 원문은 남기지 않는다: 항목 id, 잊은 항목 기록(핵심어·숫자 묶음·원문 해시)만.
const DEL_LOG = path.join(DIRS.longTerm, '삭제기록.jsonl');
const BACKUP_FILES = { long: '장기기억.json', tomb: '잊은항목.json', log: '삭제기록.jsonl' };
const QUOTE_MIN = 4; // 이보다 짧은 장기 기억은 "그대로 인용" 판정에 쓰지 않는다(지나친 가림 방지)
// 잊은 장기 기억에서 '고유 값'으로 보지 않는 흔한 낱말(조사를 뗀 형태). 이 낱말만으로는 다른 기록을 가리지 않는다.
const GENERIC = new Set([
  '이름', '강아지', '고양', '고양이', '반려견', '반려묘', '생일', '주소', '번호', '전화', '전화번호', '휴대폰', '이메일', '메일',
  '회사', '직장', '학교', '친구', '엄마', '아빠', '가족', '동생', '언니', '오빠', '누나', '형', '사람', '좋아하는', '싫어하는',
  '좋아해', '싫어해', '음식', '취미', '오늘', '내일', '어제', '지금', '예전', '요즘', '비밀번호', '비밀', '힌트', '진짜', '정말',
  '우리', '나의', '저의', '내가', '제가', '이야기', '사는', '살아', '있어', '있는', '했어', '하는', '이야', '이에요', '입니다',
]);
// 잊어줘에서 정보 종류를 가리키는 말 → 기억 원문에 대신 쓰이는 말(지울 장기 기억 고르기에만 사용)
// 정보 종류 말 → 그 종류의 "값 모양". 기억 원문에 query 낱말이 없어도 값 모양이 있으면 **간접 후보**가 된다
// (P-01). 간접 후보는 바로 지우지 않고 확인을 받는다. "집"·"폰"·"메일" 같은 넓은 말만으로는 후보가 되지 않는다.
// 3글자 이상 지명 꼴(망원동·마포구·서울시·월드컵로). 2글자("오면"·"진동")는 동사·일반 낱말과 겹쳐 보지 않는다.
const ADDRESS_END = /^[가-힣]{2,8}(특별시|광역시|시|도|군|구|동|읍|면|리|로|길)$/;
const ADDRESS_NOT = new Set(['친구', '가구', '야구', '농구', '배구', '연구', '도구', '요구', '입구', '출구', '운동', '행동', '활동', '자동', '감동',
  '정도', '제도', '태도', '속도', '온도', '지도', '포도', '의도', '조리', '요리', '거리', '자리', '머리', '소리', '우리', '그리', '이리',
  '도로', '경로', '진로', '하루', '여기로', '거기로', '저기로', '이리로', '마음대로', '그대로', '때때로', '스스로', '서로', '새로', '바로', '별로', '실로']);
const HOME_WORDS = new Set(['집', '사는곳', '사는데', '동네', '살아', '거주', '자택', '주소']);
function hasAddress(str) {
  const words = text.normalize(str).split(' ').filter(Boolean);
  const isAddr = (w) => [...text.koreanStems(w)].some((s) => ADDRESS_END.test(s) && s.length >= 3 && !ADDRESS_NOT.has(s));
  for (let i = 0; i < words.length; i++) {
    if (!isAddr(words[i])) continue;
    const next = words[i + 1] || '';
    if (isAddr(next) || /^\d/.test(next)) return true; // "마포구 망원동", "월드컵로 123"
    if (words.some((w) => [...text.koreanStems(w)].some((s) => HOME_WORDS.has(s)))) return true; // "우리 집은 망원동이야"
  }
  return false;
}
const PHONE_RE = /(^|[^\d])(0\d{1,2}|\+?82\s?\d{1,2})[-.\s]?\d{3,4}[-.\s]?\d{4}(?!\d)/;
const EMAIL_RE = /[\w.+-]+@[\w-]+(\.[\w-]+)+/;
const DATE_RE = /\d{1,2}\s*월\s*\d{1,2}\s*일|\d{4}\s*[-./년]\s*\d{1,2}\s*[-./월]\s*\d{1,2}|(^|[^\d])\d{1,2}\s*[./]\s*\d{1,2}([^\d]|$)/;
const AGE_RE = /\d{1,3}\s*(살|세)|\d{2,4}\s*년생/;
const INFO_TYPES = [
  { keys: ['주소', '집주소', '주소지', '사는곳', '사는데', '거주지', '동네'], test: hasAddress },
  { keys: ['전화번호', '번호', '전화', '휴대폰번호', '핸드폰번호', '폰번호', '전번'], test: (s) => PHONE_RE.test(s) },
  { keys: ['연락처'], test: (s) => PHONE_RE.test(s) || EMAIL_RE.test(s) },
  { keys: ['이메일', '메일', '메일주소', '이메일주소'], test: (s) => EMAIL_RE.test(s) },
  { keys: ['생일', '생년월일'], test: (s) => DATE_RE.test(s) },
  { keys: ['나이'], test: (s) => AGE_RE.test(s) },
];
const INFO_BY_KEY = new Map();
for (const t of INFO_TYPES) for (const k of t.keys) INFO_BY_KEY.set(k, t);
const FORGET_AUTO_MAX = 2; // 이보다 많이 걸리면 확인을 받는다
// 값으로 보지 않는 기능어(서술·연결 낱말 등)
const STOP_VALUE = new Set(['내', '나', '제', '저', '너', '그', '이', '저것', '그것', '이것', '그거', '이거', '것', '거', '좀', '꼭', '다', '진짜', '정말', '아주', '너무', '제일', '가장', '그리고', '근데', '있어', '없어', '했어', '해', '하는', '좋아', '좋아해', '싫어해']);
const BACKUP_KEEP = 7;
const SUMMARY_CHUNK = 20; // 이만큼 쌓이면 요약
const SUMMARY_KEEP_RECENT = 10; // 최근 차례는 요약하지 않고 원문으로 둔다
const MAX_TEXT = 20000;
const RETRY_MS = 30000;

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function dayOf(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 화면·영상·음성 데이터가 섞여 들어오는 것을 막는다.
function looksBinary(s) {
  return /^data:/i.test(s) || /[A-Za-z0-9+/=]{800,}/.test(s);
}

function hashOf(s) {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
}

// 원문 해시: 띄어쓰기·문장부호를 뺀 형태 기준. { h, n } (n = 글자 수)
function textHash(str) {
  const c = text.compact(str);
  return { h: hashOf(c), n: c.length };
}

// .bak 등 보조 사본을 원자적으로 덮어쓴다(store.writeAtomic은 .bak.bak을 만들므로 쓰지 않음).
function writeRawAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function createMemory({ paths, bus, now = () => Date.now() }) {
  const emit = (type, payload) => { if (bus) bus.emitEvent(type, payload); };

  let dir = paths.memoryDir();
  let records = []; // 날짜순 원문 기록
  let summaries = [];
  let items = []; // 장기 기억
  let tombs = []; // 잊은 항목
  let delLog = []; // 삭제·잊기 이력(삭제기록.jsonl)
  let summarizer = null;
  let summarizing = null;
  let problem = null; // { dir, error }
  let lastRetry = 0;
  const queue = []; // 쓰지 못한 원문/요약 줄: { rel, obj }
  let dirtyJson = new Set(); // 'long' | 'tomb'
  let lastBackupDay = null;
  const index = new Map(); // ngram → Set(docKey)
  const docs = new Map(); // docKey → { kind, obj }
  const sessionId = newId('s');

  const abs = (rel) => path.join(dir, rel);

  // ---------- 쓰기(실패 시 대기열) ----------
  function reportProblem(err) {
    const first = !problem;
    problem = { dir, error: String(err && err.message || err) };
    if (first) emit('memory.locationProblem', { ...problem });
  }

  function writeJsonState(kind) {
    const file = kind === 'long' ? LONG_FILE : TOMB_FILE;
    const data = kind === 'long' ? items : tombs;
    if (problem) { dirtyJson.add(kind); return false; }
    try {
      store.writeJson(abs(file), data);
      return true;
    } catch (err) {
      dirtyJson.add(kind);
      reportProblem(err);
      return false;
    }
  }

  function appendRel(rel, obj) {
    if (problem) {
      queue.push({ rel, obj });
      if (now() - lastRetry > RETRY_MS) retryWrites();
      return false;
    }
    try {
      jsonl.appendLine(abs(rel), obj);
      return true;
    } catch (err) {
      queue.push({ rel, obj });
      reportProblem(err);
      return false;
    }
  }

  // 대기 중인 기록을 현재 위치에 쓴다. 성공하면 문제 상태를 푼다.
  function flushQueue() {
    const groups = new Map();
    for (const q of queue) {
      if (!groups.has(q.rel)) groups.set(q.rel, []);
      groups.get(q.rel).push(q.obj);
    }
    for (const [rel, objs] of groups) jsonl.appendLines(abs(rel), objs);
    queue.length = 0;
    for (const kind of dirtyJson) {
      store.writeJson(abs(kind === 'long' ? LONG_FILE : TOMB_FILE), kind === 'long' ? items : tombs);
    }
    dirtyJson = new Set();
  }

  function retryWrites() {
    lastRetry = now();
    if (!store.canWrite(dir)) return false;
    try {
      ensureDirs();
      flushQueue();
      problem = null;
      emit('memory.locationOk', { dir });
      return true;
    } catch (err) {
      problem = { dir, error: err.message };
      return false;
    }
  }

  function ensureDirs() {
    for (const d of Object.values(DIRS)) store.ensureDir(abs(d));
  }

  // ---------- 읽기 ----------
  function listJsonl(sub) {
    try {
      return fs.readdirSync(abs(sub)).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort();
    } catch { return []; }
  }

  function load() {
    const stats = { corrupt: 0, duplicates: 0 };
    const seen = new Set();
    records = [];
    for (const name of listJsonl(DIRS.records)) {
      const r = jsonl.readLines(abs(path.join(DIRS.records, name)), seen);
      stats.corrupt += r.corrupt; stats.duplicates += r.duplicates;
      records.push(...r.items.filter((o) => typeof o.text === 'string'));
    }
    records.sort((a, b) => a.ts - b.ts);
    const seenS = new Set();
    summaries = [];
    for (const name of listJsonl(DIRS.summaries)) {
      const r = jsonl.readLines(abs(path.join(DIRS.summaries, name)), seenS);
      stats.corrupt += r.corrupt; stats.duplicates += r.duplicates;
      summaries.push(...r.items);
    }
    summaries.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    try { store.cleanupTemps(abs(DIRS.longTerm)); store.cleanupTemps(abs(DIRS.forgotten)); } catch { /* 무시 */ }
    const longRead = readJsonState(LONG_FILE, BACKUP_FILES.long);
    const tombRead = readJsonState(TOMB_FILE, BACKUP_FILES.tomb);
    items = dedupe(longRead.data);
    tombs = dedupe(tombRead.data);
    delLog = readDelLog();
    const changed = applyDelLog();
    const recovered = (r) => r.from !== 'main' && r.from !== 'none';
    stats.recovered = [longRead, tombRead].filter(recovered)
      .map((r) => ({ file: r.rel, from: r.from, corruptCopy: r.corruptCopy || null }));
    // 복구했거나 이력을 적용해 내용이 바뀌었으면 본 파일을 다시 쓴다(쓸 수 없으면 대기).
    if (recovered(longRead) || changed.long) { dropCorruptMain(longRead); writeJsonState('long'); }
    if (recovered(tombRead) || changed.tomb) { dropCorruptMain(tombRead); writeJsonState('tomb'); }
    if (recovered(longRead)) scrubCopies();
    return stats;
  }

  // JSON 상태 파일 읽기. 본 파일 → .bak → (본 파일이 손상됐을 때만) 백업/ 최신 날짜부터.
  // 손상된 본 파일은 .corrupt 사본으로 남긴다. 반환 { rel, data, from, corruptCopy }
  // from: 'main' | 'none'(파일 없음) | 'bak' | 'backup:YYYY-MM-DD' | 'lost'(복구 원본 없음)
  function readJsonState(rel, backupName) {
    const file = abs(rel);
    const parse = (f) => {
      const obj = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!Array.isArray(obj)) throw new Error('배열이 아님');
      return obj;
    };
    let corrupt = false;
    let corruptCopy = null;
    if (fs.existsSync(file)) {
      try { return { rel, data: parse(file), from: 'main' }; } catch {
        corrupt = true;
        try {
          corruptCopy = `${file}.corrupt`;
          if (fs.existsSync(corruptCopy)) corruptCopy = `${file}.${Date.now()}.corrupt`;
          fs.copyFileSync(file, corruptCopy);
        } catch { corruptCopy = null; }
      }
    }
    const bak = `${file}.bak`;
    if (fs.existsSync(bak)) {
      try { return { rel, data: parse(bak), from: 'bak', corruptCopy, corrupt }; } catch { corrupt = true; }
    }
    if (!corrupt) return { rel, data: [], from: 'none' };
    for (const day of backupDays().reverse()) {
      const f = abs(path.join(DIRS.backup, day, backupName));
      try { if (fs.existsSync(f)) return { rel, data: parse(f), from: `backup:${day}`, corruptCopy, corrupt }; } catch { /* 다음 */ }
    }
    return { rel, data: [], from: 'lost', corruptCopy, corrupt };
  }

  // 손상된 본 파일을 지운 뒤 다시 쓴다. 그대로 두면 writeJson이 손상본을 .bak으로 복사해 멀쩡한 .bak을 덮는다.
  function dropCorruptMain(r) {
    if (!r.corrupt) return;
    try { fs.rmSync(abs(r.rel), { force: true }); } catch { /* 무시 */ }
  }

  function backupDays() {
    try {
      return fs.readdirSync(abs(DIRS.backup)).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort();
    } catch { return []; }
  }

  // 삭제 이력: 본 파일 + 백업/ 사본(본 파일이 통째로 없어져도 백업 시점까지는 남도록)을 합친다.
  function readDelLog() {
    const seen = new Set();
    const out = [];
    for (const f of [abs(DEL_LOG), ...backupDays().map((d) => abs(path.join(DIRS.backup, d, BACKUP_FILES.log)))]) {
      out.push(...jsonl.readLines(f, seen).items);
    }
    out.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return out;
  }

  // 이력을 현재 상태에 적용: 지운 id 제거, 잊은 항목 복원(되돌린 것 제외), 잊은 항목에 걸리는 옛 장기 기억 제거.
  function applyDelLog() {
    const deletedIds = new Set();
    const logTombs = new Map();
    const unforgot = new Set();
    for (const e of delLog) {
      if (e.type === 'delete' || e.type === 'forget') for (const id of e.itemIds || []) deletedIds.add(id);
      if (e.type === 'forget' && e.tomb && e.tomb.id) logTombs.set(e.tomb.id, e.tomb);
      if (e.type === 'unforget' && e.tombId) unforgot.add(e.tombId);
    }
    const nItems = items.length;
    const tombKey = tombs.map((t) => t.id).join(',');
    const have = new Set(tombs.map((t) => t.id));
    for (const [id, t] of logTombs) if (!have.has(id)) tombs.push(t);
    tombs = tombs.filter((t) => !unforgot.has(t.id));
    items = items.filter((i) => !deletedIds.has(i.id));
    // 장기 기억은 실제로 지운 id만 뺀다(P-01: 글자 규칙으로 남긴 항목까지 지우지 않음).
    return { long: items.length !== nItems, tomb: tombs.map((t) => t.id).join(',') !== tombKey };
  }

  function logDeletion(entry) {
    const e = { id: newId('d'), ts: now(), ...entry };
    delLog.push(e);
    appendRel(DEL_LOG, e);
  }

  // 지운 장기 기억이 .bak·백업/ 사본에 원문으로 남지 않게 정리한다(대화에는 원래 쓰이지 않지만 개인정보 보호).
  function scrubCopies() {
    if (problem) return;
    const deletedIds = new Set();
    for (const e of delLog) for (const id of e.itemIds || []) deletedIds.add(id);
    const keep = (arr) => arr.filter((i) => i && !deletedIds.has(i.id)); // 실제로 지운 항목만 정리(P-01)
    const targets = [abs(`${LONG_FILE}.bak`), ...backupDays().map((d) => abs(path.join(DIRS.backup, d, BACKUP_FILES.long)))];
    for (const f of targets) {
      try {
        if (!fs.existsSync(f)) continue;
        const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (!Array.isArray(arr)) continue;
        const kept = keep(arr);
        if (kept.length !== arr.length) writeRawAtomic(f, JSON.stringify(kept, null, 2));
      } catch { /* 읽을 수 없는 사본은 건드리지 않음 */ }
    }
  }

  function dedupe(arr) {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    return arr.filter((o) => o && o.id && !seen.has(o.id) && seen.add(o.id));
  }

  // ---------- 잊은 항목 판정 ----------
  // 잊은 항목(tomb) 하나에 대해 기록·요약을 가리는 규칙:
  //  ① 잊은 시점 이전 내용 중 query 핵심어(terms)를 모두 포함
  //  ② 잊은 시점 이전 내용 중 지운 장기 기억의 숫자 묶음(phrases, 예: "3월 5일") 포함
  //  ③ 잊은 시점 이전 기록·요약 중 지운 장기 기억의 고유 값(valueGroups: 값 낱말 해시 묶음, 예: "초코") 포함 (N-01)
  //  ④ 시점과 무관하게, 캐릭터 기록이 지운 장기 기억 원문 전체를 그대로 인용 (B-01 보강, quoteHit)
  // 장기 기억 자체에는 ①②만 적용한다(사용자가 따로 기억시킨 다른 항목은 지우지 않음).
  // 판정 결과는 기록·요약마다 캐시하고, 잊은 항목이 바뀔 때만 다시 계산한다(N-04).
  const hidden = new Map(); // 'rec:id' | 'sum:id' → bool
  const feats = new Map(); // 같은 키 → { text, c: 압축 원문, tok: 낱말 해시 Set(지연 계산) }
  const tokMemo = new Map(); // 낱말 → 해시
  const tombAux = new WeakMap();
  let recById = new Map();
  let liveSet = null; // 현재 장기 기억 원문 해시

  function tokHash(tok) {
    let h = tokMemo.get(tok);
    if (!h) { h = hashOf(`v:${tok}`); if (tokMemo.size < 200000) tokMemo.set(tok, h); }
    return h;
  }

  // 낱말과 조사를 한두 번 뗀 형태("초코랑" → "초코")의 해시 집합
  const wordMemo = new Map(); // 낱말 → 해시 배열(조사 떼기 결과 재사용)
  function tokenSet(str) {
    const out = new Set();
    for (const w of text.normalize(str).split(' ')) {
      if (!w) continue;
      let hs = wordMemo.get(w);
      if (!hs) {
        hs = [...text.koreanStems(w)].map(tokHash); // 조사·계사·어미를 뗀 모든 어간
        if (wordMemo.size < 200000) wordMemo.set(w, hs);
      }
      for (const h of hs) out.add(h);
    }
    return out;
  }

  function feat(key, obj) {
    let f = feats.get(key);
    if (!f || f.text !== obj.text) { f = { text: obj.text, c: text.compact(obj.text), tok: null }; feats.set(key, f); }
    return f;
  }
  function tokensOf(key, obj) {
    const f = feat(key, obj);
    if (!f.tok) f.tok = tokenSet(obj.text);
    return f.tok;
  }

  function aux(t) {
    let a = tombAux.get(t);
    if (!a) {
      a = {
        terms: (t.terms || []).map((x) => text.compact(x)).filter(Boolean),
        phrases: (t.phrases || []).map((x) => text.compact(x)).filter(Boolean),
        groups: (t.valueGroups || []).filter((g) => Array.isArray(g) && g.length),
      };
      tombAux.set(t, a);
    }
    return a;
  }

  function tombMatchesC(t, c) {
    if (!c) return false;
    const a = aux(t);
    if (a.terms.length && a.terms.every((x) => c.includes(x))) return true;
    return a.phrases.some((p) => c.includes(p));
  }

  // ts가 잊은 시점 이전인 내용만 가린다(①②). 장기 기억·외부 확인용.
  function isForgottenText(str, ts) {
    const c = text.compact(str);
    for (const t of tombs) {
      if (ts !== undefined && ts > t.createdAt) continue;
      if (tombMatchesC(t, c)) return true;
    }
    return false;
  }

  function liveHashes() {
    if (!liveSet) liveSet = new Set(items.map((i) => textHash(i.text).h));
    return liveSet;
  }

  // ④ 원문 인용: 캐릭터(assistant) 기록만. 띄어쓰기·문장부호를 뺀 형태로 지운 장기 기억 원문 전체(4글자 이상)를
  // 포함하면 가린다. 원문 핵심어가 모두 들어 있는 기록만 실제로 비교한다(k: 핵심어 해시, 빠른 거르기).
  // 사용자가 잊은 뒤 직접 다시 말한 내용은 가리지 않는다. 같은 원문을 다시 기억시켰다면 가리지 않는다.
  function quoteHit(t, key, obj, f) {
    for (const q of t.itemHashes || []) {
      if (!q || !q.h || !(q.n >= QUOTE_MIN) || f.c.length < q.n || liveHashes().has(q.h)) continue;
      if (Array.isArray(q.k) && q.k.length) {
        const tok = tokensOf(key, obj);
        if (!q.k.every((h) => tok.has(h))) continue;
      }
      for (let i = 0; i + q.n <= f.c.length; i++) if (hashOf(f.c.slice(i, i + q.n)) === q.h) return true;
    }
    return false;
  }

  function hiddenByTomb(t, key, obj, ts, role) {
    const f = feat(key, obj);
    if (ts === undefined || ts <= t.createdAt) {
      if (tombMatchesC(t, f.c)) return true;
      const groups = aux(t).groups;
      if (groups.length) {
        const tok = tokensOf(key, obj);
        if (groups.some((g) => g.every((h) => tok.has(h)))) return true;
      }
    }
    return role === 'assistant' && quoteHit(t, key, obj, f);
  }

  // 지운 장기 기억에서 고유 값 낱말을 뽑는다(③, M-01).
  // 값 자리: 마지막 화제 낱말(…은/는/이/가) 뒤부터 서술 낱말(…이야/야/예요/이에요/입니다/이다/이고/라고 등)까지.
  //   "동생 이름은 민준이야" → 민준, "우리 집은 마포구 망원동이야" → 마포구·망원동, "고양이 이름은 나비예요" → 나비,
  //   "좋아하는 색은 파랑"(서술 낱말 없음) → 파랑. 화제 낱말이 없거나 값 자리가 비면 문장 전체 낱말을 본다.
  // 각 낱말은 조사·계사·어미를 뗀 모든 어간(받침 뒤 '이'·'아' 포함, text.koreanStems)을 값으로 둔다.
  // 빼는 것: query 핵심어(어간 포함), 흔한 낱말 목록(GENERIC)·불용어, 숫자(②가 맡음), 한글 1글자·영문 2글자 이하.
  // 기록에 자주 나온 값이라도 뺀다(빈도로 거르지 않음). 이메일은 구성 낱말이 모두 함께 나올 때만 가린다.
  // 해시만 저장하고 낱말 원문은 남기지 않는다.
  function deriveValueGroups(hit, queryTerms) {
    const q = new Set();
    for (const x of queryTerms) for (const st of text.koreanStems(text.compact(x))) q.add(st);
    const groups = new Map();
    // 값 자리에서는 한글 1글자 값("롤")도 받는다(낱말 어간 단위로만 비교하므로 다른 낱말 속 글자와는 안 맞음).
    const skip = (c, minHangul) => !c || q.has(c) || GENERIC.has(c) || STOP_VALUE.has(c) || /\d/.test(c)
      || (/^[a-z]+$/.test(c) ? c.length < 3 : c.length < minHangul);
    for (const i of hit) {
      let body = String(i.text);
      for (const m of body.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) || []) {
        const parts = text.normalize(m).split(' ').filter((x) => x.length >= 2);
        if (parts.length) groups.set(`@${parts.join(' ')}`, parts.map(tokHash));
        body = body.replace(m, ' ');
      }
      const words = text.normalize(body).split(' ').filter(Boolean);
      const isTopic = (w) => w.length >= 2 && /[은는이가]$/.test(w);
      let region = null;
      for (let p = 0; p < words.length && !region; p++) {
        if (!text.endsWithCopula(words[p])) continue;
        for (let k = p - 1; k >= 0; k--) if (isTopic(words[k])) { region = words.slice(k + 1, p + 1); break; }
      }
      if (!region) {
        let k = -1;
        for (let j = words.length - 2; j >= 0; j--) if (isTopic(words[j])) { k = j; break; }
        if (k >= 0) region = words.slice(k + 1);
      }
      const collect = (ws, minHangul) => {
        let n = 0;
        for (const w of ws) {
          const st = [...text.koreanStems(w)];
          // 어간 하나라도 흔한 낱말·질의어면 그 낱말 전체를 뺀다("강아지"→"강아" 같은 잘못 뗀 어간 방지)
          if (st.some((c) => q.has(c) || GENERIC.has(c) || STOP_VALUE.has(c))) continue;
          for (const c of st) if (!skip(c, minHangul)) { groups.set(c, [tokHash(c)]); n++; }
        }
        return n;
      };
      // 값 자리가 없거나(화제 낱말 없음) 숫자 아닌 값을 하나도 못 찾으면 문장 전체 낱말을 본다.
      if (!region || (!collect(region, 1) && !region.some((w) => /\d/.test(w)))) collect(words, 2);
    }
    return [...groups.values()];
  }

  function recordForgotten(r) {
    const key = `rec:${r.id}`;
    let v = hidden.get(key);
    if (v === undefined) {
      v = tombs.some((t) => hiddenByTomb(t, key, r, r.ts, r.role));
      hidden.set(key, v);
    }
    return v;
  }

  function summaryForgotten(s) {
    if (s.empty || !s.text) return true;
    const key = `sum:${s.id}`;
    let v = hidden.get(key);
    if (v === undefined) {
      v = tombs.some((t) => hiddenByTomb(t, key, s, s.ts || 0, null));
      // 잊은 원문을 바탕으로 만든 요약도 제외
      if (!v && Array.isArray(s.recordIds)) {
        v = s.recordIds.some((id) => { const r = recById.get(id); return !!r && recordForgotten(r); });
      }
      hidden.set(key, v);
    }
    return v;
  }

  // ---------- 검색 색인 (잊은 내용은 넣지 않음) ----------
  function addDoc(kind, obj) {
    const key = `${kind}:${obj.id}`;
    docs.set(key, { kind, obj });
    for (const g of text.ngrams(obj.text)) {
      if (!index.has(g)) index.set(g, new Set());
      index.get(g).add(key);
    }
  }

  function removeDoc(key) {
    const d = docs.get(key);
    if (!d) return;
    for (const g of text.ngrams(d.obj.text)) {
      const set = index.get(g);
      if (!set) continue;
      set.delete(key);
      if (!set.size) index.delete(g);
    }
    docs.delete(key);
  }

  // 전체 다시 계산(시작·위치 변경·되돌리기·원문 삭제 등 드문 경우)
  function rebuildIndex() {
    recById = new Map(records.map((r) => [r.id, r]));
    hidden.clear();
    liveSet = null;
    index.clear();
    docs.clear();
    for (const r of records) if (!recordForgotten(r)) addDoc('rec', r);
    for (const s of summaries) if (!summaryForgotten(s)) addDoc('sum', s);
  }

  // 잊은 항목 하나가 늘었을 때: 지금 보이는 것만 새 항목으로 다시 확인하고 색인에서 뺀다.
  function applyNewTomb(t) {
    for (const r of records) {
      const key = `rec:${r.id}`;
      const v = hidden.get(key);
      if (v === true) continue;
      if (v === undefined ? recordForgotten(r) : hiddenByTomb(t, key, r, r.ts, r.role)) {
        hidden.set(key, true);
        removeDoc(key);
      }
    }
    for (const s of summaries) {
      const key = `sum:${s.id}`;
      hidden.delete(key);
      if (summaryForgotten(s)) removeDoc(key);
    }
  }

  // 장기 기억이 바뀌었을 때: 원문 인용 예외(④)에 걸리는 원문일 때만 다시 계산한다(N-04).
  function itemsChanged(...texts) {
    liveSet = null;
    const hs = new Set(texts.filter((x) => typeof x === 'string').map((x) => textHash(x).h));
    if (tombs.some((t) => (t.itemHashes || []).some((q) => hs.has(q.h)))) rebuildIndex();
  }

  function search(query, limit = 8) {
    const q = text.ngrams(query);
    if (!q.size) return [];
    const score = new Map();
    for (const g of q) {
      const set = index.get(g);
      if (!set) continue;
      for (const k of set) score.set(k, (score.get(k) || 0) + 1);
    }
    const out = [];
    for (const [k, n] of score) {
      const s = n / q.size;
      if (s < 0.3) continue;
      const d = docs.get(k);
      if (!d) continue;
      out.push({ kind: d.kind, obj: d.obj, score: s });
    }
    out.sort((a, b) => b.score - a.score || (b.obj.ts || 0) - (a.obj.ts || 0));
    return out.slice(0, limit);
  }

  // ---------- 백업 ----------
  function backupIfNeeded(force = false) {
    const day = dayOf(now());
    if (!force && lastBackupDay === day) return;
    if (problem) return;
    try {
      const bdir = abs(path.join(DIRS.backup, day));
      store.ensureDir(bdir);
      const copies = [
        [LONG_FILE, '장기기억.json'],
        [TOMB_FILE, '잊은항목.json'],
        [DEL_LOG, BACKUP_FILES.log],
        [path.join(DIRS.persona, '현재.txt'), '페르소나.txt'],
        [path.join(DIRS.persona, '현재.meta.json'), '페르소나.meta.json'],
      ];
      for (const [src, name] of copies) {
        if (fs.existsSync(abs(src))) fs.copyFileSync(abs(src), path.join(bdir, name));
      }
      lastBackupDay = day;
      const all = fs.readdirSync(abs(DIRS.backup)).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort();
      for (const old of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) {
        fs.rmSync(abs(path.join(DIRS.backup, old)), { recursive: true, force: true });
      }
    } catch (err) {
      emit('app.error', { area: 'memory', message: `기억 백업 실패: ${err.message}` });
    }
  }

  // ---------- 시작 ----------
  function start() {
    try {
      ensureDirs();
      if (!store.canWrite(dir)) throw new Error('쓰기 권한 없음');
    } catch (err) {
      reportProblem(err);
    }
    const stats = load();
    rebuildIndex();
    backupIfNeeded();
    return stats;
  }

  // ---------- 대화 기록 ----------
  function saveTurn({ role, text: t, source = 'chat', sessionId: sid, ts, id } = {}) {
    if (role !== 'user' && role !== 'assistant') throw new Error(`알 수 없는 role: ${role}`);
    if (typeof t !== 'string' || !t.trim()) return null;
    if (looksBinary(t)) throw new Error('텍스트가 아닌 자료는 저장하지 않습니다');
    const rec = {
      id: id || newId('t'),
      ts: ts || now(),
      role,
      text: t.slice(0, MAX_TEXT),
      source: source === 'voice' ? 'voice' : 'chat',
      sessionId: sid || sessionId,
    };
    if (recById.has(rec.id)) return rec;
    records.push(rec);
    recById.set(rec.id, rec);
    appendRel(path.join(DIRS.records, `${dayOf(rec.ts)}.jsonl`), rec);
    if (!recordForgotten(rec)) addDoc('rec', rec);
    backupIfNeeded();
    maybeSummarize();
    return rec;
  }

  // ---------- 요약 (주입된 함수만 사용, 없으면 대기) ----------
  function setSummarizer(fn) {
    summarizer = typeof fn === 'function' ? fn : null;
    maybeSummarize();
  }

  function unsummarized() {
    const covered = new Set();
    for (const s of summaries) for (const id of s.recordIds || []) covered.add(id);
    return records.filter((r) => !covered.has(r.id));
  }

  function pendingSummaryCount() {
    return Math.max(0, unsummarized().length - SUMMARY_KEEP_RECENT);
  }

  function maybeSummarize() {
    if (!summarizer || summarizing) return summarizing || Promise.resolve(0);
    if (unsummarized().length < SUMMARY_CHUNK + SUMMARY_KEEP_RECENT) return Promise.resolve(0);
    return summarizeNow();
  }

  // 쌓인 기록을 덩어리째 요약한다. 잊은 원문은 요약 입력에서 뺀다.
  function summarizeNow({ all = false } = {}) {
    if (!summarizer) return Promise.resolve(0);
    if (summarizing) return summarizing;
    summarizing = (async () => {
      let made = 0;
      for (;;) {
        const pend = unsummarized();
        const avail = all ? pend.length : pend.length - SUMMARY_KEEP_RECENT;
        if (avail <= 0 || (!all && avail < SUMMARY_CHUNK)) break;
        const chunk = pend.slice(0, Math.min(SUMMARY_CHUNK, avail));
        const usable = chunk.filter((r) => !recordForgotten(r));
        let out = '';
        if (usable.length) {
          const input = usable.map((r) => `${r.role === 'user' ? '사용자' : '캐릭터'}: ${r.text}`).join('\n');
          try {
            out = String(await summarizer(input) || '').trim();
          } catch (err) {
            emit('app.error', { area: 'memory', message: `대화 요약 실패(나중에 다시 시도): ${err.message}` });
            break;
          }
          if (!out) break; // 빈 결과는 요약으로 치지 않음
        }
        const last = chunk[chunk.length - 1];
        const sum = {
          id: newId('m'),
          ts: last.ts,
          createdAt: now(),
          range: { from: chunk[0].id, to: last.id },
          recordIds: chunk.map((r) => r.id),
          text: out,
          ...(out ? {} : { empty: true }),
        };
        summaries.push(sum);
        appendRel(path.join(DIRS.summaries, `${dayOf(chunk[0].ts)}.jsonl`), sum);
        if (!summaryForgotten(sum)) addDoc('sum', sum);
        made++;
      }
      return made;
    })().finally(() => { summarizing = null; });
    return summarizing;
  }

  // ---------- 장기 기억 (명시 요청 시에만) ----------
  function remember(t, { sourceTurnId = null } = {}) {
    const clean = String(t || '').trim();
    if (!clean) throw new Error('기억할 내용이 비어 있습니다');
    if (looksBinary(clean)) throw new Error('텍스트가 아닌 자료는 저장하지 않습니다');
    const same = items.find((i) => text.compact(i.text) === text.compact(clean));
    if (same) return { ...same, duplicate: true, saved: !problem };
    const ts = now();
    const item = { id: newId('k'), text: clean.slice(0, 2000), createdAt: ts, updatedAt: ts, sourceTurnId };
    items.push(item);
    const saved = writeJsonState('long');
    // 잊었던 원문을 다시 기억시켰다면 그 원문을 인용한 답변도 다시 쓰일 수 있으므로 그때만 다시 계산한다.
    itemsChanged(item.text);
    backupIfNeeded();
    return { ...item, saved };
  }

  function listLongTerm() { return items.map((i) => ({ ...i })); }

  function updateLongTerm(id, t) {
    const item = items.find((i) => i.id === id);
    if (!item) throw new Error('없는 기억입니다');
    const clean = String(t || '').trim();
    if (!clean) throw new Error('내용이 비어 있습니다. 지우려면 삭제를 쓰세요');
    const oldText = item.text;
    item.text = clean.slice(0, 2000);
    item.updatedAt = now();
    writeJsonState('long');
    itemsChanged(oldText, item.text);
    return { ...item };
  }

  function deleteLongTerm(id) {
    const gone = items.find((i) => i.id === id);
    if (!gone) return false;
    items = items.filter((i) => i.id !== id);
    // 이력을 먼저 남긴다(fsync). 본 파일이 나중에 손상돼 .bak·백업에서 복구돼도 이 id는 다시 빠진다.
    logDeletion({ type: 'delete', itemIds: [id] });
    writeJsonState('long');
    scrubCopies();
    itemsChanged(gone.text);
    return true;
  }

  // ---------- 잊어줘 ----------
  // ---------- 잊을 장기 기억 고르기 (P-01) ----------
  // 직접 일치: query 핵심어마다 기억 원문의 어떤 낱말 어간과 **정확히 같음**(조사·어미만 다름).
  // 간접 일치: 직접은 아니지만 ⓐ 핵심어가 정보 종류 말(주소·전화번호·이메일·생일·나이 등)이고 원문에 그 종류의
  //   값 모양(주소 꼴·전화번호·이메일·날짜·나이)이 있거나, ⓑ 2글자 이상 핵심어가 더 긴 낱말 안에 들어 있음.
  //   글자 일부만 같은 경우("집"↔"집중", "폰"↔"아이폰")는 어느 쪽도 아니다.
  // 간접 일치가 하나라도 있거나 후보가 FORGET_AUTO_MAX(2)개를 넘으면 바로 지우지 않고 확인을 요구한다.
  // 두 낱말로 된 정보 종류 말("사는 곳", "사는 데", "집 주소")은 한 낱말("주소")로 바꿔 본다.
  const INFO_PHRASES = [[/사는\s*(곳|데)|거주지|주소지|집\s*주소/g, ' 주소 ']];
  // 확인·지시·흔한 말만으로 된 잊기 요청은 받지 않는다("응", "그거", "네"). 명령 쪽 확인 대답이 새로 들어온 경우 대비.
  const CLARIFY_WORDS = new Set(['응', '웅', '어', '네', '예', '넵', '그래', '그래요', '그럼', '좋아', '알았어', '알겠어', '오케이', 'ok', '맞아',
    '그렇게', '해줘', '해', '지워', '지워줘', '잊어', '잊어줘', '그거', '이거', '저거', '그것', '이것', '저것', '그건', '이건', '저건',
    '아니', '아니야', '취소', '전부', '다', '모두', '그냥', '빨리', '얼른', '제발', '진짜', '정말', '좀', '꼭']);
  function forgetTerms(q0) {
    let q = text.normalize(q0);
    for (const [re, to] of INFO_PHRASES) q = q.replace(re, to);
    let terms = text.keyTerms(q).filter((x) => !CLARIFY_WORDS.has(text.compact(x)));
    if (!terms.length) {
      // "나이 잊어줘"처럼 조사 떼기로 사라지는 정보 종류 말은 그대로 쓴다
      terms = text.normalize(q).split(' ').filter((w) => INFO_BY_KEY.has(w));
    }
    return terms;
  }

  function matchItem(item, terms) {
    const stems = new Set();
    for (const w of text.normalize(item.text).split(' ')) if (w) for (const s of text.koreanStems(w)) stems.add(s);
    let indirect = false;
    for (const x of terms) {
      const k = text.compact(x);
      if (stems.has(k)) continue;
      const type = INFO_BY_KEY.get(k);
      if (type && type.test(item.text)) { indirect = true; continue; }
      if (k.length >= 2 && [...stems].some((s) => s.length > k.length && s.includes(k))) { indirect = true; continue; }
      return null;
    }
    return indirect ? 'indirect' : 'direct';
  }

  // 지우지 않고 후보만 본다. { query, terms, candidates:[{...item, match:'direct'|'indirect'}], needConfirm }
  function previewForget(query) {
    const q = String(query || '').trim();
    if (!q) throw new Error('무엇을 잊을지 알려주세요');
    const terms = forgetTerms(q);
    const candidates = [];
    for (const i of items) {
      const m = terms.length ? matchItem(i, terms) : null;
      if (m) candidates.push({ ...i, match: m });
    }
    const needConfirm = candidates.some((c) => c.match === 'indirect') || candidates.length > FORGET_AUTO_MAX;
    // 알아들을 낱말이 없거나, 한 글자 낱말뿐인데 그 낱말을 가진 장기 기억도 없으면 다시 묻게 한다.
    const needClarify = !terms.length || (terms.every((x) => text.compact(x).length < 2) && !candidates.length);
    return { query: q, terms, candidates, needConfirm, needClarify };
  }

  // forget(query) — 직접 일치 2개 이하면 바로 잊는다. 아니면 지우지 않고
  //   { needConfirm:true, query, candidates, tombstone:null, deleted:[] }를 돌려준다.
  // forget(query, { confirm:true }) — 후보 전부를 잊는다. { confirm:true, ids:[…] } — 후보 중 고른 것만 잊는다.
  function forget(query, { confirm = false, ids = null } = {}) {
    const pv = previewForget(query);
    if (pv.needClarify) {
      // 잊을 말을 알아들을 수 없음: 아무것도 지우거나 잊은 항목을 만들지 않는다.
      return { needClarify: true, query: pv.query, candidates: [], tombstone: null, deleted: [] };
    }
    if (pv.needConfirm && confirm !== true) {
      return { needConfirm: true, query: pv.query, candidates: pv.candidates, tombstone: null, deleted: [] };
    }
    const pick = Array.isArray(ids) ? new Set(ids) : null;
    const q = pv.query;
    const hit = items.filter((i) => pv.candidates.some((c) => c.id === i.id) && (!pick || pick.has(i.id)));
    // H2: 후보 중 일부만 골랐으면 query 낱말(예: "게임")로 지난 대화를 가리지 않는다(남긴 후보 관련 대화까지
    //   가려지므로). 고른 항목의 값·숫자 묶음·원문 해시로만 가린다. 전부 골랐거나 후보가 없으면 기존대로.
    const subset = !!pick && hit.length < pv.candidates.length;
    const terms = subset ? [] : pv.terms;
    // 지운 장기 기억의 구체적 값(날짜·번호 등)도 원문에서 가린다. 원문 전체는 남기지 않는다.
    const phrases = [];
    for (const i of hit) for (const p of text.numberPhrases(i.text)) if (!phrases.includes(p)) phrases.push(p);
    // itemHashes: 지운 장기 기억 원문의 해시(+핵심어 해시 k). 그 원문을 그대로 인용한 답변을 가리는 데 쓴다.
    const itemHashes = hit.map((i) => ({ ...textHash(i.text), k: text.keyTerms(i.text).map((x) => tokHash(text.compact(x))) }));
    const at = now();
    // valueGroups: 지운 장기 기억의 고유 값(예: 강아지 이름 "초코")을 담은 잊기 이전 기록도 가린다(N-01).
    const valueGroups = deriveValueGroups(hit, pv.terms);
    const tomb = { id: newId('f'), query: q, ...(subset ? { partial: true } : {}), terms, phrases, valueGroups, itemHashes, createdAt: at, deletedCount: hit.length };
    tombs.push(tomb);
    const hitIds = new Set(hit.map((i) => i.id));
    items = items.filter((i) => !hitIds.has(i.id));
    logDeletion({ type: 'forget', itemIds: [...hitIds], tomb });
    writeJsonState('long');
    writeJsonState('tomb');
    scrubCopies();
    liveSet = null;
    applyNewTomb(tomb);
    return { tombstone: { ...tomb }, deleted: hit.map((i) => ({ ...i })) };
  }

  function listForgotten() { return tombs.map((t) => ({ ...t })); }

  // 잊은 항목을 되돌린다. 원문·요약은 다시 활용되지만, 지운 장기 기억은 돌아오지 않는다.
  function unforget(id) {
    const before = tombs.length;
    tombs = tombs.filter((t) => t.id !== id);
    if (tombs.length === before) return false;
    logDeletion({ type: 'unforget', tombId: id });
    writeJsonState('tomb');
    rebuildIndex();
    return true;
  }

  // ---------- 원문 파일 실제 삭제 (잊어줘와 별개) ----------
  function recordDates() {
    const set = new Set(listJsonl(DIRS.records).map((n) => n.slice(0, 10)));
    for (const r of records) set.add(dayOf(r.ts));
    return [...set].sort();
  }

  function deleteRecordFiles({ date, all = false, confirm = false } = {}) {
    if (confirm !== true) throw new Error('원문 파일 삭제는 confirm: true가 필요합니다');
    if (!all && !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new Error('날짜(YYYY-MM-DD) 또는 all이 필요합니다');
    const match = (name) => all || name.startsWith(`${date}.jsonl`);
    const removed = [];
    for (const sub of [DIRS.records, DIRS.summaries]) {
      let names = [];
      try { names = fs.readdirSync(abs(sub)); } catch { /* 없음 */ }
      for (const n of names) {
        if (!/^\d{4}-\d{2}-\d{2}\.jsonl/.test(n) || !match(n)) continue;
        fs.rmSync(abs(path.join(sub, n)), { force: true });
        removed.push(path.join(sub, n));
      }
    }
    const gone = new Set(records.filter((r) => all || dayOf(r.ts) === date).map((r) => r.id));
    records = records.filter((r) => !gone.has(r.id));
    summaries = summaries.filter((s) => !(all || (s.recordIds || []).some((id) => gone.has(id))));
    for (let i = queue.length - 1; i >= 0; i--) {
      const o = queue[i].obj;
      if (gone.has(o.id) || (o.recordIds || []).some((id) => gone.has(id))) queue.splice(i, 1);
    }
    rebuildIndex();
    return { removedFiles: removed, removedRecords: gone.size };
  }

  // ---------- 대화용 문맥 ----------
  function getContext({ query = '', maxChars = 6000, recent = 20 } = {}) {
    let budget = maxChars;
    const take = (str) => {
      if (budget <= 0) return false;
      budget -= str.length;
      return true;
    };
    const longTerm = [];
    for (const i of items) {
      // 잊을 때 고른 항목은 이미 삭제됨. 확인에서 남기기로 한 항목은 그대로 쓴다.
      if (!take(i.text)) break;
      longTerm.push({ id: i.id, text: i.text, createdAt: i.createdAt });
    }
    const visible = records.filter((r) => !recordForgotten(r));
    const recentTurns = [];
    for (const r of visible.slice(-recent).reverse()) {
      if (!take(r.text)) break;
      recentTurns.unshift({ id: r.id, ts: r.ts, role: r.role, text: r.text, source: r.source });
    }
    const recentIds = new Set(recentTurns.map((r) => r.id));
    const relevant = [];
    const relSum = [];
    if (query) {
      for (const hit of search(query, 12)) {
        if (hit.kind === 'rec') {
          if (recentIds.has(hit.obj.id) || recordForgotten(hit.obj)) continue;
          if (!take(hit.obj.text)) break;
          relevant.push({ id: hit.obj.id, ts: hit.obj.ts, role: hit.obj.role, text: hit.obj.text, score: hit.score });
        } else if (!summaryForgotten(hit.obj)) {
          relSum.push(hit.obj);
        }
      }
    }
    const summaryList = [];
    const seenSum = new Set();
    const ordered = [...relSum, ...summaries.slice(-5).reverse()];
    for (const s of ordered) {
      if (seenSum.has(s.id) || summaryForgotten(s)) continue;
      if (!take(s.text)) break;
      seenSum.add(s.id);
      summaryList.push({ id: s.id, ts: s.ts, range: s.range, text: s.text });
    }
    return {
      longTerm,
      summaries: summaryList,
      recentTurns,
      relevant,
      summaryPending: pendingSummaryCount(),
    };
  }

  // LLM에 넣을 문장. 과거 기록의 말투가 현재 페르소나를 덮지 않도록 안내를 붙인다.
  function formatContext(c) {
    const lines = ['[기억 자료 — 사실 확인용 참고. 여기 담긴 과거 말투·성격은 따르지 말고 현재 페르소나를 따른다]'];
    if (c.longTerm.length) {
      lines.push('## 사용자가 기억해 달라고 한 것');
      for (const i of c.longTerm) lines.push(`- ${i.text}`);
    }
    if (c.summaries.length) {
      lines.push('## 지난 대화 요약');
      for (const s of c.summaries) lines.push(`- ${s.text}`);
    }
    if (c.relevant.length) {
      lines.push('## 관련 있어 보이는 지난 대화');
      for (const r of c.relevant) lines.push(`- ${r.role === 'user' ? '사용자' : '캐릭터'}: ${r.text}`);
    }
    if (c.recentTurns.length) {
      lines.push('## 최근 대화');
      for (const r of c.recentTurns) lines.push(`${r.role === 'user' ? '사용자' : '캐릭터'}: ${r.text}`);
    }
    return lines.join('\n');
  }

  // ---------- 저장 위치 ----------
  function location() {
    return { dir, problem: problem ? { ...problem } : null, queued: queue.length + dirtyJson.size, defaultDir: path.join(paths.baseDir(), '기억') };
  }

  // 새 위치로 옮긴다: 기존 파일 복사(원래 폴더는 지우지 않음) → 대기열 기록 → 상태 병합.
  function setLocation(newDir) {
    const target = path.resolve(String(newDir || ''));
    if (!newDir) throw new Error('새 위치가 필요합니다');
    if (!store.canWrite(target)) throw new Error(`이 위치에 쓸 수 없습니다: ${target}`);
    const old = dir;
    const hadLong = fs.existsSync(path.join(target, LONG_FILE));
    const hadTomb = fs.existsSync(path.join(target, TOMB_FILE));
    try {
      if (path.resolve(old) !== target && fs.statSync(old).isDirectory()) {
        fs.cpSync(old, target, { recursive: true, force: false, errorOnExist: false });
      }
    } catch { /* 이전 위치를 읽을 수 없음: 메모리의 내용만 옮긴다 */ }
    paths.setMemoryDir(target);
    dir = target;
    ensureDirs();
    // 새 위치에 원래부터 있던 장기 기억·잊은 항목만 합친다(메모리 쪽 우선).
    // 이전 위치에서 복사된 파일은 메모리 내용이 최신이므로 덮어쓴다(지운 항목이 되살아나지 않게).
    const merge = (mem, disk) => {
      const ids = new Set(mem.map((o) => o.id));
      return [...mem, ...disk.filter((o) => !ids.has(o.id))];
    };
    if (hadLong) items = merge(items, dedupe(store.readJson(abs(LONG_FILE), [])));
    if (hadTomb) tombs = merge(tombs, dedupe(store.readJson(abs(TOMB_FILE), [])));
    dirtyJson.add('long');
    dirtyJson.add('tomb');
    flushQueue();
    problem = null;
    // 삭제 이력도 새 위치에 빠짐없이 남긴다(새 위치에 원래 이력이 있었으면 복사가 건너뛰어졌을 수 있음).
    const haveLog = new Set(jsonl.readLines(abs(DEL_LOG)).items.map((e) => e.id));
    jsonl.appendLines(abs(DEL_LOG), delLog.filter((e) => !haveLog.has(e.id)));
    const memRecords = records;
    const memSummaries = summaries;
    load();
    // 디스크에 없는 메모리 기록(이론상 없음)도 잃지 않는다.
    const have = new Set(records.map((r) => r.id));
    for (const r of memRecords) if (!have.has(r.id)) { records.push(r); appendRel(path.join(DIRS.records, `${dayOf(r.ts)}.jsonl`), r); }
    records.sort((a, b) => a.ts - b.ts);
    const haveS = new Set(summaries.map((s) => s.id));
    for (const s of memSummaries) if (!haveS.has(s.id)) summaries.push(s);
    rebuildIndex();
    backupIfNeeded(true);
    emit('memory.locationChanged', { dir: target, from: old });
    return location();
  }

  return {
    start,
    saveTurn,
    remember,
    listLongTerm,
    updateLongTerm,
    deleteLongTerm,
    forget,
    previewForget,
    listForgotten,
    unforget,
    deleteRecordFiles,
    recordDates,
    getContext,
    formatContext,
    setSummarizer,
    summarizeNow,
    pendingSummaryCount,
    setLocation,
    location,
    retryWrites,
    parseMemoryIntent,
    isForgottenText: (s) => isForgottenText(s),
    backupNow: () => backupIfNeeded(true),
    get sessionId() { return sessionId; },
    DIRS,
  };
}

module.exports = { createMemory, DIRS, dayOf };
