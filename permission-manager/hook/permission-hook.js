#!/usr/bin/env node
// Unified Permission Hook for Claude Code (PermissionRequest) & Antigravity (PreToolUse).
// Waits for a decision from the Permission Manager sidebar (127.0.0.1:47821).
// Exits cleanly (fallback to normal dialog) when the extension server isn't running.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const portFile = path.join(os.homedir(), '.claude-permission-manager.port');
const cacheFile = path.join(os.tmpdir(), 'agy-permission-manager-cache.json');
const logFile = path.join(__dirname, 'last-hook.log');

let port = 47821;
try {
  port = parseInt(fs.readFileSync(portFile, 'utf8'), 10) || 47821;
} catch {}

// Read-only and workspace file edit tools in Antigravity that don't need sidebar confirmation when inside workspace/appdata
const AGY_READ_TOOLS = new Set([
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'grep_search',
  'find_by_name',
  'manage_task',
  'manage_subagents',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

function isInsideAllowedReadPaths(targetPath, workspacePaths, artifactDir) {
  if (!targetPath) return true;
  const normTarget = path.resolve(String(targetPath)).toLowerCase();
  const allowedRoots = [...(Array.isArray(workspacePaths) ? workspacePaths : [])];
  if (artifactDir) allowedRoots.push(artifactDir);
  const agyDir = path.join(os.homedir(), '.gemini', 'antigravity');
  allowedRoots.push(agyDir);

  if (allowedRoots.length === 0) return true;
  return allowedRoots.some((root) => {
    if (!root) return false;
    const normRoot = path.resolve(String(root)).toLowerCase();
    return (
      normTarget === normRoot ||
      normTarget.startsWith(normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep)
    );
  });
}

function getDedupKey(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.conversationId && parsed.stepIdx !== undefined && parsed.toolCall?.name) {
    return `${parsed.conversationId}:${parsed.stepIdx}:${parsed.toolCall.name}`;
  }
  return null;
}

function readCachedDecision(key) {
  if (!key) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (raw && raw.key === key && Date.now() - raw.ts < 8000) {
      return raw.decision;
    }
  } catch {}
  return null;
}

function writeCachedDecision(key, decision) {
  if (!key) return;
  try {
    fs.writeFileSync(cacheFile, JSON.stringify({ key, decision, ts: Date.now() }), 'utf8');
  } catch {}
}

function normalizePayload(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { isAntigravity: false, shouldSkip: false, body: raw, dedupKey: null };
  }

  // Detect Antigravity PreToolUse schema (camelCase `toolCall`)
  if (parsed && typeof parsed === 'object' && parsed.toolCall && typeof parsed.toolCall === 'object') {
    const toolName = String(parsed.toolCall.name || 'Unknown');
    const args = parsed.toolCall.args || {};
    const workspacePaths = Array.isArray(parsed.workspacePaths) ? parsed.workspacePaths : [];
    const targetPath =
      args.AbsolutePath || args.TargetFile || args.SearchPath || args.DirectoryPath || args.File || '';
    const dedupKey = getDedupKey(parsed);

    // Fast-path: read-only tools inside workspace or antigravity appdata don't need manual approval
    if (
      AGY_READ_TOOLS.has(toolName) &&
      isInsideAllowedReadPaths(targetPath, workspacePaths, parsed.artifactDirectoryPath)
    ) {
      return { isAntigravity: true, shouldSkip: true, autoAllow: true, body: raw, dedupKey };
    }

    const normalized = {
      ...parsed,
      source: 'antigravity',
      tool_name: `[AGY] ${toolName}`,
      tool_input: {
        command: args.CommandLine,
        file_path: args.TargetFile || args.AbsolutePath || args.SearchPath || args.DirectoryPath,
        url: args.Url,
        query: args.query || args.Query,
        ...args,
      },
      cwd: args.Cwd || workspacePaths[0] || '',
    };
    return { isAntigravity: true, shouldSkip: false, body: JSON.stringify(normalized), dedupKey };
  }

  return { isAntigravity: false, shouldSkip: false, body: raw, dedupKey: null };
}

function writeDecision(isAntigravity, decision) {
  if (isAntigravity) {
    if (decision !== 'allow' && decision !== 'deny' && decision !== 'ask') return;
    const out = { decision };
    if (decision === 'allow') out.reason = 'Approved from Permission Manager sidebar';
    if (decision === 'deny') out.reason = 'Denied from Permission Manager sidebar';
    process.stdout.write(JSON.stringify(out));
  } else {
    if (decision !== 'allow' && decision !== 'deny') return;
    const out = { behavior: decision };
    if (decision === 'deny') out.message = 'Denied from Permission Manager sidebar';
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: out,
        },
      })
    );
  }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  const { isAntigravity, shouldSkip, autoAllow, body, dedupKey } = normalizePayload(input);

  try {
    fs.appendFileSync(
      logFile,
      `[${new Date().toISOString()}] isAGY=${isAntigravity} skip=${shouldSkip} key=${dedupKey || '-'} len=${input.length}\n`,
      'utf8'
    );
  } catch {}

  if (shouldSkip) {
    if (autoAllow && isAntigravity) {
      writeDecision(true, 'allow');
    }
    process.exit(0);
    return;
  }

  const cached = readCachedDecision(dedupKey);
  if (cached) {
    writeDecision(isAntigravity, cached);
    process.exit(0);
    return;
  }

  const req = http.request(
    {
      host: '127.0.0.1',
      port: port,
      path: '/permission',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Permission-Manager': '1',
        'Content-Length': Buffer.byteLength(body),
      },
    },
    (res) => {
      let resBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (resBody += chunk));
      res.on('end', () => {
        try {
          const { decision } = JSON.parse(resBody);
          if (decision === 'allow' || decision === 'deny') {
            writeCachedDecision(dedupKey, decision);
            writeDecision(isAntigravity, decision);
          } else if (isAntigravity) {
            writeDecision(true, 'ask');
          }
        } catch {
          if (isAntigravity) writeDecision(true, 'ask');
        }
        process.exit(0);
      });
    }
  );
  req.setTimeout(20000, () => {
    req.destroy();
    if (isAntigravity) writeDecision(true, 'ask');
    process.exit(0);
  });
  req.on('error', () => {
    if (isAntigravity) writeDecision(true, 'ask');
    process.exit(0);
  });
  req.end(body);
});
