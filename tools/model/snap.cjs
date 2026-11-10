'use strict';
// 자세·표정 확인용 화면 저장 도구. 바탕화면에 창을 띄우지 않고(offscreen) 캐릭터 창을 그려 PNG로 저장한다.
// 실제 마우스·키보드 입력은 쓰지 않는다. 설정은 출력 폴더의 settings/ 를 쓴다(사용자 설정 불변).
// 사용: node_modules\.bin\electron.cmd tools/model/snap.cjs <출력 폴더> [장면,...]
//   장면: stand expr state motion walk sit floor lean drag hit ui (생략 시 전부)
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

const ROOT = path.resolve(__dirname, '..', '..');
const argv = process.argv.slice(process.argv.findIndex((a) => a.endsWith('snap.cjs')) + 1);
const OUT = path.resolve(argv[0] || path.join(require('os').tmpdir(), 'l2d-snap'));
const SCEN = (argv[1] || 'all');
const want = (k) => SCEN === 'all' || SCEN.split(',').includes(k);

const paths = require(path.join(ROOT, 'app/main/core/paths'));
paths.settingsDir = () => path.join(OUT, 'settings');
const bus = require(path.join(ROOT, 'app/main/core/bus'));
const settings = require(path.join(ROOT, 'app/main/core/settings'));
const ipc = require(path.join(ROOT, 'app/main/core/ipc'));
fs.mkdirSync(OUT, { recursive: true });
const logf = path.join(OUT, 'log.txt');
fs.writeFileSync(logf, '');
const log = (...a) => fs.appendFileSync(logf, `${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  settings.load();
  const ctx = { bus, settings, paths, ipc, modules: {} };
  ipc.init(ctx);
  ipc.handle('settings.all', () => settings.all());
  ipc.handle('settings.set', ({ key, value }) => settings.set(key, value));
  bus.on('*', (ev) => { if (['parts.capabilities', 'char.clicked', 'renderer.error', 'ui.command'].includes(ev.type)) log('[bus]', ev.type, ev); });
  ctx.modules.parts = require(path.join(ROOT, 'app/main/parts')).init(ctx);
  await ctx.modules.parts.ready;
  const win = new BrowserWindow({
    width: 400, height: 700, show: false, transparent: true, frame: false, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(ROOT, 'app/preload.js'), contextIsolation: true, offscreen: true, backgroundThrottling: false },
  });
  win.__role = 'character';
  win.webContents.setFrameRate(60);
  win.webContents.on('console-message', (e) => log('[r]', e.message || ''));
  win.loadFile(path.join(ROOT, 'app/renderer/character/index.html'));
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  await sleep(3500);
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const shot = async (name) => { fs.writeFileSync(path.join(OUT, `${name}.png`), (await win.webContents.capturePage()).toPNG()); };
  const pose = (p) => bus.emitEvent('char.pose', p);
  try {
    log('anchors', await js('window.__l2dDebug.anchors()'));
    if (want('stand')) await shot('01-stand');
    if (want('expr')) {
      for (const e of ['joy', 'surprise', 'worry', 'regret', 'shy', 'angry']) {
        bus.emitEvent('char.expression', { name: e, intensity: 1 }); await sleep(900); await shot(`expr-${e}`);
      }
      bus.emitEvent('char.expression', { name: 'neutral', intensity: 1 });
    }
    if (want('state')) {
      for (const s of ['listening', 'thinking', 'speaking', 'working', 'done', 'error', 'idle']) {
        bus.emitEvent('char.state', { state: s }); await sleep(1300); await shot(`state-${s}`);
      }
    }
    if (want('motion')) {
      for (const m of ['wave', 'think', 'point', 'nod']) {
        bus.emitEvent('char.motion', { tag: m }); await sleep(1100); await shot(`motion-${m}`); await sleep(2800);
      }
    }
    if (want('walk')) {
      pose({ pose: 'walk', direction: 'right', speed: 120 });
      for (let i = 0; i < 8; i++) { await sleep(90); await shot(`walk-r-${i}`); }
      pose({ pose: 'walk', direction: 'left', speed: 120 });
      await sleep(600); await shot('walk-l');
      pose({ pose: 'stand' }); await sleep(900); await shot('walk-stop');
    }
    if (want('sit')) {
      pose({ pose: 'transition', from: 'stand', to: 'sit', durationMs: 450 }); await sleep(250); await shot('sit-transition');
      pose({ pose: 'sit' }); await sleep(1200); await shot('sit');
      log('anchors sit', await js('window.__l2dDebug.anchors()'));
      pose({ pose: 'stand' }); await sleep(800);
    }
    if (want('floor')) {
      // 바닥 앉기: 렌더러가 알린 floorFeet까지 창을 내린 것처럼 보이게 아래쪽을 비워 찍는다(창 이동은 메인 몫)
      pose({ pose: 'transition', from: 'stand', to: 'sitFloor', durationMs: 420 }); await sleep(220); await shot('floor-transition');
      pose({ pose: 'sitFloor', surface: 'floor' }); await sleep(1400); await shot('floor');
      log('anchors floor', await js('window.__l2dDebug.anchors()'));
      pose({ pose: 'transition', from: 'sitFloor', to: 'stand', durationMs: 420 }); await sleep(220); await shot('floor-standup');
      pose({ pose: 'walk', direction: 'right', speed: 120 }); await sleep(500); await shot('floor-walk');
      pose({ pose: 'stand' }); await sleep(900);
    }
    if (want('lean')) {
      pose({ pose: 'lean', side: 'left', flip: false }); await sleep(1200); await shot('lean');
      pose({ pose: 'lean', side: 'right', flip: true }); await sleep(1200); await shot('lean-flip');
      pose({ pose: 'stand' }); await sleep(800);
    }
    if (want('drag')) {
      await js("window.__l2dDebug.drag('start')"); await sleep(700); await shot('drag');
      await js("window.__l2dDebug.drag('end')"); await sleep(500); await shot('drag-release');
    }
    if (want('hit')) {
      const a = await js('window.__l2dDebug.anchors()');
      const pts = { head: [a.headTop.x, a.headTop.y + 40], body: [a.feet.x, a.feet.y - 300], legs: [a.feet.x - 10, a.feet.y - 80], empty: [20, 20] };
      for (const [k, p] of Object.entries(pts)) {
        log('hit', k, p, await js(`window.__l2dDebug.regionAt(${p[0]},${p[1]})`), await js(`window.__l2dDebug.alphaAt(${p[0]},${p[1]})`));
      }
      for (const r of ['head', 'body', 'legs']) { await js(`window.__l2dDebug.react('${r}')`); await sleep(900); await shot(`react-${r}`); await sleep(2600); }
    }
    if (want('ui')) {
      bus.emitEvent('reply.text', { turnId: 1, text: '안녕하세요! 오늘은 무엇을 도와드릴까요? 화면을 같이 보면서 이야기해도 좋아요.' });
      bus.emitEvent('char.state', { state: 'thinking' }); await sleep(500); await shot('ui-bubble');
      bus.emitEvent('char.state', { state: 'idle' });
    }
    await sleep(2500);
    log('fps', await js('window.__l2dDebug.fps()'));
    if (want('none')) {
      // 외형 없음 모드: 작은 표시만, 대화·음성은 그대로
      settings.set('parts.appearance', '');
      await sleep(1500); await shot('none');
      settings.set('parts.appearance', 'hiyori_pro');
      await sleep(1500);
    }
  } catch (err) { log('ERR', err.stack || String(err)); }
  app.exit(0);
});
