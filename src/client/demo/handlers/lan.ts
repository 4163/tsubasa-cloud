import {
  LAN_SESSION_TTL_MS,
  PAIRING_CODE_TTL_MS,
  type LanPairResult,
  type LanPairingCode,
  type LanStatus,
} from '../../../shared/lanAccess.js';
import { registerDemoResetListener } from '../db.js';
import { DemoHttpError } from './shared.js';

let demoLanEnabled = false;
let demoSessionCount = 0;

registerDemoResetListener(() => {
  demoLanEnabled = false;
  demoSessionCount = 0;
});

function buildDemoLanStatus(): LanStatus {
  return {
    enabled: demoLanEnabled,
    lanAvailable: true,
    port: demoLanEnabled ? 28300 : null,
    isLoopback: true,
    paired: true,
    addresses: demoLanEnabled ? ['http://192.168.1.10:28300'] : [],
    sessionCount: demoLanEnabled ? demoSessionCount : 0,
  };
}

export function handleGetLanStatus(): LanStatus {
  return buildDemoLanStatus();
}

export function handleConfigureLan(enabled: boolean): LanStatus {
  demoLanEnabled = enabled;
  if (!enabled) {
    demoSessionCount = 0;
  }
  return buildDemoLanStatus();
}

export function handleIssueDemoPairingCode(): LanPairingCode {
  if (!demoLanEnabled) {
    throw new DemoHttpError(403, 'LAN access disabled', 'LAN_ACCESS_DISABLED');
  }
  const code = '12345678';
  return {
    code,
    expiresAt: Date.now() + PAIRING_CODE_TTL_MS,
    links: [`http://192.168.1.10:28300/#pair=${code}`],
  };
}

export function handlePairDemo(code: string): LanPairResult {
  if (!demoLanEnabled) {
    throw new DemoHttpError(403, 'Mobile browser access is off', 'LAN_ACCESS_DISABLED');
  }
  if (!/^\d{8}$/.test(code.trim())) {
    throw new DemoHttpError(401, 'Invalid or expired pairing code', 'INVALID_PAIRING_CODE');
  }
  demoSessionCount += 1;
  return {
    paired: true,
    expiresAt: Date.now() + LAN_SESSION_TTL_MS,
  };
}

export function handleRevokeDemoLanSessions(): LanStatus {
  demoSessionCount = 0;
  return buildDemoLanStatus();
}

export function handleLogoutDemoLan(): { paired: false } {
  demoSessionCount = Math.max(0, demoSessionCount - 1);
  return { paired: false };
}
