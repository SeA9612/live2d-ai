'use strict';
// 파츠(외형·움직임·표정) 등록·검증·선택. 렌더러에 parts.load로 알린다.
// rpc: parts.list / parts.import / parts.select / parts.check / parts.readFile / parts.loadInfo / parts.saveTuning / parts.openSettings / cursor.pos
//      parts.comboList / parts.comboSave / parts.comboApply / parts.comboDelete (조합 저장, 페르소나 제외)
//      parts.singleList / parts.singleImport / parts.singleAssign / parts.singleRemove / parts.singleFile (개별 동작·표정)
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const M = require('./manifest');
const imp = require('./importer');
const { loadCore } = require('./core-node');
const { createComboStore } = require('./combos');
const SG = require('./single');

const DEFAULT_APPEARANCE = 'hiyori_pro';
const DEFAULT_MOTIONSET = 'hiyori_pro_basic';

function init(ctx) {
  const { bus, settings, paths, ipc } = ctx;
  let electron = null;
  try { electron = require('electron'); } catch { /* 테스트 환경 */ }
  const partsDir = paths.partsDir();
  const configFile = path.join(paths.settingsDir(), 'parts.json');
  let lastCheck = null;
  let settingsWin = null;

  // 파츠 전용 설정 파일(설정 키가 core에 없는 값: 원본 위치, 표정 묶음 선택)
  function readConfig() {
    try { return JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^﻿/, '')) || {}; } catch { return {}; }
  }
  function writeConfig(patch) {
    const c = { ...readConfig(), ...patch };
    for (const k of Object.keys(c)) if (c[k] === undefined) delete c[k];
    imp.writeJson(configFile, c);
  }

  // 원본 위치. 환경변수가 먼저.
  function sourceDir() {
    if (process.env.LIVE2D_AI_MODEL_SRC) return process.env.LIVE2D_AI_MODEL_SRC;
    const c = readConfig();
    if (c.sourceDir) return c.sourceDir;
    // 개발 PC의 자료 폴더 → 설치 스크립트(tools/setup/get-hiyori.ps1)가 받아 둔 models-cache
    const outside = path.resolve(paths.baseDir(), '..', '자료', '모델', 'hiyori_ko', 'hiyori_pro', 'runtime');
    const cached = path.resolve(paths.baseDir(), 'models-cache', 'hiyori_ko', 'hiyori_pro', 'runtime');
    return fs.existsSync(outside) || !fs.existsSync(cached) ? outside : cached;
  }

  const dirOf = (kind, id) => path.join(partsDir, kind, id);
  const appearanceFile = (id) => path.join(dirOf(imp.DIR_APPEARANCE, id), 'appearance.json');
  const motionFile = (id) => path.join(dirOf(imp.DIR_MOTION, id), 'motionset.json');
  const exprFile = (id) => path.join(dirOf(imp.DIR_EXPRESSION, id), 'expressions.json');

  function readJsonSafe(f) { try { return imp.readJson(f); } catch { return null; } }

  // 표정 묶음: 사용자가 고른 것(parts.json expressions) → 움직임 묶음과 같은 id → 외형과 같은 id
  function expressionsChoice() {
    const id = readConfig().expressions;
    return typeof id === 'string' && id && fs.existsSync(exprFile(id)) ? id : '';
  }
  function resolveExpressions(appId, motionId) {
    for (const id of [expressionsChoice(), motionId, appId]) {
      if (!id) continue;
      const d = readJsonSafe(exprFile(id));
      if (d) return { id, data: d };
    }
    return { id: null, data: null };
  }

  function listDir(kind) {
    try { return fs.readdirSync(path.join(partsDir, kind), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  }

  // 파일 존재까지 확인하는 외형 검증
  function validateAppearance(id) {
    const man = readJsonSafe(appearanceFile(id));
    if (!man) return { ok: false, errors: ['appearance.json 없음 또는 손상'], man: null };
    const errors = M.validateAppearanceManifest(man);
    const dir = dirOf(imp.DIR_APPEARANCE, id);
    const need = [man.model3, man.files && man.files.moc3 && man.files.moc3.path, ...((man.files && man.files.textures) || [])].filter(Boolean);
    for (const p of need) if (M.isSafeRelPath(p) && !fs.existsSync(path.join(dir, p))) errors.push(`파일 없음: ${p}`);
    if (!errors.length) {
      try {
        const fd = fs.openSync(path.join(dir, man.files.moc3.path), 'r');
        const b = Buffer.alloc(8);
        fs.readSync(fd, b, 0, 8, 0);
        fs.closeSync(fd);
        const h = M.checkMocHeader(b);
        if (!h.ok) errors.push(h.error);
      } catch (err) { errors.push(`moc3 읽기 실패: ${err.message}`); }
    }
    return { ok: errors.length === 0, errors, man };
  }

  function validateMotion(id) {
    const ms = readJsonSafe(motionFile(id));
    if (!ms) return { ok: false, errors: ['motionset.json 없음 또는 손상'], ms: null };
    const errors = M.validateMotionSet(ms);
    const dir = dirOf(imp.DIR_MOTION, id);
    const missing = [];
    for (const m of ms.motions) if (m.file && !fs.existsSync(path.join(dir, m.file))) missing.push(m.id);
    // 모션 파일 일부가 없으면 그 모션만 끈다(경고)
    return { ok: errors.length === 0, errors, missing, ms };
  }

  function curvesOf(id, ms) {
    const out = {};
    const dir = dirOf(imp.DIR_MOTION, id);
    for (const m of (ms && ms.motions) || []) {
      if (!m.file) continue;
      const j = readJsonSafe(path.join(dir, m.file));
      if (j) out[m.id] = M.motionCurveTargets(j);
    }
    return out;
  }

  function check(appearanceId, motionId) {
    const a = validateAppearance(appearanceId);
    if (!a.ok) return { level: 'invalid', appearance: appearanceId, errors: a.errors };
    const mv = motionId ? validateMotion(motionId) : null;
    const ex = resolveExpressions(appearanceId, motionId).data;
    const res = M.checkCompatibility(a.man, mv && mv.ms, mv && mv.ms ? curvesOf(motionId, mv.ms) : {}, ex);
    if (mv && !mv.ok) res.warnings.unshift(...mv.errors);
    if (mv && mv.missing && mv.missing.length) res.warnings.push(`모션 파일 없음: ${mv.missing.join(', ')}`);
    return { ...res, appearance: appearanceId, motionSet: motionId || null };
  }

  // ───── 첫 실행 자동 등록 ─────
  async function ensureDefaults() {
    const a = validateAppearance(DEFAULT_APPEARANCE);
    // Core 없이 등록된 외형(측정값 없음)은 Core를 찾을 수 있으면 다시 잰다
    let needApp = !a.ok;
    if (!needApp && a.man && !a.man.measured && await loadCore(paths.vendorDir())) needApp = true;
    const needMotion = !fs.existsSync(motionFile(DEFAULT_MOTIONSET)) || (validateMotion(DEFAULT_MOTIONSET).missing || []).length > 0;
    const needExpr = !fs.existsSync(exprFile(DEFAULT_MOTIONSET));
    if (!needApp && !needMotion && !needExpr) return;
    const src = sourceDir();
    if (!fs.existsSync(src)) {
      console.warn('[parts] 기본 모델 원본 폴더가 없어 자동 등록을 건너뜀:', src);
      return;
    }
    try {
      if (needApp) {
        await imp.importAppearance({ srcDir: src, id: DEFAULT_APPEARANCE, name: '모모세 히요리 (PRO)', partsDir, vendorDir: paths.vendorDir(),
          license: { type: 'live2d-free-material', url: 'https://www.live2d.com/ko/download/sample-data/', note: 'Live2D 무상 제공 소재 이용 허락 계약 대상' } });
      }
      if (needMotion) imp.importMotionSet({ srcDir: src, id: DEFAULT_MOTIONSET, appearanceId: DEFAULT_APPEARANCE, partsDir });
      if (needExpr) imp.importExpressions({ id: DEFAULT_MOTIONSET, partsDir, srcDir: src });
      console.log('[parts] 기본 외형·움직임 등록 완료');
    } catch (err) {
      console.error('[parts] 자동 등록 실패', err);
      bus.emitEvent('app.error', { area: 'parts', message: `기본 외형 등록 실패: ${err.message}` });
    }
  }

  // ───── 렌더러로 보낼 정보 ─────
  function loadInfo() {
    const appId = settings.get('parts.appearance');
    const motionId = settings.get('parts.motionSet');
    const a = appId ? validateAppearance(appId) : { ok: false, errors: ['외형이 선택되지 않음'] };
    if (!a.ok) return { appearance: null, reason: a.errors.join(', ') };
    const dir = dirOf(imp.DIR_APPEARANCE, appId);
    let motionSet = null, expressions = null;
    const mv = motionId ? validateMotion(motionId) : null;
    if (mv && mv.ok) {
      const mdir = dirOf(imp.DIR_MOTION, motionId);
      const missing = new Set(mv.missing || []);
      motionSet = { id: motionId, dir: mdir, manifest: { ...mv.ms, motions: mv.ms.motions.filter((m) => !missing.has(m.id)) } };
    }
    const ex = resolveExpressions(appId, motionId);
    expressions = ex.data;
    lastCheck = check(appId, mv && mv.ok ? motionId : null);
    // 개별 동작·표정 배정을 덮어 합친다(배정한 태그는 묶음의 모션 대신 개별 모션)
    const ov = currentOverrides();
    const mo = SG.mergeMotionOverrides(motionSet, ov, singles, a.man);
    const eo = SG.mergeExpressionOverrides(expressions, ov, singles);
    const userOverrides = { motions: mo.applied, skipped: mo.skipped, expressions: eo.applied };
    return {
      appearance: { id: appId, dir, baseUrl: pathToFileURL(dir + path.sep).href, manifest: a.man },
      motionSet: mo.motionSet, expressions: eo.expressions, expressionsId: ex.id, compat: lastCheck, userOverrides,
      overridesKey: JSON.stringify([mo.applied, eo.applied, singles.list().map((x) => [x.id, x.importedAt])]),
    };
  }

  function emitLoad() { bus.emitEvent('parts.load', loadInfo()); }

  // ───── rpc ─────
  ipc.handle('parts.list', () => {
    const appearances = listDir(imp.DIR_APPEARANCE).map((id) => {
      const v = validateAppearance(id);
      const t = v.man && v.man.files && v.man.files.textures && v.man.files.textures[0];
      return { id, name: v.man ? v.man.name : id, ok: v.ok, errors: v.errors, capabilities: v.man ? v.man.capabilities : [],
        dir: dirOf(imp.DIR_APPEARANCE, id), texture: t ? path.join(dirOf(imp.DIR_APPEARANCE, id), t) : null };
    });
    const motionSets = listDir(imp.DIR_MOTION).filter((id) => id !== SG.DIR_SINGLE).map((id) => {
      const v = validateMotion(id);
      return { id, name: v.ms ? v.ms.name : id, ok: v.ok, errors: v.errors, motions: v.ms ? v.ms.motions.length : 0, targetAppearance: v.ms ? v.ms.targetAppearance : [] };
    });
    const expressions = listDir(imp.DIR_EXPRESSION).map((id) => {
      const d = readJsonSafe(exprFile(id));
      return { id, names: d ? d.expressions.map((e) => e.name) : [] };
    });
    return { appearances, motionSets, expressions, selected: currentSelection(), sourceDir: sourceDir(), combos: combos.list() };
  });

  ipc.handle('parts.import', async (args) => {
    const kind = args.kind || 'appearance';
    const src = args.srcDir || sourceDir();
    try {
      if (kind === 'appearance') {
        const man = await imp.importAppearance({ srcDir: src, id: args.id, name: args.name, partsDir, vendorDir: paths.vendorDir() });
        return { ok: true, id: man.id, check: check(man.id, settings.get('parts.motionSet')) };
      }
      if (kind === 'motionSet') {
        const ms = imp.importMotionSet({ srcDir: src, id: args.id || 'imported_motion', appearanceId: args.appearanceId, partsDir, withOurs: args.withOurs !== false });
        imp.importExpressions({ id: ms.id, partsDir, srcDir: src });
        return { ok: true, id: ms.id, check: check(settings.get('parts.appearance'), ms.id) };
      }
      if (kind === 'expressions') {
        const d = imp.importExpressions({ id: args.id || 'imported_expr', partsDir, srcDir: src });
        return { ok: true, id: d.id };
      }
      return { ok: false, message: `알 수 없는 종류: ${kind}` };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  });

  ipc.handle('parts.select', (args) => {
    if (args.appearance !== undefined) {
      if (args.appearance && !validateAppearance(args.appearance).ok) return { ok: false, message: '사용할 수 없는 외형입니다' };
      settings.set('parts.appearance', args.appearance || '');
    }
    if (args.motionSet !== undefined) settings.set('parts.motionSet', args.motionSet || '');
    if (args.expressions !== undefined) {
      const r = selectExpressions(args.expressions);
      if (!r.ok) return r;
      if (r.changed && isReady) emitLoad();
    }
    return { ok: true, check: check(settings.get('parts.appearance'), settings.get('parts.motionSet')) };
  });

  function currentSelection() {
    return { appearance: settings.get('parts.appearance'), motionSet: settings.get('parts.motionSet'), expressions: expressionsChoice() };
  }

  // 표정 묶음 선택(''이면 자동: 움직임 묶음 → 외형 순). settings 키가 아니므로 부른 쪽이 다시 알린다.
  function selectExpressions(id) {
    const v = id || '';
    if (v && !fs.existsSync(exprFile(v))) return { ok: false, message: '없는 표정 묶음입니다' };
    if ((readConfig().expressions || '') === v) return { ok: true, changed: false };
    writeConfig({ expressions: v || undefined });
    return { ok: true, changed: true };
  }

  // ───── 개별 동작·표정(카테고리 2 "각 동작 독립 등록·교체") ─────
  const singles = SG.createSingleStore({ partsDir });
  function currentOverrides() { return SG.sanitizeOverrides(readConfig().overrides); }
  function setOverrides(o) {
    const clean = SG.sanitizeOverrides(o);
    const empty = !Object.keys(clean.tags).length && !Object.keys(clean.expressions).length;
    writeConfig({ overrides: empty ? undefined : clean });
    if (isReady) emitLoad();
  }
  function selectedAppearanceMan() {
    const id = settings.get('parts.appearance');
    const v = id ? validateAppearance(id) : null;
    return v && v.ok ? v.man : null;
  }
  function singleList() {
    const man = selectedAppearanceMan();
    const ov = currentOverrides();
    return {
      items: singles.list().map((x) => ({ ...x, compat: SG.compatOf(x, man) })),
      overrides: ov, knownTags: SG.KNOWN_TAGS, proceduralTags: SG.PROCEDURAL_TAGS, expressionNames: SG.EXPRESSION_NAMES,
    };
  }
  // 배정: {tag, id|null} 또는 {expression, id|null}. 호환 안 되는 것은 거절, 절차적 자세는 완전 호환만.
  function singleAssign(args = {}) {
    const ov = currentOverrides();
    const isExpr = args.expression != null;
    const key = String(isExpr ? args.expression : args.tag || '').trim();
    if (!key) return { ok: false, message: '태그나 표정 이름이 필요해요' };
    const bucket = isExpr ? ov.expressions : ov.tags;
    if (!args.id) { delete bucket[key]; setOverrides(ov); return { ok: true, removed: true }; }
    const item = singles.get(String(args.id));
    if (!item) return { ok: false, message: '그런 개별 항목이 없어요' };
    if (item.kind !== (isExpr ? 'expression' : 'motion')) return { ok: false, message: isExpr ? '표정 파일(.exp3.json)만 표정에 배정할 수 있어요' : '동작 파일(.motion3.json)만 동작에 배정할 수 있어요' };
    const c = SG.compatOf(item, selectedAppearanceMan());
    if (c.level === 'incompatible') return { ok: false, message: `지금 외형과 맞지 않아요(${c.reason})`, compat: c };
    if (!isExpr && SG.PROCEDURAL_TAGS.includes(key) && c.level !== 'full') return { ok: false, message: '걷기·앉기·기대기 같은 기본 자세는 완전 호환 모션만 바꿀 수 있어요', compat: c };
    bucket[key] = item.id;
    setOverrides(ov);
    return { ok: true, compat: c };
  }
  ipc.handle('parts.singleList', () => singleList());
  ipc.handle('parts.singleImport', (args = {}) => {
    const r = singles.importFile({ srcFile: String(args.srcFile || ''), id: args.id, name: args.name, tags: args.tags, exprName: args.exprName });
    if (!r.ok) return r;
    r.compat = SG.compatOf(r.item, selectedAppearanceMan());
    // 바로 배정(선택): 태그 첫 번째 또는 표정 이름
    if (args.assign) {
      const a = r.item.kind === 'motion' ? singleAssign({ tag: r.item.tags[0], id: r.id }) : singleAssign({ expression: r.item.exprName, id: r.id });
      r.assigned = a.ok;
      if (!a.ok) r.assignMessage = a.message;
    } else if (r.replaced && isReady) emitLoad(); // 교체한 파일을 쓰는 중이면 다시 불러온다
    return r;
  });
  ipc.handle('parts.singleAssign', (args) => singleAssign(args));
  ipc.handle('parts.singleRemove', (args = {}) => {
    const id = String(args.id || '');
    const r = singles.remove(id);
    if (!r.ok) return r;
    const ov = currentOverrides();
    for (const b of [ov.tags, ov.expressions]) for (const [k, v] of Object.entries(b)) if (v === id) delete b[k];
    setOverrides(ov);
    return r;
  });
  // 미리보기용: 파일 경로(parts 폴더 안)와 표정이면 변환한 항목
  ipc.handle('parts.singleFile', (args = {}) => {
    const item = singles.get(String(args.id || ''));
    if (!item) return { ok: false, message: '그런 개별 항목이 없어요' };
    return { ok: true, item, path: singles.fileOf(item), expression: item.kind === 'expression' ? singles.readExpression(item) : null };
  });

  // ───── 조합 저장(외형·움직임·표정 + 선택: 음성 엔진·목소리) ─────
  // 페르소나·기억은 조합에 넣지도, 조합을 적용할 때 바꾸지도 않는다(지시서 카테고리 12).
  const combos = createComboStore({ partsDir });

  function saveCombo(args = {}) {
    const sel = currentSelection();
    const data = { appearance: sel.appearance, motionSet: sel.motionSet, expressions: sel.expressions, overrides: currentOverrides() };
    if (args.includeVoice) data.voice = { engine: settings.get('voice.engine') || '', voiceId: settings.get('voice.voiceId') || '' };
    try { return combos.save(args.name, data); } catch (err) { return { ok: false, message: `저장 실패: ${err.message}` }; }
  }

  // 적용: 없는 파츠가 하나라도 있으면 아무것도 바꾸지 않는다
  function applyCombo(args = {}) {
    const c = combos.read(String(args.id || ''));
    if (!c) return { ok: false, message: '그런 조합이 없어요' };
    const missing = [];
    if (c.appearance && !validateAppearance(c.appearance).ok) missing.push(`외형 ${c.appearance}`);
    if (c.motionSet && !validateMotion(c.motionSet).ok) missing.push(`움직임 ${c.motionSet}`);
    if (c.expressions && !fs.existsSync(exprFile(c.expressions))) missing.push(`표정 ${c.expressions}`);
    const ovc = SG.sanitizeOverrides(c.overrides);
    for (const id of new Set([...Object.values(ovc.tags), ...Object.values(ovc.expressions)])) if (!singles.get(id)) missing.push(`개별 ${id}`);
    if (missing.length) return { ok: false, message: `이 조합의 파츠가 없어요: ${missing.join(', ')}` };
    const voiceApplied = !!(c.voice && args.withVoice !== false);
    // 표정을 먼저 바꿔 두면 이어지는 설정 변경 알림의 parts.load에 새 표정이 담긴다
    const ex = selectExpressions(c.expressions);
    const ovBefore = JSON.stringify(currentOverrides());
    const ovEmpty = !Object.keys(ovc.tags).length && !Object.keys(ovc.expressions).length;
    writeConfig({ overrides: ovEmpty ? undefined : ovc });
    const ovChanged = ovBefore !== JSON.stringify(currentOverrides());
    const changedA = settings.set('parts.appearance', c.appearance || '');
    const changedM = settings.set('parts.motionSet', c.motionSet || '');
    if ((ex.changed || ovChanged) && !changedA && !changedM && isReady) emitLoad(); // 표정·개별 배정만 바뀐 경우
    if (voiceApplied) {
      if (c.voice.engine) settings.set('voice.engine', c.voice.engine);
      settings.set('voice.voiceId', c.voice.voiceId || '');
    }
    return { ok: true, id: c.id, voiceApplied, check: check(settings.get('parts.appearance'), settings.get('parts.motionSet')) };
  }

  ipc.handle('parts.comboList', () => combos.list());
  ipc.handle('parts.comboSave', (args) => saveCombo(args));
  ipc.handle('parts.comboApply', (args) => applyCombo(args));
  ipc.handle('parts.comboDelete', (args) => combos.remove(String(args.id || '')));

  ipc.handle('parts.check', (args) => check(args.appearance || settings.get('parts.appearance'), args.motionSet || settings.get('parts.motionSet')));
  // 첫 실행 자동 등록이 끝나기 전에 읽으면 움직임 묶음이 빠진 정보가 나가므로 기다린다
  ipc.handle('parts.loadInfo', async () => { await ready; return loadInfo(); });

  // 렌더러가 parts 폴더 안 파일만 읽게 한다(file:// fetch가 막혀 있어 IPC로 전달)
  ipc.handle('parts.readFile', (args) => {
    const p = path.resolve(String(args.path || ''));
    const rel = path.relative(partsDir, p);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('parts 폴더 밖 파일은 읽을 수 없습니다');
    return new Uint8Array(fs.readFileSync(p));
  });

  // 도구에서 조정값 저장(appearance.json의 tuning)
  ipc.handle('parts.saveTuning', (args) => {
    const id = args.appearance || settings.get('parts.appearance');
    const f = appearanceFile(id);
    const man = readJsonSafe(f);
    if (!man || !args.tuning || typeof args.tuning !== 'object') return { ok: false };
    man.tuning = { ...man.tuning, ...args.tuning };
    imp.writeJson(f, man);
    return { ok: true };
  });

  // 시선용 커서 위치(DIP). 캐릭터 창 기준 좌표도 함께
  ipc.handle('cursor.pos', () => {
    if (!electron) return null;
    const p = electron.screen.getCursorScreenPoint();
    const w = electron.BrowserWindow.getAllWindows().find((x) => x.__role === 'character' && !x.isDestroyed());
    const b = w ? w.getBounds() : null;
    return { x: p.x, y: p.y, win: b, rel: b ? { x: p.x - b.x, y: p.y - b.y } : null };
  });

  ipc.handle('parts.openSettings', () => {
    if (!electron) return { ok: false };
    if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.focus(); return { ok: true }; }
    settingsWin = new electron.BrowserWindow({
      width: 760, height: 640, title: '외형·움직임', autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, '..', '..', 'preload.js'), contextIsolation: true, nodeIntegration: false },
    });
    settingsWin.__role = 'settings';
    settingsWin.loadFile(path.join(__dirname, '..', '..', 'renderer', 'settings', 'parts.html'));
    settingsWin.on('closed', () => { settingsWin = null; });
    return { ok: true };
  });

  ensureRendererBuilt(path.resolve(__dirname, '..', '..', '..')); // 코드 위치 기준(LIVE2D_AI_BASE와 무관)

  // Cubism SDK(Core)·렌더러 묶음이 없으면 캐릭터는 못 그린다. 채팅·음성은 그대로 두고 한 번만 알린다.
  // (렌더러 준비 전에 알리면 화면에 안 나오므로 첫 renderer.ready 때 보낸다 — PM-B B-08·B-09)
  const cubismStatus = () => checkCubism(process.env.L2D_CHARACTER_DIST || path.join(__dirname, '..', '..', 'renderer', 'character', 'dist'));
  let cubismNoticed = false;
  bus.on('renderer.ready', () => {
    if (cubismNoticed) return;
    const cs = cubismStatus();
    if (cs.ok) return;
    cubismNoticed = true;
    console.warn('[parts] Cubism 표시 파일 없음:', cs.missing.join(', '));
    bus.emitEvent('app.notice', { level: 'warn', area: 'parts', code: 'cubism-missing', message: CUBISM_MISSING_MESSAGE });
  });

  let isReady = false;
  const ready = ensureDefaults().catch((err) => console.error('[parts] 준비 실패', err)).then(() => { isReady = true; emitLoad(); });

  // 렌더러 준비 알림이 자동 등록보다 먼저 오면, 등록이 끝난 뒤 위 emitLoad 한 번으로 충분
  bus.on('renderer.ready', (ev) => { if ((!ev.windowRole || ev.windowRole === 'character') && isReady) emitLoad(); });
  bus.on('settings.changed', ({ key }) => { if ((key === 'parts.appearance' || key === 'parts.motionSet') && isReady) emitLoad(); });
  bus.on('parts.capabilities', (ev) => { if (ev.windowRole === 'character') lastCheck = { ...(lastCheck || {}), renderer: ev }; });

  return { ready, list: () => listDir(imp.DIR_APPEARANCE), check, loadInfo, sourceDir, emitLoad,
    combos: { list: combos.list, save: saveCombo, apply: applyCombo, remove: combos.remove }, cubism: cubismStatus,
    singles: { list: singleList, assign: singleAssign, store: singles } };
}

const CUBISM_MISSING_MESSAGE = '캐릭터 표시 파일(Cubism SDK)이 없어요. setup.ps1을 실행해 주세요. 그동안 채팅과 음성은 그대로 쓸 수 있어요.';

// 캐릭터 창이 쓰는 두 파일: Core(라이선스 동의 후 vendor/cubism에서 복사)와 렌더러 묶음
function checkCubism(distDir) {
  const missing = ['live2dcubismcore.min.js', 'character.js'].filter((f) => !fs.existsSync(path.join(distDir, f)));
  return { ok: missing.length === 0, missing };
}

// 개발 중: 렌더러 묶음(dist)이 없거나 원본보다 오래됐으면 esbuild로 다시 묶는다(배포본은 미리 빌드)
function ensureRendererBuilt(base) {
  const charDir = path.join(__dirname, '..', '..', 'renderer', 'character');
  const out = path.join(charDir, 'dist', 'character.js');
  const script = path.join(base, 'tools', 'build-renderer.mjs');
  if (!fs.existsSync(script) || process.env.L2D_NO_AUTOBUILD) return;
  const srcDirs = [path.join(charDir, 'src'), __dirname];
  let newest = 0;
  for (const d of srcDirs) {
    for (const f of fs.readdirSync(d)) if (f.endsWith('.js')) newest = Math.max(newest, fs.statSync(path.join(d, f)).mtimeMs);
  }
  let built = 0;
  try { built = fs.statSync(out).mtimeMs; } catch { /* 없음 */ }
  if (built && built >= newest) return;
  try {
    require('child_process').execFileSync(process.execPath, [script], {
      cwd: base, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'pipe', timeout: 60000,
    });
    console.log('[parts] 렌더러 다시 묶음');
    // 창이 먼저 떠서 옛 묶음을 읽었을 수 있으므로 다시 불러온다
    try {
      const { BrowserWindow } = require('electron');
      for (const w of BrowserWindow.getAllWindows()) if (w.__role === 'character' && !w.isDestroyed()) w.webContents.reload();
    } catch { /* 테스트 환경 */ }
  } catch (err) {
    console.error('[parts] 렌더러 빌드 실패', String(err.stderr || err.message).slice(0, 500));
  }
}

module.exports = { init, checkCubism, CUBISM_MISSING_MESSAGE };
