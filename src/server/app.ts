import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { isLanControlPath, TSUBASA_INSTANCE_HEADER, type LanFrontend } from '../shared/lanAccess.js';
import { acceptsOrigin, isBrowserRequest, isRemoteRequest, LanAccess } from './lan.js';
import { FOLDER_VIEWERS_PATH } from '../shared/folderViewerShare.js';
import { getPackageRootDir } from './paths.js';
import lanRouter, { DESKTOP_EVENTS_PATH } from './routes/lan.js';
import type { AuthCompletedEvent } from '../shared/desktop.js';
import { createAccountsRouter } from './routes/accounts.js';
import debugRouter from './routes/debug.js';
import discrepanciesRouter from './routes/discrepancies.js';
import filesRouter from './routes/files.js';
import foldersRouter from './routes/folders.js';
import instanceRouter, { getUploadInstanceId, hasWorkspaceLease } from './routes/instance.js';
import itemsRouter from './routes/items.js';
import jobsRouter from './routes/jobs.js';
import poolsRouter from './routes/pools.js';
import rebalanceRouter from './routes/rebalance.js';
import shareRouter from './routes/share.js';
import storageRouter from './routes/storage.js';
import syncRouter from './routes/sync.js';
import transfersRouter from './routes/transfers.js';
import trashRouter from './routes/trash.js';
import { closeAllSourceAuthSessions, openTransferAdmission, quiesceTransferJobs, recoverOrphanedTransferJobsOnStartup } from './drive/index.js';

export type { AuthCompletedEvent };

export async function recoverOrphanedJobsForLocalCli(): Promise<void> {
  openTransferAdmission();
  await recoverOrphanedTransferJobsOnStartup();
}

export function closeSourceAuthSessionsForLocalCli(): void {
  closeAllSourceAuthSessions();
}

export async function quiesceActiveJobsForShutdown(timeoutMs?: number): Promise<void> {
  closeAllSourceAuthSessions();
  await quiesceTransferJobs(timeoutMs);
}

export interface CreateAppOptions {
  lan?: LanAccess;
  lanStaticDir?: string;
  enableHttpLogger?: boolean;
  enableCompress?: boolean;
  staticDir?: string;
  onAuthCompleted?: (payload: AuthCompletedEvent) => void;
}

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
}

function isPathWithinDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function readStaticFileIfExists(filePath: string): Promise<Buffer | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) {
      return null;
    }
    return await fs.promises.readFile(filePath);
  } catch {
    return null;
  }
}

function createStaticResponse(
  method: string,
  filePath: string,
  content: Buffer,
  cacheControl: string
): Response {
  const headers = new Headers({
    'Content-Type': getContentType(filePath),
    'Content-Length': String(content.byteLength),
    'Cache-Control': cacheControl,
  });
  const body =
    method === 'HEAD'
      ? null
      : content.buffer instanceof ArrayBuffer
        ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
        : new Uint8Array(content);
  return new Response(body, { status: 200, headers });
}

const distDir = path.join(getPackageRootDir(), 'dist');

function hasFrontend(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, 'index.html'), { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

export function resolveLanFrontend({
  staticDir,
  lanStaticDir,
}: CreateAppOptions): { mode: LanFrontend; dir: string | undefined } {
  if (staticDir) {
    return hasFrontend(staticDir)
      ? { mode: 'static', dir: staticDir }
      : { mode: 'none', dir: undefined };
  }
  if (lanStaticDir) {
    return {
      mode: 'dev',
      dir: hasFrontend(lanStaticDir) ? lanStaticDir : hasFrontend(distDir) ? distDir : undefined,
    };
  }
  return hasFrontend(distDir)
    ? { mode: 'static', dir: distDir }
    : { mode: 'none', dir: undefined };
}

export function resolveLanFrontendDir(options: CreateAppOptions): string | undefined {
  return resolveLanFrontend(options).dir;
}

function isFrontendAsset(pathname: string): boolean {
  return /^\/(?:assets\/[\w./-]+|favicon(?:-\d+x\d+)?\.(?:svg|ico|png)|apple-touch-icon\.png)$/.test(pathname)
    && !pathname.includes('..');
}

function attachStaticFrontend(router: { on: Hono['on'] }, options: CreateAppOptions): void {
  router.on(['GET', 'HEAD'], '*', async (c) => {
    const reqPath = c.req.path;
    if (reqPath === '/api' || reqPath.startsWith('/api/')) {
      return c.notFound();
    }

    const remote = isRemoteRequest(c);
    const control = isLanControlPath(reqPath);
    const asset = isFrontendAsset(reqPath);
    if (!options.staticDir && !remote && !control && !asset) return c.notFound();
    const frontend = resolveLanFrontend(options);
    if (!frontend.dir) return c.notFound();
    const resolvedStaticDir = path.resolve(frontend.dir);
    const indexHtmlPath = path.join(resolvedStaticDir, 'index.html');

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(reqPath);
    } catch {
      return c.text('Bad Request', 400);
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      return c.notFound();
    }

    const relativePath = decodedPath.replace(/^\/+/, '');
    const isAssetRequest = decodedPath.startsWith('/assets/');

    if (!control && relativePath.length > 0) {
      const candidatePath = path.resolve(resolvedStaticDir, relativePath);
      if (!isPathWithinDir(resolvedStaticDir, candidatePath)) {
        return c.notFound();
      }

      const content = await readStaticFileIfExists(candidatePath);
      if (content !== null) {
        const cacheControl = isAssetRequest && frontend.mode === 'static' ? 'public, max-age=31536000, immutable' : 'no-cache';
        return createStaticResponse(c.req.method, candidatePath, content, cacheControl);
      }

      if (isAssetRequest || asset) {
        return c.notFound();
      }
    }

    const indexContent = await readStaticFileIfExists(indexHtmlPath);
    if (indexContent === null) {
      return c.notFound();
    }

    return createStaticResponse(c.req.method, indexHtmlPath, indexContent, 'no-cache');
  });
}

function shouldBypassCompression(reqPath: string, formatQuery: string | undefined): boolean {
  if (reqPath === DESKTOP_EVENTS_PATH) return true;
  if (reqPath === FOLDER_VIEWERS_PATH) return true;
  if (reqPath === '/api/sync/rebalance/batch/stream') {
    return true;
  }
  if (reqPath === '/api/export' && (formatQuery ?? '').trim().toLowerCase() === 'jsonl') {
    return true;
  }
  if (reqPath.startsWith('/api/files/') && reqPath.endsWith('/download')) {
    return true;
  }
  if (reqPath.startsWith('/api/items/download/')) {
    return true;
  }
  return false;
}

export function createApp(options: CreateAppOptions = {}) {
  const {
    enableHttpLogger = true,
    enableCompress = true,
    staticDir,
    onAuthCompleted,
  } = options;
  const app = new Hono();

  if (enableCompress) {
    const compressMiddleware = compress();
    app.use('*', async (c, next) => {
      if (shouldBypassCompression(c.req.path, c.req.query('format'))) {
        return next();
      }
      return compressMiddleware(c, next);
    });
  }

  if (enableHttpLogger) {
    const httpLogger = logger();
    app.use('*', async (c, next) => {
      if (c.req.path === DESKTOP_EVENTS_PATH || c.req.path === '/api/instance/heartbeat' ||
        c.req.path === '/api/health' || c.req.path === '/api/auth/callback') {
        return next();
      }
      return httpLogger(c, next);
    });
  }

  const lan = options.lan ?? new LanAccess();
  app.use('*', async (c, next) => {
    if (!acceptsOrigin(c, !staticDir)) return c.json({ error: 'Untrusted host or origin', code: 'ORIGIN_DENIED' }, 403);
    c.set('lanAccess', lan);
    c.set('lanFrontend', resolveLanFrontend(options).mode);
    return next();
  });
  app.use('/api/*', cors({
    origin: (origin) => origin || null,
    credentials: true,
    allowHeaders: [
      TSUBASA_INSTANCE_HEADER, 'Content-Type', 'Content-Range', 'Range', 'If-None-Match',
      'X-Tsubasa-Local-Md5', 'X-File-Hash', 'X-Virtual-Path', 'X-File-Size',
      'X-Account-Id', 'X-Conflict-Mode', 'X-Pool-Id',
    ],
  }));
  app.use('*', async (c, next) => {
    const path = c.req.path;
    const remote = isRemoteRequest(c);
    if (path === FOLDER_VIEWERS_PATH || path.startsWith('/api/lan/') || path.startsWith('/api/accounts/auth-url/')) {
      c.header('Cache-Control', 'no-store');
    }
    if (remote) {
      const read = c.req.method === 'GET' || c.req.method === 'HEAD';
      if (read && path === '/api/lan/status') return next();
      if (!lan.enabled) return c.json({ error: 'LAN access disabled', code: 'LAN_ACCESS_DISABLED' }, 403);
      if (!path.startsWith('/api/')) {
        return read && (path === '/' || path === '/index.html' || isFrontendAsset(path)) ? next() : c.notFound();
      }
      if (path === '/api/lan/pair' && c.req.method === 'POST') return next();
      if (path.startsWith('/api/accounts/auth-url/') || path === '/api/auth/callback') {
        return c.json({ error: 'Sign in on the desktop', code: 'OAUTH_DESKTOP_ONLY' }, 403);
      }
      if ((path.startsWith('/api/lan/') && path !== '/api/lan/logout') ||
        path === FOLDER_VIEWERS_PATH || path === '/api/health' || path.startsWith('/api/debug/') ||
        path.startsWith('/api/transfers/import-drive') || path.startsWith('/api/transfers/source-tokens') ||
        path === '/api/transfers/source-auth' || path.startsWith('/api/transfers/source-auth/')) {
        return c.json({ error: 'Desktop access required', code: 'LOOPBACK_ONLY' }, 403);
      }
      if (!lan.session(c)) return c.json({ error: 'Pairing required', code: 'PAIRING_REQUIRED' }, 401);
      if (path.startsWith('/api/instance/') || path === '/api/lan/logout') return next();
      if (!hasWorkspaceLease(c)) return c.json({ error: 'Inactive session', code: 'INSTANCE_NOT_ACTIVE' }, 409);
    }
    const upload = /^\/api\/(?:files\/upload|transfers\/(?:upload|[^/]+\/(?:probe|chunk)))$/;
    if (
      upload.test(path) &&
      (remote || Boolean(c.req.header(TSUBASA_INSTANCE_HEADER)) || isBrowserRequest(c)) &&
      !getUploadInstanceId(c)
    ) {
      return c.json({ error: 'Inactive upload owner', code: 'INSTANCE_NOT_ACTIVE' }, 409);
    }
    return next();
  });

  const routes = app
    .route('/', lanRouter)
    .route('/', instanceRouter)
    .route('/', poolsRouter)
    .route('/', storageRouter)
    .route('/', createAccountsRouter({ serveStatic: Boolean(staticDir), onAuthCompleted }))
    .route('/', syncRouter)
    .route('/', foldersRouter)
    .route('/', filesRouter)
    .route('/', itemsRouter)
    .route('/', trashRouter)
    .route('/', discrepanciesRouter)
    .route('/', rebalanceRouter)
    .route('/', shareRouter)
    .route('/', transfersRouter)
    .route('/', jobsRouter);

  if (process.env.TSUBASA_DEBUG === '1') {
    routes.route('/', debugRouter);
  }

  if (staticDir || options.lanStaticDir || options.lan) attachStaticFrontend(routes, options);

  return routes;
}

export type AppType = ReturnType<typeof createApp>;
