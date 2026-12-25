import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { describe, it, type TestContext } from 'node:test';
import type { IpcMain, Shell, WebContents } from 'electron';
import { attachDownloads } from '../../src/electron/downloads.js';
import type { DesktopDownloadItem } from '../../src/shared/desktop.js';

function createDownload(t: TestContext) {
  const id = randomUUID();
  const origin = 'http://127.0.0.1:9000';
  const updates: DesktopDownloadItem[] = [];
  const handlers = new Map<string, (event: unknown, payload: unknown) => boolean>();
  const ipc = {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => boolean) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  };
  const session = Object.assign(new EventEmitter(), {
    webRequest: { onHeadersReceived() {}, onErrorOccurred() {} },
  });
  let url = '';
  const mainFrame = { url: origin };
  const contents = {
    session,
    mainFrame,
    downloadURL(value: string) { url = value; },
    isDestroyed: () => false,
    send(channel: string, summary: DesktopDownloadItem) {
      assert.equal(channel, 'tsubasa:download-updated');
      updates.push({ ...summary });
    },
  } as unknown as WebContents;
  const detach = attachDownloads(
    contents, { serverUrl: origin, rendererUrl: origin }, (sender) => sender === contents,
    ipc as unknown as IpcMain, {} as Shell
  );
  t.after(() => {
    if (handlers.size > 0) detach();
    assert.equal(handlers.size, 0);
    assert.equal(session.listenerCount('will-download'), 0);
  });
  const event = { sender: contents, senderFrame: mainFrame };
  function invoke(action: string, payload: unknown = id, sender: unknown = event) {
    const handle = handlers.get(`tsubasa:download-${action}`);
    assert.ok(handle, `Missing handler for ${action}`);
    return handle(sender, payload);
  }
  assert.equal(invoke('start', { kind: 'file', fileId: 'a', poolId: 1, filename: 'a.txt', id }), true);
  const item = Object.assign(new EventEmitter(), {
    paused: false,
    resumable: true,
    cancelled: false,
    received: 0,
    getURL: () => url,
    getURLChain: () => [url],
    getInitiatorOrigin: () => origin,
    getContentDisposition: () => 'attachment; filename="a.txt"',
    getReceivedBytes: () => item.received,
    getTotalBytes: () => 100,
    getSavePath: () => '/downloads/a.txt',
    isPaused: () => item.paused,
    canResume: () => item.resumable,
    pause() { this.paused = true; },
    resume() { this.paused = false; },
    cancel() {
      this.cancelled = true;
      item.emit('done', {}, 'cancelled');
    },
  });
  const bind = () => session.emit('will-download', {}, item, contents);
  return { id, event, invoke, bind, item, updates, detach };
}

describe('Electron download controls', () => {
  it('publishes state changes immediately and throttles only same-state bytes', (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const { invoke, bind, item, updates } = createDownload(t);
    bind();
    item.received = 25;
    item.emit('updated', {}, 'progressing');
    assert.equal(invoke('pause'), true);
    item.emit('updated', {}, 'progressing');
    assert.equal(invoke('dismiss'), false);
    assert.equal(invoke('resume'), true);
    item.received = 50;
    item.emit('updated', {}, 'interrupted');
    assert.equal(invoke('dismiss'), false);
    assert.equal(invoke('resume'), true);
    now = 120;
    item.received = 75;
    item.emit('updated', {}, 'progressing');
    item.received = 100;
    item.emit('done', {}, 'completed');
    assert.deepEqual(updates.map(({ state, receivedBytes }) => [state, receivedBytes]), [
      ['progressing', 0], ['paused', 25], ['progressing', 25], ['interrupted', 50],
      ['progressing', 50], ['progressing', 75], ['completed', 100],
    ]);
    assert.equal(invoke('pause'), false);
    assert.equal(invoke('dismiss'), true);
  });

  it('rejects invalid commands and ignores late updates after paused cancellation', (t) => {
    const { id, event, invoke, bind, item, updates } = createDownload(t);
    assert.equal(invoke('pause'), false);
    assert.equal(invoke('dismiss'), false);
    bind();
    assert.equal(invoke('resume'), false);
    assert.equal(invoke('pause', id, { ...event, sender: {} }), false);
    assert.equal(invoke('pause', id, { ...event, senderFrame: { ...event.senderFrame } }), false);
    assert.equal(invoke('pause', randomUUID()), false);
    assert.equal(invoke('pause', 1), false);
    assert.equal(invoke('pause'), true);
    assert.equal(invoke('pause'), false);
    assert.equal(invoke('cancel'), true);
    assert.equal(item.cancelled, true);
    item.emit('updated', {}, 'progressing');
    assert.equal(invoke('resume'), false);
    assert.equal(invoke('cancel'), false);
    assert.deepEqual(updates.map((item) => item.state), ['progressing', 'paused', 'cancelled']);
  });

  for (const cause of ['unrecoverable update', 'lost resumability', 'terminal interruption']) {
    it(`fails once on ${cause}`, (t) => {
      const { invoke, bind, item, updates } = createDownload(t);
      bind();
      if (cause === 'terminal interruption') {
        item.emit('done', {}, 'interrupted');
      } else {
        item.resumable = cause === 'lost resumability';
        item.emit('updated', {}, 'interrupted');
        item.resumable = false;
        assert.equal(invoke('resume'), false);
        assert.equal(item.cancelled, true);
      }
      assert.equal(updates.at(-1)?.state, 'failed');
      assert.equal(updates.at(-1)?.error, 'Download interrupted. Retry to start again.');
      assert.equal(updates.filter((item) => item.state === 'failed').length, 1);
      assert.equal(invoke('dismiss'), true);
    });
  }

  it('detaches an interrupted native transfer without publishing teardown events', (t) => {
    const { bind, item, updates, detach } = createDownload(t);
    bind();
    item.emit('updated', {}, 'interrupted');
    detach();
    assert.equal(item.cancelled, true);
    assert.deepEqual(updates.map((item) => item.state), ['progressing', 'interrupted']);
  });
});
