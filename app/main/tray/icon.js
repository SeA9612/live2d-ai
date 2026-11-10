'use strict';
// 트레이 아이콘을 실행 중에 그린다(외부 파일 없이 PNG 생성).
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

// rgba: Buffer(size*size*4)
function encodePng(size, rgba) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 분홍 동그라미 얼굴(눈 두 개). 가장자리는 부드럽게.
function drawFace(size) {
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2, r = size * 0.46;
  const eyes = [[c - size * 0.16, c - size * 0.04], [c + size * 0.16, c - size * 0.04]];
  const er = Math.max(1, size * 0.07);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const a = Math.max(0, Math.min(1, r - d + 0.5));
      if (!a) continue;
      let col = [255, 150, 180];
      if (eyes.some(([ex, ey]) => Math.hypot(x - ex, y - ey) <= er)) col = [70, 40, 60];
      const mouth = Math.abs(Math.hypot(x - c, y - (c + size * 0.02)) - size * 0.2) < size * 0.04 && y > c + size * 0.1;
      if (mouth) col = [190, 60, 90];
      const i = (y * size + x) * 4;
      buf[i] = col[0]; buf[i + 1] = col[1]; buf[i + 2] = col[2]; buf[i + 3] = Math.round(a * 255);
    }
  }
  return buf;
}

function iconPng(size) { return encodePng(size, drawFace(size)); }

// Electron nativeImage(1x·2x 함께)
function createTrayImage(nativeImage) {
  const img = nativeImage.createFromBuffer(iconPng(16), { scaleFactor: 1 });
  img.addRepresentation({ scaleFactor: 2, buffer: iconPng(32) });
  return img;
}

module.exports = { encodePng, iconPng, createTrayImage, crc32 };
