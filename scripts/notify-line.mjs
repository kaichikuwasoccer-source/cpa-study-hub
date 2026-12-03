#!/usr/bin/env node
/**
 * LINE Messaging API プッシュ通知スクリプト
 * AI Error Fixer Agent が PR を作成した際（または要手動確認時）に
 * 自分の LINE へ原因要約と PR リンクを通知する。
 *
 * 必要な環境変数（GitHub Secrets）:
 *  - LINE_CHANNEL_ACCESS_TOKEN : LINE Messaging API の長期チャネルアクセストークン
 *  - LINE_USER_ID              : 通知先ユーザーID（U から始まる文字列）
 */

const token = String(process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
const userId = String(process.env.LINE_USER_ID || '').trim();

const hasChanges = String(process.env.HAS_CHANGES || '').toLowerCase() === 'true';
const prTitle = String(process.env.PR_TITLE || '').trim();
const prUrl = String(process.env.PR_URL || '').trim();
const errorMessage = String(process.env.ERROR_MESSAGE || '').trim();
const causeSummary = String(process.env.CAUSE_SUMMARY || '').trim();
const runUrl = String(process.env.GITHUB_RUN_URL || '').trim();
const sentryIssueUrl = String(process.env.SENTRY_ISSUE_URL || '').trim();

function truncate(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

async function main() {
  if (!token || !userId) {
    console.log('[LINE Notify] LINE_CHANNEL_ACCESS_TOKEN または LINE_USER_ID が未設定のため通知をスキップしました。');
    return;
  }

  const lines = hasChanges && prUrl
    ? [
        '🤖 Study Hub AI監視エージェント',
        '🚨 本番エラーを検知し、修正案PRを作成しました！',
        '',
        `■ PRタイトル`,
        truncate(prTitle || '修正案PR', 100),
        '',
        `■ エラー内容`,
        truncate(errorMessage || '(なし)', 160),
        causeSummary ? `\n■ 原因の要約\n${truncate(causeSummary, 220)}` : null,
        '',
        `■ PRの確認・マージはこちら`,
        prUrl,
        sentryIssueUrl ? `\n■ Sentry Issue\n${sentryIssueUrl}` : null,
      ]
    : [
        '🤖 Study Hub AI監視エージェント',
        '⚠️ エラーを検知しましたが、自動修正PRは作成されませんでした（手動確認が必要です）。',
        '',
        `■ エラー内容`,
        truncate(errorMessage || '(なし)', 180),
        causeSummary ? `\n■ AIによる原因分析\n${truncate(causeSummary, 250)}` : null,
        runUrl ? `\n■ 詳細ログ（GitHub Actions）\n${runUrl}` : null,
        sentryIssueUrl ? `\n■ Sentry Issue\n${sentryIssueUrl}` : null,
      ];

  const text = lines.filter((l) => l !== null).join('\n').slice(0, 4500);

  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      to: userId,
      messages: [{ type: 'text', text }],
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`LINE Messaging API エラー (HTTP ${res.status}): ${errText.slice(0, 300)}`);
  }

  console.log('[LINE Notify] LINE へのプッシュ通知を送信しました。');
}

main().catch((err) => {
  // 通知失敗で PR 作成自体の成功を失敗扱いにしないよう警告ログで終了
  console.warn('[LINE Notify] 通知送信に失敗しました:', err.message);
});
