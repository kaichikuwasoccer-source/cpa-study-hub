#!/usr/bin/env node
/**
 * AI Error Fixer Agent (Gemini API)
 * Sentry Webhook (repository_dispatch) または手動トリガー (workflow_dispatch) で起動し、
 * エラー内容をもとにリポジトリ内の該当コードを調査・修正して PR 用の情報を出力する。
 *
 * Node.js 20+ 標準モジュールのみで動作（追加 npm 依存なし）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REPO_ROOT = process.cwd();
const ALLOWED_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.css', '.json']);
const BLOCKED_PATH_PREFIXES = ['.git/', '.github/', 'node_modules/', '.vercel/'];
const BLOCKED_EXACT_FILES = new Set(['package-lock.json', '.env', '.env.local', '.env.example']);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isSafeEditablePath(relPath) {
  const normalized = toPosix(path.normalize(relPath)).replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized)) return false;
  if (BLOCKED_EXACT_FILES.has(normalized)) return false;
  if (path.basename(normalized).startsWith('.env')) return false;
  if (BLOCKED_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  const ext = path.extname(normalized).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) return false;
  const abs = path.resolve(REPO_ROOT, normalized);
  return abs.startsWith(REPO_ROOT + path.sep);
}

function listRepoFiles(dir = REPO_ROOT, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = toPosix(path.relative(REPO_ROOT, abs));
    if (entry.isDirectory()) {
      if (['.git', 'node_modules', '.vercel', '.github'].includes(entry.name)) continue;
      listRepoFiles(abs, out);
    } else if (entry.isFile()) {
      if (isSafeEditablePath(rel)) {
        out.push(rel);
      }
    }
  }
  return out;
}

/**
 * 入力の file_path や stack_trace からリポジトリ内の実ファイルと行番号を抽出する
 */
function extractTargetHints(filePathInput, stackTrace, errorMessage, repoFiles) {
  const targetMap = new Map(); // relPath -> Set<lineNumber>
  const addHint = (relPath, lineNum = null) => {
    if (!targetMap.has(relPath)) targetMap.set(relPath, new Set());
    if (Number.isInteger(lineNum) && lineNum > 0) {
      targetMap.get(relPath).add(lineNum);
    }
  };

  const repoFileSet = new Set(repoFiles);

  const matchKnownFile = (rawToken) => {
    if (!rawToken) return null;
    let cleaned = String(rawToken)
      .trim()
      .replace(/^https?:\/\/[^/]+\//i, '')
      .replace(/^app:\/\/\//i, '')
      .replace(/^\/var\/task\//i, '')
      .replace(/^\/+/, '')
      .replace(/^\.\//, '')
      .split('?')[0]
      .split('#')[0];

    if (repoFileSet.has(cleaned)) return cleaned;

    // ベースネームでの一致（例: "auth.js" -> "api/auth.js"）
    const base = path.basename(cleaned);
    const byBase = repoFiles.find((f) => path.basename(f) === base);
    if (byBase) return byBase;

    // 拡張子なしのファイル名一致（例: "sentry-test" -> "api/sentry-test.js"）
    const byStem = repoFiles.find((f) => path.basename(f, path.extname(f)) === base);
    return byStem || null;
  };

  // 1. 明示指定された FILE_PATH
  if (filePathInput) {
    const m = String(filePathInput).match(/^([^:]+)(?::(\d+))?/);
    if (m) {
      const matched = matchKnownFile(m[1]);
      if (matched) addHint(matched, m[2] ? Number(m[2]) : null);
    }
  }

  // 2. スタックトレース・エラーメッセージからファイル名と行番号を抽出
  const combinedText = `${stackTrace || ''}\n${errorMessage || ''}`;
  const pathLineRe = /([A-Za-z0-9_./-]+\.(?:js|mjs|cjs|html|css|json))(?::(\d+))?/g;
  let match;
  while ((match = pathLineRe.exec(combinedText)) !== null) {
    const matched = matchKnownFile(match[1]);
    if (matched) {
      addHint(matched, match[2] ? Number(match[2]) : null);
    }
  }

  // 3. ヒントが1件も見つからない場合は主要なAPI/スクリプトを候補に含める
  if (targetMap.size === 0) {
    for (const fallback of ['api/auth.js', 'api/ocr.js', 'api/coach.js', 'sentry-init.js', 'sw.js']) {
      if (repoFileSet.has(fallback)) addHint(fallback, null);
    }
  }

  return targetMap;
}

/**
 * エラーメッセージ・スタックトレースから検索用キーワード（識別子）を抽出
 */
function extractKeywords(errorMessage, stackTrace) {
  const stopWords = new Set([
    'Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError',
    'Cannot', 'read', 'properties', 'undefined', 'null', 'function', 'object',
    'async', 'await', 'return', 'const', 'https', 'http', 'vercel', 'sentry',
    'module', 'exports', 'handler', 'Object', 'Array', 'String', 'Number',
  ]);
  const text = `${errorMessage || ''} ${stackTrace || ''}`;
  const tokens = text.match(/[A-Za-z_$][A-Za-z0-9_$]{3,}/g) || [];
  const unique = [];
  for (const t of tokens) {
    if (!stopWords.has(t) && !unique.includes(t)) {
      unique.push(t);
      if (unique.length >= 12) break;
    }
  }
  return unique;
}

/**
 * ファイルを読み込み、大きいファイル（index.html等）は関連行を賢く抜粋する
 */
function buildFileContext(relPath, lineNumbers, keywords) {
  const abs = path.resolve(REPO_ROOT, relPath);
  const content = fs.readFileSync(abs, 'utf8');
  const lines = content.split(/\r?\n/);

  if (lines.length <= 500) {
    const numbered = lines.map((l, idx) => `${idx + 1}: ${l}`).join('\n');
    return `### ファイル: ${relPath} (全 ${lines.length} 行)\n\`\`\`\n${numbered}\n\`\`\``;
  }

  // 大容量ファイルは対象行の前後とキーワード一致箇所の前後を抜粋
  const ranges = [];
  const addRange = (center, radius) => {
    const start = Math.max(1, center - radius);
    const end = Math.min(lines.length, center + radius);
    ranges.push([start, end]);
  };

  for (const ln of lineNumbers) {
    addRange(ln, 100);
  }

  if (keywords.length > 0) {
    let keywordHits = 0;
    for (let i = 0; i < lines.length && keywordHits < 6; i++) {
      if (keywords.some((kw) => lines[i].includes(kw))) {
        addRange(i + 1, 35);
        keywordHits++;
      }
    }
  }

  if (ranges.length === 0) {
    addRange(1, 150);
  }

  // 重複範囲をマージ
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = ranges[i];
    if (curr[0] <= prev[1] + 5) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push(curr);
    }
  }

  // 合計最大600行程度に制限
  const snippets = [];
  let totalLines = 0;
  for (const [start, end] of merged) {
    if (totalLines >= 600) break;
    const cappedEnd = Math.min(end, start + (600 - totalLines) - 1);
    const chunk = [];
    for (let ln = start; ln <= cappedEnd; ln++) {
      chunk.push(`${ln}: ${lines[ln - 1]}`);
    }
    totalLines += cappedEnd - start + 1;
    snippets.push(`--- L${start}〜L${cappedEnd} ---\n${chunk.join('\n')}`);
  }

  return `### ファイル: ${relPath} (全 ${lines.length} 行から関連箇所を抜粋)\n\`\`\`\n${snippets.join('\n\n')}\n\`\`\``;
}

/**
 * Gemini API を複数モデルフォールバック付きで呼び出し、JSONレスポンスを取得する
 */
async function callGemini(apiKey, prompt) {
  const models = [
    ...(process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL.trim()] : []),
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-3.1-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-flash-latest',
  ];

  const payload = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.15,
      responseMimeType: 'application/json',
    },
  });

  let lastError = 'Unknown Gemini API error';
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      console.log(`[AI Fixer] Calling Gemini model: ${model}`);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(45000),
      });
      const json = await res.json();
      if (!res.ok) {
        lastError = `${model}: HTTP ${res.status} - ${json?.error?.message || JSON.stringify(json).slice(0, 300)}`;
        console.warn(`[AI Fixer] Model failed: ${lastError}`);
        continue;
      }
      const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      return { parsed, model };
    } catch (err) {
      lastError = `${model}: ${err.message}`;
      console.warn(`[AI Fixer] Model error: ${lastError}`);
    }
  }

  throw new Error(`すべてのGeminiモデル呼び出しに失敗しました: ${lastError}`);
}

/**
 * 改行コード（CRLF/LF）の差を吸収しつつ、search ブロックを replace ブロックで置換する
 */
function applyPatchToFile(relPath, searchStr, replaceStr) {
  if (!isSafeEditablePath(relPath)) {
    return { applied: false, reason: `編集禁止パスです: ${relPath}` };
  }
  const abs = path.resolve(REPO_ROOT, relPath);
  if (!fs.existsSync(abs)) {
    return { applied: false, reason: `ファイルが存在しません: ${relPath}` };
  }

  const original = fs.readFileSync(abs, 'utf8');
  const usesCrlf = original.includes('\r\n');
  const normOriginal = original.replace(/\r\n/g, '\n');
  const normSearch = String(searchStr || '').replace(/\r\n/g, '\n');
  const normReplace = String(replaceStr ?? '').replace(/\r\n/g, '\n');

  if (!normSearch.trim()) {
    return { applied: false, reason: 'search ブロックが空です' };
  }

  const firstIdx = normOriginal.indexOf(normSearch);
  if (firstIdx === -1) {
    return { applied: false, reason: '該当コードブロックがファイル内で一致しませんでした' };
  }
  const secondIdx = normOriginal.indexOf(normSearch, firstIdx + normSearch.length);
  if (secondIdx !== -1) {
    return { applied: false, reason: '該当コードブロックが複数箇所に一致したため安全のためスキップしました' };
  }

  const updatedNorm =
    normOriginal.slice(0, firstIdx) +
    normReplace +
    normOriginal.slice(firstIdx + normSearch.length);

  if (updatedNorm === normOriginal) {
    return { applied: false, reason: '置換前後で内容に変化がありませんでした' };
  }

  const finalContent = usesCrlf ? updatedNorm.replace(/\n/g, '\r\n') : updatedNorm;
  fs.writeFileSync(abs, finalContent, 'utf8');
  return { applied: true, reason: 'OK' };
}

function runSyntaxChecks(modifiedFiles) {
  const results = [];
  for (const relPath of modifiedFiles) {
    const ext = path.extname(relPath).toLowerCase();
    if (!['.js', '.mjs', '.cjs'].includes(ext)) continue;
    const abs = path.resolve(REPO_ROOT, relPath);
    try {
      execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
      results.push({ file: relPath, ok: true, message: 'OK' });
    } catch (err) {
      results.push({
        file: relPath,
        ok: false,
        message: (err.stderr ? err.stderr.toString('utf8') : err.message).trim().slice(0, 400),
      });
    }
  }
  return results;
}

function appendGithubOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const str = String(value ?? '');
  if (str.includes('\n')) {
    const delimiter = `EOF_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    fs.appendFileSync(outPath, `${key}<<${delimiter}\n${str}\n${delimiter}\n`, 'utf8');
  } else {
    fs.appendFileSync(outPath, `${key}=${str}\n`, 'utf8');
  }
}

function appendStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
}

async function main() {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const errorMessage = String(process.env.ERROR_MESSAGE || '').trim();
  const filePathInput = String(process.env.FILE_PATH || '').trim();
  const stackTrace = String(process.env.STACK_TRACE || '').trim();
  const sentryIssueUrl = String(process.env.SENTRY_ISSUE_URL || '').trim();
  const sentryIssueId = String(process.env.SENTRY_ISSUE_ID || '').trim();
  const dryRun = String(process.env.DRY_RUN || '').toLowerCase() === 'true';

  if (!errorMessage) {
    throw new Error('ERROR_MESSAGE が空です。エラー内容を指定してください。');
  }
  if (!apiKey) {
    throw new Error('環境変数 GEMINI_API_KEY が設定されていません。GitHub Secrets に登録してください。');
  }

  const repoFiles = listRepoFiles();
  const targetMap = extractTargetHints(filePathInput, stackTrace, errorMessage, repoFiles);
  const keywords = extractKeywords(errorMessage, stackTrace);

  console.log('[AI Fixer] Target files:', Array.from(targetMap.keys()));

  const fileContexts = [];
  for (const [relPath, lineSet] of targetMap.entries()) {
    try {
      fileContexts.push(buildFileContext(relPath, lineSet, keywords));
    } catch (err) {
      console.warn(`[AI Fixer] Failed to read ${relPath}: ${err.message}`);
    }
  }

  const prompt = [
    'あなたは熟練したフルスタックWebエンジニアであり、Sentryで検知された本番エラーの原因調査と安全な修正パッチ作成を担当するAIエージェントです。',
    '以下のエラー情報とリポジトリのソースコードを読み、原因を分析して最小限かつ安全な修正コードを提案してください。',
    '',
    '【厳守ルール】',
    '1. 必ずリポジトリ内に実在するソースコードのみを修正対象とすること（.github/, .env*, package-lock.json は変更禁止）。',
    '2. edits 配列の各要素の `search` には、対象ファイルに**そのまま完全一致する**既存コード（前後の文脈を含めて一意に特定できる3〜15行程度）を、行番号プレフィックス（"123: "）を除いた生のコードで記述すること。',
    '3. 情報不足で安全に修正できない場合や、コード修正が不要な場合は `canFix: false` とし、`edits: []` にして原因分析と確認ポイントを丁寧に記述すること。',
    '4. 個人情報や秘密情報をログやレスポンスに出力しないこと。既存の挙動を壊さない防御的な修正（nullチェック、例外処理、バリデーション等）を心がけること。',
    '5. `prTitle`、`cause`、`summary`、`reviewPoints` はすべて自然な日本語で記述すること。',
    '',
    '【エラー情報】',
    `- エラーメッセージ: ${errorMessage}`,
    `- 該当ファイル（指定）: ${filePathInput || '未指定'}`,
    sentryIssueId ? `- Sentry Issue ID: ${sentryIssueId}` : '',
    sentryIssueUrl ? `- Sentry Issue URL: ${sentryIssueUrl}` : '',
    '- スタックトレース:',
    stackTrace || '(なし)',
    '',
    '【リポジトリ内の編集可能ファイル一覧】',
    repoFiles.join(', '),
    '',
    '【該当ソースコード】',
    fileContexts.join('\n\n'),
    '',
    '【出力JSONスキーマ（JSONのみ・コードブロック記号不要）】',
    '{',
    '  "canFix": true,',
    '  "prTitle": "fix: 簡潔な日本語のPRタイトル（50文字以内）",',
    '  "cause": "エラーが発生した根本原因の詳細な説明（日本語）",',
    '  "summary": "実施した修正内容の要約（日本語）",',
    '  "reviewPoints": [',
    '    "レビュワーに確認してほしいポイント1",',
    '    "レビュワーに確認してほしいポイント2"',
    '  ],',
    '  "edits": [',
    '    {',
    '      "filePath": "api/example.js",',
    '      "search": "ファイル内の完全一致する既存コード（行番号なし）",',
    '      "replace": "修正後のコード",',
    '      "explanation": "この修正を行う理由（日本語）"',
    '    }',
    '  ]',
    '}',
  ]
    .filter(Boolean)
    .join('\n');

  const { parsed, model } = await callGemini(apiKey, prompt);
  console.log(`[AI Fixer] Analysis completed by ${model}. canFix=${parsed.canFix}`);

  const edits = Array.isArray(parsed.edits) ? parsed.edits : [];
  const appliedEdits = [];
  const failedEdits = [];

  if (parsed.canFix && edits.length > 0 && !dryRun) {
    for (const edit of edits) {
      const res = applyPatchToFile(edit.filePath, edit.search, edit.replace);
      if (res.applied) {
        appliedEdits.push(edit);
        console.log(`[AI Fixer] Applied edit to ${edit.filePath}`);
      } else {
        failedEdits.push({ ...edit, reason: res.reason });
        console.warn(`[AI Fixer] Skipped edit for ${edit.filePath}: ${res.reason}`);
      }
    }
  }

  const modifiedFiles = [...new Set(appliedEdits.map((e) => e.filePath))];
  const syntaxResults = dryRun ? [] : runSyntaxChecks(modifiedFiles);
  const hasSyntaxError = syntaxResults.some((r) => !r.ok);

  // 構文エラーが出た場合は破損コミットを防ぐため変更を戻す
  if (hasSyntaxError) {
    console.error('[AI Fixer] Syntax check failed! Reverting modified files.');
    for (const f of modifiedFiles) {
      try {
        execFileSync('git', ['checkout', '--', f], { stdio: 'pipe' });
      } catch (_) {}
    }
  }

  const hasChanges = !dryRun && appliedEdits.length > 0 && !hasSyntaxError;
  const prTitle = String(parsed.prTitle || `fix: Sentryエラーの自動修正案`).slice(0, 72);
  const reviewPoints = Array.isArray(parsed.reviewPoints) && parsed.reviewPoints.length > 0
    ? parsed.reviewPoints
    : ['修正箇所の動作に副作用がないか', 'エラー発生条件が解消されているか'];

  const prBodyLines = [
    '## 🤖 AI監視・改善エージェントによる自動修正案',
    '',
    '> ⚠️ このPRは GitHub Actions（Gemini API）によって自動生成されました。内容を確認のうえ、問題なければ手動でマージしてください。',
    '',
    '### 🚨 検知されたエラー',
    `- **エラーメッセージ**: \`${errorMessage.replace(/`/g, "'")}\``,
    filePathInput ? `- **対象ファイル**: \`${filePathInput}\`` : null,
    sentryIssueId ? `- **Sentry Issue ID**: \`${sentryIssueId}\`` : null,
    sentryIssueUrl ? `- **Sentry Issue URL**: ${sentryIssueUrl}` : null,
    stackTrace ? `\n<details>\n<summary>スタックトレースを表示</summary>\n\n\`\`\`\n${stackTrace}\n\`\`\`\n</details>` : null,
    '',
    '### 🔍 エラーの原因',
    String(parsed.cause || '（原因分析を取得できませんでした）'),
    '',
    '### 🛠️ 修正内容の要約',
    String(parsed.summary || '（修正要約なし）'),
    '',
    modifiedFiles.length > 0
      ? [
          '**変更ファイル一覧**:',
          ...appliedEdits.map((e) => `- \`${e.filePath}\`: ${e.explanation || '修正を適用'}`),
        ].join('\n')
      : null,
    failedEdits.length > 0
      ? [
          '',
          '> ⚠️ 一部の提案パッチは一致せずスキップされました:',
          ...failedEdits.map((e) => `> - \`${e.filePath}\`: ${e.reason}`),
        ].join('\n')
      : null,
    '',
    '### ✅ 確認してほしいポイント',
    ...reviewPoints.map((pt) => `- [ ] ${pt}`),
    '',
    '### 🧪 自動チェック結果',
    syntaxResults.length > 0
      ? syntaxResults.map((r) => `- \`node --check ${r.file}\`: ${r.ok ? '✅ Pass' : `❌ Fail (${r.message})`}`).join('\n')
      : '- 対象JSファイルの構文チェック: 該当なし / 対象外',
    '',
    `---`,
    `<sub>Generated by AI Error Fixer Agent (Model: \`${model}\`)</sub>`,
  ].filter((line) => line !== null);

  const prBody = prBodyLines.join('\n');
  const tempDir = process.env.RUNNER_TEMP || REPO_ROOT;
  const prBodyFile = path.join(tempDir, 'ai-fix-pr-body.md');
  fs.writeFileSync(prBodyFile, prBody, 'utf8');

  const safeSlugBase = (sentryIssueId || 'error')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'error';
  const timestamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const branchName = `fix/ai-${safeSlugBase}-${timestamp}`;

  appendGithubOutput('has_changes', hasChanges ? 'true' : 'false');
  appendGithubOutput('pr_title', prTitle);
  appendGithubOutput('pr_body_file', prBodyFile);
  appendGithubOutput('branch_name', branchName);
  appendGithubOutput('model_used', model);
  appendGithubOutput('cause_summary', String(parsed.cause || '').replace(/\r?\n+/g, ' ').slice(0, 300));

  appendStepSummary([
    `## 🤖 AI Error Fixer 実行結果`,
    `- **使用モデル**: \`${model}\``,
    `- **修正適用**: ${hasChanges ? `✅ 成功（${appliedEdits.length}件）` : '⚠️ 変更なし（PR作成スキップ）'}`,
    hasSyntaxError ? `- **構文チェック**: ❌ 失敗したため変更を自動ロールバックしました` : '',
    '',
    prBody,
  ].filter(Boolean).join('\n'));

  if (!hasChanges) {
    console.log('[AI Fixer] No applicable changes produced. Skipping PR creation.');
    if (dryRun) {
      console.log('\n--- DRY RUN PREVIEW ---\n' + prBody);
    }
  }
}

main().catch((err) => {
  console.error('[AI Fixer] Fatal error:', err);
  appendStepSummary(`## ❌ AI Error Fixer エラー\n\`\`\`\n${err.message}\n\`\`\``);
  process.exit(1);
});
