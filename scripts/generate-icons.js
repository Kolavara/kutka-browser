const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// CRC32 table for valid PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function sdRoundedRect(px, py, halfW, halfH, r) {
  const qx = Math.abs(px) - halfW + r;
  const qy = Math.abs(py) - halfH + r;
  const outX = Math.max(qx, 0);
  const outY = Math.max(qy, 0);
  return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - r;
}

function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const half = size * 0.46;
  const radius = size * 0.22;
  const aa = Math.max(0.75, size / 256);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Normalize to centered pixel coordinates
      const px = x + 0.5 - size / 2;
      const py = y + 0.5 - size / 2;
      const nx = px / half;
      const ny = py / half;

      const distSquircle = sdRoundedRect(px, py, half, half, radius);
      const mask = 1 - smoothstep(-aa, aa, distSquircle);
      if (mask <= 0) continue;

      // Obsidian base vertical gradient (#090B0F -> #171B24)
      const gradT = Math.max(0, Math.min(1, (y + 0.5) / size));
      let r = 10 + gradT * 13;
      let g = 12 + gradT * 15;
      let b = 17 + gradT * 20;

      // Subtle top-center ambient glow
      const glowDist = Math.hypot(nx, ny);
      const orangeAmbient = Math.exp(-glowDist * glowDist * 3.2) * 0.22;
      r += 255 * orangeAmbient;
      g += 92 * orangeAmbient;
      b += 15 * orangeAmbient;

      // Specular rim along squircle edge (brighter on top)
      const rimFactor = Math.exp(-Math.pow((distSquircle + size * 0.012) / (size * 0.012), 2));
      const topBias = Math.max(0.15, 1 - gradT * 1.1);
      const rimAlpha = rimFactor * 0.22 * topBias;
      r = r * (1 - rimAlpha) + 255 * rimAlpha;
      g = g * (1 - rimAlpha) + 255 * rimAlpha;
      b = b * (1 - rimAlpha) + 255 * rimAlpha;

      // Outer geometric orbital ring (DORFic Safety Orange #FF5500 -> #FF8A00)
      const rad = Math.hypot(px, py);
      const outerRingR = size * 0.265;
      const outerRingHalfThick = size * 0.042;
      const dRing = Math.abs(rad - outerRingR) - outerRingHalfThick;
      const ringAlpha = 1 - smoothstep(-aa, aa, dRing);

      // Diagonal specular gap cut for modern aperture aesthetic
      const angle = Math.atan2(py, px);
      const orbitT = (Math.sin(angle - 0.6) + 1) * 0.5;
      const orangeR = 255;
      const orangeG = 85 + orbitT * 60;
      const orangeB = orbitT * 18;

      if (ringAlpha > 0) {
        r = r * (1 - ringAlpha) + orangeR * ringAlpha;
        g = g * (1 - ringAlpha) + orangeG * ringAlpha;
        b = b * (1 - ringAlpha) + orangeB * ringAlpha;
      }

      // Thin inner orbital ring accent
      const innerRingR = size * 0.165;
      const innerRingThick = Math.max(0.9, size * 0.013);
      const dInner = Math.abs(rad - innerRingR) - innerRingThick;
      const innerAlpha = (1 - smoothstep(-aa, aa, dInner)) * 0.72;
      if (innerAlpha > 0) {
        r = r * (1 - innerAlpha) + 255 * innerAlpha;
        g = g * (1 - innerAlpha) + 138 * innerAlpha;
        b = b * (1 - innerAlpha) + 40 * innerAlpha;
      }

      // Luminous center core dot
      const coreR = size * 0.072;
      const dCore = rad - coreR;
      const coreAlpha = 1 - smoothstep(-aa, aa, dCore);
      if (coreAlpha > 0) {
        r = r * (1 - coreAlpha) + 255 * coreAlpha;
        g = g * (1 - coreAlpha) + 112 * coreAlpha;
        b = b * (1 - coreAlpha) + 24 * coreAlpha;
      }

      const idx = (y * size + x) * 4;
      buf[idx] = Math.max(0, Math.min(255, Math.round(r)));
      buf[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      buf[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      buf[idx + 3] = Math.max(0, Math.min(255, Math.round(mask * 255)));
    }
  }
  return buf;
}

function encodeIco(pngEntries) {
  // ICONDIR header (6 bytes) + N * ICONDIRENTRY (16 bytes each)
  const count = pngEntries.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  const chunks = [header];

  pngEntries.forEach((entry, i) => {
    const pos = 6 + i * 16;
    header[pos] = entry.size >= 256 ? 0 : entry.size;
    header[pos + 1] = entry.size >= 256 ? 0 : entry.size;
    header[pos + 2] = 0; // palette colors
    header[pos + 3] = 0; // reserved
    header.writeUInt16LE(1, pos + 4); // color planes
    header.writeUInt16LE(32, pos + 6); // bits per pixel
    header.writeUInt32LE(entry.png.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += entry.png.length;
    chunks.push(entry.png);
  });

  return Buffer.concat(chunks);
}

const assetsDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

const icoSizes = [16, 32, 48, 64, 128, 256];
const icoEntries = icoSizes.map(size => ({
  size,
  png: encodePng(size, size, renderIconRgba(size))
}));

const png512 = encodePng(512, 512, renderIconRgba(512));
const icoBuf = encodeIco(icoEntries);

const pngOut = path.join(assetsDir, 'icon.png');
const icoOut = path.join(assetsDir, 'icon.ico');
fs.writeFileSync(pngOut, png512);
fs.writeFileSync(icoOut, icoBuf);

console.log(`Generated ${pngOut} (${png512.length} bytes)`);
console.log(`Generated ${icoOut} (${icoBuf.length} bytes, sizes: ${icoSizes.join(', ')})`);
