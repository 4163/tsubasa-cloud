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
};

// Per-file expected hit counts keep allowlists tight without depending on brittle line numbers.
// Adding another violation to an allowlisted file still fails the check.
const RULE_ALLOWLISTS = {
  'no-zero-delay-set-timeout': new Map([
    ['src/client/utils/queryCache.ts', { count: 1, reason: 'permanent: yieldToMain' }],
  ]),
  'no-nested-raf': new Map([
    ['site/src/theme.ts', { count: 1, reason: 'temporary Phase 0 baseline (U2-D5)' }],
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
  const checkStage1Comments = isInScope;

  return {
    checkProcessCwd,
    checkRouteSqlitePrepare,
    checkInlineStyle,
    checkUiTimers,
    checkTsxRawTimers,
    checkStage1Comments,
  };
}

function lineNumberAt(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

export function checkSourceText(relPathInput, sourceText) {
  const relPath = toPosixPath(relPathInput);
  const {
    checkProcessCwd,
    checkRouteSqlitePrepare,
    checkInlineStyle,
    checkUiTimers,
    checkTsxRawTimers,
    checkStage1Comments,
  } = getApplicableChecks(relPath);
  if (
    !checkProcessCwd &&
    !checkRouteSqlitePrepare &&
    !checkInlineStyle &&
    !checkUiTimers &&
    !checkTsxRawTimers &&
    !checkStage1Comments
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

  if (checkStage1Comments) {
    for (const range of extractCommentRanges(sourceFile, sourceText)) {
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
  }

  const violations = [];
  for (const [rule, hits] of hitsByRule) {
    const allowed = RULE_ALLOWLISTS[rule]?.get(relPath)?.count ?? 0;
    if (hits.length <= allowed) continue;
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

  for (const relPath of files) {
    const checks = getApplicableChecks(relPath);
    if (
      !checks.checkProcessCwd &&
      !checks.checkRouteSqlitePrepare &&
      !checks.checkInlineStyle &&
      !checks.checkUiTimers &&
      !checks.checkTsxRawTimers &&
      !checks.checkStage1Comments
    ) {
      continue;
    }
    checkedCount += 1;
    const sourceText = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
    violations.push(...checkSourceText(relPath, sourceText));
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
