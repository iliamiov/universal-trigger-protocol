/** Small QR code encoder: byte mode, error correction M, versions 1 to 10. */

// Per version: total codewords, error-correction codewords per block, block count.
const VERSIONS = [
  [26, 10, 1], [44, 16, 1], [70, 26, 1], [100, 18, 2], [134, 24, 2],
  [172, 16, 4], [196, 18, 4], [242, 22, 4], [292, 22, 5], [346, 26, 5],
];
const ALIGNMENT = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i += 1) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
}
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function errorCodewords(data: number[], count: number): number[] {
  let generator = [1];
  for (let i = 0; i < count; i += 1) {
    const next = new Array<number>(generator.length + 1).fill(0);
    generator.forEach((coef, j) => {
      next[j] ^= coef;
      next[j + 1] ^= mul(coef, EXP[i]);
    });
    generator = next;
  }
  const rest = new Array<number>(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ (rest.shift() as number);
    rest.push(0);
    for (let i = 0; i < count; i += 1) rest[i] ^= mul(generator[i + 1], factor);
  }
  return rest;
}

function codewords(text: string): { version: number; bytes: number[] } {
  const data = [...Buffer.from(text, "utf8")];
  const version = VERSIONS.findIndex(([total, ecc, blocks], i) => data.length + (i < 9 ? 2 : 3) <= total - ecc * blocks) + 1;
  if (version === 0) throw new Error("Text is too long for this QR encoder");
  const [total, ecc, blocks] = VERSIONS[version - 1];
  const capacity = total - ecc * blocks;

  let bits = "0100" + data.length.toString(2).padStart(version < 10 ? 8 : 16, "0");
  for (const byte of data) bits += byte.toString(2).padStart(8, "0");
  bits += "0".repeat(Math.min(4, capacity * 8 - bits.length));
  bits += "0".repeat((8 - (bits.length % 8)) % 8);
  const padded = (bits.match(/.{8}/g) as string[]).map((b) => parseInt(b, 2));
  for (let pad = 0xec; padded.length < capacity; pad ^= 0xec ^ 0x11) padded.push(pad);

  // Shorter blocks come first, and blocks are interleaved byte by byte.
  const short = Math.floor(capacity / blocks);
  const longCount = capacity % blocks;
  const dataBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < blocks; i += 1) {
    const size = short + (i >= blocks - longCount ? 1 : 0);
    dataBlocks.push(padded.slice(offset, offset + size));
    offset += size;
  }
  const eccBlocks = dataBlocks.map((block) => errorCodewords(block, ecc));
  const bytes: number[] = [];
  for (let i = 0; i <= short; i += 1) for (const block of dataBlocks) if (i < block.length) bytes.push(block[i]);
  for (let i = 0; i < ecc; i += 1) for (const block of eccBlocks) bytes.push(block[i]);
  return { version, bytes };
}

const MASKS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** BCH remainder used by the format and version fields. */
function bch(value: number, poly: number, degree: number): number {
  let rest = value << degree;
  for (let bit = 31 - Math.clz32(rest); bit >= degree; bit = 31 - Math.clz32(rest)) rest ^= poly << (bit - degree);
  return (value << degree) | rest;
}

function penalty(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  let dark = 0;
  const lines = [...m, ...m.map((_, c) => m.map((row) => row[c]))];
  for (const line of lines) {
    const text = line.map((cell) => (cell ? "1" : "0")).join("");
    for (const run of text.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
    for (let i = 0; i + 11 <= n; i += 1) {
      const part = text.slice(i, i + 11);
      if (part === "10111010000" || part === "00001011101") score += 40;
    }
  }
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (m[r][c]) dark += 1;
      if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 20) / (n * n) - 10)) * 10;
}

export function qrMatrix(text: string): boolean[][] {
  const { version, bytes } = codewords(text);
  const n = version * 4 + 17;
  const grid: (boolean | null)[][] = Array.from({ length: n }, () => new Array<boolean | null>(n).fill(null));
  const set = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && c >= 0 && r < n && c < n) grid[r][c] = dark;
  };

  for (const [row, col] of [[3, 3], [3, n - 4], [n - 4, 3]]) {
    for (let r = -4; r <= 4; r += 1) {
      for (let c = -4; c <= 4; c += 1) {
        const ring = Math.max(Math.abs(r), Math.abs(c));
        set(row + r, col + c, ring !== 2 && ring !== 4);
      }
    }
  }
  const centers = ALIGNMENT[version - 1];
  for (const row of centers) {
    for (const col of centers) {
      if (grid[row][col] !== null) continue;
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) set(row + r, col + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
      }
    }
  }
  for (let i = 8; i < n - 8; i += 1) {
    grid[6][i] = i % 2 === 0;
    grid[i][6] = i % 2 === 0;
  }
  const drawFormat = (m: (boolean | null)[][], mask: number) => {
    const format = bch(mask, 0x537, 10) ^ 0x5412; // Error correction M is 00, so only the mask is encoded.
    for (let i = 0; i < 15; i += 1) {
      const dark = ((format >> i) & 1) === 1;
      m[i < 6 ? i : i < 8 ? i + 1 : n - 15 + i][8] = dark;
      m[8][i < 8 ? n - 1 - i : i === 8 ? 7 : 14 - i] = dark;
    }
    m[n - 8][8] = true;
  };
  drawFormat(grid, 0); // Reserves the cells. The real mask is drawn below.
  if (version >= 7) {
    const info = bch(version, 0x1f25, 12);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((info >> i) & 1) === 1;
      grid[Math.floor(i / 3)][n - 11 + (i % 3)] = dark;
      grid[n - 11 + (i % 3)][Math.floor(i / 3)] = dark;
    }
  }

  const cells: [number, number][] = [];
  let up = true;
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1;
    for (let i = 0; i < n; i += 1) {
      const r = up ? n - 1 - i : i;
      for (const c of [right, right - 1]) if (grid[r][c] === null) cells.push([r, c]);
    }
    up = !up;
  }

  let best: boolean[][] = [];
  let bestScore = Infinity;
  MASKS.forEach((mask, index) => {
    const m = grid.map((row) => row.map((cell) => cell === true));
    cells.forEach(([r, c], i) => {
      const bit = i < bytes.length * 8 && ((bytes[i >> 3] >> (7 - (i & 7))) & 1) === 1;
      m[r][c] = bit !== mask(r, c);
    });
    drawFormat(m, index);
    const score = penalty(m);
    if (score < bestScore) {
      best = m;
      bestScore = score;
    }
  });
  return best;
}

export function qrSvg(text: string): string {
  const m = qrMatrix(text);
  const size = m.length + 8;
  let path = "";
  m.forEach((row, r) => row.forEach((dark, c) => { if (dark) path += `M${c + 4} ${r + 4}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path d="${path}"/></svg>`;
}
