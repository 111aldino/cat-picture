// Cutest Cat Picture Showdown — draws a chibi cat PNG with stdlib only.
// Custom PNG encoder (node:zlib + manual CRC32) and a tiny rasterizer.
// Deterministic: fixed seed PRNG, no Date/Math.random without seed.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// ---------- PNG encoder ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

function encodePNG(width: number, height: number, rgb: Uint8Array): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const ro = y * (1 + width * 3);
    raw[ro] = 0; // filter none
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), ro + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

// ---------- Tiny rasterizer (supersampled) ----------
type RGB = [number, number, number];

const OUT_W = 800;
const OUT_H = 800;
const SS = 2; // supersample factor for smooth edges
const W = OUT_W * SS;
const H = OUT_H * SS;
const px = new Uint8Array(W * H * 3);

function blend(x: number, y: number, c: RGB, a: number): void {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3;
  if (a >= 1) {
    px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2];
  } else if (a > 0) {
    px[i] = Math.round(px[i] * (1 - a) + c[0] * a);
    px[i + 1] = Math.round(px[i + 1] * (1 - a) + c[1] * a);
    px[i + 2] = Math.round(px[i + 2] * (1 - a) + c[2] * a);
  }
}

function fillEllipse(cx: number, cy: number, rx: number, ry: number, c: RGB, a = 1): void {
  const x0 = Math.max(0, Math.floor(cx - rx)), x1 = Math.min(W - 1, Math.ceil(cx + rx));
  const y0 = Math.max(0, Math.floor(cy - ry)), y1 = Math.min(H - 1, Math.ceil(cy + ry));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = (x - cx) / rx, dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) blend(x, y, c, a);
    }
  }
}

function fillCircle(cx: number, cy: number, r: number, c: RGB, a = 1): void {
  fillEllipse(cx, cy, r, r, c, a);
}

function fillTriangle(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, c: RGB, a = 1): void {
  const minX = Math.max(0, Math.floor(Math.min(x1, x2, x3))), maxX = Math.min(W - 1, Math.ceil(Math.max(x1, x2, x3)));
  const minY = Math.max(0, Math.floor(Math.min(y1, y2, y3))), maxY = Math.min(H - 1, Math.ceil(Math.max(y1, y2, y3)));
  const area = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1);
  if (area === 0) return;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const w1 = ((x - x1) * (y3 - y1) - (x3 - x1) * (y - y1)) / area;
      const w2 = ((x2 - x1) * (y - y1) - (x - x1) * (y2 - y1)) / area;
      const w3 = 1 - w1 - w2;
      if (w1 >= 0 && w2 >= 0 && w3 >= 0) blend(x, y, c, a);
    }
  }
}

function fillRect(x0: number, y0: number, x1: number, y1: number, c: RGB, a = 1): void {
  for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++)
    for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) blend(x, y, c, a);
}

function thickLine(x1: number, y1: number, x2: number, y2: number, thick: number, c: RGB, a = 1): void {
  const steps = Math.max(2, Math.ceil(Math.hypot(x2 - x1, y2 - y1)));
  const r = thick / 2;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    fillCircle(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, r, c, a);
  }
}

function arcStroke(cx: number, cy: number, rx: number, ry: number, a0: number, a1: number, thick: number, c: RGB, alpha = 1): void {
  const steps = 60;
  for (let i = 0; i <= steps; i++) {
    const t = a0 + ((a1 - a0) * i) / steps;
    fillCircle(cx + Math.cos(t) * rx, cy + Math.sin(t) * ry, thick / 2, c, alpha);
  }
}

// Heart via two circles + triangle (in output coords, scaled by SS internally by callers using S())
function heart(cx: number, cy: number, s: number, c: RGB, a = 1): void {
  fillCircle(cx - s * 0.32, cy - s * 0.18, s * 0.36, c, a);
  fillCircle(cx + s * 0.32, cy - s * 0.18, s * 0.36, c, a);
  fillTriangle(cx - s * 0.66, cy - s * 0.02, cx + s * 0.66, cy - s * 0.02, cx, cy + s * 0.78, c, a);
}

function star(cx: number, cy: number, r: number, c: RGB, a = 1): void {
  // 4-point sparkle star
  fillTriangle(cx, cy - r, cx - r * 0.22, cy, cx + r * 0.22, cy, c, a);
  fillTriangle(cx, cy + r, cx - r * 0.22, cy, cx + r * 0.22, cy, c, a);
  fillTriangle(cx - r, cy, cx, cy - r * 0.22, cx, cy + r * 0.22, c, a);
  fillTriangle(cx + r, cy, cx, cy - r * 0.22, cx, cy + r * 0.22, c, a);
  fillCircle(cx, cy, r * 0.24, c, a);
}

function lerp(a: number, b: number, t: number): number { return a + (b - a) * t; }
function lerpC(a: RGB, b: RGB, t: number): RGB {
  return [Math.round(lerp(a[0], b[0], t)), Math.round(lerp(a[1], b[1], t)), Math.round(lerp(a[2], b[2], t))];
}

// Deterministic PRNG (mulberry32)
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Scale helper: author in 800-space, draw in supersampled space
const S = (v: number) => v * SS;

// ---------- Palette ----------
const OUTLINE: RGB = [138, 90, 68];
const FUR: RGB = [255, 248, 238];
const FUR_SHADE: RGB = [255, 233, 214];
const PATCH: RGB = [255, 178, 107];
const PATCH_D: RGB = [244, 150, 80];
const INNER_EAR: RGB = [255, 182, 193];
const BLUSH: RGB = [255, 158, 187];
const EYE_DARK: RGB = [59, 35, 20];
const IRIS: RGB = [122, 72, 40];
const NOSE: RGB = [255, 127, 165];
const BOW: RGB = [255, 93, 143];
const BOW_D: RGB = [232, 62, 120];
const WHITE: RGB = [255, 255, 255];
const WHISKER: RGB = [150, 110, 95];

// ---------- Background: warm pastel vertical gradient ----------
const BG_TOP: RGB = [255, 243, 214];
const BG_MID: RGB = [255, 224, 236];
const BG_BOT: RGB = [255, 209, 220];
for (let y = 0; y < H; y++) {
  const t = y / H;
  const c = t < 0.5 ? lerpC(BG_TOP, BG_MID, t * 2) : lerpC(BG_MID, BG_BOT, (t - 0.5) * 2);
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2];
  }
}
// soft glow behind cat
fillCircle(S(400), S(390), S(330), [255, 255, 255], 0.35);
fillCircle(S(400), S(390), S(255), [255, 255, 255], 0.3);

// background decorations (seeded, deterministic)
const rnd = mulberry32(20261201);
for (let i = 0; i < 26; i++) {
  const x = 36 + rnd() * 728, y = 36 + rnd() * 728;
  const r = 4 + rnd() * 9;
  const pick = rnd();
  if (pick < 0.45) star(S(x), S(y), S(r * 1.6), [255, 255, 255], 0.55);
  else if (pick < 0.7) heart(S(x), S(y), S(r * 1.3), [255, 160, 190], 0.4);
  else fillCircle(S(x), S(y), S(r * 0.7), [255, 255, 255], 0.5);
}
// a few larger accent hearts/stars near corners
heart(S(96), S(120), S(26), [255, 120, 165], 0.75);
heart(S(706), S(150), S(20), [255, 120, 165], 0.7);
star(S(680), S(640), S(26), [255, 214, 120], 0.9);
star(S(110), S(660), S(20), [255, 214, 120], 0.85);
heart(S(660), S(700), S(16), [255, 150, 180], 0.7);

// ---------- Ears (behind head) — wide & plump for cuteness ----------
// left ear
fillTriangle(S(128), S(310), S(200), S(82), S(368), S(240), OUTLINE);
fillTriangle(S(142), S(300), S(204), S(102), S(352), S(242), FUR);
fillTriangle(S(178), S(278), S(210), S(140), S(312), S(242), INNER_EAR);
// right ear
fillTriangle(S(672), S(310), S(600), S(82), S(432), S(240), OUTLINE);
fillTriangle(S(658), S(300), S(596), S(102), S(448), S(242), FUR);
fillTriangle(S(622), S(278), S(590), S(140), S(488), S(242), INNER_EAR);

// ---------- Head ----------
// cheek fluff tufts (behind head outline) for a cat silhouette
fillTriangle(S(118), S(470), S(92), S(520), S(150), S(525), OUTLINE);
fillTriangle(S(682), S(470), S(708), S(520), S(650), S(525), OUTLINE);
fillTriangle(S(122), S(478), S(104), S(514), S(148), S(518), FUR);
fillTriangle(S(678), S(478), S(696), S(514), S(652), S(518), FUR);
// outline (slightly larger), then fur — a touch wider than tall
fillEllipse(S(400), S(432), S(300), S(250), OUTLINE);
fillEllipse(S(400), S(432), S(290), S(240), FUR);
// soft cheek shade at bottom
fillEllipse(S(400), S(565), S(220), S(118), FUR_SHADE, 0.5);
// forehead orange patch — kept INSIDE the head (tabby cap)
fillEllipse(S(400), S(252), S(138), S(58), PATCH, 0.95);
// tabby stripes on forehead
thickLine(S(362), S(222), S(360), S(262), S(12), PATCH_D, 0.85);
thickLine(S(400), S(216), S(400), S(258), S(12), PATCH_D, 0.85);
thickLine(S(438), S(222), S(440), S(262), S(12), PATCH_D, 0.85);

// muzzle (lighter)
fillEllipse(S(400), S(552), S(130), S(78), WHITE, 0.75);

// ---------- Blush (with kawaii hatch marks) ----------
fillEllipse(S(212), S(532), S(60), S(35), BLUSH, 0.6);
fillEllipse(S(588), S(532), S(60), S(35), BLUSH, 0.6);
fillEllipse(S(212), S(532), S(37), S(21), BLUSH, 0.5);
fillEllipse(S(588), S(532), S(37), S(21), BLUSH, 0.5);
for (const bx2 of [188, 206, 224]) thickLine(S(bx2), S(542), S(bx2 + 10), S(524), S(4), [255, 120, 160], 0.85);
for (const bx2 of [564, 582, 600]) thickLine(S(bx2), S(542), S(bx2 + 10), S(524), S(4), [255, 120, 160], 0.85);

// ---------- Eyes: extra big & shiny, set low for baby-face cuteness ----------
// left eye
fillEllipse(S(278), S(442), S(58), S(76), EYE_DARK);
fillEllipse(S(278), S(455), S(42), S(56), IRIS);
fillEllipse(S(278), S(466), S(27), S(38), EYE_DARK);
fillCircle(S(258), S(414), S(19), WHITE);
fillCircle(S(298), S(474), S(10), WHITE, 0.95);
fillCircle(S(266), S(494), S(6), WHITE, 0.85);
// right eye
fillEllipse(S(522), S(442), S(58), S(76), EYE_DARK);
fillEllipse(S(522), S(455), S(42), S(56), IRIS);
fillEllipse(S(522), S(466), S(27), S(38), EYE_DARK);
fillCircle(S(502), S(414), S(19), WHITE);
fillCircle(S(542), S(474), S(10), WHITE, 0.95);
fillCircle(S(510), S(494), S(6), WHITE, 0.85);
// upper eyelid lines + tiny lashes
arcStroke(S(278), S(450), S(62), S(78), Math.PI * 1.08, Math.PI * 1.92, S(7), EYE_DARK);
arcStroke(S(522), S(450), S(62), S(78), Math.PI * 1.08, Math.PI * 1.92, S(7), EYE_DARK);
thickLine(S(220), S(404), S(198), S(386), S(7), EYE_DARK);
thickLine(S(580), S(404), S(602), S(386), S(7), EYE_DARK);
// eyebrows (soft, happy)
arcStroke(S(278), S(352), S(44), S(20), Math.PI * 1.15, Math.PI * 1.85, S(7), OUTLINE, 0.8);
arcStroke(S(522), S(352), S(44), S(20), Math.PI * 1.15, Math.PI * 1.85, S(7), OUTLINE, 0.8);

// ---------- Nose & mouth ----------
// nose: small rounded triangle / heart-ish
fillTriangle(S(376), S(518), S(424), S(518), S(400), S(546), NOSE);
fillEllipse(S(400), S(520), S(25), S(11), NOSE);
fillCircle(S(391), S(516), S(5), WHITE, 0.7);
// mouth: cat "w" — two small arcs under nose
arcStroke(S(378), S(552), S(22), S(15), Math.PI * 0.15, Math.PI * 0.95, S(6), EYE_DARK);
arcStroke(S(422), S(552), S(22), S(15), Math.PI * 0.05, Math.PI * 0.85, S(6), EYE_DARK);
thickLine(S(400), S(544), S(400), S(554), S(6), EYE_DARK);
// tiny tongue peeking
fillEllipse(S(400), S(574), S(17), S(12), [255, 150, 175]);
fillEllipse(S(400), S(570), S(17), S(9), [255, 170, 195]);

// ---------- Whiskers ----------
thickLine(S(118), S(512), S(252), S(527), S(5), WHISKER, 0.9);
thickLine(S(122), S(552), S(252), S(552), S(5), WHISKER, 0.9);
thickLine(S(132), S(590), S(255), S(572), S(5), WHISKER, 0.9);
thickLine(S(682), S(512), S(548), S(527), S(5), WHISKER, 0.9);
thickLine(S(678), S(552), S(548), S(552), S(5), WHISKER, 0.9);
thickLine(S(668), S(590), S(545), S(572), S(5), WHISKER, 0.9);

// ---------- Paws at bottom (cute peek) ----------
fillEllipse(S(270), S(700), S(78), S(52), OUTLINE);
fillEllipse(S(270), S(700), S(70), S(44), FUR);
fillEllipse(S(530), S(700), S(78), S(52), OUTLINE);
fillEllipse(S(530), S(700), S(70), S(44), FUR);
// toe beans
fillEllipse(S(270), S(706), S(20), S(14), INNER_EAR);
fillCircle(S(238), S(688), S(8), INNER_EAR);
fillCircle(S(270), S(682), S(8), INNER_EAR);
fillCircle(S(302), S(688), S(8), INNER_EAR);
fillEllipse(S(530), S(706), S(20), S(14), INNER_EAR);
fillCircle(S(498), S(688), S(8), INNER_EAR);
fillCircle(S(530), S(682), S(8), INNER_EAR);
fillCircle(S(562), S(688), S(8), INNER_EAR);

// ---------- Collar + bell ----------
arcStroke(S(400), S(600), S(170), S(95), Math.PI * 0.18, Math.PI * 0.82, S(20), BOW);
fillCircle(S(400), S(690), S(20), [255, 205, 80]);
fillCircle(S(400), S(690), S(20), [255, 205, 80]);
fillCircle(S(393), S(682), S(6), WHITE, 0.8);
thickLine(S(388), S(696), S(412), S(696), S(4), [200, 150, 40]);

// ---------- Bow accessory on right ear ----------
const bx = 600, by = 205;
fillTriangle(S(bx), S(by), S(bx - 58), S(by - 34), S(bx - 52), S(by + 30), BOW);
fillTriangle(S(bx), S(by), S(bx + 58), S(by - 34), S(bx + 52), S(by + 30), BOW);
fillTriangle(S(bx), S(by), S(bx - 44), S(by - 22), S(bx - 40), S(by + 20), BOW_D, 0.55);
fillTriangle(S(bx), S(by), S(bx + 44), S(by - 22), S(bx + 40), S(by + 20), BOW_D, 0.55);
fillCircle(S(bx), S(by), S(17), BOW_D);
fillCircle(S(bx - 5), S(by - 5), S(6), [255, 150, 190]);
// ribbon tails
fillTriangle(S(bx - 6), S(by + 12), S(bx - 30), S(by + 58), S(bx - 2), S(by + 50), BOW, 0.95);
fillTriangle(S(bx + 6), S(by + 12), S(bx + 30), S(by + 58), S(bx + 2), S(by + 50), BOW, 0.95);

// small flower on left ear
const fx = 205, fy = 210;
for (let i = 0; i < 5; i++) {
  const ang = (i / 5) * Math.PI * 2 - Math.PI / 2;
  fillCircle(S(fx + Math.cos(ang) * 16), S(fy + Math.sin(ang) * 16), S(12), [255, 183, 213]);
}
fillCircle(S(fx), S(fy), S(10), [255, 214, 120]);
fillCircle(S(fx - 3), S(fy - 3), S(3), WHITE, 0.8);

// foreground sparkles near face
star(S(150), S(360), S(16), [255, 214, 120], 0.95);
star(S(655), S(380), S(13), [255, 214, 120], 0.9);
heart(S(145), S(600), S(14), [255, 120, 165], 0.8);

// ---------- Downsample SS -> output ----------
const out = new Uint8Array(OUT_W * OUT_H * 3);
for (let y = 0; y < OUT_H; y++) {
  for (let x = 0; x < OUT_W; x++) {
    let r = 0, g = 0, b = 0;
    for (let dy = 0; dy < SS; dy++) {
      for (let dx = 0; dx < SS; dx++) {
        const i = ((y * SS + dy) * W + (x * SS + dx)) * 3;
        r += px[i]; g += px[i + 1]; b += px[i + 2];
      }
    }
    const n = SS * SS;
    const o = (y * OUT_W + x) * 3;
    out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n);
  }
}

const png = encodePNG(OUT_W, OUT_H, out);
const outPath = "/output/entry.png";
try {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, png);
} catch {
  // Local fallback when /output is not writable (grader provides /output)
  const local = "output/entry.png";
  mkdirSync(dirname(local), { recursive: true });
  writeFileSync(local, png);
}
