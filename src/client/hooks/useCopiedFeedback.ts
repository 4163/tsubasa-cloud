import { useCallback, useEffect, useRef, useState } from 'react';
import { COPY_FEEDBACK_DURATION_MS } from '../utils/format.js';

const DEFAULT_COPIED_KEY = '__default__';

export interface UseCopiedFeedbackOptions<K extends string = string> {
  durationMs?: number;
  onChange?: (copiedKey: K | null) => void;
}

export interface CopiedFeedbackState<K extends string = string> {
  copiedKey: K | null;
  isCopied: (key?: K) => boolean;
  markCopied: (key?: K) => void;
  clearCopied: () => void;
}

export function useCopiedFeedback<K extends string = string>(
  options?: UseCopiedFeedbackOptions<K>
): CopiedFeedbackState<K> {
  const durationMs = options?.durationMs ?? COPY_FEEDBACK_DURATION_MS;
  const [copiedKey, setCopiedKey] = useState<K | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(false);
  const onChangeRef = useRef(options?.onChange);
  onChangeRef.current = options?.onChange;

  const clearCopied = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopiedKey(null);
  }, []);

  const markCopied = useCallback(
    (key?: K) => {
      if (!mountedRef.current) return;
      const nextKey = (key ?? DEFAULT_COPIED_KEY) as K;
      setCopiedKey(nextKey);
      onChangeRef.current?.(nextKey);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopiedKey((prev) => (prev === nextKey ? null : prev));
        onChangeRef.current?.(null);
      }, durationMs);
    },
    [durationMs]
  );

  const isCopied = useCallback(
    (key?: K) => (key === undefined ? copiedKey !== null : copiedKey === key),
    [copiedKey]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  return { copiedKey, isCopied, markCopied, clearCopied };
}
