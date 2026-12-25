/**
 * What a file really is, read from its own bytes and not from its name (story 8.3):
 *   mediaOf(buffer) → { type, width, height } or null for a kind we do not take, or half a file.
 * width and height are null for sound and video. A photo that a phone took on its side (EXIF) is
 * measured as it is shown.
 */
const ascii = (b, at, n) => b.toString('latin1', at, at + n);

function png(b) {
  if (ascii(b, 12, 4) !== 'IHDR' || ascii(b, b.length - 8, 4) !== 'IEND') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const gif = (b) => (b[b.length - 1] === 0x3b ? { width: b.readUInt16LE(6), height: b.readUInt16LE(8) } : null);

function webp(b) {
  if (b.readUInt32LE(4) + 8 > b.length) return null;
  const kind = ascii(b, 12, 4);
  if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (kind === 'VP8L') { const bits = b.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
  return kind === 'VP8X' ? { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 } : null;
}

/** True when the EXIF part says that the picture is stored on its side. */
function onItsSide(part) {
  if (ascii(part, 0, 6) !== 'Exif\0\0') return false;
  const t = part.subarray(6);
  const little = ascii(t, 0, 2) === 'II';
  const u16 = (at) => (little ? t.readUInt16LE(at) : t.readUInt16BE(at));
  const first = little ? t.readUInt32LE(4) : t.readUInt32BE(4);
  for (let i = 0, n = u16(first); i < n; i += 1) {
    const at = first + 2 + i * 12;
    if (u16(at) === 0x0112) return u16(at + 8) >= 5;
  }
  return false;
}

function jpeg(b) {
  if (b.lastIndexOf(Buffer.from([0xff, 0xd9])) < b.length - 64) return null; // cut off
  let side = false;
  for (let at = 2; at + 9 < b.length;) {
    if (b[at] !== 0xff) return null;
    const mark = b[at + 1];
    if (mark === 0xff) { at += 1; continue; }
    const size = b.readUInt16BE(at + 2);
    if (mark === 0xe1) { try { side = side || onItsSide(b.subarray(at + 4, at + 2 + size)); } catch { /* not readable: as it is stored */ } }
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) {
      const [height, width] = [b.readUInt16BE(at + 5), b.readUInt16BE(at + 7)];
      return side ? { width: height, height: width } : { width, height };
    }
    at += 2 + size;
  }
  return null;
}

/** AVIF says the size of each picture inside; the largest is the picture, the others are its tiles or mask. */
function avif(b) {
  let best = null;
  for (let at = b.indexOf('ispe'); at > 0 && at + 16 <= b.length; at = b.indexOf('ispe', at + 4)) {
    const size = { width: b.readUInt32BE(at + 8), height: b.readUInt32BE(at + 12) };
    if (!best || size.width * size.height > best.width * best.height) best = size;
  }
  return best;
}

const none = { width: null, height: null };
const as = (type, size) => (size && size.width !== 0 && size.height !== 0 ? { type, ...size } : null);

function mediaOf(b) {
  try {
    if (!Buffer.isBuffer(b) || b.length < 16) return null;
    if (b.readUInt32BE(0) === 0x89504e47) return as('image/png', png(b));
    if (b[0] === 0xff && b[1] === 0xd8) return as('image/jpeg', jpeg(b));
    if (/^GIF8[79]a/.test(ascii(b, 0, 6))) return as('image/gif', gif(b));
    if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return as('image/webp', webp(b));
    if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WAVE') return { type: 'audio/wav', ...none };
    if (ascii(b, 4, 4) === 'ftyp') {
      const brand = ascii(b, 8, 4);
      if (/^avi[fs]$/.test(brand)) return as('image/avif', avif(b));
      if (/^(M4A |M4B )$/.test(brand)) return { type: 'audio/mp4', ...none };
      return /^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/.test(brand) ? { type: 'video/mp4', ...none } : null;
    }
    if (b.readUInt32BE(0) === 0x1a45dfa3) return { type: 'video/webm', ...none };
    if (ascii(b, 0, 4) === 'OggS') return { type: 'audio/ogg', ...none };
    if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return { type: 'audio/aac', ...none };
    if (ascii(b, 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return { type: 'audio/mpeg', ...none };
    return null;
  } catch {
    return null; // shorter than it says
  }
}

module.exports = { mediaOf };
