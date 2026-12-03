/**
 * 【一時テスト用】Sentry サーバー側動作確認エンドポイント
 * 本番環境での動作確認が完了したら、sentry-test.html と合わせてこのファイルを削除してください。
 */
const { captureServerError, getSentryDsn, getSentryEnvironment } = require('./_sentry');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({
      status: 'error',
      message: 'POST リクエストのみ受け付けています（誤発火防止のため GET は無効です）。',
    });
  }

  if (!getSentryDsn()) {
    return res.status(503).json({
      status: 'error',
      code: 'SENTRY_DSN_MISSING',
      message: '環境変数 SENTRY_DSN が設定されていません。Vercel の Environment Variables を確認してください。',
    });
  }

  const testError = new Error(
    `[Sentry Test] サーバー側（Vercel API）テストエラー (${new Date().toISOString()})`
  );
  const eventId = await captureServerError(testError, {
    endpoint: '/api/sentry-test',
    tags: { test: 'true', source: 'sentry-test-page' },
    extra: { triggeredAt: new Date().toISOString() },
  });

  return res.status(500).json({
    status: 'ok',
    message: 'サーバー側のテストエラーを Sentry へ送信しました。',
    eventId,
    environment: getSentryEnvironment(),
  });
};
