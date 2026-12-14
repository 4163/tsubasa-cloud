import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const MESSAGES = {
  'no-process-cwd':
    'Resolve data/, .oauths/, and extensions/ via paths.ts, never process.cwd().',
  'no-route-sqlite-prepare':
    'Keep src/server/routes/ thin. Move raw sqlite.prepare() queries into src/server/storage/ or src/server/drive/.',
  'no-inline-style-tag':
    'Define styles with StyleX (@stylexjs/stylex) and tokens, never inline <style> tags.',
  'no-request-idle-callback':
    'Fix the React, DOM, or lifecycle root cause instead of patching timing with requestIdleCallback, setTimeout(..., 0), or nested requestAnimationFrame.',
  'no-zero-delay-set-timeout':
    'Fix the React, DOM, or lifecycle root cause instead of patching timing with requestIdleCallback, setTimeout(..., 0), or nested requestAnimationFrame.',
  'no-nested-raf':
    'Fix the React, DOM, or lifecycle root cause instead of patching timing with requestIdleCallback, setTimeout(..., 0), or nested requestAnimationFrame.',
  'no-tsx-raw-timer':
    'Keep .tsx components declarative; fix the lifecycle callback or move legitimate UI timers into a named hook under hooks/.',
  'no-comment-suppression':
    'Fix the root cause, split the module, or encode internal invariants in types, lints, or tests instead of writing suppressions, banners, or workaround/constraint comments.',
  'no-comment-banner':
    'Fix the root cause, split the module, or encode internal invariants in types, lints, or tests instead of writing suppressions, banners, or workaround/constraint comments.',
  'no-comment-workaround-marker':
    'Fix the root cause, split the module, or encode internal invariants in types, lints, or tests instead of writing suppressions, banners, or workaround/constraint comments.',
  'no-unallowlisted-comment':
    'Fix the root cause or encode internal invariants in types, lints, or tests instead of adding comments. Register verified external-boundary or async-to-sync race invariants in scripts/check-guardrails.mjs RULE_ALLOWLISTS.',
};

const RULE_ALLOWLISTS = {
  'no-zero-delay-set-timeout': new Map([
    ['src/client/utils/queryCache.ts', { count: 1, reason: 'permanent: yieldToMain' }],
  ]),
  'no-unallowlisted-comment': new Map([
    [
      'src/server/db/init.ts',
      { count: 1, reason: 'SQLite PRAGMA foreign_keys transaction boundary' },
    ],
    [
      'src/server/drive/core/appProperties.ts',
      { count: 1, reason: 'Google Drive API appProperties null-clear vs googleapis types' },
    ],
    [
      'src/server/drive/core/client.ts',
      { count: 1, reason: 'Google Drive quota eventual consistency' },
    ],
    [
      'src/server/drive/discrepancies/scan.ts',
      { count: 1, reason: 'better-sqlite3 async-to-sync race guard' },
    ],
    [
      'src/server/drive/jobs/rebalance.ts',
      { count: 1, reason: 'better-sqlite3 async-to-sync race guard' },
    ],
    [
      'src/server/drive/sync/cold.ts',
      { count: 1, reason: 'better-sqlite3 async-to-sync race guard' },
    ],
    [
      'src/server/drive/transfers/downloadArchive.ts',
      { count: 1, reason: 'Windows and macOS case-insensitive archive extractors' },
    ],
    [
      'src/server/drive/transfers/resumableUpload.ts',
      { count: 1, reason: 'Google Drive Resumable Upload HTTP 308 contract' },
    ],
    [
      'src/server/drive/transfers/streaming.ts',
      { count: 1, reason: 'HTTP RFC 9110 multi-range fallback' },
    ],
    [
      'src/server/drive/transfers/zipStream.ts',
      { count: 1, reason: 'PKWARE ZIP64 APPNOTE.TXT 4.5.3 field order' },
    ],
    [
      'src/server/index.ts',
      { count: 1, reason: 'Windows socket bind EACCES behavior' },
    ],
    [
      'src/server/routes/files.ts',
      { count: 1, reason: 'Google Drive 0-byte Range HTTP 416 boundary' },
    ],
    [
      'src/server/storage/catalogQuery.ts',
      { count: 1, reason: 'SQLite query planner unary-plus index hint' },
    ],
    [
      'src/server/storage/export.ts',
      { count: 1, reason: 'SQLite WAL BEGIN DEFERRED snapshot pinning' },
    ],
    [
      'src/cli/lib/downloadEngine.ts',
      { count: 1, reason: 'Google Drive 0-byte Range HTTP 416 boundary' },
    ],
    [
      'src/electron/windowRim.ts',
      { count: 1, reason: 'Windows 10 vs Windows 11 DWM title bar color' },
    ],
    [
      'scripts/dev.mjs',
      { count: 1, reason: 'Windows cmd.exe batch termination prompt' },
    ],
    [
      'src/client/demo/db.ts',
      { count: 1, reason: 'Browser IndexedDB deleteDatabase blocked event' },
    ],
    [
      'src/client/hooks/useTabLock.ts',
      { count: 1, reason: 'Browser pagehide fetch cancellation' },
    ],
    [
      'src/client/utils/demoLink.ts',
      { count: 1, reason: 'Browser Same-Origin Policy on window.top.location' },
    ],
    [
      'site/src/components/DemoWindow.tsx',
      { count: 1, reason: 'CSS color-scheme inheritance into iframe' },
    ],
    [
      'site/src/pages/DataPolicyPage.tsx',
      { count: 2, reason: 'Browser background-clip: text underline painting quirks' },
    ],
    [
      'site/src/url.ts',
      { count: 1, reason: 'TypeScript triple-slash directive for vite/client' },
    ],
  ]),
};

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TIMER_GLOBALS = new Set(['window', 'globalThis', 'self']);
const COMMENT_SUPPRESSION_RE =
  /\b(?:eslint-disable(?:-next-line|-line)?|oxlint-disable(?:-next-line|-line)?|biome-ignore|prettier-ignore)\b/i;
const COMMENT_BANNER_RE = /^(?:\/\/\s*(?:---+|===+|─{3,}|═{3,})|\/\*\*?\s*(?:---+|===+|─{3,}|═{3,}))/;
const COMMENT_WORKAROUND_MARKER_RE =
  /\b(?:workaround|hack|band-aid|quick fix|kludge|FIXME|XXX|must stay in sync|keep in sync|do not remove|don't remove|never import)\b/i;

function toPosixPath(filePath) {
  return filePath.replace(/\\/g, '/');
}

function getScriptKind(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function unwrapExpression(node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function getCallTarget(callExpr) {
  const expr = unwrapExpression(callExpr.expression);
  if (ts.isIdentifier(expr)) {
    return { objectExpr: null, objectName: null, property: expr.text };
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const objectExpr = unwrapExpression(expr.expression);
    return {
      objectExpr,
      objectName: ts.isIdentifier(objectExpr) ? objectExpr.text : null,
      property: expr.name.text,
    };
  }
  if (
    ts.isElementAccessExpression(expr) &&
    expr.argumentExpression &&
    ts.isStringLiteralLike(expr.argumentExpression)
  ) {
    const objectExpr = unwrapExpression(expr.expression);
    return {
      objectExpr,
      objectName: ts.isIdentifier(objectExpr) ? objectExpr.text : null,
      property: expr.argumentExpression.text,
    };
  }
  return null;
}

function isProcessCwdCall(callExpr) {
  const target = getCallTarget(callExpr);
  if (!target || target.property !== 'cwd' || !target.objectExpr) return false;
  if (target.objectName === 'process') return true;
  if (ts.isPropertyAccessExpression(target.objectExpr) && target.objectExpr.name.text === 'process') {
    const root = unwrapExpression(target.objectExpr.expression);
    return ts.isIdentifier(root) && root.text === 'globalThis';
  }
  return false;
}

function isGlobalTimerCall(callExpr, timerName) {
  const target = getCallTarget(callExpr);
  if (!target || target.property !== timerName) return false;
  if (target.objectExpr === null) return true;
  return target.objectName !== null && TIMER_GLOBALS.has(target.objectName);
}

function isZeroOrOmittedDelay(args) {
  if (args.length < 2) return true;
  const delay = unwrapExpression(args[1]);
  if (ts.isNumericLiteral(delay)) {
    return Number(delay.text) === 0;
  }
  if (
    ts.isPrefixUnaryExpression(delay) &&
    (delay.operator === ts.SyntaxKind.PlusToken || delay.operator === ts.SyntaxKind.MinusToken)
  ) {
    const operand = unwrapExpression(delay.operand);
    return ts.isNumericLiteral(operand) && Number(operand.text) === 0;
  }
  if (ts.isIdentifier(delay) && delay.text === 'undefined') return true;
  if (delay.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(delay)) return true;
  return false;
}

function isSqlitePrepareCall(callExpr) {
  const target = getCallTarget(callExpr);
  return target !== null && target.property === 'prepare' && target.objectName === 'sqlite';
}

function extractCommentRanges(sourceFile, sourceText) {
  const seen = new Map();
  const addRanges = (ranges) => {
    if (!ranges) return;
    for (const range of ranges) {
      if (!seen.has(range.pos)) {
        seen.set(range.pos, range);
      }
    }
  };
  const visitNode = (node) => {
    addRanges(ts.getLeadingCommentRanges(sourceText, node.pos));
    addRanges(ts.getTrailingCommentRanges(sourceText, node.end));
    for (const child of node.getChildren(sourceFile)) {
      visitNode(child);
    }
  };
  visitNode(sourceFile);
  return [...seen.values()].sort((a, b) => a.pos - b.pos);
}

function extractCommentBlocks(sourceFile, sourceText, ranges) {
  const blocks = [];
  for (const range of ranges) {
    const startLc = sourceFile.getLineAndCharacterOfPosition(range.pos);
    const endLc = sourceFile.getLineAndCharacterOfPosition(range.end);
    const lineStart = sourceFile.getPositionOfLineAndCharacter(startLc.line, 0);
    const before = sourceText.slice(lineStart, range.pos);
    const isStandaloneSingle =
      range.kind === ts.SyntaxKind.SingleLineCommentTrivia && /^\s*$/.test(before);
    const prev = blocks[blocks.length - 1];
    if (
      prev &&
      prev.isStandaloneSingle &&
      isStandaloneSingle &&
      startLc.line === prev.endLine + 1
    ) {
      prev.end = range.end;
      prev.endLine = endLc.line;
    } else {
      blocks.push({
        pos: range.pos,
        end: range.end,
        endLine: endLc.line,
        isStandaloneSingle,
      });
    }
  }
  return blocks;
}

function getApplicableChecks(relPath) {
  const isInScope =
    (relPath.startsWith('src/') ||
      relPath.startsWith('site/src/') ||
      relPath.startsWith('scripts/')) &&
    !/\.d\.[cm]?ts$/i.test(relPath);
  const checkProcessCwd =
    (relPath.startsWith('src/server/') && relPath !== 'src/server/lock.ts') ||
    relPath.startsWith('src/electron/') ||
    relPath.startsWith('scripts/');
  const checkRouteSqlitePrepare = relPath.startsWith('src/server/routes/');
  const checkInlineStyle =
    (relPath.startsWith('src/client/') || relPath.startsWith('site/src/')) &&
    relPath.endsWith('.tsx');
  const checkUiTimers =
    (relPath.startsWith('src/client/') && !relPath.startsWith('src/client/demo/')) ||
    relPath.startsWith('site/src/');
  const checkTsxRawTimers = relPath.startsWith('src/client/') && relPath.endsWith('.tsx');
  const checkComments = isInScope;

  return {
    checkProcessCwd,
    checkRouteSqlitePrepare,
    checkInlineStyle,
    checkUiTimers,
    checkTsxRawTimers,
    checkComments,
  };
}

function isRuleApplicableToChecks(rule, checks) {
  if (rule === 'no-process-cwd') return checks.checkProcessCwd;
  if (rule === 'no-route-sqlite-prepare') return checks.checkRouteSqlitePrepare;
  if (rule === 'no-inline-style-tag') return checks.checkInlineStyle;
  if (
    rule === 'no-request-idle-callback' ||
    rule === 'no-zero-delay-set-timeout' ||
    rule === 'no-nested-raf'
  ) {
    return checks.checkUiTimers;
  }
  if (rule === 'no-tsx-raw-timer') return checks.checkTsxRawTimers;
  if (
    rule === 'no-comment-suppression' ||
    rule === 'no-comment-banner' ||
    rule === 'no-comment-workaround-marker' ||
    rule === 'no-unallowlisted-comment'
  ) {
    return checks.checkComments;
  }
  return false;
}

function lineNumberAt(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

export function checkSourceText(relPathInput, sourceText) {
  const relPath = toPosixPath(relPathInput);
  const checks = getApplicableChecks(relPath);
  const {
    checkProcessCwd,
    checkRouteSqlitePrepare,
    checkInlineStyle,
    checkUiTimers,
    checkTsxRawTimers,
    checkComments,
  } = checks;
  if (
    !checkProcessCwd &&
    !checkRouteSqlitePrepare &&
    !checkInlineStyle &&
    !checkUiTimers &&
    !checkTsxRawTimers &&
    !checkComments
  ) {
    return [];
  }

  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(relPath)
  );

  const hitsByRule = new Map();
  const recordHitAtPos = (rule, pos) => {
    const list = hitsByRule.get(rule) ?? [];
    list.push({
      file: relPath,
      line: lineNumberAt(sourceFile, pos),
      rule,
      message: MESSAGES[rule],
    });
    hitsByRule.set(rule, list);
  };
  const recordHit = (rule, node) => recordHitAtPos(rule, node.getStart(sourceFile));

  if (checkProcessCwd || checkRouteSqlitePrepare || checkInlineStyle || checkUiTimers || checkTsxRawTimers) {
    function visit(node, rafDepth) {
      if (checkInlineStyle) {
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          ts.isIdentifier(node.tagName) &&
          node.tagName.text === 'style'
        ) {
          recordHit('no-inline-style-tag', node);
        }
      }

      if (ts.isCallExpression(node)) {
        if (checkProcessCwd && isProcessCwdCall(node)) {
          recordHit('no-process-cwd', node);
        }

        if (checkRouteSqlitePrepare && isSqlitePrepareCall(node)) {
          recordHit('no-route-sqlite-prepare', node);
        }

        if (
          checkTsxRawTimers &&
          (isGlobalTimerCall(node, 'setTimeout') ||
            isGlobalTimerCall(node, 'setInterval') ||
            isGlobalTimerCall(node, 'requestAnimationFrame'))
        ) {
          recordHit('no-tsx-raw-timer', node);
        }

        if (checkUiTimers) {
          if (isGlobalTimerCall(node, 'requestIdleCallback')) {
            recordHit('no-request-idle-callback', node);
          } else if (isGlobalTimerCall(node, 'setTimeout') && isZeroOrOmittedDelay(node.arguments)) {
            recordHit('no-zero-delay-set-timeout', node);
          } else if (isGlobalTimerCall(node, 'requestAnimationFrame')) {
            if (rafDepth > 0) {
              recordHit('no-nested-raf', node);
            }
            visit(node.expression, rafDepth);
            for (const typeArg of node.typeArguments ?? []) {
              visit(typeArg, rafDepth);
            }
            for (const arg of node.arguments) {
              visit(arg, rafDepth + 1);
            }
            return;
          }
        }
      }

      ts.forEachChild(node, (child) => visit(child, rafDepth));
    }

    visit(sourceFile, 0);
  }

  if (checkComments) {
    const commentRanges = extractCommentRanges(sourceFile, sourceText);
    for (const range of commentRanges) {
      const commentText = sourceText.slice(range.pos, range.end);
      if (COMMENT_SUPPRESSION_RE.test(commentText)) {
        recordHitAtPos('no-comment-suppression', range.pos);
      }
      if (COMMENT_BANNER_RE.test(commentText.trim())) {
        recordHitAtPos('no-comment-banner', range.pos);
      }
      if (COMMENT_WORKAROUND_MARKER_RE.test(commentText)) {
        recordHitAtPos('no-comment-workaround-marker', range.pos);
      }
    }
    for (const block of extractCommentBlocks(sourceFile, sourceText, commentRanges)) {
      recordHitAtPos('no-unallowlisted-comment', block.pos);
    }
  }

  const violations = [];
  const rulesToEvaluate = new Set(hitsByRule.keys());
  for (const [rule, allowlist] of Object.entries(RULE_ALLOWLISTS)) {
    if (allowlist.has(relPath) && isRuleApplicableToChecks(rule, checks)) {
      rulesToEvaluate.add(rule);
    }
  }

  for (const rule of rulesToEvaluate) {
    const hits = hitsByRule.get(rule) ?? [];
    const allowed = RULE_ALLOWLISTS[rule]?.get(relPath)?.count ?? 0;
    if (hits.length === allowed) continue;
    if (hits.length < allowed) {
      violations.push({
        file: relPath,
        line: 1,
        rule,
        message: MESSAGES[rule],
        detail: `stale allowlist expects ${allowed}, found ${hits.length}`,
      });
      continue;
    }
    for (const hit of hits) {
      violations.push(
        allowed > 0
          ? { ...hit, detail: `allowlist expects ${allowed}, found ${hits.length}` }
          : hit
      );
    }
  }
  return violations;
}

function collectFiles(rootDir, relDir, out) {
  const absDir = path.join(rootDir, relDir);
  if (!fs.existsSync(absDir)) return;

  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') {
      continue;
    }
    const nextRel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(rootDir, nextRel, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SOURCE_EXTENSIONS.has(ext) && !/\.d\.[cm]?ts$/i.test(entry.name)) {
        out.push(nextRel);
      }
    }
  }
}

export function runGuardrails(rootDir) {
  const scanRoots = ['src', 'site/src', 'scripts'];
  const files = [];
  for (const scanRoot of scanRoots) {
    collectFiles(rootDir, scanRoot, files);
  }

  const violations = [];
  let checkedCount = 0;

  const checkedSet = new Set();
  const hasSiteSrc = fs.existsSync(path.join(rootDir, 'site/src'));

  for (const relPath of files) {
    const checks = getApplicableChecks(relPath);
    if (
      !checks.checkProcessCwd &&
      !checks.checkRouteSqlitePrepare &&
      !checks.checkInlineStyle &&
      !checks.checkUiTimers &&
      !checks.checkTsxRawTimers &&
      !checks.checkComments
    ) {
      continue;
    }
    checkedCount += 1;
    checkedSet.add(relPath);
    const sourceText = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
    violations.push(...checkSourceText(relPath, sourceText));
  }

  for (const [rule, allowlist] of Object.entries(RULE_ALLOWLISTS)) {
    for (const [relPath, entry] of allowlist) {
      if (!hasSiteSrc && relPath.startsWith('site/src/')) {
        continue;
      }
      if (!checkedSet.has(relPath)) {
        violations.push({
          file: relPath,
          line: 1,
          rule,
          message: MESSAGES[rule],
          detail: `stale allowlist expects ${entry.count}, but file is missing or out of scope`,
        });
      }
    }
  }

  return { checkedCount, violations };
}

function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(scriptDir, '..');
  const startMs = performance.now();
  const { checkedCount, violations } = runGuardrails(rootDir);
  const elapsedMs = Math.round(performance.now() - startMs);

  if (violations.length > 0) {
    for (const v of violations) {
      const suffix = v.detail ? ` (${v.detail})` : '';
      console.error(`${v.file}:${v.line} [${v.rule}] ${v.message}${suffix}`);
    }
    console.error(
      `check-guardrails failed: ${violations.length} violation(s) across ${checkedCount} files (${elapsedMs} ms).`
    );
    process.exit(1);
  }

  console.log(`check-guardrails passed: ${checkedCount} files checked in ${elapsedMs} ms.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
