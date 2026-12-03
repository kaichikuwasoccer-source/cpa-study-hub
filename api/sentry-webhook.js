/**
 * Sentry Webhook → GitHub Actions (repository_dispatch) 中継エンドポイント
 *
 * Sentry で新しいエラー（Issue）が検知されると自動で呼ばれ、
 * GitHub Actions の「AI Error Fixer Agent」を起動して修正案 PR を自動作成させる。
 *
 * 対応形式:
 *  1. Sentry Internal Integration Webhook（推奨・HMAC-SHA256 署名検証対応）
 *  2. Sentry Legacy WebHooks Integration（クエリ ?token=... または x-webhook-secret 検証対応）
 */

const crypto = require('crypto');

const DEFAULT_GITHUB_REPO = 'kaichikuwasoccer-source/cpa-study-hub';
const DEDUPE_WINDOW_MS = 30 * 60 * 1000; // 同一Issueは30分間再発火させない
const recentIssueTriggers = new Map();

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    if (typeof req.body === 'string') return resolve(req.body);
    if (Buffer.isBuffer(req.body)) return resolve(req.body.toString('utf8'));
    if (req.body && typeof req.body === 'object') return resolve(JSON.stringify(req.body));

    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Webhook の正当性を検証する
 * - SENTRY_WEBHOOK_SECRET が設定されている場合のみ検証（本番では設定を強く推奨）
 */
function verifyWebhookAuth(req, rawBody) {
  const secret = String(process.env.SENTRY_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    return { ok: true, mode: 'unverified-no-secret' };
  }

  // 1. Sentry Internal Integration の HMAC-SHA256 署名（sentry-hook-signature）
  const signature = String(req.headers?.['sentry-hook-signature'] || '').trim();
  if (signature) {
    const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
    if (timingSafeEqualStr(signature, expected)) {
      return { ok: true, mode: 'sentry-hmac' };
    }
    return { ok: false, reason: 'INVALID_SENTRY_SIGNATURE' };
  }

  // 2. ヘッダーまたはクエリパラメータの共有シークレット（Legacy Webhook / 手動テスト用）
  const headerToken = String(req.headers?.['x-webhook-secret'] || '').trim();
  const urlObj = new URL(req.url || '/api/sentry-webhook', 'https://localhost');
  const queryToken = String(urlObj.searchParams.get('token') || '').trim();
  const provided = headerToken || queryToken;

  if (provided && timingSafeEqualStr(provided, secret)) {
    return { ok: true, mode: 'shared-token' };
  }

  return { ok: false, reason: 'UNAUTHORIZED_WEBHOOK' };
}

/**
 * Sentry の stacktrace.frames から読みやすいスタックトレース文字列と該当ファイルを抽出
 */
function formatStackFromEvent(eventObj) {
  const values = eventObj?.exception?.values;
  if (!Array.isArray(values) || values.length === 0) {
    return { stackTrace: '', filePath: '' };
  }

  const lines = [];
  let detectedFile = '';

  for (const ex of values) {
    const header = [ex.type, ex.value].filter(Boolean).join(': ');
    if (header) lines.push(header);

    const frames = ex?.stacktrace?.frames;
    if (Array.isArray(frames)) {
      // Sentry の frames は古い順なので逆順（新しい呼び出し順）に並べる
      const ordered = [...frames].reverse();
      for (const f of ordered.slice(0, 15)) {
        const fname = f.filename || f.abs_path || f.module || '<anonymous>';
        const fn = f.function || '<anonymous>';
        const loc = f.lineno ? `${fname}:${f.lineno}${f.colno ? `:${f.colno}` : ''}` : fname;
        lines.push(`    at ${fn} (${loc})`);
        if (!detectedFile && f.in_app !== false && fname && !fname.startsWith('<')) {
          detectedFile = f.lineno ? `${fname}:${f.lineno}` : fname;
        }
      }
    }
  }

  return {
    stackTrace: lines.join('\n').slice(0, 4000),
    filePath: detectedFile,
  };
}

/**
 * Sentry Webhook ペイロード（Internal Integration / Legacy / Error Event）から
 * GitHub Actions に渡す統一ペイロードを抽出する
 */
function extractErrorPayload(req, body) {
  const resource = String(req.headers?.['sentry-hook-resource'] || '').toLowerCase();
  const action = String(body?.action || '').toLowerCase();

  // --- ケース1: Sentry Internal Integration (issue) ---
  if (resource === 'issue' || body?.data?.issue) {
    // 新規 Issue 作成時のみ自動起動（resolved / assigned / ignored 等での誤発火を防ぐ）
    if (action && action !== 'created') {
      return { skip: true, reason: `Ignored issue action: ${action}` };
    }
    const issue = body.data?.issue || {};
    const meta = issue.metadata || {};
    const errorMessage = [meta.type, meta.value].filter(Boolean).join(': ') || issue.title || 'Unknown Sentry Error';
    const filePath = meta.filename || issue.culprit || '';
    const issueId = String(issue.shortId || issue.id || '');
    const issueUrl = String(issue.permalink || issue.web_url || '');

    return {
      skip: false,
      payload: {
        error_message: String(errorMessage).slice(0, 1000),
        file_path: String(filePath).slice(0, 300),
        stack_trace: String(issue.culprit || '').slice(0, 4000),
        sentry_issue_id: issueId.slice(0, 60),
        sentry_issue_url: issueUrl.slice(0, 500),
      },
    };
  }

  // --- ケース2: Sentry Internal Integration (event_alert) ---
  if (resource === 'event_alert' || body?.data?.event) {
    const ev = body.data?.event || {};
    const { stackTrace, filePath } = formatStackFromEvent(ev);
    const errorMessage = ev.title || ev.message || 'Unknown Sentry Event Error';
    const issueId = String(ev.issue_id || ev.event_id || '');
    const issueUrl = String(ev.web_url || ev.issue_url || '');

    return {
      skip: false,
      payload: {
        error_message: String(errorMessage).slice(0, 1000),
        file_path: String(filePath || ev.culprit || '').slice(0, 300),
        stack_trace: stackTrace,
        sentry_issue_id: issueId.slice(0, 60),
        sentry_issue_url: issueUrl.slice(0, 500),
      },
    };
  }

  // --- ケース3: Sentry Legacy WebHooks Integration (Alert Rule) ---
  if (body?.event || body?.message || body?.culprit) {
    const ev = body.event || {};
    const { stackTrace, filePath } = formatStackFromEvent(ev);
    const errorMessage = body.message || ev.title || ev.metadata?.value || 'Unknown Sentry Alert Error';
    const issueId = String(body.id || ev.issue_id || '');
    const issueUrl = String(body.url || ev.web_url || '');

    return {
      skip: false,
      payload: {
        error_message: String(errorMessage).slice(0, 1000),
        file_path: String(filePath || body.culprit || ev.culprit || '').slice(0, 300),
        stack_trace: stackTrace,
        sentry_issue_id: issueId.slice(0, 60),
        sentry_issue_url: issueUrl.slice(0, 500),
      },
    };
  }

  return { skip: true, reason: 'Unrecognized or non-error Sentry webhook payload' };
}

function isDuplicateRecentIssue(issueKey) {
  if (!issueKey) return false;
  const now = Date.now();
  const prev = recentIssueTriggers.get(issueKey);
  if (prev && now - prev < DEDUPE_WINDOW_MS) {
    return true;
  }
  recentIssueTriggers.set(issueKey, now);
  if (recentIssueTriggers.size > 200) {
    for (const [k, ts] of recentIssueTriggers.entries()) {
      if (now - ts >= DEDUPE_WINDOW_MS) recentIssueTriggers.delete(k);
    }
  }
  return false;
}

/**
 * 同じ Issue に対するオープン PR がすでにあれば重複作成を防止する
 */
async function hasExistingOpenPr(repo, githubToken, issueId) {
  if (!issueId) return false;
  const safeSlug = issueId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  if (!safeSlug) return false;

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=30`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${githubToken}`,
        'User-Agent': 'cpa-study-hub-sentry-webhook',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return false;
    const prs = await res.json();
    if (!Array.isArray(prs)) return false;
    return prs.some((pr) => String(pr?.head?.ref || '').includes(`fix/ai-${safeSlug}-`));
  } catch (_) {
    return false;
  }
}

async function triggerGithubWorkflow(repo, githubToken, clientPayload) {
  const res = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${githubToken}`,
      'Content-Type': 'application/json',
      'User-Agent': 'cpa-study-hub-sentry-webhook',
    },
    body: JSON.stringify({
      event_type: 'sentry_error',
      client_payload: clientPayload,
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`GitHub repository_dispatch failed (HTTP ${res.status}): ${errText.slice(0, 300)}`);
  }
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ status: 'error', message: 'Method Not Allowed' });
  }

  let rawBody = '';
  let body = null;
  try {
    rawBody = await readRawBody(req);
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch (_) {
    return res.status(400).json({ status: 'error', message: 'Invalid JSON payload' });
  }

  // 1. Webhook 署名・シークレット検証
  const auth = verifyWebhookAuth(req, rawBody);
  if (!auth.ok) {
    return res.status(401).json({ status: 'error', code: auth.reason, message: 'Webhook authentication failed' });
  }

  // 2. Sentry ペイロード解析
  const extracted = extractErrorPayload(req, body);
  if (extracted.skip) {
    return res.status(200).json({ status: 'skipped', reason: extracted.reason });
  }

  const payload = extracted.payload;
  const dedupeKey = payload.sentry_issue_id || `${payload.file_path}:${payload.error_message.slice(0, 80)}`;
  if (isDuplicateRecentIssue(dedupeKey)) {
    return res.status(200).json({
      status: 'skipped',
      reason: 'Recently triggered for the same issue (cooldown active)',
      issueId: payload.sentry_issue_id || null,
    });
  }

  // 3. GitHub トークン確認
  const githubToken = String(process.env.GITHUB_DISPATCH_TOKEN || '').trim();
  if (!githubToken) {
    return res.status(503).json({
      status: 'error',
      code: 'GITHUB_DISPATCH_TOKEN_MISSING',
      message: '環境変数 GITHUB_DISPATCH_TOKEN が未設定のため GitHub Actions を起動できません。',
    });
  }

  const repo = String(process.env.GITHUB_REPO || DEFAULT_GITHUB_REPO).trim();

  // 4. 同一 Issue のオープン PR が既にある場合は重複起動を防止
  if (await hasExistingOpenPr(repo, githubToken, payload.sentry_issue_id)) {
    return res.status(200).json({
      status: 'skipped',
      reason: 'An open AI fix PR already exists for this issue',
      issueId: payload.sentry_issue_id,
    });
  }

  // 5. GitHub Actions (repository_dispatch: sentry_error) を起動
  try {
    await triggerGithubWorkflow(repo, githubToken, payload);
    return res.status(202).json({
      status: 'dispatched',
      repo,
      event_type: 'sentry_error',
      issueId: payload.sentry_issue_id || null,
      authMode: auth.mode,
    });
  } catch (err) {
    return res.status(502).json({
      status: 'error',
      message: err.message || 'GitHub Actions dispatch failed',
    });
  }
}

// 単体テスト用にヘルパーもエクスポートしつつ、Vercel Handler として機能させる
handler._internal = {
  verifyWebhookAuth,
  extractErrorPayload,
  formatStackFromEvent,
};

module.exports = handler;
