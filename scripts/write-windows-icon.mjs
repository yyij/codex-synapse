import { crc32, deflateSync } from 'node:zlib';
import { writeFile } from 'node:fs/promises';

const pointDistance = (x, y, px, py) => Math.hypot(x - px, y - py);
function segmentDistance(x, y, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
  return pointDistance(x, y, x1 + t * dx, y1 + t * dy);
}

function sample(x, y) {
  const edges = Math.hypot(Math.max(0, Math.abs(x - .5) - .29), Math.max(0, Math.abs(y - .5) - .29));
  if (edges > .165) return [0, 0, 0, 0];
  const starts = [.305, .505];
  const ends = [[.69, .32], [.69, .69]];
  const mark = pointDistance(x, y, ...starts) < .068 ||
    ends.some((node) => pointDistance(x, y, ...node) < .065 || segmentDistance(x, y, ...starts, ...node) < .025);
  if (mark) return [255, 255, 255, 255];
  const shine = Math.max(0, 1 - Math.hypot(x - .18, y - .12));
  return [69 + 45 * shine, 47 + 41 * shine, 188 + 43 * shine, 255];
}

function chunk(name, payload) {
  const type = Buffer.from(name, 'ascii');
  const block = Buffer.alloc(payload.length + 12);
  block.writeUInt32BE(payload.length);
  type.copy(block, 4);
  payload.copy(block, 8);
  block.writeUInt32BE(crc32(Buffer.concat([type, payload])), block.length - 4);
  return block;
}

function png(size) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const pixels = [0, 0, 0, 0];
    for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) {
      const color = sample((x + (dx + .5) / 3) / size, (y + (dy + .5) / 3) / size);
      for (let c = 0; c < 4; c++) pixels[c] += color[c];
    }
    const index = y * stride + x * 4 + 1;
    for (let c = 0; c < 3; c++) raw[index + c] = pixels[3] ? Math.round(pixels[c] * 255 / pixels[3]) : 0;
    raw[index + 3] = Math.round(pixels[3] / 9);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = sizes.map(png);
const header = Buffer.alloc(6 + sizes.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
for (let index = 0; index < images.length; index++) {
  const start = 6 + index * 16;
  header[start] = header[start + 1] = sizes[index] === 256 ? 0 : sizes[index];
  header.writeUInt16LE(1, start + 4);
  header.writeUInt16LE(32, start + 6);
  header.writeUInt32LE(images[index].length, start + 8);
  header.writeUInt32LE(offset, start + 12);
  offset += images[index].length;
}
await writeFile(new URL('../desktop/app-icon.ico', import.meta.url), Buffer.concat([header, ...images]));
await writeFile(new URL('../desktop/app-icon.png', import.meta.url), images[sizes.indexOf(128)]);
