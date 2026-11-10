// 캐릭터 렌더러 빌드: 공식 CubismWebFramework(TypeScript 원본) + 우리 렌더러 코드를 esbuild로 묶는다.
// 결과: app/renderer/character/dist/ (git 제외). Core·셰이더도 함께 복사한다.
// 사용: node tools/build-renderer.mjs [--watch]
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fw = path.join(root, 'vendor', 'cubism', 'Framework');
const coreFile = path.join(root, 'vendor', 'cubism', 'Core', 'live2dcubismcore.min.js');
const outDir = path.join(root, 'app', 'renderer', 'character', 'dist');

if (!fs.existsSync(path.join(fw, 'src')) || !fs.existsSync(coreFile)) {
  console.error('Cubism SDK for Web(5-r.5)가 vendor/cubism/ 에 없습니다. 공식 사이트에서 받아 풀어 주세요.');
  process.exit(1);
}

// 셰이더 파일을 번들 안에 문자열로 넣는다(file:// 에서는 fetch가 안 되므로)
const shaderPlugin = {
  name: 'cubism-shaders',
  setup(build) {
    build.onResolve({ filter: /^virtual:cubism-shaders$/ }, () => ({ path: 'shaders', namespace: 'cubism-shaders' }));
    build.onLoad({ filter: /.*/, namespace: 'cubism-shaders' }, () => {
      const dir = path.join(fw, 'Shaders', 'WebGL');
      const map = {};
      for (const f of fs.readdirSync(dir)) map[f] = fs.readFileSync(path.join(dir, f), 'utf8');
      return { contents: `export default ${JSON.stringify(map)};`, loader: 'js' };
    });
  },
};

const options = {
  entryPoints: {
    character: path.join(root, 'app', 'renderer', 'character', 'src', 'main.js'),
    preview: path.join(root, 'app', 'renderer', 'character', 'src', 'preview.js'),
  },
  outdir: outDir,
  bundle: true,
  format: 'iife',
  target: 'chrome140',
  sourcemap: true,
  minify: false,
  logLevel: 'info',
  alias: { '@framework': path.join(fw, 'src') },
  plugins: [shaderPlugin],
};

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(coreFile, path.join(outDir, 'live2dcubismcore.min.js'));

if (process.argv.includes('--watch')) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('감시 중...');
} else {
  await esbuild.build(options);
}
