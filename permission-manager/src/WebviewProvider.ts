import * as vscode from 'vscode';
import { PermissionServer } from './PermissionServer';

export class WebviewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  constructor(private readonly extensionUri: vscode.Uri, private readonly server: PermissionServer) {
    server.onDidChange(() => this.refresh());
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, 'webview');
    view.webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
    view.webview.html = this.html(view.webview, webviewRoot);
    view.webview.onDidReceiveMessage((msg) => {
      console.log('📨 Webview message received:', msg?.type);
      if (msg?.type === 'ready') {
        console.log('✅ Ready message, refreshing...');
        this.refresh();
      }
      else if (msg?.type === 'decide' && Array.isArray(msg.ids)) {
        console.log('✅ Decide message:', msg.ids, msg.decision);
        this.server.decide(msg.ids, msg.decision);
      }
    });
    view.onDidDispose(() => (this.view = undefined));
  }

  private refresh() {
    if (!this.view) return;
    const requests = this.server.list();
    this.view.badge = requests.length ? { value: requests.length, tooltip: `${requests.length}개 대기 중` } : undefined;
    this.view.webview.postMessage({ type: 'requests', requests, listening: this.server.listening });
  }

  private html(webview: vscode.Webview, root: vscode.Uri): string {
    const style = webview.asWebviewUri(vscode.Uri.joinPath(root, 'style.css'));
    return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src http://127.0.0.1:47821; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${style}">
</head>
<body>
  <div id="offline" class="offline" hidden>다른 창과 실시간 연동 중입니다 (127.0.0.1:47821)</div>
  <div class="toolbar">
    <button id="allowAll" class="btn primary">모두 허용</button>
    <button id="denyAll" class="btn danger">모두 거부</button>
  </div>
  <div class="toolbar">
    <button id="allowSelected" class="btn" disabled>선택 허용</button>
    <button id="denySelected" class="btn" disabled>선택 거부</button>
  </div>
  <div id="list"></div>

  <script>
const vscode = acquireVsCodeApi();
const API_BASE = 'http://127.0.0.1:47821';
let requests = [];
const selected = new Set();
const $ = (id) => document.getElementById(id);

async function decide(ids, decision) {
  const targetIds = (ids || []).map(String);
  if (targetIds.length === 0) return;
  targetIds.forEach((id) => selected.delete(id));
  // Optimistically remove decided items from UI immediately
  requests = requests.filter((r) => !targetIds.includes(String(r.id)));
  render();

  vscode.postMessage({ type: 'decide', ids: targetIds, decision });
  try {
    const res = await fetch(API_BASE + '/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Permission-Manager': '1' },
      body: JSON.stringify({ ids: targetIds, decision }),
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.requests)) {
        requests = data.requests;
        render();
      }
    }
  } catch {}
}

async function pollList() {
  try {
    const res = await fetch(API_BASE + '/list');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.requests)) {
        requests = data.requests;
        $('offline').hidden = true;
        render();
      }
    }
  } catch {}
}

try {
  const allowAll = $('allowAll');
  if (allowAll) {
    allowAll.addEventListener('click', () => {
      decide(requests.map((r) => r.id), 'allow');
    });
  }

  const denyAll = $('denyAll');
  if (denyAll) {
    denyAll.addEventListener('click', () => {
      decide(requests.map((r) => r.id), 'deny');
    });
  }

  const allowSelected = $('allowSelected');
  if (allowSelected) {
    allowSelected.addEventListener('click', () => {
      decide([...selected], 'allow');
    });
  }

  const denySelected = $('denySelected');
  if (denySelected) {
    denySelected.addEventListener('click', () => {
      decide([...selected], 'deny');
    });
  }
} catch (err) {
  console.error('❌ Error setting up buttons:', err);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function render() {
  const list = $('list');
  list.replaceChildren();

  for (const id of [...selected]) {
    if (!requests.some((r) => String(r.id) === String(id))) selected.delete(id);
  }

  $('allowAll').disabled = $('denyAll').disabled = requests.length === 0;
  $('allowSelected').disabled = $('denySelected').disabled = selected.size === 0;

  if (requests.length === 0) {
    list.appendChild(el('div', 'empty', '대기 중인 허가 요청이 없어요'));
    return;
  }

  for (const req of requests) {
    const item = el('div', 'item');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = selected.has(req.id);
    box.addEventListener('change', () => {
      box.checked ? selected.add(req.id) : selected.delete(req.id);
      render();
    });

    const info = el('div', 'info');
    info.appendChild(el('div', 'tool', req.toolName));
    info.appendChild(el('div', 'summary', req.summary));
    if (req.cwd) info.appendChild(el('div', 'cwd', req.cwd));

    const actions = el('div', 'actions');
    const allow = el('button', 'btn primary small', '허용');
    allow.addEventListener('click', () => decide([req.id], 'allow'));
    const deny = el('button', 'btn danger small', '거부');
    deny.addEventListener('click', () => decide([req.id], 'deny'));
    actions.append(allow, deny);

    item.append(box, info, actions);
    list.appendChild(item);
  }
}

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg?.type !== 'requests') return;
  if (msg.listening || (Array.isArray(msg.requests) && msg.requests.length > 0)) {
    requests = msg.requests || [];
    $('offline').hidden = true;
    render();
  } else {
    pollList();
  }
});

vscode.postMessage({ type: 'ready' });
pollList();
setInterval(pollList, 1200);
  </script>
</body>
</html>`;
  }
}
