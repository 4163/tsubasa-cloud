import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  buildDriveMediaDownloadUrl,
  buildDriveUploadFilesUrl,
  createDriveClient,
  createOAuth2Client,
} from '../../src/server/drive/core/endpoint.js';
import {
  getDriveRetryErrorLogSnapshot,
  withDriveRetry,
} from '../../src/server/drive/core/errors.js';
import {
  canonicalizePathForFingerprint,
  getPackageRootDir,
} from '../../src/server/paths.js';
import type { DebugStateResponse } from '../../src/server/routes/debug.js';
import {
  startFakeDriveServer,
  type FakeDriveBarrierRule,
  type FakeDriveFaultRule,
  type FakeDriveServer,
} from './fakeDriveServer.js';
import {
  createServerTestEnv,
  type ServerTestEnv,
  withTempEnv,
} from './serverTestEnv.js';

function md5Hex(data: Buffer | string): string {
  return crypto.createHash('md5').update(data).digest('hex');
}

function buildMultipartBody(
  metadata: Record<string, unknown>,
  payload: Buffer,
  mimeType = 'application/octet-stream'
): { contentType: string; body: Uint8Array<ArrayBuffer> } {
  const boundary = `test_boundary_${crypto.randomUUID().replace(/-/g, '')}`;
  const head =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`;
  const tail = `\r\n--${boundary}--`;
  const combined = Buffer.concat([Buffer.from(head, 'utf8'), payload, Buffer.from(tail, 'utf8')]);
  const copy = new Uint8Array(new ArrayBuffer(combined.byteLength));
  copy.set(combined);
  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body: copy,
  };
}

describe('FakeDriveServer protocol and control API', () => {
  let fakeDrive: FakeDriveServer;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
  });

  after(async () => {
    await fakeDrive?.close();
  });

  beforeEach(() => {
    fakeDrive.reset();
  });

  it('supports OAuth code exchange, refresh, tokeninfo, and revoke', async () => {
    fakeDrive.registerOAuthClient({
      clientId: 'desktop-client-id',
      clientSecret: 'desktop-secret',
      type: 'desktop',
    });
    fakeDrive.issueAuthCode('code-alice-1', {
      email: 'alice@example.com',
      clientId: 'desktop-client-id',
    });

    await withTempEnv({ TSUBASA_DRIVE_ENDPOINT: fakeDrive.url }, async () => {
      const oauth = createOAuth2Client(
        'desktop-client-id',
        'desktop-secret',
        'http://127.0.0.1:12345/callback'
      );
      const authUrl = oauth.generateAuthUrl({
        access_type: 'offline',
        scope: ['https://www.googleapis.com/auth/drive'],
      });
      assert.ok(authUrl.startsWith(`${fakeDrive.url}/o/oauth2/v2/auth?`));

      const { tokens } = await oauth.getToken('code-alice-1');
      assert.ok(tokens.access_token);
      assert.ok(tokens.refresh_token);
      assert.ok(tokens.id_token);
      const jwtPayload = JSON.parse(
        Buffer.from(tokens.id_token!.split('.')[1], 'base64url').toString('utf8')
      ) as { email?: string };
      assert.equal(jwtPayload.email, 'alice@example.com');
      oauth.setCredentials(tokens);

      const tokenInfo = await oauth.getTokenInfo(tokens.access_token!);
      assert.equal(tokenInfo.email, 'alice@example.com');
      assert.ok(tokenInfo.scopes.includes('https://www.googleapis.com/auth/drive'));

      const firstToken = tokens.access_token!;
      const refreshed = await oauth.refreshAccessToken();
      assert.ok(refreshed.credentials.access_token);
      assert.notEqual(refreshed.credentials.access_token, firstToken);

      await oauth.revokeToken(firstToken);
      const rejectedRes = await fetch(`${fakeDrive.url}/drive/v3/about?fields=user`, {
        headers: { Authorization: `Bearer ${firstToken}` },
      });
      assert.equal(rejectedRes.status, 401);
    });
  });

  it('implements all 12 Drive v3 routes, query filtering, pagination, and cross-account ACLs', async () => {
    const alice = fakeDrive.addAccount({
      email: 'alice@example.com',
      displayName: 'Alice',
      quotaLimitBytes: 1024 * 1024 * 100,
    });
    const bob = fakeDrive.addAccount({
      email: 'bob@example.com',
      displayName: 'Bob',
    });

    await withTempEnv({ TSUBASA_DRIVE_ENDPOINT: fakeDrive.url }, async () => {
      const aliceAuth = createOAuth2Client(alice.clientId, alice.clientSecret);
      aliceAuth.setCredentials({
        access_token: alice.accessToken,
        refresh_token: alice.refreshToken,
        expiry_date: Date.now() + 3_600_000,
      });
      const bobAuth = createOAuth2Client(bob.clientId, bob.clientSecret);
      bobAuth.setCredentials({
        access_token: bob.accessToken,
        refresh_token: bob.refreshToken,
        expiry_date: Date.now() + 3_600_000,
      });

      const aliceDrive = createDriveClient(aliceAuth);
      const bobDrive = createDriveClient(bobAuth);

      // 1. about.get
      const aboutRes = await aliceDrive.about.get({ fields: 'user,storageQuota' });
      assert.equal(aboutRes.data.user?.emailAddress, 'alice@example.com');
      assert.equal(aboutRes.data.storageQuota?.limit, String(1024 * 1024 * 100));
      assert.equal(aboutRes.data.storageQuota?.usage, '0');

      // 2. changes.getStartPageToken
      const startTokenRes = await aliceDrive.changes.getStartPageToken({});
      const startToken = startTokenRes.data.startPageToken!;
      assert.equal(startToken, '1');

      // 3. files.create (folder under 'root' + subfolder with quote in name)
      const poolRootRes = await aliceDrive.files.create({
        requestBody: {
          name: '_Tsubasa~ Pool 1',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['root'],
          appProperties: { tsubasa_root: 'true', tsubasa_pool_id: '1' },
        },
        fields: 'id, name, parents, appProperties',
      });
      const poolRootId = poolRootRes.data.id!;
      assert.deepEqual(poolRootRes.data.parents, [alice.rootFolderId]);

      const subFolderRes = await aliceDrive.files.create({
        requestBody: {
          name: "Alice's Docs",
          mimeType: 'application/vnd.google-apps.folder',
          parents: [poolRootId],
          appProperties: { tsubasa_managed: 'true' },
        },
        fields: 'id, name',
      });
      const subFolderId = subFolderRes.data.id!;

      // 4. files.get ('root' alias + folder)
      const rootGetRes = await aliceDrive.files.get({ fileId: 'root', fields: 'id, name' });
      assert.equal(rootGetRes.data.id, alice.rootFolderId);

      // Seed files for query & ACL checks
      const f1 = fakeDrive.seedFile(alice.email, {
        name: 'report.txt',
        parents: [subFolderId],
        content: 'hello world',
        mimeType: 'text/plain',
        appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-1' },
      });
      const f2 = fakeDrive.seedFile(alice.email, {
        name: 'draft.txt',
        parents: [poolRootId],
        content: 'draft bytes',
        mimeType: 'text/plain',
        trashed: true,
      });

      // 5. files.list with Tsubasa query patterns & pagination
      const rootSearch = await aliceDrive.files.list({
        q: "mimeType = 'application/vnd.google-apps.folder' and name contains '_Tsubasa~ Pool ' and 'root' in parents and trashed = false",
        fields: 'files(id, name)',
      });
      assert.deepEqual(
        rootSearch.data.files?.map((f) => f.id),
        [poolRootId]
      );

      const escapedSearch = await aliceDrive.files.list({
        q: `mimeType = 'application/vnd.google-apps.folder' and name = 'Alice\\'s Docs' and '${poolRootId}' in parents`,
        fields: 'files(id, name)',
      });
      assert.deepEqual(
        escapedSearch.data.files?.map((f) => f.id),
        [subFolderId]
      );

      const orParentsSearch = await aliceDrive.files.list({
        q: `('${poolRootId}' in parents or '${subFolderId}' in parents) and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
        fields: 'files(id, name)',
      });
      assert.deepEqual(
        orParentsSearch.data.files?.map((f) => f.id),
        [f1.id]
      );

      const appPropSearch = await aliceDrive.files.list({
        q: "appProperties has { key='tsubasa_managed' and value='true' } and mimeType != 'application/vnd.google-apps.folder'",
        fields: 'files(id, appProperties)',
      });
      assert.deepEqual(
        appPropSearch.data.files?.map((f) => f.id),
        [f1.id]
      );

      const page1 = await aliceDrive.files.list({
        q: `('${poolRootId}' in parents or '${subFolderId}' in parents) and mimeType != 'application/vnd.google-apps.folder'`,
        pageSize: 1,
        fields: 'nextPageToken, files(id)',
      });
      assert.equal(page1.data.files?.length, 1);
      assert.ok(page1.data.nextPageToken);
      const page2 = await aliceDrive.files.list({
        q: `('${poolRootId}' in parents or '${subFolderId}' in parents) and mimeType != 'application/vnd.google-apps.folder'`,
        pageSize: 1,
        pageToken: page1.data.nextPageToken!,
        fields: 'nextPageToken, files(id)',
      });
      assert.equal(page2.data.files?.length, 1);
      assert.equal(page2.data.nextPageToken, undefined);

      // 6. files.update (rename, move parents, clear appProperty via null)
      const updatedRes = await aliceDrive.files.update({
        fileId: f1.id,
        addParents: poolRootId,
        removeParents: subFolderId,
        requestBody: {
          name: 'report-final.txt',
          appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: null as unknown as string },
        },
        fields: 'id, name, parents, appProperties',
      });
      assert.equal(updatedRes.data.name, 'report-final.txt');
      assert.deepEqual(updatedRes.data.parents, [poolRootId]);
      assert.equal(updatedRes.data.appProperties?.tsubasa_virtual_id, undefined);

      // Per-account isolation: Bob cannot see or copy Alice's private file
      const bobListBefore = await bobDrive.files.list({ fields: 'files(id)' });
      assert.deepEqual(bobListBefore.data.files, []);
      await assert.rejects(
        () => bobDrive.files.copy({ fileId: f1.id, requestBody: { name: 'stolen.txt' } }),
        (err: { status?: number }) => err.status === 404
      );

      // 7, 8, 9. permissions.{create, list, delete} + inherited folder ACL + writersCanShare=false 403
      const folderPermRes = await aliceDrive.permissions.create({
        fileId: poolRootId,
        requestBody: { type: 'user', role: 'reader', emailAddress: bob.email },
        fields: 'id, type, role, emailAddress',
      });
      const folderPermId = folderPermRes.data.id!;

      const listPermsRes = await aliceDrive.permissions.list({
        fileId: poolRootId,
        fields: 'permissions(id, type, role, emailAddress)',
      });
      assert.ok(listPermsRes.data.permissions?.some((p) => p.id === folderPermId));

      // 10. files.copy succeeds cross-account via inherited folder reader permission
      const bobCopyRes = await bobDrive.files.copy({
        fileId: f1.id,
        requestBody: { name: 'bob-copy.txt', parents: ['root'] },
        fields: 'id, name, size, md5Checksum',
      });
      assert.equal(bobCopyRes.data.name, 'bob-copy.txt');
      assert.equal(bobCopyRes.data.size, '11');
      assert.equal(bobCopyRes.data.md5Checksum, md5Hex('hello world'));

      // writersCanShare=false blocks non-owner writer from creating permissions (403)
      const lockedFile = fakeDrive.seedFile(alice.email, {
        name: 'locked.txt',
        content: 'locked',
        writersCanShare: false,
        permissions: [{ type: 'user', role: 'writer', emailAddress: bob.email }],
      });
      await assert.rejects(
        () =>
          bobDrive.permissions.create({
            fileId: lockedFile.id,
            requestBody: { type: 'anyone', role: 'reader' },
          }),
        (err: { status?: number }) => err.status === 403
      );

      // Revoke folder permission -> Bob can no longer copy Alice's file
      await aliceDrive.permissions.delete({ fileId: poolRootId, permissionId: folderPermId });
      await assert.rejects(
        () => bobDrive.files.copy({ fileId: f1.id, requestBody: { name: 'after-revoke.txt' } }),
        (err: { status?: number }) => err.status === 404
      );

      // 11. files.delete
      await aliceDrive.files.delete({ fileId: f2.id });
      await assert.rejects(
        () => aliceDrive.files.get({ fileId: f2.id }),
        (err: { status?: number }) => err.status === 404
      );

      // 12. changes.list monotonic tokens + 410 expiry
      const changesRes = await aliceDrive.changes.list({
        pageToken: startToken,
        pageSize: 100,
        fields: 'nextPageToken, newStartPageToken, changes(fileId, removed, file(id, name))',
      });
      assert.ok((changesRes.data.changes?.length ?? 0) >= 5);
      assert.ok(changesRes.data.changes?.some((c) => c.fileId === f2.id && c.removed === true));
      const latestToken = changesRes.data.newStartPageToken!;
      assert.ok(Number(latestToken) > Number(startToken));

      const emptyChanges = await aliceDrive.changes.list({ pageToken: latestToken });
      assert.deepEqual(emptyChanges.data.changes, []);
      assert.equal(emptyChanges.data.newStartPageToken, latestToken);

      fakeDrive.expireChangeToken(alice.email, Number(latestToken));
      await assert.rejects(
        () => aliceDrive.changes.list({ pageToken: latestToken }),
        (err: { status?: number }) => err.status === 410
      );
    });
  });

  it('handles multipart and resumable uploads with 308 ranges, probes, cancel, 410 expiry, and real MD5', async () => {
    const alice = fakeDrive.addAccount({ email: 'alice@example.com' });

    await withTempEnv({ TSUBASA_DRIVE_ENDPOINT: fakeDrive.url }, async () => {
      // Multipart upload with binary bytes
      const binaryPayload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x0d, 0x0a, 0x42, 0x99]);
      const mp = buildMultipartBody(
        { name: 'bin.dat', parents: ['root'], appProperties: { tsubasa_managed: 'true' } },
        binaryPayload,
        'application/octet-stream'
      );
      const mpRes = await fetch(
        buildDriveUploadFilesUrl('multipart', 'id,name,size,md5Checksum'),
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${alice.accessToken}`,
            'Content-Type': mp.contentType,
          },
          body: mp.body,
        }
      );
      assert.equal(mpRes.status, 200);
      const mpJson = (await mpRes.json()) as { id: string; size: string; md5Checksum: string };
      assert.equal(mpJson.size, String(binaryPayload.byteLength));
      assert.equal(mpJson.md5Checksum, md5Hex(binaryPayload));
      assert.deepEqual(fakeDrive.getFile(mpJson.id)?.content, binaryPayload);

      // Resumable upload: init -> probe 0 bytes (308 missing Range) -> chunk 1 (308 partial Range) -> probe -> chunk 2 (200 real MD5)
      const fullPayload = Buffer.alloc(1024);
      for (let i = 0; i < fullPayload.length; i++) fullPayload[i] = i % 251;

      const initRes = await fetch(
        buildDriveUploadFilesUrl('resumable', 'id,name,size,md5Checksum'),
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${alice.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': 'application/octet-stream',
            'X-Upload-Content-Length': String(fullPayload.byteLength),
          },
          body: JSON.stringify({ name: 'chunked.bin', parents: ['root'] }),
        }
      );
      assert.equal(initRes.status, 200);
      const location = initRes.headers.get('Location')!;
      assert.ok(location.startsWith(`${fakeDrive.url}/upload/drive/v3/files?`));

      // Probe at 0 bytes -> 308 with missing Range header
      const probe0 = await fetch(location, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Length': '0',
          'Content-Range': `bytes */${fullPayload.byteLength}`,
        },
      });
      assert.equal(probe0.status, 308);
      assert.equal(probe0.headers.get('Range'), null);

      // Chunk 1: bytes 0-511/1024 -> 308 with partial Range
      const chunk1Res = await fetch(location, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-511/${fullPayload.byteLength}`,
        },
        body: fullPayload.subarray(0, 512),
      });
      assert.equal(chunk1Res.status, 308);
      assert.equal(chunk1Res.headers.get('Range'), 'bytes=0-511');

      // Probe mid-upload -> 308 with partial Range
      const probeMid = await fetch(location, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Length': '0',
          'Content-Range': `bytes */${fullPayload.byteLength}`,
        },
      });
      assert.equal(probeMid.status, 308);
      assert.equal(probeMid.headers.get('Range'), 'bytes=0-511');

      // Fault-injected 308 with empty headers {} and with full Range
      fakeDrive.addFault({
        method: 'PUT',
        pathPrefix: '/upload/drive/v3/files',
        status: 308,
        headers: {},
        once: true,
      });
      const injectedEmpty308 = await fetch(location, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Range': `bytes 512-1023/${fullPayload.byteLength}`,
        },
        body: fullPayload.subarray(512),
      });
      assert.equal(injectedEmpty308.status, 308);
      assert.equal(injectedEmpty308.headers.get('Range'), null);

      fakeDrive.addFault({
        method: 'PUT',
        pathPrefix: '/upload/drive/v3/files',
        status: 308,
        headers: { Range: `bytes=0-${fullPayload.byteLength - 1}` },
        once: true,
      });
      const injectedFull308 = await fetch(location, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Range': `bytes 512-1023/${fullPayload.byteLength}`,
        },
        body: fullPayload.subarray(512),
      });
      assert.equal(injectedFull308.status, 308);
      assert.equal(injectedFull308.headers.get('Range'), `bytes=0-${fullPayload.byteLength - 1}`);

      // Final chunk: bytes 512-1023/1024 -> 200 with real MD5 and size
      const chunk2Res = await fetch(location, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 512-1023/${fullPayload.byteLength}`,
        },
        body: fullPayload.subarray(512),
      });
      assert.equal(chunk2Res.status, 200);
      const doneJson = (await chunk2Res.json()) as { id: string; size: string; md5Checksum: string };
      assert.equal(doneJson.size, String(fullPayload.byteLength));
      assert.equal(doneJson.md5Checksum, md5Hex(fullPayload));

      // Probe after completion returns 200 with completed file metadata
      const probeDone = await fetch(location, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Length': '0',
          'Content-Range': `bytes */${fullPayload.byteLength}`,
        },
      });
      assert.equal(probeDone.status, 200);
      const probeDoneJson = (await probeDone.json()) as { id: string };
      assert.equal(probeDoneJson.id, doneJson.id);

      // Session cancel via DELETE -> subsequent PUT returns 410
      const cancelInit = await fetch(buildDriveUploadFilesUrl('resumable', 'id'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'cancelled.bin' }),
      });
      const cancelLoc = cancelInit.headers.get('Location')!;
      const delRes = await fetch(cancelLoc, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${alice.accessToken}` },
      });
      assert.equal(delRes.status, 204);
      const afterCancel = await fetch(cancelLoc, {
        method: 'PUT',
        headers: { 'Content-Range': 'bytes */10' },
      });
      assert.equal(afterCancel.status, 410);

      // Programmatic session expiry -> 404/410
      const expInit = await fetch(buildDriveUploadFilesUrl('resumable', 'id'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'expired.bin' }),
      });
      const expLoc = expInit.headers.get('Location')!;
      const uploadId = new URL(expLoc).searchParams.get('upload_id')!;
      fakeDrive.expireUploadSession(uploadId, 410);
      const afterExp = await fetch(expLoc, {
        method: 'PUT',
        headers: { 'Content-Range': 'bytes */10' },
      });
      assert.equal(afterExp.status, 410);
    });
  });

  it('serves ?alt=media downloads with 200, 206 single/multi-range, and 416', async () => {
    const alice = fakeDrive.addAccount({ email: 'alice@example.com' });
    const file = fakeDrive.seedFile(alice.email, {
      name: 'alphabet.txt',
      mimeType: 'text/plain',
      content: '0123456789abcdef',
    });

    await withTempEnv({ TSUBASA_DRIVE_ENDPOINT: fakeDrive.url }, async () => {
      const mediaUrl = buildDriveMediaDownloadUrl(file.id);

      const res200 = await fetch(mediaUrl, {
        headers: { Authorization: `Bearer ${alice.accessToken}` },
      });
      assert.equal(res200.status, 200);
      assert.equal(await res200.text(), '0123456789abcdef');

      const res206 = await fetch(mediaUrl, {
        headers: { Authorization: `Bearer ${alice.accessToken}`, Range: 'bytes=2-5' },
      });
      assert.equal(res206.status, 206);
      assert.equal(res206.headers.get('Content-Range'), 'bytes 2-5/16');
      assert.equal(await res206.text(), '2345');

      const resSuffix = await fetch(mediaUrl, {
        headers: { Authorization: `Bearer ${alice.accessToken}`, Range: 'bytes=-4' },
      });
      assert.equal(resSuffix.status, 206);
      assert.equal(resSuffix.headers.get('Content-Range'), 'bytes 12-15/16');
      assert.equal(await resSuffix.text(), 'cdef');

      const res416 = await fetch(mediaUrl, {
        headers: { Authorization: `Bearer ${alice.accessToken}`, Range: 'bytes=99-120' },
      });
      assert.equal(res416.status, 416);
      assert.equal(res416.headers.get('Content-Range'), 'bytes */16');

      const resMulti = await fetch(mediaUrl, {
        headers: { Authorization: `Bearer ${alice.accessToken}`, Range: 'bytes=0-2, 10-12' },
      });
      assert.equal(resMulti.status, 206);
      assert.match(resMulti.headers.get('Content-Type') ?? '', /^multipart\/byteranges; boundary=/);
      const multiBody = await resMulti.text();
      assert.match(multiBody, /Content-Range: bytes 0-2\/16/);
      assert.match(multiBody, /012/);
      assert.match(multiBody, /Content-Range: bytes 10-12\/16/);
      assert.match(multiBody, /abc/);
    });
  });

  it('supports /_control/* faults (Retry-After, socket abort, MD5/size corruption), barriers, and external mutations', async () => {
    // Seed account via /_control/accounts
    const accRes = await fetch(`${fakeDrive.url}/_control/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ctrl@example.com' }),
    });
    assert.equal(accRes.status, 200);
    const { account } = (await accRes.json()) as {
      account: { email: string; accessToken: string };
    };

    // External mutation via /_control/mutate
    const seedRes = await fetch(`${fakeDrive.url}/_control/mutate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'seed_file',
        account: account.email,
        name: 'ext.txt',
        content: 'external-payload-0123456789',
      }),
    });
    assert.equal(seedRes.status, 200);
    const { file: seeded } = (await seedRes.json()) as { file: { id: string } };

    // Fault injection: 429 + Retry-After
    const fault429Res = await fetch(`${fakeDrive.url}/_control/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: 'GET',
        pathPrefix: '/drive/v3/about',
        status: 429,
        reason: 'rateLimitExceeded',
        retryAfter: 3,
        once: true,
      }),
    });
    assert.equal(fault429Res.status, 200);
    const res429 = await fetch(`${fakeDrive.url}/drive/v3/about?fields=user`, {
      headers: { Authorization: `Bearer ${account.accessToken}` },
    });
    assert.equal(res429.status, 429);
    assert.equal(res429.headers.get('Retry-After'), '3');

    // Fault injection: mid-stream socket abort on download
    const faultAbortRes = await fetch(`${fakeDrive.url}/_control/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: 'GET',
        pathPrefix: `/drive/v3/files/${seeded.id}`,
        queryMatch: { alt: 'media' },
        abortSocket: 'midStream',
        once: true,
      }),
    });
    assert.equal(faultAbortRes.status, 200);
    await assert.rejects(async () => {
      const r = await fetch(`${fakeDrive.url}/drive/v3/files/${seeded.id}?alt=media`, {
        headers: { Authorization: `Bearer ${account.accessToken}` },
      });
      await r.arrayBuffer();
    });

    // Fault injection: remote MD5 & size corruption on multipart upload
    const faultCorruptRes = await fetch(`${fakeDrive.url}/_control/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: 'POST',
        pathPrefix: '/upload/drive/v3/files',
        corruptMd5: 'deadbeefdeadbeefdeadbeefdeadbeef',
        corruptSize: 9999,
        once: true,
      }),
    });
    assert.equal(faultCorruptRes.status, 200);
    const mp = buildMultipartBody({ name: 'corrupt.txt' }, Buffer.from('abc', 'utf8'));
    const corruptRes = await fetch(
      `${fakeDrive.url}/upload/drive/v3/files?uploadType=multipart&fields=id,size,md5Checksum`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${account.accessToken}`,
          'Content-Type': mp.contentType,
        },
        body: mp.body,
      }
    );
    assert.equal(corruptRes.status, 200);
    const corruptJson = (await corruptRes.json()) as { size: string; md5Checksum: string };
    assert.equal(corruptJson.md5Checksum, 'deadbeefdeadbeefdeadbeefdeadbeef');
    assert.equal(corruptJson.size, '9999');

    // Barriers via /_control/barriers
    const barrierCreate = await fetch(`${fakeDrive.url}/_control/barriers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'hold-about',
        method: 'GET',
        pathPrefix: '/drive/v3/about',
        once: true,
      }),
    });
    assert.equal(barrierCreate.status, 200);

    let finished = false;
    const heldPromise = fetch(`${fakeDrive.url}/drive/v3/about?fields=user`, {
      headers: { Authorization: `Bearer ${account.accessToken}` },
    }).then((r) => {
      finished = true;
      return r;
    });

    await fakeDrive.waitForBarrierHit('hold-about');
    assert.equal(finished, false);

    const releaseRes = await fetch(`${fakeDrive.url}/_control/barriers/hold-about/release`, {
      method: 'POST',
    });
    assert.equal(releaseRes.status, 200);
    const heldRes = await heldPromise;
    assert.equal(heldRes.status, 200);
    assert.equal(finished, true);

    // State and requests inspection + reset via /_control/*
    const stateRes = await fetch(`${fakeDrive.url}/_control/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as { accounts: unknown[]; files: unknown[] };
    assert.equal(state.accounts.length, 1);
    assert.ok(state.files.length >= 2);

    const reqRes = await fetch(`${fakeDrive.url}/_control/requests?method=GET`);
    assert.equal(reqRes.status, 200);
    const reqJson = (await reqRes.json()) as { requests: unknown[] };
    assert.ok(reqJson.requests.length >= 2);

    const resetRes = await fetch(`${fakeDrive.url}/_control/reset`, { method: 'POST' });
    assert.equal(resetRes.status, 200);
    assert.equal(fakeDrive.getState().accounts.length, 0);
  });

  it('rejects unknown keys, invalid types, bad regexes, and malformed /_control/* payloads', async () => {
    assert.throws(
      () =>
        fakeDrive.addBarrier({
          match: { method: 'GET', pathPrefix: '/drive/v3/about' },
          once: true,
        } as unknown as FakeDriveBarrierRule),
      /Unknown FakeDriveBarrierRule key "match"/
    );
    assert.throws(
      () =>
        fakeDrive.addBarrier({
          pathRegex: '[unterminated',
        }),
      /FakeDriveBarrierRule\.pathRegex is invalid/
    );
    assert.throws(
      () =>
        fakeDrive.addFault({
          match: { method: 'GET' },
          status: 500,
        } as unknown as FakeDriveFaultRule),
      /Unknown FakeDriveFaultRule key "match"/
    );
    assert.throws(
      () =>
        fakeDrive.addFault({
          abortSocket: 'invalidMode' as unknown as 'beforeHeaders',
        }),
      /FakeDriveFaultRule\.abortSocket/
    );
    assert.throws(
      () =>
        fakeDrive.addFault({
          queryMatch: { alt: 123 } as unknown as Record<string, string>,
        }),
      /FakeDriveFaultRule\.queryMatch\.alt must be a string/
    );

    const badBarrierRes = await fetch(`${fakeDrive.url}/_control/barriers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ match: { method: 'GET' }, once: true }),
    });
    assert.equal(badBarrierRes.status, 400);

    const badFaultJsonRes = await fetch(`${fakeDrive.url}/_control/faults`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badFaultJsonRes.status, 400);

    const emptyAccountRes = await fetch(`${fakeDrive.url}/_control/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(emptyAccountRes.status, 400);

    assert.equal(fakeDrive.getState().barriers.length, 0);
    assert.equal(fakeDrive.getState().faults.length, 0);
  });
});

describe('Real src/server/drive integration via TSUBASA_DRIVE_ENDPOINT and /api/debug/state', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;
  let extractEmailFromIdToken: typeof import('../../src/server/drive/core/auth.js').extractEmailFromIdToken;
  let verifyDesktopAppClientId: typeof import('../../src/server/drive/core/auth.js').verifyDesktopAppClientId;
  let getDriveDebugState: typeof import('../../src/server/drive/debugState.js').getDriveDebugState;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let markAccountSyncError: typeof import('../../src/server/drive/core/client.js').markAccountSyncError;
  let setCachedRemoteFolder: typeof import('../../src/server/drive/core/mirror.js').setCachedRemoteFolder;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0',
      },
    });

    const canonicalDb = canonicalizePathForFingerprint(env.dbPath);
    const canonicalHome = canonicalizePathForFingerprint(env.homeDir).replace(/[\\/]+$/, '');
    const canonicalRepo = canonicalizePathForFingerprint(getPackageRootDir()).replace(/[\\/]+$/, '');
    assert.ok(canonicalDb.startsWith(`${canonicalHome}${path.sep}`));
    assert.equal(
      canonicalDb === canonicalRepo || canonicalDb.startsWith(`${canonicalRepo}${path.sep}`),
      false
    );

    const [authMod, debugStateMod, clientMod, mirrorMod] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/core/client.js'),
      import('../../src/server/drive/core/mirror.js'),
    ]);
    extractEmailFromIdToken = authMod.extractEmailFromIdToken;
    verifyDesktopAppClientId = authMod.verifyDesktopAppClientId;
    getDriveDebugState = debugStateMod.getDriveDebugState;
    resetDriveRuntimeStateForTests = debugStateMod.resetDriveRuntimeStateForTests;
    markAccountSyncError = clientMod.markAccountSyncError;
    setCachedRemoteFolder = mirrorMod.setCachedRemoteFolder;
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(() => resetDriveRuntimeStateForTests());
  });

  it('verifies verifyDesktopAppClientId and extractEmailFromIdToken against FakeDriveServer using isolated test DB', async () => {
    fakeDrive.registerOAuthClient({
      clientId: 'desktop-client-id',
      clientSecret: 'desktop-secret',
      type: 'desktop',
    });
    fakeDrive.registerOAuthClient({
      clientId: 'web-client-id',
      clientSecret: 'web-secret',
      type: 'web',
    });
    fakeDrive.registerOAuthClient({
      clientId: 'invalid-client-id',
      clientSecret: 'bad-secret',
      type: 'invalid',
    });
    fakeDrive.issueAuthCode('code-auth-probe', {
      email: 'probe@example.com',
      clientId: 'desktop-client-id',
    });

    const desktopProbe = await verifyDesktopAppClientId('desktop-client-id');
    assert.equal(desktopProbe.isDesktop, true);

    const webProbe = await verifyDesktopAppClientId('web-client-id');
    assert.equal(webProbe.isDesktop, false);
    assert.match(webProbe.error ?? '', /Web application/i);

    const invalidProbe = await verifyDesktopAppClientId('invalid-client-id');
    assert.equal(invalidProbe.isDesktop, false);
    assert.match(invalidProbe.error ?? '', /invalid or deleted/i);

    const oauth = createOAuth2Client(
      'desktop-client-id',
      'desktop-secret',
      'http://127.0.0.1:12345/callback'
    );
    const { tokens } = await oauth.getToken('code-auth-probe');
    assert.equal(extractEmailFromIdToken(tokens.id_token), 'probe@example.com');
  });

  it('retries 429 and 403 rateLimitExceeded via withDriveRetry, populates ring buffer, and aborts immediately on AbortSignal', async () => {
    const alice = fakeDrive.addAccount({ email: 'retry-alice@example.com' });
    const oauth = createOAuth2Client(alice.clientId, alice.clientSecret);
    oauth.setCredentials({
      access_token: alice.accessToken,
      refresh_token: alice.refreshToken,
      expiry_date: Date.now() + 3_600_000,
    });
    const drive = createDriveClient(oauth);

    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: '/drive/v3/about',
      status: 429,
      reason: 'rateLimitExceeded',
      retryAfter: 2,
      once: true,
    });
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: '/drive/v3/about',
      status: 403,
      reason: 'rateLimitExceeded',
      once: true,
    });

    const aboutRes = await withDriveRetry(
      () => drive.about.get({ fields: 'user,storageQuota' }, { retry: false }),
      { maxRetries: 4, baseDelayMs: 1000, label: 'test.about.get' }
    );
    assert.equal(aboutRes.data.user?.emailAddress, 'retry-alice@example.com');

    const retryEvents = getDriveRetryErrorLogSnapshot();
    assert.equal(retryEvents.length, 2);
    assert.equal(retryEvents[0].operation, 'test.about.get');
    assert.equal(retryEvents[0].status, 429);
    assert.equal(retryEvents[0].retryAfterMs, 2000);
    assert.equal(retryEvents[0].delayMs, 0);
    assert.equal(retryEvents[0].willRetry, true);
    assert.equal(retryEvents[1].status, 403);
    assert.equal(retryEvents[1].reason, 'rateLimitExceeded');
    assert.equal(retryEvents[1].willRetry, true);

    // AbortSignal must cancel retry sleep immediately even with scale=1 and a 10s delay
    await withTempEnv({ TSUBASA_DRIVE_RETRY_SCALE: '1' }, async () => {
      const controller = new AbortController();
      let attempts = 0;
      const startedAt = Date.now();

      setTimeout(() => controller.abort(new Error('cancelled-by-test')), 30);

      await assert.rejects(
        () =>
          withDriveRetry(
            async () => {
              attempts += 1;
              const err = new Error('transient 503') as Error & { status?: number };
              err.status = 503;
              throw err;
            },
            { maxRetries: 3, baseDelayMs: 10_000, signal: controller.signal, label: 'test.abort' }
          ),
        /cancelled-by-test/
      );

      const elapsedMs = Date.now() - startedAt;
      assert.equal(attempts, 1);
      assert.ok(elapsedMs < 1000, `Expected immediate abort, took ${elapsedMs}ms`);
    });
  });

  it('exposes populated drive state via getDriveDebugState() and GET /api/debug/state, then clears on resetDriveRuntimeStateForTests()', async () => {
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id)
         VALUES ('acct-1', 'acct-1@example.com', 'Account 1', 1)`
      )
      .run();

    await markAccountSyncError('acct-1', new Error('sync boom 401'));
    setCachedRemoteFolder('root-1', '/docs', 'drive-folder-1');

    const alice = fakeDrive.addAccount({ email: 'dbg@example.com' });
    const oauth = createOAuth2Client(alice.clientId, alice.clientSecret);
    oauth.setCredentials({
      access_token: alice.accessToken,
      refresh_token: alice.refreshToken,
      expiry_date: Date.now() + 3_600_000,
    });
    const drive = createDriveClient(oauth);
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: '/drive/v3/about',
      status: 403,
      reason: 'rateLimitExceeded',
      once: true,
    });
    await withDriveRetry(() => drive.about.get({ fields: 'user' }), {
      maxRetries: 2,
      label: 'debug.probe',
    });

    const app = env.createApp({ enableHttpLogger: false });
    const resBefore = await app.request('/api/debug/state');
    assert.equal(resBefore.status, 200);
    const bodyBefore = (await resBefore.json()) as DebugStateResponse;

    assert.ok(bodyBefore.drive !== null);
    assert.equal(bodyBefore.drive.lastSyncErrors['acct-1']?.message, 'sync boom 401');
    assert.equal(bodyBefore.drive.remoteFolderCache.size, 1);
    assert.ok(bodyBefore.drive.recentDriveErrors.some((e) => e.operation === 'debug.probe'));
    assert.deepEqual(bodyBefore.drive.outbox, getDriveDebugState().outbox);

    resetDriveRuntimeStateForTests();

    const resAfter = await app.request('/api/debug/state');
    assert.equal(resAfter.status, 200);
    const bodyAfter = (await resAfter.json()) as DebugStateResponse;
    assert.deepEqual(bodyAfter.drive.lastSyncErrors, {});
    assert.equal(bodyAfter.drive.remoteFolderCache.size, 0);
    assert.deepEqual(bodyAfter.drive.recentDriveErrors, []);
    assert.deepEqual(bodyAfter.drive.inFlightUploadPaths, []);
    assert.deepEqual(bodyAfter.drive.activeUploadReservations, {});
  });
});
