// 生成 PWA 图标（零依赖 PNG 编码）：node tools/gen-icons.mjs
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

// 形状：0..1 坐标，返回 0=背景 1=白色锁 2=锁孔
function shape(x, y) {
  const inRoundRect = (x0, y0, x1, y1, r) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  // 锁孔
  if ((x - 0.5) ** 2 + (y - 0.585) ** 2 <= 0.038 ** 2) return 2;
  if (Math.abs(x - 0.5) <= 0.016 && y >= 0.585 && y <= 0.665) return 2;
  // 锁体
  if (inRoundRect(0.30, 0.45, 0.70, 0.74, 0.04)) return 1;
  // 锁梁（上半圆环 + 两条腿）
  const d = Math.hypot(x - 0.5, y - 0.40);
  if (y <= 0.40 && d <= 0.15 && d >= 0.095) return 1;
  if (y > 0.40 && y < 0.46 && ((x >= 0.35 && x <= 0.405) || (x >= 0.595 && x <= 0.65))) return 1;
  return 0;
}

function render(size) {
  const BG = [31, 111, 235], FG = [255, 255, 255];
  const SS = 4;
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let py = 0; py < size; py++) {
    raw[py * (size * 3 + 1)] = 0;
    for (let px = 0; px < size; px++) {
      let fg = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        if (shape((px + (sx + 0.5) / SS) / size, (py + (sy + 0.5) / SS) / size) === 1) fg++;
      }
      const a = fg / (SS * SS);
      const o = py * (size * 3 + 1) + 1 + px * 3;
      for (let c = 0; c < 3; c++) raw[o + c] = Math.round(BG[c] * (1 - a) + FG[c] * a);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8bit RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const s of [192, 512]) {
  fs.writeFileSync(path.join(out, `icon-${s}.png`), render(s));
  console.log('wrote', `icon-${s}.png`);
}
