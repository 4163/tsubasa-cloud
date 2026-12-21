function formatPageErrors(errors) {
  return `Unexpected page runtime errors (${errors.length}):\n${errors
    .map((err, idx) => `  ${idx + 1}. [${err.kind}] ${err.message}`)
    .join('\n')}`;
}

export function attachPageErrorGuards(page, options = {}) {
  const allowedConsoleErrors = options.allowedConsoleErrors ?? [];
  const allowedServerErrorUrls = options.allowedServerErrorUrls ?? [];
  const errors = [];
  const { promise: firstError, reject } = Promise.withResolvers();
  firstError.catch(() => {});

  const recordError = (entry) => {
    errors.push(entry);
    if (errors.length === 1) reject(new Error(formatPageErrors(errors)));
  };

  const onPageError = (err) => {
    recordError({
      kind: 'pageerror',
      message: err.stack || err.message || String(err),
    });
  };

  const onConsole = (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (allowedConsoleErrors.some((pattern) => pattern.test(text))) {
      return;
    }
    recordError({
      kind: 'console.error',
      message: text,
    });
  };

  const onResponse = (res) => {
    const status = res.status();
    if (status < 500) return;
    const url = res.url();
    if (allowedServerErrorUrls.some((pattern) => pattern.test(url))) {
      return;
    }
    recordError({
      kind: 'http>=500',
      message: `HTTP ${status} ${url}`,
      url,
      status,
    });
  };

  page.on('pageerror', onPageError);
  page.on('console', onConsole);
  page.on('response', onResponse);

  const throwIfFailed = () => {
    if (errors.length > 0) {
      throw new Error(formatPageErrors(errors));
    }
  };

  return {
    errors,
    firstError,
    race(promise) {
      return Promise.race([firstError, promise]);
    },
    throwIfFailed,
    assertNoErrors: throwIfFailed,
    dispose() {
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
      page.off('response', onResponse);
    },
  };
}
