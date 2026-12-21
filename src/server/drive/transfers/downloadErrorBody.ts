const MAX_ERROR_BODY_BYTES = 64 * 1024;

export async function readBoundedErrorBody(res: Response, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!res.body) {
    return '';
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const cancelOnAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener('abort', cancelOnAbort, { once: true });

  try {
    while (totalBytes < MAX_ERROR_BODY_BYTES) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      const remaining = MAX_ERROR_BODY_BYTES - totalBytes;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    }
  } catch (err) {
    if (signal?.aborted) {
      throw signal.reason ?? err;
    }
  } finally {
    signal?.removeEventListener('abort', cancelOnAbort);
    if (totalBytes === MAX_ERROR_BODY_BYTES) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  return chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
}
