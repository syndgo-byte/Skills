import * as http from 'http';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export const PORT = 47821;
const PORT_FILE = path.join(os.homedir(), '.claude-permission-manager.port');
const MAX_BODY = 1024 * 1024;

export type Decision = 'allow' | 'deny';

export interface PendingRequest {
  id: string;
  toolName: string;
  summary: string;
  cwd: string;
  receivedAt: number;
}

function summarize(toolName: string, input: any): string {
  if (!input || typeof input !== 'object') return '';
  const direct =
    input.command ??
    input.CommandLine ??
    input.file_path ??
    input.TargetFile ??
    input.AbsolutePath ??
    input.notebook_path ??
    input.url ??
    input.Url ??
    input.pattern ??
    input.query ??
    input.Query;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const json = JSON.stringify(input);
  return json.length > 400 ? json.slice(0, 400) + '…' : json;
}

export class PermissionServer implements vscode.Disposable {
  private server?: http.Server;
  private pending = new Map<string, { req: PendingRequest; res: http.ServerResponse }>();
  private counter = 0;
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  listening = false;

  start(): Promise<boolean> {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => this.handle(req, res));
      server.once('error', () => {
        fs.writeFileSync(PORT_FILE, String(PORT), 'utf8');
        resolve(false);
      });
      server.listen(PORT, '127.0.0.1', () => {
        this.server = server;
        this.listening = true;
        fs.writeFileSync(PORT_FILE, String(PORT), 'utf8');
        resolve(true);
      });
    });
  }

  list(): PendingRequest[] {
    return [...this.pending.values()].map((p) => p.req);
  }

  decide(ids: string[], decision: Decision) {
    if (decision !== 'allow' && decision !== 'deny') return;
    let handledLocal = false;
    for (const id of ids) {
      const entry = this.pending.get(String(id));
      if (!entry) continue;
      handledLocal = true;
      this.pending.delete(String(id));
      entry.res.end(JSON.stringify({ decision }));
    }
    this.emitter.fire();

    // If this window is a secondary window (not holding the port), forward decision to primary server
    if (!this.listening && !handledLocal && ids.length > 0) {
      const payload = JSON.stringify({ ids, decision });
      const req = http.request({
        host: '127.0.0.1',
        port: PORT,
        path: '/decide',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Permission-Manager': '1',
          'Content-Length': Buffer.byteLength(payload),
        },
      });
      req.on('error', () => {});
      req.end(payload);
    }
  }

  private setCors(res: http.ServerResponse) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Permission-Manager');
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    this.setCors(res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method === 'GET' && req.url === '/list') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ requests: this.list(), listening: true }));
      return;
    }

    // Custom header forces a CORS preflight, so browser pages can't inject requests.
    if (req.method !== 'POST' || req.headers['x-permission-manager'] !== '1') {
      res.statusCode = 404;
      res.end();
      return;
    }

    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) req.destroy();
    });
    req.on('end', () => {
      let payload: any;
      try {
        payload = JSON.parse(body);
      } catch {
        res.statusCode = 400;
        res.end();
        return;
      }

      if (req.url === '/decide') {
        const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : [];
        const decision = payload.decision as Decision;
        this.decide(ids, decision);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, requests: this.list() }));
        return;
      }

      if (req.url !== '/permission') {
        res.statusCode = 404;
        res.end();
        return;
      }

      const id = String(++this.counter);
      const rawToolName = payload.tool_name ?? payload.toolCall?.name ?? 'Unknown';
      const rawToolInput = payload.tool_input ?? payload.toolCall?.args ?? {};
      const rawCwd =
        payload.cwd ??
        payload.toolCall?.args?.Cwd ??
        (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '') ??
        '';
      const toolName = String(rawToolName);

      this.pending.set(id, {
        req: {
          id,
          toolName,
          summary: summarize(toolName, rawToolInput),
          cwd: String(rawCwd),
          receivedAt: Date.now(),
        },
        res,
      });
      res.setHeader('Content-Type', 'application/json');

      // Hook timed out or caller cancelled the tool call.
      res.on('close', () => {
        if (this.pending.delete(id)) this.emitter.fire();
      });
      this.emitter.fire();
    });
  }

  dispose() {
    for (const { res } of this.pending.values()) res.end('{}');
    this.pending.clear();
    this.server?.close();
    this.emitter.dispose();
  }
}
