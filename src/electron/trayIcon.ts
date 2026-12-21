import fs from 'node:fs';
import { nativeImage, type NativeImage } from 'electron';

const TRAY_ICON_SPECS: ReadonlyArray<{ scaleFactor: number; size: number }> = [
  { scaleFactor: 1, size: 16 },
  { scaleFactor: 1.25, size: 20 },
  { scaleFactor: 1.5, size: 24 },
  { scaleFactor: 2, size: 32 },
];

export function readIcoPngFrames(icoPath: string): Map<number, Buffer> {
  const frames = new Map<number, Buffer>();
  let buf: Buffer;
  try {
    buf = fs.readFileSync(icoPath);
  } catch {
    return frames;
  }

  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) {
    return frames;
  }

  const count = buf.readUInt16LE(4);
  if (buf.length < 6 + count * 16) {
    return frames;
  }

  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16;
    const widthByte = buf.readUInt8(entryOffset);
    const width = widthByte === 0 ? 256 : widthByte;
    const size = buf.readUInt32LE(entryOffset + 8);
    const offset = buf.readUInt32LE(entryOffset + 12);

    if (size < 8 || offset + size > buf.length) {
      continue;
    }
    if (
      buf[offset] === 0x89 &&
      buf[offset + 1] === 0x50 &&
      buf[offset + 2] === 0x4e &&
      buf[offset + 3] === 0x47
    ) {
      frames.set(width, buf.subarray(offset, offset + size));
    }
  }

  return frames;
}

export function createTrayIcon(
  icoFrames: Map<number, Buffer>,
  fallbackIconPath: string
): NativeImage {
  if (TRAY_ICON_SPECS.every(({ size }) => icoFrames.has(size))) {
    const icon = nativeImage.createEmpty();
    for (const { scaleFactor, size } of TRAY_ICON_SPECS) {
      const buffer = icoFrames.get(size)!;
      icon.addRepresentation({ scaleFactor, width: size, height: size, buffer });
    }
    return icon;
  }

  return nativeImage.createFromPath(fallbackIconPath);
}
