'use strict';
/* Draws the app icons (a ticket on a teal square) as PNG files. Run: node scripts/make-icons.cjs */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'public');
const BG = [11, 110, 105];
const FG = [255, 255, 255];

const crcTable = (() => {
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
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]);
}

/* Is the point (u, v), in 0..1 icon space, inside the ticket? */
function inTicket(u, v) {
  const w = 0.56, h = 0.36, r = 0.05;
  const cx = 0.5, cy = 0.5;
  const dx = Math.abs(u - cx) - (w / 2 - r);
  const dy = Math.abs(v - cy) - (h / 2 - r);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
  if (outside > 0) return false;
  const nr = 0.055;
  if (Math.hypot(u - (cx - w / 2), v - cy) < nr) return false;
  if (Math.hypot(u - (cx + w / 2), v - cy) < nr) return false;
  const px = cx + 0.1;
  if (Math.abs(u - px) < 0.008 && Math.floor((v - (cy - h / 2)) / 0.035) % 2 === 0 && v > cy - h / 2 + 0.03 && v < cy + h / 2 - 0.03) return false;
  return true;
}

function draw(size) {
  const buf = Buffer.alloc(size * size * 4);
  const SS = 3;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hit = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        if (inTicket((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size)) hit++;
      }
      const a = hit / (SS * SS);
      const i = (y * size + x) * 4;
      buf[i] = Math.round(BG[0] * (1 - a) + FG[0] * a);
      buf[i + 1] = Math.round(BG[1] * (1 - a) + FG[1] * a);
      buf[i + 2] = Math.round(BG[2] * (1 - a) + FG[2] * a);
      buf[i + 3] = 255;
    }
  }
  return buf;
}

[['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]].forEach(([name, size]) => {
  fs.writeFileSync(path.join(OUT, name), png(size, draw(size)));
  console.log('wrote', name);
});
