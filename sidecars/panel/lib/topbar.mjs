import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, '..', 'web');
const HOST_ELEMENT_ID = 'agypull-topbar-pill';
const USAGE_MONITOR_CAPSULE_ID = 'ag-usage-monitor-capsule';
const MAX_BRIDGE_BODY_BYTES = 64 * 1024;
const TOPBAR_POLL_INTERVAL_MS = 20_000;
const MAX_POPOVER_PLUGINS = 200;

function readWidgetAsset(filename) {
  return readFileSync(join(WEB_DIR, filename), 'utf8');
}

function getDevToolsPortCandidates() {
  const explicit = String(process.env.ANTIGRAVITY_DEVTOOLS_PORT_FILE || '').trim();
  if (explicit) return [explicit];

  const home = homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) {
      candidates.push(join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'Antigravity', 'DevToolsActivePort'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
    );
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config');
    candidates.push(join(xdg, 'Antigravity', 'DevToolsActivePort'));
    candidates.push(join(xdg, 'antigravity', 'DevToolsActivePort'));
  }
  return candidates;
}

export function discoverDevToolsPort() {
  for (const filePath of getDevToolsPortCandidates()) {
    if (!existsSync(filePath)) continue;
    try {
      const firstLine = readFileSync(filePath, 'utf8').split(/\r?\n/)[0]?.trim() || '';
      if (!/^\d+$/.test(firstLine)) continue;
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port, filePath };
      }
    } catch {
      // continue
    }
  }
  return null;
}

async function listPageTargets(port, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list.filter(
      (t) =>
        t &&
        t.type === 'page' &&
        typeof t.webSocketDebuggerUrl === 'string' &&
        t.webSocketDebuggerUrl.startsWith(`ws://127.0.0.1:${port}/`) &&
        !/^devtools:\/\//i.test(String(t.url || ''))
    );
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function cdpEvaluate(wsUrl, expression, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.WebSocket !== 'function') {
      reject(new Error('当前 Node 运行时不支持 WebSocket。'));
      return;
    }
    let settled = false;
    const ws = new globalThis.WebSocket(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error('CDP 请求超时。'));
    }, timeoutMs);
    timer.unref?.();

    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true },
        })
      );
    });

    ws.addEventListener('message', (event) => {
      if (settled) return;
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== 1) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          // ignore
        }
        resolve(msg.result);
      } catch {
        // ignore unrelated frames
      }
    });

    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('CDP 连接失败。'));
    });
  });
}

// ---------------------------------------------------------------------------
// Localhost-only token-protected bridge server for the topbar popover
// ---------------------------------------------------------------------------

let bridgeServer = null;
let bridgePort = 0;
let bridgeToken = '';
let bridgeDispatchFn = null;

export function isLoopbackBridgeHost(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return true;
  return (
    raw === '127.0.0.1' ||
    raw.startsWith('127.0.0.1:') ||
    raw === 'localhost' ||
    raw.startsWith('localhost:') ||
    raw === '[::1]' ||
    raw.startsWith('[::1]:')
  );
}

export function isAllowedBridgeOrigin(originHeader) {
  const origin = String(originHeader || '').trim();
  if (!origin) return true;
  const lower = origin.toLowerCase();
  if (lower === 'null') return true;
  if (/^(vscode-webview|vscode-file|file|app|antigravity):\/\//.test(lower)) return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '::1')
    );
  } catch {
    return false;
  }
}

export function verifyBridgeToken(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (!b.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && isAllowedBridgeOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-AgyPull-Token');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Cache-Control', 'no-store');
}

export async function ensureBridgeServer(dispatchFn) {
  if (dispatchFn) bridgeDispatchFn = dispatchFn;
  if (bridgeServer && bridgePort > 0) {
    return { port: bridgePort, token: bridgeToken };
  }

  bridgeToken = randomBytes(32).toString('hex');
  bridgeServer = createServer(async (req, res) => {
    if (!isLoopbackBridgeHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非本地 Host 请求。' }));
      return;
    }

    const origin = req.headers.origin;
    if (origin && !isAllowedBridgeOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非可信来源请求。' }));
      return;
    }

    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const token = String(req.headers['x-agypull-token'] || '');
    if (!verifyBridgeToken(token, bridgeToken)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无效的桥接令牌。' }));
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未知接口。' }));
      return;
    }

    let body = {};
    if (req.method === 'POST') {
      const chunks = [];
      let totalBytes = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BRIDGE_BODY_BYTES) {
          tooLarge = true;
          break;
        }
        chunks.push(chunk);
      }
      if (tooLarge) {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请求体过大。' }));
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '无效的 JSON 请求体。' }));
          return;
        }
      }
    }

    if (!bridgeDispatchFn) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '桥接未初始化。' }));
      return;
    }

    try {
      const out = await bridgeDispatchFn(url.pathname, req.method || 'GET', body, null);
      res.writeHead(out.status || 200, {
        'Content-Type': out.contentType || 'application/json; charset=utf-8',
      });
      res.end(out.body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err?.message || '内部错误。' }));
    }
  });

  await new Promise((resolve, reject) => {
    bridgeServer.once('error', reject);
    bridgeServer.listen(0, '127.0.0.1', () => {
      const addr = bridgeServer.address();
      bridgePort = typeof addr === 'object' && addr ? addr.port : 0;
      resolve();
    });
  });

  bridgeServer.unref?.();
  return { port: bridgePort, token: bridgeToken };
}

export function stopBridgeServer() {
  if (bridgeServer) {
    try {
      bridgeServer.close();
    } catch {
      // ignore
    }
    bridgeServer = null;
    bridgePort = 0;
    bridgeToken = '';
  }
}

// ---------------------------------------------------------------------------
// In-page Shadow DOM capsule + full interactive dropdown popover
// ---------------------------------------------------------------------------

function normalizePayload(payload, bridge) {
  const plugins = Array.isArray(payload?.plugins) ? payload.plugins : [];
  const history = Array.isArray(payload?.history) ? payload.history : [];
  return {
    total: Number(payload?.total ?? plugins.length),
    updates: Number(payload?.updates || 0),
    pendingRestart: Number(payload?.pendingRestart || 0),
    topbarMode: String(payload?.topbarMode || 'auto-left'),
    topbarOffsetX: Number(payload?.topbarOffsetX || 0),
    autoCheckUpdates: Boolean(payload?.autoCheckUpdates ?? true),
    autoUpdate: Boolean(payload?.autoUpdate),
    autoCheckIntervalMin: Number(payload?.autoCheckIntervalMin || 60),
    bridgePort: Number(bridge?.port || 0),
    bridgeToken: String(bridge?.token || ''),
    plugins: plugins.slice(0, MAX_POPOVER_PLUGINS).map((p) => ({
      id: String(p.id || ''),
      name: String(p.displayName || p.name || p.dirName || ''),
      dirName: String(p.dirName || ''),
      scope: p.scope === 'project' ? 'project' : 'global',
      sourceType: String(p.sourceType || 'unmanaged'),
      version: String(p.version || ''),
      shortSha: String(p.shortSha || ''),
      repoSlug: String(p.repoSlug || ''),
      repoUrl: String(p.repoUrl || ''),
      repoWebUrl: String(p.repoWebUrl || ''),
      valid: p.valid !== false,
      invalidReason: String(p.invalidReason || ''),
      isSelf: Boolean(p.isSelf),
      updateAvailable: Boolean(p.updateAvailable),
      pendingRestart: Boolean(p.pendingRestart),
    })),
    history: history.slice(0, 50).map((h) => ({
      id: String(h.id || ''),
      timestamp: String(h.timestamp || ''),
      action: String(h.action || ''),
      trigger: String(h.trigger || 'manual'),
      status: String(h.status || 'success'),
      pluginId: String(h.pluginId || ''),
      pluginName: String(h.pluginName || ''),
      scope: h.scope === 'project' ? 'project' : 'global',
      repoSlug: String(h.repoSlug || ''),
      fromVersion: String(h.fromVersion || ''),
      toVersion: String(h.toVersion || ''),
      fromSha: String(h.fromSha || ''),
      toSha: String(h.toSha || ''),
      summary: String(h.summary || ''),
      error: String(h.error || ''),
    })),
  };
}

function getWidgetAssets() {
  const cssText = readWidgetAsset('topbar-widget.css');
  const jsSource = readWidgetAsset('topbar-widget.js');
  const widgetHash = createHash('sha1').update(cssText).update('\0').update(jsSource).digest('hex').slice(0, 12);
  return { cssText, jsSource, widgetHash };
}

function buildIncrementalSyncExpression(normalizedPayload, widgetHash) {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(HOST_ELEMENT_ID)});
    if (!host || typeof host.__agypullSync !== 'function' || host.dataset.widgetHash !== ${JSON.stringify(widgetHash)}) {
      return { needMount: true };
    }
    return host.__agypullSync(${JSON.stringify(normalizedPayload)});
  })()`;
}

function buildAliveCheckExpression(widgetHash) {
  return `(() => {
    const host = document.getElementById(${JSON.stringify(HOST_ELEMENT_ID)});
    return { alive: Boolean(host && typeof host.__agypullSync === 'function' && host.dataset.widgetHash === ${JSON.stringify(widgetHash)}) };
  })()`;
}

function buildFullMountExpression(normalizedPayload, assets) {
  const configJson = JSON.stringify({
    hostId: HOST_ELEMENT_ID,
    usageMonitorId: USAGE_MONITOR_CAPSULE_ID,
    widgetHash: assets.widgetHash,
    cssText: assets.cssText,
    payload: normalizedPayload,
  });
  return `(() => {
${assets.jsSource}
return mountAgyPullTopbar(${configJson});
})()`;
}

function buildUnmountExpression() {
  return `(() => {
    const el = document.getElementById(${JSON.stringify(HOST_ELEMENT_ID)});
    if (el) {
      try { el.__agypullCleanup?.(); } catch {}
      el.remove();
    }
    return { removed: Boolean(el) };
  })()`;
}

let syncTimer = null;
let cachedSummary = { total: 0, updates: 0, pendingRestart: 0, plugins: [] };
let lastPayloadFingerprint = '';

export async function syncTopbarNow({ enabled, summary, dispatchFn, force = false } = {}) {
  if (summary) cachedSummary = summary;

  const found = discoverDevToolsPort();
  if (!found) {
    return {
      ok: false,
      available: false,
      error: '未检测到 Antigravity DevToolsActivePort，暂无法在顶栏挂载。',
    };
  }

  const targets = await listPageTargets(found.port);
  if (!targets.length) {
    return { ok: false, available: true, error: '未找到可用的主窗口页面。' };
  }

  if (!enabled) {
    lastPayloadFingerprint = '';
    const unmountExpr = buildUnmountExpression();
    let successCount = 0;
    for (const target of targets) {
      try {
        await cdpEvaluate(target.webSocketDebuggerUrl, unmountExpr);
        successCount++;
      } catch {
        // ignore
      }
    }
    return { ok: successCount > 0, available: true, mountedTargets: successCount };
  }

  const bridge = await ensureBridgeServer(dispatchFn);
  const assets = getWidgetAssets();
  const normalized = normalizePayload(cachedSummary, bridge);
  const fingerprint = JSON.stringify({ widgetHash: assets.widgetHash, normalized });
  const unchanged = !force && fingerprint === lastPayloadFingerprint;

  let fullMountExpr = '';
  const incExpr = unchanged
    ? buildAliveCheckExpression(assets.widgetHash)
    : buildIncrementalSyncExpression(normalized, assets.widgetHash);

  let successCount = 0;
  for (const target of targets) {
    try {
      const res = await cdpEvaluate(target.webSocketDebuggerUrl, incExpr);
      const val = res?.result?.value;
      if (unchanged && val?.alive) {
        successCount++;
        continue;
      }
      if (!unchanged && val?.synced) {
        successCount++;
        continue;
      }
      // Target not yet mounted (or reloaded / widget upgraded) — inject full shell once
      if (!fullMountExpr) {
        fullMountExpr = buildFullMountExpression(normalized, assets);
      }
      await cdpEvaluate(target.webSocketDebuggerUrl, fullMountExpr);
      successCount++;
    } catch {
      // ignore closed/reloading targets
    }
  }

  if (successCount > 0) {
    lastPayloadFingerprint = fingerprint;
  }

  return {
    ok: successCount > 0,
    available: true,
    mountedTargets: successCount,
  };
}

export function startTopbarLoop(getSummaryFn, dispatchFn) {
  stopTopbarLoop();
  if (dispatchFn) bridgeDispatchFn = dispatchFn;
  const run = async () => {
    try {
      const summary = await getSummaryFn();
      await syncTopbarNow({ enabled: true, summary, dispatchFn: bridgeDispatchFn });
    } catch {
      // ignore transient errors
    }
  };
  void run();
  syncTimer = setInterval(run, TOPBAR_POLL_INTERVAL_MS);
  syncTimer.unref?.();
}

export function stopTopbarLoop() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}
