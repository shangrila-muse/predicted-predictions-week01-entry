// Generates avatar.png from scratch: a still pond at dusk, concentric
// ripples around a pale moon reflection. Pure stdlib PNG encoder (zlib
// deflate + CRC32), no image library. Run: node src/avatar.mjs

import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIZE = 512;
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function blend(a, b, t) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t));
}

function pixel(x, y) {
  const u = x / SIZE;
  const v = y / SIZE;
  // Dusk gradient: deep teal at the top to near-black blue at the base.
  let rgb = blend([16, 58, 74], [6, 18, 34], v);
  // Moon disc, upper right.
  const moonD = Math.hypot(u - 0.68, v - 0.3);
  if (moonD < 0.13) rgb = blend(rgb, [238, 232, 205], 0.95);
  else if (moonD < 0.2) rgb = blend(rgb, [238, 232, 205], (0.2 - moonD) * 2.2);
  // Ripples: rings around a point below the moon, fading with radius.
  const rippleD = Math.hypot((u - 0.5) * 1.0, (v - 0.72) * 2.6);
  const ring = Math.abs(Math.sin(rippleD * 46));
  if (v > 0.48 && ring > 0.93) {
    const fade = Math.max(0, 1 - rippleD * 1.5);
    rgb = blend(rgb, [150, 205, 205], 0.55 * fade);
  }
  // Moonlight column shimmering down the water.
  const column = Math.exp(-((u - 0.68) ** 2) / 0.004);
  if (v > 0.45) rgb = blend(rgb, [220, 214, 180], column * 0.16 * (0.6 + 0.4 * Math.sin(v * 90)));
  // A few stars in the upper sky.
  const star = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  if (v < 0.45 && star - Math.floor(star) > 0.9985) rgb = [240, 244, 230];
  return rgb;
}

export function renderAvatarPng() {
  const raw = Buffer.alloc(SIZE * (1 + SIZE * 3));
  let o = 0;
  for (let y = 0; y < SIZE; y += 1) {
    raw[o] = 0; o += 1; // filter: none
    for (let x = 0; x < SIZE; x += 1) {
      const [r, g, b] = pixel(x, y);
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; o += 3;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'avatar.png');
  const png = renderAvatarPng();
  writeFileSync(out, png);
  console.log(`wrote ${out} (${png.length} bytes)`);
}
