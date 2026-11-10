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
  let quoteState = null; // 잊은 장기 기억 원문 인용 판정 캐시(항목·잊은 항목이 바뀌면 비움)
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
    quoteState = null;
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
    // 잊기 전에 만든 장기 기억이 복구본에 남아 있으면 제거(잊기 시점 이후 새로 기억한 것은 유지)
    items = items.filter((i) => !isForgottenText(i.text, i.createdAt));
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
    const keep = (arr) => arr.filter((i) => i && !deletedIds.has(i.id) && !isForgottenText(i.text, i.createdAt));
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
  // ts가 잊은 시점 이전인 내용만 가린다(잊은 뒤 새로 나눈 대화·새 장기 기억은 별개).
  function tombMatches(t, str) {
    const c = text.compact(str);
    if (!c) return false;
    if (t.terms.length && t.terms.every((term) => c.includes(text.compact(term)))) return true;
    for (const p of t.phrases || []) {
      if (c.includes(text.compact(p))) return true;
    }
    return false;
  }

  function isForgottenText(str, ts) {
    for (const t of tombs) {
      if (ts !== undefined && ts > t.createdAt) continue;
      if (tombMatches(t, str)) return true;
    }
    return false;
  }

  // 잊은 장기 기억 원문을 그대로 인용한 캐릭터 답변인지(잊은 시점 이후 기록 포함).
  // 규칙: 캐릭터(assistant) 기록만 대상. 띄어쓰기·문장부호를 뺀 형태로 지운 장기 기억 원문 전체(4글자 이상)를
  // 포함하면 가린다. 사용자가 잊은 뒤 직접 다시 말한 내용은 가리지 않는다. 같은 원문을 다시 "기억해줘"로
  // 저장했다면(현재 장기 기억에 있음) 그 원문은 가리지 않는다.
  function quoteIndex() {
    if (quoteState) return quoteState;
    const live = new Set(items.map((i) => textHash(i.text).h));
    const byLen = new Map(); // n → Set(h)
    for (const t of tombs) {
      for (const q of t.itemHashes || []) {
        if (!q || !q.h || !(q.n >= QUOTE_MIN) || live.has(q.h)) continue;
        if (!byLen.has(q.n)) byLen.set(q.n, new Set());
        byLen.get(q.n).add(q.h);
      }
    }
    quoteState = { byLen, cache: new Map() };
    return quoteState;
  }

  function quotesForgotten(r) {
    if (r.role !== 'assistant') return false;
    const qs = quoteIndex();
    if (!qs.byLen.size) return false;
    if (r.id && qs.cache.has(r.id)) return qs.cache.get(r.id);
    const c = text.compact(r.text);
    let hit = false;
    for (const [n, set] of qs.byLen) {
      for (let i = 0; !hit && i + n <= c.length; i++) if (set.has(hashOf(c.slice(i, i + n)))) hit = true;
      if (hit) break;
    }
    if (r.id) qs.cache.set(r.id, hit);
    return hit;
  }

  function recordForgotten(r) { return isForgottenText(r.text, r.ts) || quotesForgotten(r); }

  function summaryForgotten(s) {
    if (s.empty || !s.text) return true;
    const last = s.ts || 0;
    if (isForgottenText(s.text, last)) return true;
    // 잊은 원문을 바탕으로 만든 요약도 제외
    if (Array.isArray(s.recordIds) && s.recordIds.length) {
      const ids = new Set(s.recordIds);
      if (records.some((r) => ids.has(r.id) && recordForgotten(r))) return true;
    }
    return false;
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

  function rebuildIndex() {
    index.clear();
    docs.clear();
    for (const r of records) if (!recordForgotten(r)) addDoc('rec', r);
    for (const s of summaries) if (!summaryForgotten(s)) addDoc('sum', s);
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
    if (records.some((r) => r.id === rec.id)) return rec;
    records.push(rec);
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
    quoteState = null;
    // 잊었던 원문을 다시 기억시켰다면 그 원문을 인용한 답변도 다시 쓰일 수 있으므로 색인을 새로 만든다.
    if (tombs.some((x) => (x.itemHashes || []).some((q) => q.h === textHash(clean).h))) rebuildIndex();
    backupIfNeeded();
    return { ...item, saved };
  }

  function listLongTerm() { return items.map((i) => ({ ...i })); }

  function updateLongTerm(id, t) {
    const item = items.find((i) => i.id === id);
    if (!item) throw new Error('없는 기억입니다');
    const clean = String(t || '').trim();
    if (!clean) throw new Error('내용이 비어 있습니다. 지우려면 삭제를 쓰세요');
    item.text = clean.slice(0, 2000);
    item.updatedAt = now();
    writeJsonState('long');
    quoteState = null;
    return { ...item };
  }

  function deleteLongTerm(id) {
    const before = items.length;
    items = items.filter((i) => i.id !== id);
    if (items.length === before) return false;
    // 이력을 먼저 남긴다(fsync). 본 파일이 나중에 손상돼 .bak·백업에서 복구돼도 이 id는 다시 빠진다.
    logDeletion({ type: 'delete', itemIds: [id] });
    writeJsonState('long');
    scrubCopies();
    quoteState = null;
    return true;
  }

  // ---------- 잊어줘 ----------
  function forget(query) {
    const q = String(query || '').trim();
    if (!q) throw new Error('무엇을 잊을지 알려주세요');
    const terms = text.keyTerms(q);
    if (!terms.length) throw new Error('잊을 내용을 알아들을 수 없습니다');
    const probe = { terms, phrases: [] };
    const hit = items.filter((i) => tombMatches(probe, i.text));
    // 지운 장기 기억의 구체적 값(날짜·번호 등)도 원문에서 가린다. 원문 전체는 남기지 않는다.
    const phrases = [];
    for (const i of hit) for (const p of text.numberPhrases(i.text)) if (!phrases.includes(p)) phrases.push(p);
    // itemHashes: 지운 장기 기억 원문의 해시(원문 자체는 남기지 않음). 그 원문을 그대로 인용한 답변을 가리는 데 쓴다.
    const itemHashes = hit.map((i) => textHash(i.text));
    const tomb = { id: newId('f'), query: q, terms, phrases, itemHashes, createdAt: now(), deletedCount: hit.length };
    tombs.push(tomb);
    const hitIds = new Set(hit.map((i) => i.id));
    items = items.filter((i) => !hitIds.has(i.id));
    logDeletion({ type: 'forget', itemIds: [...hitIds], tomb });
    writeJsonState('long');
    writeJsonState('tomb');
    scrubCopies();
    quoteState = null;
    rebuildIndex();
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
    quoteState = null;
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
      // 잊은 뒤 새로 저장한 항목만 남는다(잊을 때 이미 삭제됨). 안전을 위해 한 번 더 거른다.
      if (isForgottenText(i.text, i.createdAt)) continue;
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
