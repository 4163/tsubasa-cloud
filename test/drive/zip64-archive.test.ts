import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import { readBoundedErrorBody } from '../../src/server/drive/transfers/downloadErrorBody.js';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';
import {
  startFakeDriveServer,
  type FakeDriveAccountHandle,
  type FakeDriveServer,
} from '../helpers/fakeDriveServer.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

describe('Drive download error bodies', () => {
  it('stops and cancels at the byte limit without waiting for another chunk', { timeout: 1_000 }, async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.alloc(64 * 1024, 0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const text = await readBoundedErrorBody(new Response(body));
    assert.equal(text, 'a'.repeat(64 * 1024));
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });

  it('truncates oversized chunks and preserves smaller JSON error bodies', async () => {
    const largeBody = 'b'.repeat(80 * 1024);
    assert.equal(await readBoundedErrorBody(new Response(largeBody)), largeBody.slice(0, 64 * 1024));
    const errorBody = JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } });
    assert.equal(await readBoundedErrorBody(new Response(errorBody)), errorBody);
  });

  it('cancels a pending read and rejects with the abort reason', { timeout: 1_000 }, async () => {
    const controller = new AbortController();
    const reason = new Error('download disconnected');
    let cancelReason: unknown;
    const body = new ReadableStream<Uint8Array>({
      cancel(value) {
        cancelReason = value;
      },
    });
    const read = readBoundedErrorBody(new Response(body), controller.signal);
    controller.abort(reason);
    await assert.rejects(read, (err) => err === reason);
    assert.equal(cancelReason, reason);
    assert.equal(body.locked, false);
  });
});

async function collectWebStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function collectNodeStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

interface ParsedYauzlEntry {
  fileName: string;
  generalPurposeBitFlag: number;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  relativeOffsetOfLocalHeader: number;
  versionNeededToExtract: number;
  extraFields: Array<{ id: number; data: Buffer }>;
  localFileHeader: yauzl.LocalFileHeader;
  data: Buffer | null;
}

async function extractAllFromBuffer(buf: Buffer): Promise<{
  entryCount: number;
  entries: ParsedYauzlEntry[];
}> {
  const zipfile = await yauzl.fromBufferPromise(buf, {
    validateEntrySizes: true,
    strictFileNames: true,
  });
  const entries: ParsedYauzlEntry[] = [];
  try {
    for await (const entry of zipfile.eachEntry()) {
      const localFileHeader = await zipfile.readLocalFileHeaderPromise(entry);
      const isDir = entry.fileName.endsWith('/');
      let data: Buffer | null = null;
      if (!isDir) {
        const rs = await zipfile.openReadStreamPromise(entry);
        data = await collectNodeStream(rs);
      }
      entries.push({
        fileName: entry.fileName,
        generalPurposeBitFlag: entry.generalPurposeBitFlag,
        compressionMethod: entry.compressionMethod,
        crc32: entry.crc32,
        compressedSize: entry.compressedSize,
        uncompressedSize: entry.uncompressedSize,
        relativeOffsetOfLocalHeader: entry.relativeOffsetOfLocalHeader,
        versionNeededToExtract: entry.versionNeededToExtract,
        extraFields: entry.extraFields,
        localFileHeader,
        data,
      });
    }
    return { entryCount: zipfile.entryCount, entries };
  } finally {
    zipfile.close();
  }
}

interface SparseSegment {
  offset: number;
  data: Buffer;
}

class SparseArchiveReader extends yauzl.RandomAccessReader {
  private readonly segments: readonly SparseSegment[];

  constructor(segments: readonly SparseSegment[]) {
    super();
    this.segments = segments;
  }

  override _readStreamForRange(start: number, end: number): PassThrough {
    const length = end - start;
    const out = Buffer.alloc(length);
    for (const seg of this.segments) {
      const segStart = seg.offset;
      const segEnd = seg.offset + seg.data.byteLength;
      if (segEnd <= start || segStart >= end) {
        continue;
      }
      const copyStart = Math.max(start, segStart);
      const copyEnd = Math.min(end, segEnd);
      seg.data.copy(out, copyStart - start, copyStart - segStart, copyEnd - segStart);
    }

    const stream = new PassThrough();
    setImmediate(() => {
      stream.end(out);
    });
    return stream;
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  description: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for condition: ${description}`);
}

describe('S2-6: ZIP64 streaming and archive download', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;

  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let getDriveDebugState: typeof import('../../src/server/drive/debugState.js').getDriveDebugState;
  let DownloadAuthError: typeof import('../../src/server/drive/transfers/downloadArchive.js').DownloadAuthError;
  let createDownloadArchiveTicket: typeof import('../../src/server/drive/transfers/downloadArchive.js').createDownloadArchiveTicket;
  let getDownloadArchiveTicket: typeof import('../../src/server/drive/transfers/downloadArchive.js').getDownloadArchiveTicket;
  let getDownloadArchiveDebugSnapshot: typeof import('../../src/server/drive/transfers/downloadArchive.js').getDownloadArchiveDebugSnapshot;
  let openDownloadArchiveStream: typeof import('../../src/server/drive/transfers/downloadArchive.js').openDownloadArchiveStream;
  let calculateZipLayout: typeof import('../../src/server/drive/transfers/zipStream.js').calculateZipLayout;
  let createStreamingZip: typeof import('../../src/server/drive/transfers/zipStream.js').createStreamingZip;
  let buildLocalFileHeader: typeof import('../../src/server/drive/transfers/zipStream.js').buildLocalFileHeader;
  let buildDataDescriptor: typeof import('../../src/server/drive/transfers/zipStream.js').buildDataDescriptor;
  let buildCentralDirectoryHeader: typeof import('../../src/server/drive/transfers/zipStream.js').buildCentralDirectoryHeader;
  let buildEndRecords: typeof import('../../src/server/drive/transfers/zipStream.js').buildEndRecords;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      },
    });

    const [authMod, debugMod, archiveMod, zipMod] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/transfers/downloadArchive.js'),
      import('../../src/server/drive/transfers/zipStream.js'),
    ]);

    authPool = authMod.authPool;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    getDriveDebugState = debugMod.getDriveDebugState;
    DownloadAuthError = archiveMod.DownloadAuthError;
    createDownloadArchiveTicket = archiveMod.createDownloadArchiveTicket;
    getDownloadArchiveTicket = archiveMod.getDownloadArchiveTicket;
    getDownloadArchiveDebugSnapshot = archiveMod.getDownloadArchiveDebugSnapshot;
    openDownloadArchiveStream = archiveMod.openDownloadArchiveStream;
    calculateZipLayout = zipMod.calculateZipLayout;
    createStreamingZip = zipMod.createStreamingZip;
    buildLocalFileHeader = zipMod.buildLocalFileHeader;
    buildDataDescriptor = zipMod.buildDataDescriptor;
    buildCentralDirectoryHeader = zipMod.buildCentralDirectoryHeader;
    buildEndRecords = zipMod.buildEndRecords;
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.rmSync(oauthDir, { recursive: true, force: true });
    fs.mkdirSync(oauthDir, { recursive: true });
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
  });

  function registerAccount(
    accountId: string,
    email: string,
    poolIdOrOptions:
      | number
      | { poolId?: number; expiredAccessToken?: boolean; skipTokens?: boolean; skipOauthFiles?: boolean } = 1
  ): FakeDriveAccountHandle {
    const opts = typeof poolIdOrOptions === 'number' ? { poolId: poolIdOrOptions } : poolIdOrOptions;
    const poolId = opts.poolId ?? 1;
    const handle = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes: QUOTA_15GB,
    });

    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.mkdirSync(oauthDir, { recursive: true });
    if (!opts.skipOauthFiles) {
      fs.writeFileSync(
        path.join(oauthDir, `${accountId}.json`),
        JSON.stringify({
          installed: {
            client_id: handle.clientId,
            client_secret: handle.clientSecret,
            redirect_uris: ['http://localhost:3001/api/auth/callback'],
          },
        }),
        'utf8'
      );
      if (!opts.skipTokens) {
        fs.writeFileSync(
          path.join(oauthDir, `${accountId}.tokens.json`),
          JSON.stringify({
            access_token: handle.accessToken,
            refresh_token: handle.refreshToken,
            expiry_date: opts.expiredAccessToken
              ? Date.now() - 60_000
              : Date.now() + 3_600_000,
          }),
          'utf8'
        );
      }
    }

    authPool.scan();

    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'idle')`
      )
      .run(accountId, handle.email, handle.displayName, poolId, handle.quotaLimitBytes, handle.rootFolderId);

    return handle;
  }

  function seedLocalFolder(poolId: number, virtualPath: string): string {
    const segments = virtualPath.split('/').filter(Boolean);
    let current = '';
    let parentId: string | null = null;
    for (const segment of segments) {
      current += `/${segment}`;
      const id = `${poolId}:${current}`;
      env.sqlite
        .prepare(
          `INSERT OR IGNORE INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(id, poolId, current, segment, parentId);
      parentId = id;
    }
    return `${poolId}:${virtualPath}`;
  }

  function seedLocalFile(opts: {
    id: string;
    accountId: string;
    driveFileId: string;
    virtualPath: string;
    sizeBytes: number;
    poolId?: number;
    mimeType?: string;
  }): void {
    const poolId = opts.poolId ?? 1;
    const dir = path.posix.dirname(opts.virtualPath);
    const folderId = dir === '/' || dir === '.' ? null : seedLocalFolder(poolId, dir);
    const name = path.posix.basename(opts.virtualPath);
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, trashed_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, NULL)`
      )
      .run(
        opts.id,
        poolId,
        opts.virtualPath,
        name,
        opts.sizeBytes,
        opts.mimeType ?? 'application/octet-stream',
        opts.accountId,
        opts.driveFileId,
        folderId
      );
  }

  it('streams real archive with files, empty files, nested folders, UTF-8 names, CRC32, and exact Content-Length', async () => {
    const acc = registerAccount('acc-zip-basic', 'zip-basic@example.com');
    const binaryPayload = crypto.randomBytes(128 * 1024 + 37);
    const utf8Payload = Buffer.from('日本語コンテンツ — Tsubasa~ Cloud archive verification 🚀\n', 'utf8');

    const remoteBin = fakeDrive.seedFile(acc.email, {
      name: 'binary.dat',
      parents: [acc.rootFolderId],
      content: binaryPayload,
    });
    const remoteUtf8 = fakeDrive.seedFile(acc.email, {
      name: 'レポート_2026_🚀.txt',
      parents: [acc.rootFolderId],
      content: utf8Payload,
    });
    const remoteEmpty = fakeDrive.seedFile(acc.email, {
      name: 'empty.bin',
      parents: [acc.rootFolderId],
      content: Buffer.alloc(0),
    });

    const rootFolderId = seedLocalFolder(1, '/ArchiveRoot');
    seedLocalFolder(1, '/ArchiveRoot/empty-subdir');
    seedLocalFolder(1, '/ArchiveRoot/日本語フォルダ');
    seedLocalFile({
      id: 'f-bin',
      accountId: acc.accountId,
      driveFileId: remoteBin.id,
      virtualPath: '/ArchiveRoot/nested/binary.dat',
      sizeBytes: binaryPayload.byteLength,
    });
    seedLocalFile({
      id: 'f-utf8',
      accountId: acc.accountId,
      driveFileId: remoteUtf8.id,
      virtualPath: '/ArchiveRoot/日本語フォルダ/レポート_2026_🚀.txt',
      sizeBytes: utf8Payload.byteLength,
    });
    seedLocalFile({
      id: 'f-empty',
      accountId: acc.accountId,
      driveFileId: remoteEmpty.id,
      virtualPath: '/ArchiveRoot/empty.bin',
      sizeBytes: 0,
    });

    const ticketSummary = await createDownloadArchiveTicket(1, [{ kind: 'folder', id: rootFolderId }]);
    assert.equal(ticketSummary.filename, 'ArchiveRoot.zip');
    assert.equal(ticketSummary.fileCount, 3);
    assert.equal(ticketSummary.folderCount, 4);
    assert.equal(ticketSummary.totalBytes, binaryPayload.byteLength + utf8Payload.byteLength);

    const ticket = getDownloadArchiveTicket(ticketSummary.ticket);
    assert.ok(ticket);

    const archiveBuf = await collectWebStream(openDownloadArchiveStream(ticket));
    assert.equal(archiveBuf.byteLength, ticket.contentLength, 'streamed archive must match Content-Length');

    const parsed = await extractAllFromBuffer(archiveBuf);
    assert.equal(parsed.entryCount, 7);

    const byName = new Map(parsed.entries.map((e) => [e.fileName, e]));
    assert.ok(byName.has('ArchiveRoot/'));
    assert.ok(byName.has('ArchiveRoot/empty-subdir/'));
    assert.ok(byName.has('ArchiveRoot/nested/'));
    assert.ok(byName.has('ArchiveRoot/日本語フォルダ/'));

    for (const entry of parsed.entries) {
      assert.equal(entry.compressionMethod, 0, `${entry.fileName} must use STORE compression`);
      assert.notEqual(
        entry.generalPurposeBitFlag & 0x0800,
        0,
        `${entry.fileName} must set UTF-8 general purpose bit 11`
      );
      assert.equal(
        entry.localFileHeader.generalPurposeBitFlag,
        entry.generalPurposeBitFlag,
        `${entry.fileName} LFH flags must match CD flags`
      );
    }

    const binEntry = byName.get('ArchiveRoot/nested/binary.dat');
    assert.ok(binEntry && binEntry.data);
    assert.deepEqual(binEntry.data, binaryPayload);
    assert.equal(binEntry.crc32, crc32(binaryPayload) >>> 0);
    assert.notEqual(binEntry.generalPurposeBitFlag & 0x0008, 0, 'non-empty file must use data descriptor');
    const binDdOffset = binEntry.localFileHeader.fileDataStart + binaryPayload.byteLength;
    assert.equal(archiveBuf.readUInt32LE(binDdOffset), 0x08074b50);
    assert.equal(archiveBuf.readUInt32LE(binDdOffset + 4), binEntry.crc32);
    assert.equal(archiveBuf.readUInt32LE(binDdOffset + 8), binaryPayload.byteLength);
    assert.equal(archiveBuf.readUInt32LE(binDdOffset + 12), binaryPayload.byteLength);

    const utf8Entry = byName.get('ArchiveRoot/日本語フォルダ/レポート_2026_🚀.txt');
    assert.ok(utf8Entry && utf8Entry.data);
    assert.deepEqual(utf8Entry.data, utf8Payload);
    assert.equal(utf8Entry.crc32, crc32(utf8Payload) >>> 0);

    const emptyEntry = byName.get('ArchiveRoot/empty.bin');
    assert.ok(emptyEntry && emptyEntry.data);
    assert.equal(emptyEntry.data.byteLength, 0);
    assert.equal(emptyEntry.crc32, 0);
    assert.equal(emptyEntry.generalPurposeBitFlag & 0x0008, 0, '0-byte file must not emit data descriptor');

    const mediaReqs = fakeDrive.getRequests({ method: 'GET', pathPrefix: '/drive/v3/files/' });
    assert.equal(
      mediaReqs.some((r) => r.path === `/drive/v3/files/${remoteEmpty.id}`),
      false,
      '0-byte file must not issue a Drive media download'
    );
  });

  it('sanitizes Windows-reserved names, illegal characters, and case-insensitive collisions cleanly', async () => {
    const acc = registerAccount('acc-zip-sanitize', 'zip-sanitize@example.com');

    const payloads: Record<string, Buffer> = {
      con: Buffer.from('content-of-CON-txt', 'utf8'),
      conCollision: Buffer.from('content-of-CON_-txt', 'utf8'),
      nul: Buffer.from('content-of-nul', 'utf8'),
      lpt1: Buffer.from('content-of-LPT1-log', 'utf8'),
      readmeUpper: Buffer.from('README-UPPER', 'utf8'),
      readmeLower: Buffer.from('readme-lower', 'utf8'),
      illegal: Buffer.from('illegal-chars-payload', 'utf8'),
      upperDirFile: Buffer.from('inside-Docs', 'utf8'),
      lowerDirFile: Buffer.from('inside-docs', 'utf8'),
    };

    const seedBoth = (id: string, virtualPath: string, content: Buffer) => {
      const remote = fakeDrive.seedFile(acc.email, {
        name: path.posix.basename(virtualPath),
        parents: [acc.rootFolderId],
        content,
      });
      seedLocalFile({
        id,
        accountId: acc.accountId,
        driveFileId: remote.id,
        virtualPath,
        sizeBytes: content.byteLength,
      });
      return id;
    };

    const conId = seedBoth('f-con', '/CON.txt', payloads.con);
    seedBoth('f-con-u', '/CON_.txt', payloads.conCollision);
    seedBoth('f-nul', '/nul', payloads.nul);
    seedBoth('f-lpt1', '/LPT1.log', payloads.lpt1);
    seedBoth('f-rm-upper', '/Readme.txt', payloads.readmeUpper);
    seedBoth('f-rm-lower', '/readme.txt', payloads.readmeLower);
    seedBoth('f-illegal', '/bad:name*?.txt', payloads.illegal);
    const docsUpperId = seedLocalFolder(1, '/Docs');
    const docsLowerId = seedLocalFolder(1, '/docs');
    seedBoth('f-dir-upper', '/Docs/item.txt', payloads.upperDirFile);
    seedBoth('f-dir-lower', '/docs/item.txt', payloads.lowerDirFile);

    const singleTicket = await createDownloadArchiveTicket(1, [{ kind: 'file', id: conId }]);
    assert.equal(singleTicket.filename, 'CON_.txt.zip');

    const multiSummary = await createDownloadArchiveTicket(1, [
      { kind: 'file', id: 'f-con' },
      { kind: 'file', id: 'f-con-u' },
      { kind: 'file', id: 'f-nul' },
      { kind: 'file', id: 'f-lpt1' },
      { kind: 'file', id: 'f-rm-upper' },
      { kind: 'file', id: 'f-rm-lower' },
      { kind: 'file', id: 'f-illegal' },
      { kind: 'folder', id: docsUpperId },
      { kind: 'folder', id: docsLowerId },
    ]);
    const ticket = getDownloadArchiveTicket(multiSummary.ticket);
    assert.ok(ticket);

    const archiveBuf = await collectWebStream(openDownloadArchiveStream(ticket));
    assert.equal(archiveBuf.byteLength, ticket.contentLength);

    const parsed = await extractAllFromBuffer(archiveBuf);
    const lowerNames = new Set<string>();
    const extractedPayloads: Buffer[] = [];

    for (const entry of parsed.entries) {
      const lower = entry.fileName.toLowerCase();
      assert.equal(lowerNames.has(lower), false, `case-insensitive collision detected for "${entry.fileName}"`);
      lowerNames.add(lower);

      const segments = entry.fileName.split('/').filter(Boolean);
      for (const seg of segments) {
        assert.equal(/[<>:"\\|?*\x00-\x1f\x7f]/.test(seg), false, `illegal char leaked into "${seg}"`);
        const dotIdx = seg.indexOf('.');
        const stem = dotIdx === -1 ? seg : seg.slice(0, dotIdx);
        assert.equal(WINDOWS_RESERVED_RE.test(stem), false, `Windows reserved stem leaked into "${seg}"`);
      }

      if (entry.data !== null) {
        assert.equal(entry.crc32, crc32(entry.data) >>> 0);
        extractedPayloads.push(entry.data);
      }
    }

    assert.equal(extractedPayloads.length, Object.keys(payloads).length);
    const expectedTexts = Object.values(payloads)
      .map((b) => b.toString('utf8'))
      .sort();
    const actualTexts = extractedPayloads.map((b) => b.toString('utf8')).sort();
    assert.deepEqual(actualTexts, expectedTexts);
  });

  it('produces APPNOTE 4.5.3 compliant ZIP64 layout >4 GiB matching Content-Length without 4 GiB RAM', async () => {
    const smallBeforeBytes = Buffer.from('hello-zip64', 'utf8');
    const tailAfterBytes = Buffer.from('tail-after-9gib!', 'utf8');
    const fiveGiBPlus = 5 * 1024 * 1024 * 1024 + 123;

    const entries = [
      { kind: 'file' as const, zipPath: 'small-before.txt', sizeBytes: smallBeforeBytes.byteLength },
      { kind: 'file' as const, zipPath: 'exact-uint32-max.bin', sizeBytes: UINT32_MAX },
      { kind: 'file' as const, zipPath: 'huge-5gib.bin', sizeBytes: fiveGiBPlus },
      { kind: 'directory' as const, zipPath: 'after-huge-dir', sizeBytes: 0 },
      { kind: 'file' as const, zipPath: 'after-huge-small.txt', sizeBytes: tailAfterBytes.byteLength },
    ];

    const plan = calculateZipLayout(entries);
    assert.equal(plan.needsZip64Eocd, true);
    assert.equal(BigInt(plan.contentLength), plan.contentLengthBigInt);
    assert.ok(plan.centralDirOffset > BigInt(UINT32_MAX));

    const [eSmallBefore, eBoundary, eHuge, eDirAfter, eTailAfter] = plan.entries;

    assert.equal(eSmallBefore.needsLocalZip64, false);
    assert.equal(eSmallBefore.cdExtraSize, 0);

    assert.equal(eBoundary.needsLocalZip64, true);
    assert.equal(eBoundary.cdNeedsUncomp64, true);
    assert.equal(eBoundary.cdNeedsComp64, true);
    assert.equal(eBoundary.cdNeedsOffset64, false);
    assert.equal(eBoundary.cdExtraSize, 20);
    assert.equal(eBoundary.dataDescriptorSize, 24);

    assert.equal(eHuge.needsLocalZip64, true);
    assert.equal(eHuge.cdNeedsUncomp64, true);
    assert.equal(eHuge.cdNeedsComp64, true);
    assert.equal(eHuge.cdNeedsOffset64, true);
    assert.equal(eHuge.cdExtraSize, 28);
    assert.equal(eHuge.dataDescriptorSize, 24);

    assert.equal(eDirAfter.needsLocalZip64, false);
    assert.equal(eDirAfter.cdNeedsUncomp64, false);
    assert.equal(eDirAfter.cdNeedsComp64, false);
    assert.equal(eDirAfter.cdNeedsOffset64, true);
    assert.equal(eDirAfter.cdExtraSize, 12);

    assert.equal(eTailAfter.needsLocalZip64, false);
    assert.equal(eTailAfter.cdNeedsUncomp64, false);
    assert.equal(eTailAfter.cdNeedsComp64, false);
    assert.equal(eTailAfter.cdNeedsOffset64, true);
    assert.equal(eTailAfter.cdExtraSize, 12);
    assert.equal(eTailAfter.dataDescriptorSize, 16);

    const syntheticCrcs = [
      crc32(smallBeforeBytes) >>> 0,
      0x11223344,
      0x55667788,
      0,
      crc32(tailAfterBytes) >>> 0,
    ];

    const segments: SparseSegment[] = [];
    let cursor = 0n;

    for (let i = 0; i < plan.entries.length; i++) {
      const entry = plan.entries[i];
      assert.equal(cursor, entry.localHeaderOffset, `entry ${i} offset must match layout`);

      const lfh = buildLocalFileHeader(entry);
      assert.equal(lfh.byteLength, entry.localHeaderSize);
      assert.equal(lfh.readUInt32LE(0), 0x04034b50);

      if (entry.needsLocalZip64) {
        assert.equal(lfh.readUInt16LE(4), 45, 'ZIP64 LFH version needed must be 4.5');
        assert.equal(lfh.readUInt32LE(18), UINT32_MAX);
        assert.equal(lfh.readUInt32LE(22), UINT32_MAX);
        const extraOff = 30 + entry.nameBuf.byteLength;
        assert.equal(lfh.readUInt16LE(extraOff), 0x0001);
        assert.equal(lfh.readUInt16LE(extraOff + 2), 16);
      }

      segments.push({ offset: Number(cursor), data: lfh });
      cursor += BigInt(lfh.byteLength);

      if (i === 0) {
        segments.push({ offset: Number(cursor), data: smallBeforeBytes });
      } else if (i === 4) {
        segments.push({ offset: Number(cursor), data: tailAfterBytes });
      }
      cursor += BigInt(entry.sizeBytes);

      if (entry.isDataDescriptor) {
        const dd = buildDataDescriptor(syntheticCrcs[i], entry.sizeBytes, entry.needsLocalZip64);
        assert.equal(dd.byteLength, entry.dataDescriptorSize);
        assert.equal(dd.readUInt32LE(0), 0x08074b50);
        assert.equal(dd.readUInt32LE(4), syntheticCrcs[i]);
        if (entry.needsLocalZip64) {
          assert.equal(dd.readBigUInt64LE(8), BigInt(entry.sizeBytes));
          assert.equal(dd.readBigUInt64LE(16), BigInt(entry.sizeBytes));
        } else {
          assert.equal(dd.readUInt32LE(8), entry.sizeBytes);
          assert.equal(dd.readUInt32LE(12), entry.sizeBytes);
        }
        segments.push({ offset: Number(cursor), data: dd });
        cursor += BigInt(dd.byteLength);
      }
    }

    assert.equal(cursor, plan.centralDirOffset, 'CD start offset must match layout');

    const cdBuffers: Buffer[] = [];
    for (let i = 0; i < plan.entries.length; i++) {
      const entry = plan.entries[i];
      const cd = buildCentralDirectoryHeader(entry, syntheticCrcs[i]);
      assert.equal(cd.byteLength, entry.cdHeaderSize);
      assert.equal(cd.readUInt32LE(0), 0x02014b50);

      if (entry.cdExtraSize > 0) {
        const extraStart = 46 + entry.nameBuf.byteLength;
        assert.equal(cd.readUInt16LE(extraStart), 0x0001);
        assert.equal(cd.readUInt16LE(extraStart + 2), entry.cdExtraSize - 4);
        let fieldCursor = extraStart + 4;
        if (entry.cdNeedsUncomp64) {
          assert.equal(cd.readUInt32LE(24), UINT32_MAX);
          assert.equal(cd.readBigUInt64LE(fieldCursor), BigInt(entry.sizeBytes));
          fieldCursor += 8;
        }
        if (entry.cdNeedsComp64) {
          assert.equal(cd.readUInt32LE(20), UINT32_MAX);
          assert.equal(cd.readBigUInt64LE(fieldCursor), BigInt(entry.sizeBytes));
          fieldCursor += 8;
        }
        if (entry.cdNeedsOffset64) {
          assert.equal(cd.readUInt32LE(42), UINT32_MAX);
          assert.equal(cd.readBigUInt64LE(fieldCursor), entry.localHeaderOffset);
          fieldCursor += 8;
        }
        assert.equal(fieldCursor, extraStart + entry.cdExtraSize);
      }

      cdBuffers.push(cd);
    }

    const cdCombined = Buffer.concat(cdBuffers);
    assert.equal(BigInt(cdCombined.byteLength), plan.centralDirSize);
    segments.push({ offset: Number(cursor), data: cdCombined });
    cursor += BigInt(cdCombined.byteLength);

    const endRecords = buildEndRecords(plan);
    assert.equal(endRecords.byteLength, 56 + 20 + 22);
    assert.equal(endRecords.readUInt32LE(0), 0x06064b50);
    assert.equal(endRecords.readBigUInt64LE(4), 44n);
    assert.equal(endRecords.readBigUInt64LE(24), BigInt(entries.length));
    assert.equal(endRecords.readBigUInt64LE(32), BigInt(entries.length));
    assert.equal(endRecords.readBigUInt64LE(40), plan.centralDirSize);
    assert.equal(endRecords.readBigUInt64LE(48), plan.centralDirOffset);
    assert.equal(endRecords.readUInt32LE(56), 0x07064b50);
    assert.equal(endRecords.readBigUInt64LE(64), plan.centralDirOffset + plan.centralDirSize);
    assert.equal(endRecords.readUInt32LE(72), 1);
    assert.equal(endRecords.readUInt32LE(76), 0x06054b50);
    assert.equal(endRecords.readUInt32LE(92), UINT32_MAX);

    segments.push({ offset: Number(cursor), data: endRecords });
    cursor += BigInt(endRecords.byteLength);
    assert.equal(cursor, plan.contentLengthBigInt, 'total emitted bytes must equal Content-Length');

    const reader = new SparseArchiveReader(segments);
    const zipfile = await yauzl.fromRandomAccessReaderPromise(reader, plan.contentLength, {
      autoClose: false,
      validateEntrySizes: true,
      strictFileNames: true,
    });
    try {
      assert.equal(zipfile.entryCount, 5);
      const parsedEntries: yauzl.Entry[] = [];
      for await (const entry of zipfile.eachEntry()) {
        await zipfile.readLocalFileHeaderPromise(entry);
        parsedEntries.push(entry);
      }

      assert.equal(parsedEntries[0].fileName, 'small-before.txt');
      assert.equal(parsedEntries[0].uncompressedSize, smallBeforeBytes.byteLength);

      assert.equal(parsedEntries[1].fileName, 'exact-uint32-max.bin');
      assert.equal(parsedEntries[1].uncompressedSize, UINT32_MAX);
      assert.equal(parsedEntries[1].compressedSize, UINT32_MAX);
      assert.equal(parsedEntries[1].relativeOffsetOfLocalHeader, Number(eBoundary.localHeaderOffset));

      assert.equal(parsedEntries[2].fileName, 'huge-5gib.bin');
      assert.equal(parsedEntries[2].uncompressedSize, fiveGiBPlus);
      assert.equal(parsedEntries[2].compressedSize, fiveGiBPlus);
      assert.equal(parsedEntries[2].relativeOffsetOfLocalHeader, Number(eHuge.localHeaderOffset));

      assert.equal(parsedEntries[3].fileName, 'after-huge-dir/');
      assert.equal(parsedEntries[3].relativeOffsetOfLocalHeader, Number(eDirAfter.localHeaderOffset));

      assert.equal(parsedEntries[4].fileName, 'after-huge-small.txt');
      assert.equal(parsedEntries[4].relativeOffsetOfLocalHeader, Number(eTailAfter.localHeaderOffset));
      const tailStream = await zipfile.openReadStreamPromise(parsedEntries[4]);
      const extractedTail = await collectNodeStream(tailStream);
      assert.deepEqual(extractedTail, tailAfterBytes);
      assert.equal(parsedEntries[4].crc32, crc32(tailAfterBytes) >>> 0);
    } finally {
      zipfile.close();
    }
  });

  it('emits ZIP64 EOCD when entry count exceeds 65535 and streams exact Content-Length', async () => {
    const count = 65_536;
    const entries = Array.from({ length: count }, (_, idx) => ({
      kind: 'file' as const,
      zipPath: `f${idx}.txt`,
      sizeBytes: 0,
    }));

    const plan = calculateZipLayout(entries);
    assert.equal(plan.needsZip64Eocd, true);

    const stream = createStreamingZip(plan, async () => {
      throw new Error('0-byte entries must not open upstream file streams');
    });
    const archiveBuf = await collectWebStream(stream);
    assert.equal(archiveBuf.byteLength, plan.contentLength);

    const eocdOffset = archiveBuf.byteLength - 22;
    assert.equal(archiveBuf.readUInt32LE(eocdOffset), 0x06054b50);
    assert.equal(archiveBuf.readUInt16LE(eocdOffset + 8), UINT16_MAX);
    assert.equal(archiveBuf.readUInt16LE(eocdOffset + 10), UINT16_MAX);

    const zipfile = await yauzl.fromBufferPromise(archiveBuf, { validateEntrySizes: true });
    try {
      assert.equal(zipfile.entryCount, count);
    } finally {
      zipfile.close();
    }
  });

  it('aborts cleanly on mid-stream size drift (both underflow and overflow) without emitting corrupt EOCD', async () => {
    const plan = calculateZipLayout([{ kind: 'file', zipPath: 'drift.bin', sizeBytes: 100 }]);

    const underflowStream = createStreamingZip(plan, async () => {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.alloc(40, 0x41));
          controller.close();
        },
      });
    });

    await assert.rejects(
      () => collectWebStream(underflowStream),
      /ended early: expected 100 bytes, received 40/
    );

    let overflowUpstreamCancelled = false;
    const overflowStream = createStreamingZip(plan, async () => {
      let emitted = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          emitted += 1;
          if (emitted === 1) {
            controller.enqueue(Buffer.alloc(60, 0x42));
            return;
          }
          controller.enqueue(Buffer.alloc(60, 0x43));
        },
        cancel() {
          overflowUpstreamCancelled = true;
        },
      });
    });

    await assert.rejects(
      () => collectWebStream(overflowStream),
      /exceeded declared size \(100 bytes\)/
    );
    assert.equal(overflowUpstreamCancelled, true, 'overflow abort must cancel upstream reader');

    const acc = registerAccount('acc-zip-drift', 'zip-drift@example.com');
    const remoteFile = fakeDrive.seedFile(acc.email, {
      name: 'mutable.bin',
      parents: [acc.rootFolderId],
      content: Buffer.alloc(100, 0x55),
    });
    seedLocalFile({
      id: 'f-drift',
      accountId: acc.accountId,
      driveFileId: remoteFile.id,
      virtualPath: '/mutable.bin',
      sizeBytes: 100,
    });

    const summary = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-drift' }]);
    const ticket = getDownloadArchiveTicket(summary.ticket);
    assert.ok(ticket);

    fakeDrive.mutateFile(acc.email, remoteFile.id, { content: Buffer.alloc(64, 0x55) });
    await assert.rejects(
      () => collectWebStream(openDownloadArchiveStream(ticket)),
      /ended early: expected 100 bytes, received 64/
    );

    fakeDrive.mutateFile(acc.email, remoteFile.id, { content: Buffer.alloc(150, 0x55) });
    await assert.rejects(
      () => collectWebStream(openDownloadArchiveStream(ticket)),
      /exceeded declared size \(100 bytes\)/
    );
  });

  it('Finding #16: retries HTTP 403 rateLimitExceeded/userRateLimitExceeded with parsed JSON body and fails fast on non-rate-limit 403', async () => {
    const acc = registerAccount('acc-zip-403', 'zip-403@example.com');
    const payloadA = Buffer.from('recovered-after-rateLimitExceeded', 'utf8');
    const payloadB = Buffer.from('recovered-after-userRateLimitExceeded', 'utf8');
    const payloadC = Buffer.from('forbidden-file', 'utf8');

    const remoteA = fakeDrive.seedFile(acc.email, {
      name: 'a.txt',
      parents: [acc.rootFolderId],
      content: payloadA,
    });
    const remoteB = fakeDrive.seedFile(acc.email, {
      name: 'b.txt',
      parents: [acc.rootFolderId],
      content: payloadB,
    });
    const remoteC = fakeDrive.seedFile(acc.email, {
      name: 'c.txt',
      parents: [acc.rootFolderId],
      content: payloadC,
    });

    seedLocalFile({
      id: 'f-a',
      accountId: acc.accountId,
      driveFileId: remoteA.id,
      virtualPath: '/a.txt',
      sizeBytes: payloadA.byteLength,
    });
    seedLocalFile({
      id: 'f-b',
      accountId: acc.accountId,
      driveFileId: remoteB.id,
      virtualPath: '/b.txt',
      sizeBytes: payloadB.byteLength,
    });
    seedLocalFile({
      id: 'f-c',
      accountId: acc.accountId,
      driveFileId: remoteC.id,
      virtualPath: '/c.txt',
      sizeBytes: payloadC.byteLength,
    });

    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remoteA.id}`,
      queryMatch: { alt: 'media' },
      once: true,
      status: 403,
      reason: 'rateLimitExceeded',
      message: 'Rate Limit Exceeded',
    });
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remoteB.id}`,
      queryMatch: { alt: 'media' },
      once: true,
      status: 403,
      reason: 'userRateLimitExceeded',
      message: 'User Rate Limit Exceeded',
    });

    const retrySummary = await createDownloadArchiveTicket(1, [
      { kind: 'file', id: 'f-a' },
      { kind: 'file', id: 'f-b' },
    ]);
    const retryTicket = getDownloadArchiveTicket(retrySummary.ticket);
    assert.ok(retryTicket);

    fakeDrive.clearRequests();
    const archiveBuf = await collectWebStream(openDownloadArchiveStream(retryTicket));
    assert.equal(archiveBuf.byteLength, retryTicket.contentLength);

    const parsed = await extractAllFromBuffer(archiveBuf);
    const byName = new Map(parsed.entries.map((e) => [e.fileName, e]));
    assert.deepEqual(byName.get('a.txt')?.data, payloadA);
    assert.deepEqual(byName.get('b.txt')?.data, payloadB);

    const reqsA = fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remoteA.id}` });
    const reqsB = fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remoteB.id}` });
    assert.equal(reqsA.length, 2, 'file A must retry once after 403 rateLimitExceeded');
    assert.equal(reqsB.length, 2, 'file B must retry once after 403 userRateLimitExceeded');

    const retryEvents = getDriveDebugState().recentDriveErrors;
    assert.ok(
      retryEvents.some((e) => e.status === 403 && e.reason === 'rateLimitExceeded' && e.willRetry === true)
    );
    assert.ok(
      retryEvents.some((e) => e.status === 403 && e.reason === 'userRateLimitExceeded' && e.willRetry === true)
    );

    fakeDrive.clearFaults();
    fakeDrive.clearRequests();
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remoteC.id}`,
      queryMatch: { alt: 'media' },
      status: 403,
      reason: 'forbidden',
      message: 'The user does not have sufficient permissions for this file.',
    });

    const forbiddenSummary = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-c' }]);
    const forbiddenTicket = getDownloadArchiveTicket(forbiddenSummary.ticket);
    assert.ok(forbiddenTicket);

    await assert.rejects(
      () => collectWebStream(openDownloadArchiveStream(forbiddenTicket)),
      /status 403.*forbidden/i
    );

    const reqsC = fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remoteC.id}` });
    assert.equal(reqsC.length, 1, 'non-rate-limit 403 must fail fast without retrying');

    const afterEvents = getDriveDebugState().recentDriveErrors;
    assert.ok(
      afterEvents.some((e) => e.status === 403 && e.reason === 'forbidden' && e.willRetry === false)
    );
  });

  it('Finding #16: settles immediately on AbortSignal cancel and reader.cancel() during withDriveRetry backoff', async () => {
    const acc = registerAccount('acc-zip-abort', 'zip-abort@example.com');
    const payload = Buffer.from('abort-during-retry-backoff-payload', 'utf8');
    const remoteFile = fakeDrive.seedFile(acc.email, {
      name: 'slow-retry.bin',
      parents: [acc.rootFolderId],
      content: payload,
    });
    seedLocalFile({
      id: 'f-abort',
      accountId: acc.accountId,
      driveFileId: remoteFile.id,
      virtualPath: '/slow-retry.bin',
      sizeBytes: payload.byteLength,
    });

    const summary = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-abort' }]);
    const ticket = getDownloadArchiveTicket(summary.ticket);
    assert.ok(ticket);

    const prevScale = process.env.TSUBASA_DRIVE_RETRY_SCALE;
    process.env.TSUBASA_DRIVE_RETRY_SCALE = '1';

    try {
      fakeDrive.addFault({
        method: 'GET',
        pathPrefix: `/drive/v3/files/${remoteFile.id}`,
        queryMatch: { alt: 'media' },
        once: true,
        status: 403,
        reason: 'rateLimitExceeded',
        message: 'Rate Limit Exceeded',
        retryAfter: 30,
      });

      const controller = new AbortController();
      const streamA = openDownloadArchiveStream(ticket, controller.signal);
      const readPromiseA = collectWebStream(streamA);

      await waitForCondition(
        () =>
          getDriveDebugState().recentDriveErrors.some(
            (e) =>
              e.operation === 'downloadArchive.openDriveEntryStream' &&
              e.willRetry === true &&
              (e.delayMs ?? 0) >= 20_000
          ),
        3_000,
        'withDriveRetry to enter 30s Retry-After backoff (AbortSignal case)'
      );

      const abortStartMs = performance.now();
      controller.abort(new Error('client disconnected'));
      await assert.rejects(() => readPromiseA, /client disconnected|aborted/i);
      const abortElapsedMs = performance.now() - abortStartMs;

      assert.ok(
        abortElapsedMs < 500,
        `AbortSignal cancel must settle immediately, took ${Math.round(abortElapsedMs)}ms`
      );
      assert.equal(
        fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remoteFile.id}` }).length,
        1,
        'no retry attempt may fire after AbortSignal aborts'
      );

      fakeDrive.clearFaults();
      fakeDrive.clearRequests();
      const priorErrorCount = getDriveDebugState().recentDriveErrors.length;
      fakeDrive.addFault({
        method: 'GET',
        pathPrefix: `/drive/v3/files/${remoteFile.id}`,
        queryMatch: { alt: 'media' },
        once: true,
        status: 429,
        reason: 'rateLimitExceeded',
        message: 'Too Many Requests',
        retryAfter: 30,
      });

      const streamB = openDownloadArchiveStream(ticket);
      const readerB = streamB.getReader();

      const firstChunk = await readerB.read();
      assert.equal(firstChunk.done, false);

      const pendingReadB = readerB.read();

      await waitForCondition(
        () => {
          const events = getDriveDebugState().recentDriveErrors.slice(priorErrorCount);
          return events.some(
            (e) =>
              e.operation === 'downloadArchive.openDriveEntryStream' &&
              e.willRetry === true &&
              (e.delayMs ?? 0) >= 20_000
          );
        },
        3_000,
        'withDriveRetry to enter 30s Retry-After backoff (reader.cancel case)'
      );

      const cancelStartMs = performance.now();
      await readerB.cancel('consumer closed stream');
      const cancelElapsedMs = performance.now() - cancelStartMs;
      await pendingReadB.catch(() => {});
      readerB.releaseLock();

      assert.ok(
        cancelElapsedMs < 500,
        `reader.cancel() must settle immediately, took ${Math.round(cancelElapsedMs)}ms`
      );
      assert.equal(
        fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remoteFile.id}` }).length,
        1,
        'no retry attempt may fire after reader.cancel()'
      );
    } finally {
      if (prevScale === undefined) {
        delete process.env.TSUBASA_DRIVE_RETRY_SCALE;
      } else {
        process.env.TSUBASA_DRIVE_RETRY_SCALE = prevScale;
      }
    }
  });

  it('prevalidates download account auth before ticket issuance (401 AUTH_REQUIRED vs 502 UPSTREAM_ERROR)', async () => {
    const missingAcc = registerAccount('acc-zip-missing-auth', 'zip-missing@example.com', {
      skipOauthFiles: true,
    });
    const missingRemote = fakeDrive.seedFile(missingAcc.email, {
      name: 'missing.bin',
      parents: [missingAcc.rootFolderId],
      content: Buffer.from('missing-auth'),
    });
    seedLocalFile({
      id: 'f-missing-auth',
      accountId: missingAcc.accountId,
      driveFileId: missingRemote.id,
      virtualPath: '/missing.bin',
      sizeBytes: 12,
    });
    assert.equal(authPool.getRecord(missingAcc.accountId), undefined);

    await assert.rejects(
      () => createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-missing-auth' }]),
      (err: unknown) =>
        err instanceof DownloadAuthError &&
        err.status === 401 &&
        err.code === 'AUTH_REQUIRED' &&
        /not authorized/i.test(err.message)
    );
    assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, 0);

    const unauthAcc = registerAccount('acc-zip-unauth', 'zip-unauth@example.com', {
      skipTokens: true,
    });
    const unauthRemote = fakeDrive.seedFile(unauthAcc.email, {
      name: 'unauth.bin',
      parents: [unauthAcc.rootFolderId],
      content: Buffer.from('unauth-record'),
    });
    seedLocalFile({
      id: 'f-unauth',
      accountId: unauthAcc.accountId,
      driveFileId: unauthRemote.id,
      virtualPath: '/unauth.bin',
      sizeBytes: 13,
    });
    assert.equal(authPool.getRecord(unauthAcc.accountId)?.authorized, false);

    await assert.rejects(
      () => createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-unauth' }]),
      (err: unknown) =>
        err instanceof DownloadAuthError &&
        err.status === 401 &&
        err.code === 'AUTH_REQUIRED' &&
        /not authorized/i.test(err.message)
    );
    assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, 0);

    const revokedAcc = registerAccount('acc-zip-revoked', 'zip-revoked@example.com', {
      expiredAccessToken: true,
    });
    const revokedRemote = fakeDrive.seedFile(revokedAcc.email, {
      name: 'revoked.bin',
      parents: [revokedAcc.rootFolderId],
      content: Buffer.from('revoked-token'),
    });
    seedLocalFile({
      id: 'f-revoked',
      accountId: revokedAcc.accountId,
      driveFileId: revokedRemote.id,
      virtualPath: '/revoked.bin',
      sizeBytes: 13,
    });
    fakeDrive.revokeAccountTokens(revokedAcc.email);
    fakeDrive.clearRequests();

    await assert.rejects(
      () => createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-revoked' }]),
      (err: unknown) =>
        err instanceof DownloadAuthError &&
        err.status === 401 &&
        err.code === 'AUTH_REQUIRED' &&
        /expired or invalid/i.test(err.message)
    );
    assert.ok(fakeDrive.getRequests({ method: 'POST', pathPrefix: '/token' }).length >= 1);
    assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, 0);

    const upstreamAcc = registerAccount('acc-zip-upstream', 'zip-upstream@example.com', {
      expiredAccessToken: true,
    });
    const upstreamRemote = fakeDrive.seedFile(upstreamAcc.email, {
      name: 'upstream.bin',
      parents: [upstreamAcc.rootFolderId],
      content: Buffer.from('upstream-fault'),
    });
    seedLocalFile({
      id: 'f-upstream',
      accountId: upstreamAcc.accountId,
      driveFileId: upstreamRemote.id,
      virtualPath: '/upstream.bin',
      sizeBytes: 14,
    });

    const tokenFaultId = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: '/token',
      status: 502,
      reason: 'backendError',
      message: 'OAuth token service unavailable',
    });
    fakeDrive.clearRequests();
    try {
      await assert.rejects(
        () => createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-upstream' }]),
        (err: unknown) =>
          err instanceof DownloadAuthError &&
          err.status === 502 &&
          err.code === 'UPSTREAM_ERROR' &&
          /Failed to validate Google Drive authorization/i.test(err.message)
      );
      assert.ok(fakeDrive.getRequests({ method: 'POST', pathPrefix: '/token' }).length >= 1);
      assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, 0);
    } finally {
      fakeDrive.removeFault(tokenFaultId);
    }
  });

  it('expires download archive tickets after 5m TTL and evicts oldest tickets FIFO at MAX_ACTIVE_TICKETS = 256', async () => {
    const acc = registerAccount('acc-zip-tickets', 'zip-tickets@example.com');
    const payload = Buffer.from('ticket-lifecycle-payload', 'utf8');
    const remote = fakeDrive.seedFile(acc.email, {
      name: 'ticket.bin',
      parents: [acc.rootFolderId],
      content: payload,
    });
    seedLocalFile({
      id: 'f-ticket',
      accountId: acc.accountId,
      driveFileId: remote.id,
      virtualPath: '/ticket.bin',
      sizeBytes: payload.byteLength,
    });

    const TICKET_TTL_MS = 5 * 60 * 1000;
    const MAX_ACTIVE_TICKETS = 256;
    const realDateNow = Date.now;
    const baseNow = realDateNow();
    let fakeNow = baseNow;

    Date.now = () => fakeNow;
    try {
      const t1 = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-ticket' }]);
      fakeNow = baseNow + 60_000;
      const t2 = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-ticket' }]);
      const t3 = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-ticket' }]);

      assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, 3);
      assert.equal(getDownloadArchiveDebugSnapshot().sweepTimerActive, true);

      fakeNow = baseNow + TICKET_TTL_MS - 1;
      const liveT1 = getDownloadArchiveTicket(t1.ticket);
      assert.ok(liveT1);
      assert.equal(liveT1.createdAtMs, baseNow);
      assert.equal(liveT1.expiresAtMs, baseNow + TICKET_TTL_MS);

      fakeNow = baseNow + TICKET_TTL_MS;
      assert.equal(getDownloadArchiveTicket(t1.ticket), null);
      assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, 2);
      assert.ok(getDownloadArchiveTicket(t2.ticket));
      assert.ok(getDownloadArchiveTicket(t3.ticket));

      fakeNow = baseNow + 60_000 + TICKET_TTL_MS;
      const t4 = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-ticket' }]);
      assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, 1);
      assert.equal(getDownloadArchiveTicket(t2.ticket), null);
      assert.equal(getDownloadArchiveTicket(t3.ticket), null);
      assert.ok(getDownloadArchiveTicket(t4.ticket));

      fakeNow += TICKET_TTL_MS;
      const issuedIds: string[] = [];
      for (let i = 0; i < MAX_ACTIVE_TICKETS; i++) {
        const created = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-ticket' }]);
        issuedIds.push(created.ticket);
      }

      assert.equal(getDownloadArchiveTicket(t4.ticket), null);
      assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, MAX_ACTIVE_TICKETS);
      assert.ok(getDownloadArchiveTicket(issuedIds[0]));
      assert.ok(getDownloadArchiveTicket(issuedIds[MAX_ACTIVE_TICKETS - 1]));

      const t257 = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-ticket' }]);
      const t258 = await createDownloadArchiveTicket(1, [{ kind: 'file', id: 'f-ticket' }]);

      assert.equal(getDownloadArchiveDebugSnapshot().activeTicketCount, MAX_ACTIVE_TICKETS);
      assert.equal(getDownloadArchiveTicket(issuedIds[0]), null);
      assert.equal(getDownloadArchiveTicket(issuedIds[1]), null);
      assert.ok(getDownloadArchiveTicket(issuedIds[2]));
      assert.ok(getDownloadArchiveTicket(issuedIds[MAX_ACTIVE_TICKETS - 1]));
      assert.ok(getDownloadArchiveTicket(t257.ticket));
      assert.ok(getDownloadArchiveTicket(t258.ticket));
    } finally {
      Date.now = realDateNow;
    }
  });
});
