let Sentry = null;
try {
  Sentry = require('@sentry/node');
} catch (_) {
  Sentry = null;
}

let initialized = false;

function getSentryDsn() {
  return String(process.env.SENTRY_DSN || '').trim();
}

function getSentryEnvironment() {
  return String(
    process.env.SENTRY_ENVIRONMENT ||
    process.env.VERCEL_ENV ||
    process.env.NODE_ENV ||
    'development'
  ).trim();
}

function getSentryRelease() {
  const release = String(
    process.env.SENTRY_RELEASE ||
    process.env.VERCEL_GIT_COMMIT_SHA ||
    ''
  ).trim();
  return release || undefined;
}

function getTracesSampleRate() {
  const raw = Number(process.env.SENTRY_TRACES_SAMPLE_RATE);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
  return 0.1;
}

function initSentry() {
  if (initialized) return Boolean(Sentry && getSentryDsn());
  initialized = true;

  const dsn = getSentryDsn();
  if (!Sentry || !dsn) {
    return false;
  }

  Sentry.init({
    dsn,
    environment: getSentryEnvironment(),
    release: getSentryRelease(),
    tracesSampleRate: getTracesSampleRate(),
    sendDefaultPii: false,
  });

  return true;
}

/**
 * サーバー側エラーをSentryへ送信し、Serverless Function終了前にflushする
 * @param {unknown} error
 * @param {{ endpoint?: string, tags?: Record<string, string>, extra?: Record<string, unknown> }} [context]
 * @returns {Promise<string|null>} SentryのEvent ID（未設定時はnull）
 */
async function captureServerError(error, context = {}) {
  const ready = initSentry();
  if (!ready || !Sentry) return null;

  const errObj = error instanceof Error ? error : new Error(String(error));
  let eventId = null;

  Sentry.withScope((scope) => {
    scope.setTag('runtime', 'vercel-serverless');
    if (context.endpoint) {
      scope.setTag('endpoint', String(context.endpoint));
    }
    if (context.tags && typeof context.tags === 'object') {
      Object.entries(context.tags).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
          scope.setTag(key, String(value));
        }
      });
    }
    if (context.extra && typeof context.extra === 'object') {
      Object.entries(context.extra).forEach(([key, value]) => {
        scope.setExtra(key, value);
      });
    }
    eventId = Sentry.captureException(errObj);
  });

  try {
    await Sentry.flush(2000);
  } catch (_) {
    // flush失敗で本来のレスポンスを壊さない
  }

  return eventId;
}

/**
 * Vercel Serverless FunctionをSentryでラップする
 * @param {string} endpointName
 * @param {(req: any, res: any) => Promise<any>} handler
 */
function withSentry(endpointName, handler) {
  initSentry();
  return async function sentryWrappedHandler(req, res) {
    try {
      return await handler(req, res);
    } catch (err) {
      await captureServerError(err, {
        endpoint: endpointName,
        extra: {
          method: req?.method,
          url: req?.url,
        },
      });
      if (!res.headersSent) {
        return res.status(500).json({
          status: 'error',
          message: 'サーバー内部エラーが発生しました。時間をおいて再度お試しください。',
        });
      }
    }
  };
}

module.exports = {
  initSentry,
  captureServerError,
  withSentry,
  getSentryDsn,
  getSentryEnvironment,
  getSentryRelease,
  getTracesSampleRate,
};
