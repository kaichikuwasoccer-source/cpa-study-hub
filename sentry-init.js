/**
 * Study Hub フロントエンド用 Sentry 初期化モジュール
 * - ビルドツールなしの静的HTML構成のため、/api/sentry-config から
 *   Vercelの環境変数（SENTRY_DSN 等）を取得して Sentry Browser SDK を初期化する。
 */
(function initStudyHubSentry() {
  let isEnabled = false;
  let sentryConfig = { enabled: false, environment: 'unknown', release: null };

  const readyPromise = (async function bootstrap() {
    // file:// 直開きやオフライン時は静かにスキップ
    if (typeof window === 'undefined' || window.location.protocol === 'file:') {
      return sentryConfig;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return sentryConfig;
    }

    try {
      const res = await fetch('/api/sentry-config', {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return sentryConfig;

      const config = await res.json();
      sentryConfig = {
        enabled: Boolean(config && config.enabled && config.dsn),
        environment: (config && config.environment) || 'production',
        release: (config && config.release) || null,
      };

      if (!sentryConfig.enabled) {
        return sentryConfig;
      }

      if (window.Sentry && typeof window.Sentry.init === 'function') {
        window.Sentry.init({
          dsn: config.dsn,
          environment: sentryConfig.environment,
          release: sentryConfig.release || undefined,
          tracesSampleRate: typeof config.tracesSampleRate === 'number' ? config.tracesSampleRate : 0.1,
          sendDefaultPii: false,
        });
        isEnabled = true;
      }
    } catch (_) {
      // 設定取得失敗時はアプリ本体に影響を与えない
    }

    return sentryConfig;
  })();

  window.StudyHubSentry = {
    ready: readyPromise,
    isEnabled: function () {
      return isEnabled;
    },
    getConfig: function () {
      return { ...sentryConfig };
    },
    captureException: function (error, context) {
      if (!isEnabled || !window.Sentry) return null;
      if (context && typeof window.Sentry.withScope === 'function') {
        let eventId = null;
        window.Sentry.withScope(function (scope) {
          if (context.tags) {
            Object.entries(context.tags).forEach(function ([k, v]) {
              scope.setTag(k, String(v));
            });
          }
          if (context.extra) {
            Object.entries(context.extra).forEach(function ([k, v]) {
              scope.setExtra(k, v);
            });
          }
          eventId = window.Sentry.captureException(error);
        });
        return eventId;
      }
      return window.Sentry.captureException(error);
    },
    captureMessage: function (message, level) {
      if (!isEnabled || !window.Sentry) return null;
      return window.Sentry.captureMessage(String(message), level || 'info');
    },
  };
})();
