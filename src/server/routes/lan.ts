import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, setCookie } from 'hono/cookie';
import { validator } from 'hono/validator';
import {
  LAN_SESSION_COOKIE, LAN_SESSION_TTL_MS, TSUBASA_ELECTRON_BOOTSTRAP_HEADER,
  type LanPairResult,
} from '../../shared/lanAccess.js';
import { isRemoteRequest, lanAccess } from '../lan.js';
import { releaseSessionLease } from './instance.js';

function nativeRequest(c: Context): boolean {
  return !isRemoteRequest(c) && !c.req.raw.headers.has('origin') &&
    !Array.from(c.req.raw.headers.keys()).some((key) => key.startsWith('sec-fetch-'));
}

function invalidProof(c: Context) {
  return c.json({ error: 'Native desktop session required', code: 'INVALID_ELECTRON_PROOF' }, 403);
}

const visibility = validator('json', (value, c) => {
  if (typeof value?.visible !== 'boolean') return c.json({ error: 'Expected visible', code: 'VALIDATION_ERROR' }, 400);
  return { visible: value.visible as boolean };
});

const router = new Hono()
  .use('/api/lan/*', bodyLimit({
    maxSize: 4096,
    onError: (c) => c.json({ error: 'Request too large', code: 'PAYLOAD_TOO_LARGE' }, 413),
  }))
  .get('/api/lan/status', (c) => c.json(lanAccess(c).status(c)))
  .post('/api/lan/config', validator('json', (value, c) => {
    if (typeof value?.enabled !== 'boolean') return c.json({ error: 'Expected enabled', code: 'VALIDATION_ERROR' }, 400);
    return { enabled: value.enabled as boolean };
  }), async (c) => {
    const lan = lanAccess(c);
    const { enabled } = c.req.valid('json');
    if (enabled && !lan.available) {
      return c.json({ error: 'Build the web frontend before enabling LAN', code: 'LAN_FRONTEND_UNAVAILABLE' }, 503);
    }
    try {
      await lan.configure(enabled, () => releaseSessionLease('mobile'));
      return c.json(lan.status(c));
    } catch {
      return c.json({ error: 'Cannot configure LAN access', code: 'LAN_BIND_FAILED' }, 503);
    }
  })
  .post('/api/lan/pairing-code', (c) => {
    const lan = lanAccess(c);
    if (!lan.enabled) return c.json({ error: 'LAN access disabled', code: 'LAN_ACCESS_DISABLED' }, 403);
    return c.json(lan.issueCode());
  })
  .post('/api/lan/pair', validator('json', (value) => ({
    code: typeof value?.code === 'string' ? value.code as string : '',
  })), (c) => {
    if (!isRemoteRequest(c)) return c.json({ error: 'Pair from a remote browser', code: 'VALIDATION_ERROR' }, 400);
    const result = lanAccess(c).pair(c, c.req.valid('json').code);
    if (!result) return c.json({ error: 'Invalid or expired pairing code', code: 'INVALID_PAIRING_CODE' }, 401);
    if ('retryAfter' in result) {
      c.header('Retry-After', String(result.retryAfter));
      return c.json({ error: 'Too many pairing attempts', code: 'PAIRING_RATE_LIMITED' }, 429);
    }
    setCookie(c, LAN_SESSION_COOKIE, result.token, {
      httpOnly: true, sameSite: 'Lax', path: '/', maxAge: LAN_SESSION_TTL_MS / 1000,
      secure: new URL(c.req.url).protocol === 'https:',
    });
    return c.json({ paired: true, expiresAt: result.expiresAt } satisfies LanPairResult);
  })
  .post('/api/lan/revoke', async (c) => {
    const lan = lanAccess(c);
    lan.revoke();
    await releaseSessionLease('mobile');
    return c.json(lan.status(c));
  })
  .post('/api/lan/logout', async (c) => {
    const lan = lanAccess(c);
    const key = lan.session(c);
    if (key) {
      lan.logout(key);
      await releaseSessionLease('mobile', key);
    }
    deleteCookie(c, LAN_SESSION_COOKIE, { path: '/' });
    return c.json({ paired: false });
  })
  .post('/api/lan/desktop-session', visibility, (c) => {
    if (!nativeRequest(c) || c.req.header(TSUBASA_ELECTRON_BOOTSTRAP_HEADER) !== '1') return invalidProof(c);
    return c.json({ proof: lanAccess(c).createDesktop(c.req.valid('json').visible) });
  })
  .patch('/api/lan/desktop-session', visibility, async (c) => {
    const lan = lanAccess(c);
    const key = lan.desktop(c, true);
    if (!key || !nativeRequest(c)) return invalidProof(c);
    const { visible } = c.req.valid('json');
    lan.setDesktopVisibility(key, visible);
    if (!visible) await releaseSessionLease('electron', key);
    return c.json({ visible });
  })
  .delete('/api/lan/desktop-session', async (c) => {
    const lan = lanAccess(c);
    const key = lan.desktop(c, true);
    if (!key || !nativeRequest(c)) return invalidProof(c);
    lan.setDesktopVisibility(key, null);
    await releaseSessionLease('electron', key);
    return c.json({ released: true });
  });

export default router;
