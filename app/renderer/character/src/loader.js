// parts.load 정보로 모델 파일을 읽는다. file:// 에서는 fetch가 막혀 있어 메인 rpc(parts.readFile)로 받는다.
import { bitmapFromBytes } from './live2d.js';

const join = (dir, rel) => `${dir.replace(/[\\/]+$/, '')}/${rel}`;

export async function readBytes(abs) {
  const u8 = await window.live2dai.rpc('parts.readFile', { path: abs });
  // IPC가 Uint8Array로 돌려준다. 프레임워크는 ArrayBuffer를 원함
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

export async function loadModelFiles(info, { withMotions = true } = {}) {
  const a = info.appearance;
  const man = a.manifest;
  const moc = await readBytes(join(a.dir, man.files.moc3.path));
  const textures = await Promise.all(man.files.textures.map(async (t) => bitmapFromBytes(await readBytes(join(a.dir, t)))));
  const out = { moc, textures, physics: null, pose: null, motions: [] };
  const ms = info.motionSet;
  if (ms && ms.manifest) {
    const mm = ms.manifest;
    const disabled = new Set(((info.compat && info.compat.disabled) || []).map((d) => d.id));
    if (mm.physics) out.physics = await readBytes(join(ms.dir, mm.physics)).catch(() => null);
    if (mm.pose && !disabled.has('pose')) out.pose = await readBytes(join(ms.dir, mm.pose)).catch(() => null);
    if (withMotions) {
      for (const def of mm.motions) {
        if (!def.file || disabled.has(def.id)) continue;
        // 개별 등록 모션(origin:'user')은 absFile(parts/움직임/_개별/ 안)을 쓴다
        try { out.motions.push({ def, buffer: await readBytes(def.absFile || join(ms.dir, def.file)) }); } catch (err) { console.warn('[loader] 모션 읽기 실패', def.id, err.message); }
      }
    }
  }
  return out;
}
