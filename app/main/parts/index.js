'use strict';
// 파츠(외형·움직임·표정) 등록·검증·선택. 렌더러에 parts.load로 알린다.
// rpc: parts.list / parts.import / parts.select / parts.check / parts.readFile / parts.loadInfo / parts.saveTuning / parts.openSettings / cursor.pos
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const M = require('./manifest');
const imp = require('./importer');
const { loadCore } = require('./core-node');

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

  // 원본 위치 설정(설정 키가 core에 없으므로 별도 파일). 환경변수가 먼저.
  function sourceDir() {
    if (process.env.LIVE2D_AI_MODEL_SRC) return process.env.LIVE2D_AI_MODEL_SRC;
    try {
      const c = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (c.sourceDir) return c.sourceDir;
    } catch { /* 기본값 */ }
    return path.resolve(paths.baseDir(), '..', '자료', '모델', 'hiyori_ko', 'hiyori_pro', 'runtime');
  }

  const dirOf = (kind, id) => path.join(partsDir, kind, id);
  const appearanceFile = (id) => path.join(dirOf(imp.DIR_APPEARANCE, id), 'appearance.json');
  const motionFile = (id) => path.join(dirOf(imp.DIR_MOTION, id), 'motionset.json');
  const exprFile = (id) => path.join(dirOf(imp.DIR_EXPRESSION, id), 'expressions.json');

  function readJsonSafe(f) { try { return imp.readJson(f); } catch { return null; } }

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
    const ex = readJsonSafe(exprFile(motionId || '')) || readJsonSafe(exprFile(appearanceId));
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
    expressions = readJsonSafe(exprFile(motionId || '')) || readJsonSafe(exprFile(appId));
    lastCheck = check(appId, mv && mv.ok ? motionId : null);
    return {
      appearance: { id: appId, dir, baseUrl: pathToFileURL(dir + path.sep).href, manifest: a.man },
      motionSet, expressions, compat: lastCheck,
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
    const motionSets = listDir(imp.DIR_MOTION).map((id) => {
      const v = validateMotion(id);
      return { id, name: v.ms ? v.ms.name : id, ok: v.ok, errors: v.errors, motions: v.ms ? v.ms.motions.length : 0, targetAppearance: v.ms ? v.ms.targetAppearance : [] };
    });
    const expressions = listDir(imp.DIR_EXPRESSION).map((id) => {
      const d = readJsonSafe(exprFile(id));
      return { id, names: d ? d.expressions.map((e) => e.name) : [] };
    });
    return { appearances, motionSets, expressions, selected: { appearance: settings.get('parts.appearance'), motionSet: settings.get('parts.motionSet') }, sourceDir: sourceDir() };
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
    return { ok: true, check: check(settings.get('parts.appearance'), settings.get('parts.motionSet')) };
  });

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
  let isReady = false;
  const ready = ensureDefaults().catch((err) => console.error('[parts] 준비 실패', err)).then(() => { isReady = true; emitLoad(); });

  // 렌더러 준비 알림이 자동 등록보다 먼저 오면, 등록이 끝난 뒤 위 emitLoad 한 번으로 충분
  bus.on('renderer.ready', (ev) => { if ((!ev.windowRole || ev.windowRole === 'character') && isReady) emitLoad(); });
  bus.on('settings.changed', ({ key }) => { if ((key === 'parts.appearance' || key === 'parts.motionSet') && isReady) emitLoad(); });
  bus.on('parts.capabilities', (ev) => { if (ev.windowRole === 'character') lastCheck = { ...(lastCheck || {}), renderer: ev }; });

  return { ready, list: () => listDir(imp.DIR_APPEARANCE), check, loadInfo, sourceDir, emitLoad };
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

module.exports = { init };
