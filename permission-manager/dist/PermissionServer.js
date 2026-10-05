"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PermissionServer = exports.PORT = void 0;
const http = require("http");
const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const os = require("os");

exports.PORT = 47821;
const PORT_FILE = path.join(os.homedir(), '.claude-permission-manager.port');
const MAX_BODY = 1024 * 1024;

function summarize(toolName, input) {
    if (!input || typeof input !== 'object')
        return '';
    const direct = input.command ??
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
    if (typeof direct === 'string' && direct.length > 0)
        return direct;
    const json = JSON.stringify(input);
    return json.length > 400 ? json.slice(0, 400) + '…' : json;
}

class PermissionServer {
    constructor() {
        this.pending = new Map();
        this.counter = 0;
        this.emitter = new vscode.EventEmitter();
        this.onDidChange = this.emitter.event;
        this.listening = false;
    }
    start() {
        return new Promise((resolve) => {
            const server = http.createServer((req, res) => this.handle(req, res));
            server.once('error', () => {
                fs.writeFileSync(PORT_FILE, String(exports.PORT), 'utf8');
                resolve(false);
            });
            server.listen(exports.PORT, '127.0.0.1', () => {
                this.server = server;
                this.listening = true;
                fs.writeFileSync(PORT_FILE, String(exports.PORT), 'utf8');
                resolve(true);
            });
        });
    }
    list() {
        return [...this.pending.values()].map((p) => p.req);
    }
    decide(ids, decision) {
        if (decision !== 'allow' && decision !== 'deny')
            return;
        let handledLocal = false;
        for (const id of ids) {
            const entry = this.pending.get(String(id));
            if (!entry)
                continue;
            handledLocal = true;
            this.pending.delete(String(id));
            entry.res.end(JSON.stringify({ decision }));
        }
        this.emitter.fire();
        if (!this.listening && !handledLocal && ids.length > 0) {
            const payload = JSON.stringify({ ids, decision });
            const req = http.request({
                host: '127.0.0.1',
                port: exports.PORT,
                path: '/decide',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Permission-Manager': '1',
                    'Content-Length': Buffer.byteLength(payload),
                },
            });
            req.on('error', () => { });
            req.end(payload);
        }
    }
    setCors(res) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Permission-Manager');
    }
    handle(req, res) {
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
        if (req.method !== 'POST' || req.headers['x-permission-manager'] !== '1') {
            res.statusCode = 404;
            res.end();
            return;
        }
        let body = '';
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > MAX_BODY)
                req.destroy();
        });
        req.on('end', () => {
            let payload;
            try {
                payload = JSON.parse(body);
            }
            catch {
                res.statusCode = 400;
                res.end();
                return;
            }
            if (req.url === '/decide') {
                const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : [];
                const decision = payload.decision;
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
            const rawCwd = payload.cwd ??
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
            res.on('close', () => {
                if (this.pending.delete(id))
                    this.emitter.fire();
            });
            this.emitter.fire();
        });
    }
    dispose() {
        for (const { res } of this.pending.values())
            res.end('{}');
        this.pending.clear();
        this.server?.close();
        this.emitter.dispose();
    }
}
exports.PermissionServer = PermissionServer;
