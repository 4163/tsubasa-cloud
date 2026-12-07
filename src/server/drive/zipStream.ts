import { crc32 } from 'node:zlib';

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const UINT16_MAX_BIG = 0xffffn;
const UINT32_MAX_BIG = 0xffffffffn;

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_DATA_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;
const SIG_EOCD = 0x06054b50;

const EXTRA_ZIP64_TAG = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const COMPRESSION_STORE = 0;

const UNIX_HOST_SHIFT = 3 << 8;
const VERSION_20 = 20;
const VERSION_45 = 45;

// UNIX drwxr-xr-x + MS-DOS directory attribute (0x10)
const EXTERNAL_ATTR_DIRECTORY = ((0o040755 << 16) | 0x10) >>> 0;
// UNIX -rw-r--r--
const EXTERNAL_ATTR_FILE = (0o100644 << 16) >>> 0;

const LOCAL_HEADER_FIXED_BYTES = 30;
const LOCAL_ZIP64_EXTRA_BYTES = 20;
const DATA_DESCRIPTOR_32_BYTES = 16;
const DATA_DESCRIPTOR_64_BYTES = 24;
const CD_HEADER_FIXED_BYTES = 46;
const ZIP64_EOCD_BYTES = 56;
const ZIP64_EOCD_LOCATOR_BYTES = 20;
const EOCD_BYTES = 22;
const CD_FLUSH_BATCH_BYTES = 64 * 1024;

export interface ZipStreamEntry {
  zipPath: string;
  kind: 'file' | 'directory';
  sizeBytes: number;
  mtime?: Date | number;
}

export interface PlannedZipEntry<T extends ZipStreamEntry = ZipStreamEntry> {
  source: T;
  nameBuf: Buffer;
  kind: 'file' | 'directory';
  sizeBytes: number;
  dosTime: number;
  dosDate: number;
  isDataDescriptor: boolean;
  needsLocalZip64: boolean;
  localHeaderOffset: bigint;
  localHeaderSize: number;
  dataDescriptorSize: number;
  cdNeedsUncomp64: boolean;
  cdNeedsComp64: boolean;
  cdNeedsOffset64: boolean;
  cdExtraSize: number;
  cdHeaderSize: number;
  cdVersionNeeded: number;
}

export interface ZipArchivePlan<T extends ZipStreamEntry = ZipStreamEntry> {
  entries: PlannedZipEntry<T>[];
  centralDirOffset: bigint;
  centralDirSize: bigint;
  needsZip64Eocd: boolean;
  contentLengthBigInt: bigint;
  contentLength: number;
}

function normalizeEntryZipPath(zipPath: string, kind: 'file' | 'directory'): string {
  const cleaned = zipPath.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned) {
    throw new Error('ZIP entry path cannot be empty');
  }
  return kind === 'directory' ? `${cleaned}/` : cleaned;
}

function encodeDosDateTime(mtime?: Date | number): { dosTime: number; dosDate: number } {
  const date =
    mtime instanceof Date
      ? mtime
      : typeof mtime === 'number' && Number.isFinite(mtime)
        ? new Date(mtime)
        : new Date();

  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Pre-computes exact ZIP64 STORE header offsets and total archive byte length
 * before streaming byte 0 so responses carry an exact Content-Length.
 */
export function calculateZipLayout<T extends ZipStreamEntry>(entries: readonly T[]): ZipArchivePlan<T> {
  const planned: PlannedZipEntry<T>[] = [];
  let offset = 0n;
  let centralDirSize = 0n;
  let anyEntryUsedZip64 = false;

  for (const source of entries) {
    const sizeBytes = source.kind === 'directory' ? 0 : source.sizeBytes;
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      throw new RangeError(`Invalid ZIP entry sizeBytes (${sizeBytes}) for "${source.zipPath}"`);
    }

    const normalizedName = normalizeEntryZipPath(source.zipPath, source.kind);
    const nameBuf = Buffer.from(normalizedName, 'utf8');
    if (nameBuf.byteLength > UINT16_MAX) {
      throw new RangeError(`ZIP entry path exceeds 65535 UTF-8 bytes: "${normalizedName}"`);
    }

    const { dosTime, dosDate } = encodeDosDateTime(source.mtime);
    const isDataDescriptor = source.kind === 'file' && sizeBytes > 0;
    const needsLocalZip64 = isDataDescriptor && sizeBytes >= UINT32_MAX;
    const localExtraSize = needsLocalZip64 ? LOCAL_ZIP64_EXTRA_BYTES : 0;
    const localHeaderSize = LOCAL_HEADER_FIXED_BYTES + nameBuf.byteLength + localExtraSize;
    const dataDescriptorSize = isDataDescriptor
      ? needsLocalZip64
        ? DATA_DESCRIPTOR_64_BYTES
        : DATA_DESCRIPTOR_32_BYTES
      : 0;

    const localHeaderOffset = offset;
    offset += BigInt(localHeaderSize) + BigInt(sizeBytes) + BigInt(dataDescriptorSize);

    const cdNeedsUncomp64 = sizeBytes >= UINT32_MAX;
    const cdNeedsComp64 = sizeBytes >= UINT32_MAX;
    const cdNeedsOffset64 = localHeaderOffset >= UINT32_MAX_BIG;
    const cdZip64PayloadSize =
      (cdNeedsUncomp64 ? 8 : 0) + (cdNeedsComp64 ? 8 : 0) + (cdNeedsOffset64 ? 8 : 0);
    const cdExtraSize = cdZip64PayloadSize > 0 ? 4 + cdZip64PayloadSize : 0;
    const cdHeaderSize = CD_HEADER_FIXED_BYTES + nameBuf.byteLength + cdExtraSize;
    const cdVersionNeeded = needsLocalZip64 || cdExtraSize > 0 ? VERSION_45 : VERSION_20;

    if (needsLocalZip64 || cdExtraSize > 0) {
      anyEntryUsedZip64 = true;
    }

    centralDirSize += BigInt(cdHeaderSize);
    planned.push({
      source,
      nameBuf,
      kind: source.kind,
      sizeBytes,
      dosTime,
      dosDate,
      isDataDescriptor,
      needsLocalZip64,
      localHeaderOffset,
      localHeaderSize,
      dataDescriptorSize,
      cdNeedsUncomp64,
      cdNeedsComp64,
      cdNeedsOffset64,
      cdExtraSize,
      cdHeaderSize,
      cdVersionNeeded,
    });
  }

  const centralDirOffset = offset;
  const entryCount = BigInt(planned.length);
  const needsZip64Eocd =
    anyEntryUsedZip64 ||
    entryCount >= UINT16_MAX_BIG ||
    centralDirSize >= UINT32_MAX_BIG ||
    centralDirOffset >= UINT32_MAX_BIG;

  const trailerSize = BigInt((needsZip64Eocd ? ZIP64_EOCD_BYTES + ZIP64_EOCD_LOCATOR_BYTES : 0) + EOCD_BYTES);
  const contentLengthBigInt = centralDirOffset + centralDirSize + trailerSize;

  return {
    entries: planned,
    centralDirOffset,
    centralDirSize,
    needsZip64Eocd,
    contentLengthBigInt,
    contentLength: Number(contentLengthBigInt),
  };
}

export function calculateZipContentLength(entries: readonly ZipStreamEntry[]): number {
  return calculateZipLayout(entries).contentLength;
}

export function buildLocalFileHeader(entry: PlannedZipEntry): Buffer {
  const buf = Buffer.allocUnsafe(entry.localHeaderSize);
  const flags = entry.isDataDescriptor ? FLAG_UTF8 | FLAG_DATA_DESCRIPTOR : FLAG_UTF8;
  const versionNeeded = entry.needsLocalZip64 ? VERSION_45 : VERSION_20;
  const localExtraSize = entry.needsLocalZip64 ? LOCAL_ZIP64_EXTRA_BYTES : 0;
  const sizeField = entry.needsLocalZip64 ? UINT32_MAX : 0;

  buf.writeUInt32LE(SIG_LOCAL_FILE_HEADER, 0);
  buf.writeUInt16LE(versionNeeded, 4);
  buf.writeUInt16LE(flags, 6);
  buf.writeUInt16LE(COMPRESSION_STORE, 8);
  buf.writeUInt16LE(entry.dosTime, 10);
  buf.writeUInt16LE(entry.dosDate, 12);
  buf.writeUInt32LE(0, 14);
  buf.writeUInt32LE(sizeField, 18);
  buf.writeUInt32LE(sizeField, 22);
  buf.writeUInt16LE(entry.nameBuf.byteLength, 26);
  buf.writeUInt16LE(localExtraSize, 28);
  entry.nameBuf.copy(buf, LOCAL_HEADER_FIXED_BYTES);

  if (entry.needsLocalZip64) {
    const extraOffset = LOCAL_HEADER_FIXED_BYTES + entry.nameBuf.byteLength;
    buf.writeUInt16LE(EXTRA_ZIP64_TAG, extraOffset);
    buf.writeUInt16LE(16, extraOffset + 2);
    buf.writeBigUInt64LE(0n, extraOffset + 4);
    buf.writeBigUInt64LE(0n, extraOffset + 12);
  }

  return buf;
}

export function buildDataDescriptor(crcValue: number, sizeBytes: number, isZip64: boolean): Buffer {
  if (isZip64) {
    const buf = Buffer.allocUnsafe(DATA_DESCRIPTOR_64_BYTES);
    const sizeBig = BigInt(sizeBytes);
    buf.writeUInt32LE(SIG_DATA_DESCRIPTOR, 0);
    buf.writeUInt32LE(crcValue >>> 0, 4);
    buf.writeBigUInt64LE(sizeBig, 8);
    buf.writeBigUInt64LE(sizeBig, 16);
    return buf;
  }

  const buf = Buffer.allocUnsafe(DATA_DESCRIPTOR_32_BYTES);
  buf.writeUInt32LE(SIG_DATA_DESCRIPTOR, 0);
  buf.writeUInt32LE(crcValue >>> 0, 4);
  buf.writeUInt32LE(sizeBytes >>> 0, 8);
  buf.writeUInt32LE(sizeBytes >>> 0, 12);
  return buf;
}

export function buildCentralDirectoryHeader(entry: PlannedZipEntry, crcValue: number): Buffer {
  const buf = Buffer.allocUnsafe(entry.cdHeaderSize);
  const flags = entry.isDataDescriptor ? FLAG_UTF8 | FLAG_DATA_DESCRIPTOR : FLAG_UTF8;
  const versionMadeBy = UNIX_HOST_SHIFT | entry.cdVersionNeeded;
  const externalAttrs = entry.kind === 'directory' ? EXTERNAL_ATTR_DIRECTORY : EXTERNAL_ATTR_FILE;

  buf.writeUInt32LE(SIG_CENTRAL_DIR_HEADER, 0);
  buf.writeUInt16LE(versionMadeBy, 4);
  buf.writeUInt16LE(entry.cdVersionNeeded, 6);
  buf.writeUInt16LE(flags, 8);
  buf.writeUInt16LE(COMPRESSION_STORE, 10);
  buf.writeUInt16LE(entry.dosTime, 12);
  buf.writeUInt16LE(entry.dosDate, 14);
  buf.writeUInt32LE(crcValue >>> 0, 16);
  buf.writeUInt32LE(entry.cdNeedsComp64 ? UINT32_MAX : entry.sizeBytes >>> 0, 20);
  buf.writeUInt32LE(entry.cdNeedsUncomp64 ? UINT32_MAX : entry.sizeBytes >>> 0, 24);
  buf.writeUInt16LE(entry.nameBuf.byteLength, 28);
  buf.writeUInt16LE(entry.cdExtraSize, 30);
  buf.writeUInt16LE(0, 32);
  buf.writeUInt16LE(0, 34);
  buf.writeUInt16LE(0, 36);
  buf.writeUInt32LE(externalAttrs, 38);
  buf.writeUInt32LE(entry.cdNeedsOffset64 ? UINT32_MAX : Number(entry.localHeaderOffset) >>> 0, 42);
  entry.nameBuf.copy(buf, CD_HEADER_FIXED_BYTES);

  if (entry.cdExtraSize > 0) {
    let cursor = CD_HEADER_FIXED_BYTES + entry.nameBuf.byteLength;
    buf.writeUInt16LE(EXTRA_ZIP64_TAG, cursor);
    buf.writeUInt16LE(entry.cdExtraSize - 4, cursor + 2);
    cursor += 4;

    // APPNOTE.TXT §4.5.3 mandates strict field order: uncompressed, compressed, localHeaderOffset.
    if (entry.cdNeedsUncomp64) {
      buf.writeBigUInt64LE(BigInt(entry.sizeBytes), cursor);
      cursor += 8;
    }
    if (entry.cdNeedsComp64) {
      buf.writeBigUInt64LE(BigInt(entry.sizeBytes), cursor);
      cursor += 8;
    }
    if (entry.cdNeedsOffset64) {
      buf.writeBigUInt64LE(entry.localHeaderOffset, cursor);
    }
  }

  return buf;
}

export function buildEndRecords(plan: ZipArchivePlan): Buffer {
  const totalBytes = (plan.needsZip64Eocd ? ZIP64_EOCD_BYTES + ZIP64_EOCD_LOCATOR_BYTES : 0) + EOCD_BYTES;
  const buf = Buffer.allocUnsafe(totalBytes);
  const entryCount = BigInt(plan.entries.length);
  let cursor = 0;

  if (plan.needsZip64Eocd) {
    const zip64EocdOffset = plan.centralDirOffset + plan.centralDirSize;

    buf.writeUInt32LE(SIG_ZIP64_EOCD, cursor);
    buf.writeBigUInt64LE(44n, cursor + 4);
    buf.writeUInt16LE(UNIX_HOST_SHIFT | VERSION_45, cursor + 12);
    buf.writeUInt16LE(VERSION_45, cursor + 14);
    buf.writeUInt32LE(0, cursor + 16);
    buf.writeUInt32LE(0, cursor + 20);
    buf.writeBigUInt64LE(entryCount, cursor + 24);
    buf.writeBigUInt64LE(entryCount, cursor + 32);
    buf.writeBigUInt64LE(plan.centralDirSize, cursor + 40);
    buf.writeBigUInt64LE(plan.centralDirOffset, cursor + 48);
    cursor += ZIP64_EOCD_BYTES;

    buf.writeUInt32LE(SIG_ZIP64_EOCD_LOCATOR, cursor);
    buf.writeUInt32LE(0, cursor + 4);
    buf.writeBigUInt64LE(zip64EocdOffset, cursor + 8);
    buf.writeUInt32LE(1, cursor + 16);
    cursor += ZIP64_EOCD_LOCATOR_BYTES;
  }

  const eocdCount = entryCount >= UINT16_MAX_BIG ? UINT16_MAX : Number(entryCount);
  const eocdCdSize = plan.centralDirSize >= UINT32_MAX_BIG ? UINT32_MAX : Number(plan.centralDirSize);
  const eocdCdOffset = plan.centralDirOffset >= UINT32_MAX_BIG ? UINT32_MAX : Number(plan.centralDirOffset);

  buf.writeUInt32LE(SIG_EOCD, cursor);
  buf.writeUInt16LE(0, cursor + 4);
  buf.writeUInt16LE(0, cursor + 6);
  buf.writeUInt16LE(eocdCount, cursor + 8);
  buf.writeUInt16LE(eocdCount, cursor + 10);
  buf.writeUInt32LE(eocdCdSize, cursor + 12);
  buf.writeUInt32LE(eocdCdOffset, cursor + 16);
  buf.writeUInt16LE(0, cursor + 20);

  return buf;
}

export type OpenZipFileStreamFn<T extends ZipStreamEntry> = (
  entry: T,
  signal: AbortSignal
) => Promise<ReadableStream<Uint8Array>>;

/**
 * Streams a ZIP64 STORE archive chunk-by-chunk with strict pull backpressure,
 * zero disk temp files, and on-the-fly Node 22 native CRC32 calculation.
 */
export function createStreamingZip<T extends ZipStreamEntry>(
  plan: ZipArchivePlan<T>,
  openFileStream: OpenZipFileStreamFn<T>,
  externalSignal?: AbortSignal
): ReadableStream<Uint8Array> {
  const internalAbort = new AbortController();
  const onExternalAbort = () => {
    internalAbort.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      internalAbort.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const cleanupSignalListener = () => {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  async function* generateChunks(): AsyncGenerator<Uint8Array, void, void> {
    const signal = internalAbort.signal;
    const entryCrcs = new Uint32Array(plan.entries.length);

    try {
      for (let i = 0; i < plan.entries.length; i++) {
        if (signal.aborted) {
          throw signal.reason ?? new DOMException('ZIP stream aborted', 'AbortError');
        }

        const entry = plan.entries[i];
        yield buildLocalFileHeader(entry);

        if (entry.kind === 'directory' || entry.sizeBytes === 0) {
          entryCrcs[i] = 0;
          continue;
        }

        const fileStream = await openFileStream(entry.source, signal);
        const reader = fileStream.getReader();
        let runningCrc = 0;
        let bytesRead = 0;
        let completed = false;
        const onStreamAbort = () => {
          void reader.cancel(signal.reason).catch(() => {});
        };
        if (signal.aborted) {
          onStreamAbort();
        } else {
          signal.addEventListener('abort', onStreamAbort, { once: true });
        }

        try {
          while (true) {
            if (signal.aborted) {
              throw signal.reason ?? new DOMException('ZIP stream aborted', 'AbortError');
            }

            const { done, value } = await reader.read();
            if (signal.aborted) {
              throw signal.reason ?? new DOMException('ZIP stream aborted', 'AbortError');
            }
            if (done) {
              completed = true;
              break;
            }
            if (!value || value.byteLength === 0) {
              continue;
            }

            bytesRead += value.byteLength;
            if (bytesRead > entry.sizeBytes) {
              throw new Error(
                `ZIP entry "${entry.source.zipPath}" exceeded declared size (${entry.sizeBytes} bytes)`
              );
            }

            runningCrc = crc32(value, runningCrc);
            yield value;
          }
        } finally {
          signal.removeEventListener('abort', onStreamAbort);
          if (!completed) {
            await reader.cancel().catch(() => {});
          }
          reader.releaseLock();
        }

        if (bytesRead !== entry.sizeBytes) {
          throw new Error(
            `ZIP entry "${entry.source.zipPath}" ended early: expected ${entry.sizeBytes} bytes, received ${bytesRead}`
          );
        }

        const finalCrc = runningCrc >>> 0;
        entryCrcs[i] = finalCrc;
        yield buildDataDescriptor(finalCrc, entry.sizeBytes, entry.needsLocalZip64);
      }

      const cdBatch: Buffer[] = [];
      let cdBatchBytes = 0;

      for (let i = 0; i < plan.entries.length; i++) {
        if (signal.aborted) {
          throw signal.reason ?? new DOMException('ZIP stream aborted', 'AbortError');
        }
        const cdHeader = buildCentralDirectoryHeader(plan.entries[i], entryCrcs[i]);
        cdBatch.push(cdHeader);
        cdBatchBytes += cdHeader.byteLength;

        if (cdBatchBytes >= CD_FLUSH_BATCH_BYTES) {
          yield Buffer.concat(cdBatch, cdBatchBytes);
          cdBatch.length = 0;
          cdBatchBytes = 0;
        }
      }

      if (cdBatch.length > 0) {
        yield Buffer.concat(cdBatch, cdBatchBytes);
      }

      if (signal.aborted) {
        throw signal.reason ?? new DOMException('ZIP stream aborted', 'AbortError');
      }

      yield buildEndRecords(plan);
    } finally {
      cleanupSignalListener();
    }
  }

  const generator = generateChunks();
  let streamCancelled = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await generator.next();
        if (streamCancelled) {
          return;
        }
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (err) {
        if (!streamCancelled) {
          controller.error(err);
        }
      }
    },
    async cancel(reason) {
      streamCancelled = true;
      if (!internalAbort.signal.aborted) {
        internalAbort.abort(reason);
      }
      await generator.return().catch(() => {});
      cleanupSignalListener();
    },
  });
}
