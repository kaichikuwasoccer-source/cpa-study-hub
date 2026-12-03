const {
  getSentryEnvironment,
  getSentryRelease,
  getTracesSampleRate,
} = require('./_sentry');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    return res.status(204).end();
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ status: 'error', message: 'Method Not Allowed' });
  }

  // クライアント用DSN（未指定時は共通の SENTRY_DSN にフォールバック）
  const dsn = String(
    process.env.PUBLIC_SENTRY_DSN ||
    process.env.SENTRY_DSN ||
    ''
  ).trim();

  return res.status(200).json({
    enabled: Boolean(dsn),
    dsn,
    environment: getSentryEnvironment(),
    release: getSentryRelease() || null,
    tracesSampleRate: getTracesSampleRate(),
  });
};
