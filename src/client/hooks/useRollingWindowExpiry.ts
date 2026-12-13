import { useEffect, useRef } from 'react';
import { ROLLING_WINDOW_MS } from '../../shared/storageLimits.js';

export function useRollingWindowExpiry(
  oldestTimestampMs: number | null,
  enabled: boolean,
  onExpired?: () => void,
  windowMs = ROLLING_WINDOW_MS
): void {
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  useEffect(() => {
    if (!enabled || oldestTimestampMs === null) return;

    const delayMs = Math.max(1000, oldestTimestampMs + windowMs - Date.now());
    const timer = setTimeout(() => {
      onExpiredRef.current?.();
    }, delayMs);

    return () => clearTimeout(timer);
  }, [oldestTimestampMs, enabled, windowMs]);
}
