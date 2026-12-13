export async function writeChunkToStream(
  stream: NodeJS.WritableStream,
  chunk: Uint8Array | string
): Promise<void> {
  if (stream.write(chunk)) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}
