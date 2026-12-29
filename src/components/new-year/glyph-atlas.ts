export const CELL_WIDTH = 256;
export const CELL_HEIGHT = 320;
/** Pixels per digit height; matches CELL in the numerals shader. */
const UNIT = 200;
const FAR = 1e20;

/** Squared euclidean distance transform of one line (Felzenszwalb & Huttenlocher). */
function transformLine(grid: Float64Array, offset: number, stride: number, length: number, f: Float64Array, v: Uint16Array, z: Float64Array) {
  v[0] = 0;
  z[0] = -FAR;
  z[1] = FAR;
  f[0] = grid[offset];
  for (let q = 1, k = 0, s = 0; q < length; q++) {
    f[q] = grid[offset + q * stride];
    const q2 = q * q;
    do {
      const r = v[k];
      s = (f[q] - f[r] + q2 - r * r) / (q - r) / 2;
    } while (s <= z[k] && --k > -1);
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = FAR;
  }
  for (let q = 0, k = 0; q < length; q++) {
    while (z[k + 1] < q) k++;
    const r = v[k];
    grid[offset + q * stride] = f[r] + (q - r) * (q - r);
  }
}

function transform(grid: Float64Array) {
  const size = Math.max(CELL_WIDTH, CELL_HEIGHT);
  const f = new Float64Array(size);
  const v = new Uint16Array(size);
  const z = new Float64Array(size + 1);
  for (let x = 0; x < CELL_WIDTH; x++) transformLine(grid, x, CELL_WIDTH, CELL_HEIGHT, f, v, z);
  for (let y = 0; y < CELL_HEIGHT; y++) transformLine(grid, y * CELL_WIDTH, 1, CELL_WIDTH, f, v, z);
}

/** Small binomial blur; pixel-lattice noise would otherwise show up in the gel highlights. */
function soften(grid: Float64Array, stride: number) {
  const source = grid.slice();
  for (let i = 4 * stride; i < grid.length - 4 * stride; i++) {
    let sum = 70 * source[i];
    [56, 28, 8, 1].forEach((weight, k) => {
      sum += weight * (source[i - (k + 1) * stride] + source[i + (k + 1) * stride]);
    });
    grid[i] = sum / 256;
  }
}

const scratch = new DataView(new ArrayBuffer(4));
function toHalf(value: number) {
  scratch.setFloat32(0, value);
  const bits = scratch.getUint32(0);
  const exponent = ((bits >>> 23) & 0xff) - 112;
  const sign = (bits >>> 16) & 0x8000;
  return exponent <= 0 ? sign : sign | (exponent << 10) | ((bits >>> 13) & 0x3ff);
}

/** Signed distance fields for 0-9, side by side, as half floats (negative inside). */
export function buildGlyphAtlas(fontFamily: string) {
  const canvas = document.createElement("canvas");
  canvas.width = CELL_WIDTH;
  canvas.height = CELL_HEIGHT;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const setSize = (pixels: number) => (ctx.font = `700 ${pixels}px ${fontFamily}`);
  setSize(200);
  const size = (200 * UNIT) / ctx.measureText("0").actualBoundingBoxAscent;
  const atlas = new Uint16Array(CELL_WIDTH * 10 * CELL_HEIGHT);

  for (let digit = 0; digit < 10; digit++) {
    setSize(size);
    ctx.clearRect(0, 0, CELL_WIDTH, CELL_HEIGHT);
    const metrics = ctx.measureText(String(digit));
    const inkCenter = (metrics.actualBoundingBoxRight - metrics.actualBoundingBoxLeft) / 2;
    ctx.fillText(String(digit), CELL_WIDTH / 2 - inkCenter, CELL_HEIGHT / 2 + UNIT / 2);
    const pixels = ctx.getImageData(0, 0, CELL_WIDTH, CELL_HEIGHT).data;

    const outer = new Float64Array(CELL_WIDTH * CELL_HEIGHT);
    const inner = new Float64Array(CELL_WIDTH * CELL_HEIGHT);
    for (let i = 0; i < outer.length; i++) {
      const a = pixels[i * 4 + 3] / 255;
      outer[i] = a === 1 ? 0 : a === 0 ? FAR : Math.max(0, 0.5 - a) ** 2;
      inner[i] = a === 1 ? FAR : a === 0 ? 0 : Math.max(0, a - 0.5) ** 2;
    }
    transform(outer);
    transform(inner);
    const distance = outer.map((value, i) => Math.sqrt(value) - Math.sqrt(inner[i]));
    soften(distance, 1);
    soften(distance, CELL_WIDTH);
    for (let i = 0; i < outer.length; i++) {
      const row = Math.floor(i / CELL_WIDTH);
      atlas[row * CELL_WIDTH * 10 + digit * CELL_WIDTH + (i % CELL_WIDTH)] = toHalf(distance[i] / UNIT);
    }
  }
  return atlas;
}
