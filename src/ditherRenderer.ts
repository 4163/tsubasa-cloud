export type DitherCanvasVariant = 'home-top' | 'home-bottom' | 'policy';

export interface DitherSurfaceCache {
  width: number;
  height: number;
  docLeft: number;
  docTop: number;
  rectWidth: number;
  rectHeight: number;
  isDark: boolean;
  variant: DitherCanvasVariant;
  capPolicyEdge: boolean;
  image: ImageData | null;
  buf32: Uint32Array | null;
  ditherMap: Uint8Array;
}

const BAYER_4X4: readonly (readonly number[])[] = [
  [-0.5, 0.0, -0.375, 0.125],
  [0.25, -0.25, 0.375, -0.125],
  [-0.3125, 0.1875, -0.4375, 0.0625],
  [0.4375, -0.0625, 0.3125, -0.1875],
];

function packRgba(r: number, g: number, b: number): number {
  return ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

const LIGHT_PALETTE_32 = new Uint32Array([
  packRgba(255, 255, 255),
  packRgba(242, 246, 242),
  packRgba(227, 236, 230),
  packRgba(206, 220, 211),
]);

const DARK_PALETTE_32 = new Uint32Array([
  packRgba(11, 20, 18),
  packRgba(18, 33, 29),
  packRgba(22, 45, 38),
  packRgba(41, 65, 56),
]);

const POLICY_LIGHT_PALETTE_32 = new Uint32Array([
  packRgba(255, 255, 255),
  packRgba(242, 246, 242),
  packRgba(228, 237, 231),
  packRgba(212, 225, 217),
  packRgba(191, 209, 198),
  packRgba(170, 191, 177),
]);

const POLICY_DARK_PALETTE_32 = new Uint32Array([
  packRgba(16, 29, 25),
  packRgba(20, 37, 32),
  packRgba(28, 52, 44),
  packRgba(41, 65, 56),
  packRgba(45, 77, 66),
  packRgba(51, 86, 74),
]);

const HOME_BOTTOM_LIGHT_PALETTE_32 = new Uint32Array([
  packRgba(206, 220, 211),
  packRgba(188, 205, 194),
  packRgba(170, 191, 177),
]);

const HOME_BOTTOM_DARK_PALETTE_32 = new Uint32Array([
  packRgba(41, 65, 56),
  packRgba(32, 55, 47),
  packRgba(23, 43, 36),
]);

const PIXEL_SCALE = 3;

export function createDitherSurfaceCache(): DitherSurfaceCache {
  return {
    width: 0,
    height: 0,
    docLeft: 0,
    docTop: 0,
    rectWidth: 0,
    rectHeight: 0,
    isDark: false,
    variant: 'home-top',
    capPolicyEdge: false,
    image: null,
    buf32: null,
    ditherMap: new Uint8Array(0),
  };
}

function clampIndex(value: number, maxIndex: number): number {
  return value < 0 ? 0 : value > maxIndex ? maxIndex : value;
}

function selectPalette(variant: DitherCanvasVariant, isDark: boolean): Uint32Array {
  if (variant === 'home-bottom') {
    return isDark ? HOME_BOTTOM_DARK_PALETTE_32 : HOME_BOTTOM_LIGHT_PALETTE_32;
  }
  if (variant === 'policy') {
    return isDark ? POLICY_DARK_PALETTE_32 : POLICY_LIGHT_PALETTE_32;
  }
  return isDark ? DARK_PALETTE_32 : LIGHT_PALETTE_32;
}

export function renderDither(
  canvas: HTMLCanvasElement,
  cache: DitherSurfaceCache,
  isDark: boolean,
  variant: DitherCanvasVariant,
  capPolicyEdge: boolean,
): void {
  const rect = canvas.getBoundingClientRect();
  cache.docLeft = rect.left + window.scrollX;
  cache.docTop = rect.top + window.scrollY;
  cache.rectWidth = rect.width;
  cache.rectHeight = rect.height;

  const width = Math.max(1, Math.ceil(rect.width / PIXEL_SCALE));
  const height = Math.max(1, Math.ceil(rect.height / PIXEL_SCALE));

  if (
    cache.image !== null &&
    cache.width === width &&
    cache.height === height &&
    cache.isDark === isDark &&
    cache.variant === variant &&
    cache.capPolicyEdge === capPolicyEdge
  ) {
    return;
  }

  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  let image = cache.image;
  let buf32 = cache.buf32;
  if (!image || !buf32 || cache.width !== width || cache.height !== height) {
    image = ctx.createImageData(width, height);
    buf32 = new Uint32Array(image.data.buffer);
    cache.image = image;
    cache.buf32 = buf32;
  }

  const pixelCount = width * height;
  if (cache.ditherMap.length !== pixelCount) {
    cache.ditherMap = new Uint8Array(pixelCount);
  }
  const { ditherMap } = cache;

  cache.width = width;
  cache.height = height;
  cache.isDark = isDark;
  cache.variant = variant;
  cache.capPolicyEdge = capPolicyEdge;

  const palette = selectPalette(variant, isDark);
  const maxIndex = palette.length - 1;
  const policyMaxIndex = capPolicyEdge && maxIndex > 0 ? maxIndex - 1 : maxIndex;
  const invW = width > 1 ? 1 / (width - 1) : 0;
  const invH = height > 1 ? 1 / (height - 1) : 0;

  let offset = 0;
  for (let y = 0; y < height; y++) {
    const ny = y * invH;
    const bayerRow = BAYER_4X4[y & 3];
    for (let x = 0; x < width; x++, offset++) {
      const nx = x * invW;
      const threshold = bayerRow[x & 3];
      let baseIndex: number;
      let index: number;

      if (variant === 'policy') {
        const distFromLeft = Math.hypot((nx + 0.14) * 1.15, (ny - 0.5) * 0.92);
        const leftArc = 0.72 * Math.exp(-distFromLeft * distFromLeft * 2.0);
        const rightOpen = Math.pow(1 - nx, 1.6);
        const dy = (ny - 0.5) * 1.12;
        const outerCorner = rightOpen * (0.28 + dy * dy * 1.35);
        const farLeftBoost = nx < 0.25 ? 0.24 * Math.pow(1 - nx / 0.25, 2) : 0;
        const scaled = (0.04 + leftArc + outerCorner + farLeftBoost) * 4;
        baseIndex = clampIndex(Math.round(scaled), policyMaxIndex);
        index = clampIndex(Math.round(scaled + threshold * 0.9), policyMaxIndex);
      } else {
        let value: number;
        if (variant === 'home-bottom') {
          const dx = nx - 0.5;
          const radial = Math.abs(dx) * 0.42;
          const vertical = Math.max(0, (ny - 0.04) / 0.96);
          value = vertical * 0.82 + radial * vertical * 0.55;
        } else {
          const dx = nx - 0.5;
          const dy = ny - 0.15;
          const dist = Math.hypot(dx * 1.15, dy * 1.35);
          value = 0.12 + dist * 0.72 + ny * 0.16;
        }

        if (value < 0) value = 0;
        else if (value > 1) value = 1;

        const scaled = value * maxIndex;
        baseIndex = clampIndex(Math.round(scaled), maxIndex);
        index = clampIndex(Math.round(scaled + threshold * 0.9), maxIndex);
      }

      ditherMap[offset] = index !== baseIndex ? 1 : 0;
      buf32[offset] = palette[index];
    }
  }

  ctx.putImageData(image, 0, 0);
}
