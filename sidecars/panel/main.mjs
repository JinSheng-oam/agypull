import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGitAvailable, getActiveProxySummary } from './lib/github.mjs';
import {
  applyPendingUpdates,
  checkAllUpdates,
  checkPluginUpdate,
  convertToGitHubPlugin,
  installFromGitHub,
  openDirectoryInOS,
  setProjectRoot,
  uninstallPlugin,
  updatePlugin,
} from './lib/manager.mjs';
import { mutateState, readState } from './lib/paths.mjs';
import { scanAllPlugins } from './lib/scanner.mjs';
import {
  startTopbarLoop,
  stopBridgeServer,
  stopTopbarLoop,
  syncTopbarNow,
} from './lib/topbar.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, 'web');
const MAX_BODY_BYTES = 64 * 1024;

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

function readWebAsset(filename) {
  return readFileSync(join(WEB_DIR, filename), 'utf8');
}

export function isLoopbackHost(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return true;
  return (
    raw === 'localhost' ||
    raw.startsWith('localhost:') ||
    raw === '127.0.0.1' ||
    raw.startsWith('127.0.0.1:') ||
    raw === '[::1]' ||
    raw.startsWith('[::1]:')
  );
}

export function isAllowedRequest(req) {
  if (!req?.headers) return true;
  if (!isLoopbackHost(req.headers.host)) return false;
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const origin = String(req.headers.origin || '').trim().toLowerCase();
  if (origin) {
    if (/^vscode-webview:\/\/[a-z0-9._-]+$/.test(origin)) return true;
    try {
      const parsed = new URL(origin);
      if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '::1') {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function getPluginSummary() {
  const scan = await scanAllPlugins();
  const st = readState();
  return {
    total: scan.plugins.length,
    updates: scan.plugins.filter((p) => p.updateAvailable).length,
    pendingRestart: scan.plugins.filter((p) => p.pendingRestart).length,
    topbarMode: st.topbarMode || 'auto-left',
    topbarOffsetX: Number(st.topbarOffsetX || 0),
    autoCheckUpdates: Boolean(st.autoCheckUpdates),
    autoUpdate: Boolean(st.autoUpdate),
    autoCheckIntervalMin: st.autoCheckIntervalMin,
    lastAutoCheckAt: st.lastAutoCheckAt || '',
    plugins: scan.plugins,
    history: Array.isArray(st.history) ? st.history.slice(0, 50) : [],
  };
}

let autoCheckTimer = null;
let autoCheckBootTimer = null;
let autoCheckInFlight = false;

async function runAutoUpdateCycle() {
  if (autoCheckInFlight) return;
  const st = readState();
  if (!st.autoCheckUpdates && !st.autoUpdate) return;
  autoCheckInFlight = true;
  try {
    const checkRes = await checkAllUpdates();
    const nextState = await mutateState((cur) => {
      cur.lastAutoCheckAt = new Date().toISOString();
    });

    if (nextState.autoUpdate && checkRes.updatesCount > 0) {
      const toUpdate = (checkRes.results || []).filter((r) => r.ok && r.updateAvailable && r.pluginId);
      for (const item of toUpdate) {
        try {
          await updatePlugin({ pluginId: item.pluginId, autoInstallDeps: true, trigger: 'auto' });
        } catch {
          // keep other plugins updating; errors stay visible on manual check
        }
      }
    }
    await refreshTopbarIfEnabled();
  } catch {
    // non-fatal background check
  } finally {
    autoCheckInFlight = false;
  }
}

function scheduleAutoCheck() {
  if (autoCheckTimer) {
    clearInterval(autoCheckTimer);
    autoCheckTimer = null;
  }
  if (autoCheckBootTimer) {
    clearTimeout(autoCheckBootTimer);
    autoCheckBootTimer = null;
  }
  const st = readState();
  if (!st.autoCheckUpdates && !st.autoUpdate) return;

  const intervalMs = Math.max(10, Math.min(1440, st.autoCheckIntervalMin || 60)) * 60_000;
  autoCheckBootTimer = setTimeout(() => {
    void runAutoUpdateCycle();
  }, 20_000);
  autoCheckBootTimer.unref?.();

  autoCheckTimer = setInterval(() => {
    void runAutoUpdateCycle();
  }, intervalMs);
  autoCheckTimer.unref?.();
}

async function refreshTopbarIfEnabled() {
  const st = readState();
  if (!st.showTopbar) return;
  try {
    await syncTopbarNow({ enabled: true, summary: await getPluginSummary(), dispatchFn: dispatchApi });
  } catch {
    // non-fatal
  }
}

function jsonPayload(data, status = 200) {
  return {
    status,
    contentType: 'application/json; charset=utf-8',
    headers: NO_STORE_HEADERS,
    body: JSON.stringify(data),
  };
}

function handleError(err) {
  const status =
    err?.code === 'INVALID_URL' ||
    err?.code === 'INVALID_REF' ||
    err?.code === 'INVALID_PATH' ||
    err?.code === 'INVALID_PLUGIN' ||
    err?.code === 'NO_PROJECT_ROOT' ||
    err?.code === 'CONFIRM_REQUIRED'
      ? 400
      : err?.code === 'NOT_FOUND'
        ? 404
        : err?.code === 'ALREADY_EXISTS' || err?.code === 'SELF_PROTECTED'
          ? 409
          : 500;
  return jsonPayload(
    {
      ok: false,
      code: err?.code || 'ERROR',
      error: err?.message || '操作失败。',
      detail: err?.detail ? String(err.detail).slice(0, 600) : '',
    },
    status
  );
}

export async function dispatchApi(pathname, method, body, req, { dataDir } = {}) {
  if (!isAllowedRequest(req)) {
    return jsonPayload({ ok: false, error: '拒绝非本地来源请求。' }, 403);
  }

  try {
    if (pathname === '/api/state' && method === 'GET') {
      const [git, scan] = await Promise.all([checkGitAvailable(), scanAllPlugins({ dataDir })]);
      const st = readState(dataDir);
      return jsonPayload({
        ok: true,
        git,
        proxy: getActiveProxySummary(),
        showTopbar: Boolean(st.showTopbar),
        topbarMode: st.topbarMode || 'auto-left',
        topbarOffsetX: Number(st.topbarOffsetX || 0),
        autoCheckUpdates: Boolean(st.autoCheckUpdates),
        autoUpdate: Boolean(st.autoUpdate),
        autoCheckIntervalMin: st.autoCheckIntervalMin,
        lastAutoCheckAt: st.lastAutoCheckAt || '',
        history: Array.isArray(st.history) ? st.history : [],
        ...scan,
      });
    }

    if (pathname === '/api/history' && method === 'GET') {
      const st = readState(dataDir);
      return jsonPayload({
        ok: true,
        history: Array.isArray(st.history) ? st.history : [],
      });
    }

    if (pathname === '/api/history/clear' && method === 'POST') {
      await mutateState((cur) => {
        cur.history = [];
      }, dataDir);
      await refreshTopbarIfEnabled();
      return jsonPayload({ ok: true, history: [] });
    }

    if (pathname === '/api/topbar-position' && method === 'POST') {
      const st = await mutateState((cur) => {
        const rawMode = String(body?.topbarMode || cur.topbarMode || 'auto-left');
        if (rawMode === 'auto-left' || rawMode === 'auto-right' || rawMode === 'custom') {
          cur.topbarMode = rawMode;
        }
        if (body?.topbarOffsetX !== undefined) {
          const offset = Number(body.topbarOffsetX);
          if (Number.isFinite(offset)) {
            cur.topbarOffsetX = Math.max(-2000, Math.min(4000, Math.round(offset)));
          }
        }
      }, dataDir);
      await refreshTopbarIfEnabled();
      return jsonPayload({
        ok: true,
        topbarMode: st.topbarMode,
        topbarOffsetX: st.topbarOffsetX,
      });
    }

    if (pathname === '/api/auto-update-settings' && method === 'POST') {
      const st = await mutateState((cur) => {
        const prevAutoUpdate = Boolean(cur.autoUpdate);
        const hasCheck = typeof body?.autoCheckUpdates === 'boolean';
        const hasUpdate = typeof body?.autoUpdate === 'boolean';

        if (hasCheck) cur.autoCheckUpdates = body.autoCheckUpdates;
        if (hasUpdate) cur.autoUpdate = body.autoUpdate;

        const turnedUpdateOn = hasUpdate && body.autoUpdate && !prevAutoUpdate;
        const turnedCheckOff = hasCheck && !body.autoCheckUpdates;

        if (turnedUpdateOn) {
          cur.autoCheckUpdates = true;
          cur.autoUpdate = true;
        } else if (turnedCheckOff) {
          cur.autoCheckUpdates = false;
          cur.autoUpdate = false;
        } else if (cur.autoUpdate) {
          cur.autoCheckUpdates = true;
        }

        if (body?.autoCheckIntervalMin !== undefined) {
          const mins = Number(body.autoCheckIntervalMin);
          if (Number.isFinite(mins) && mins >= 10 && mins <= 1440) {
            cur.autoCheckIntervalMin = Math.round(mins);
          }
        }
      }, dataDir);
      scheduleAutoCheck();
      await refreshTopbarIfEnabled();
      return jsonPayload({
        ok: true,
        autoCheckUpdates: Boolean(st.autoCheckUpdates),
        autoUpdate: Boolean(st.autoUpdate),
        autoCheckIntervalMin: st.autoCheckIntervalMin,
        lastAutoCheckAt: st.lastAutoCheckAt || '',
      });
    }

    if (pathname === '/api/topbar' && method === 'POST') {
      const enabled = Boolean(body?.enabled);
      await mutateState((cur) => {
        cur.showTopbar = enabled;
      }, dataDir);
      if (enabled) {
        const res = await syncTopbarNow({ enabled: true, summary: await getPluginSummary(), dispatchFn: dispatchApi });
        startTopbarLoop(getPluginSummary, dispatchApi);
        return jsonPayload({
          ok: true,
          showTopbar: true,
          mounted: Boolean(res.ok),
          warning: res.ok ? '' : res.error || '',
        });
      }
      stopTopbarLoop();
      await syncTopbarNow({ enabled: false });
      stopBridgeServer();
      return jsonPayload({ ok: true, showTopbar: false, mounted: false });
    }

    if (pathname === '/api/project-root' && method === 'POST') {
      const res = await setProjectRoot({ projectRoot: body?.projectRoot || '', dataDir });
      const scan = await scanAllPlugins({ projectRoot: res.projectRoot, dataDir });
      await refreshTopbarIfEnabled();
      return jsonPayload({ ok: true, ...scan });
    }

    if (pathname === '/api/install' && method === 'POST') {
      const res = await installFromGitHub({
        repoUrl: body?.repoUrl,
        ref: body?.ref || '',
        scope: body?.scope === 'project' ? 'project' : 'global',
        autoInstallDeps: Boolean(body?.autoInstallDeps),
        dataDir,
      });
      await refreshTopbarIfEnabled();
      return jsonPayload(res);
    }

    if (pathname === '/api/check-update' && method === 'POST') {
      const res = await checkPluginUpdate({ pluginId: body?.pluginId, dataDir });
      await refreshTopbarIfEnabled();
      return jsonPayload(res);
    }

    if (pathname === '/api/check-all-updates' && method === 'POST') {
      const res = await checkAllUpdates({ dataDir });
      await refreshTopbarIfEnabled();
      return jsonPayload(res);
    }

    if (pathname === '/api/update' && method === 'POST') {
      const res = await updatePlugin({
        pluginId: body?.pluginId,
        autoInstallDeps: body?.autoInstallDeps !== false,
        dataDir,
      });
      await refreshTopbarIfEnabled();
      return jsonPayload(res);
    }

    if (pathname === '/api/convert' && method === 'POST') {
      const res = await convertToGitHubPlugin({
        pluginId: body?.pluginId,
        repoUrl: body?.repoUrl,
        ref: body?.ref || '',
        autoInstallDeps: Boolean(body?.autoInstallDeps),
        dataDir,
      });
      await refreshTopbarIfEnabled();
      return jsonPayload(res);
    }

    if (pathname === '/api/uninstall' && method === 'POST') {
      const res = await uninstallPlugin({
        pluginId: body?.pluginId,
        confirmUnmanaged: Boolean(body?.confirmUnmanaged),
        dataDir,
      });
      await refreshTopbarIfEnabled();
      return jsonPayload(res);
    }

    if (pathname === '/api/open-dir' && method === 'POST') {
      const scan = await scanAllPlugins({ dataDir });
      const target = scan.plugins.find((p) => p.id === body?.pluginId);
      if (!target) {
        return jsonPayload({ ok: false, error: '未找到目标插件。' }, 404);
      }
      const res = openDirectoryInOS(target.path);
      return jsonPayload(res);
    }

    return jsonPayload({ ok: false, error: '未知接口。' }, 404);
  } catch (err) {
    return handleError(err);
  }
}

const ROUTES = [
  { path: '/api/state', method: 'GET' },
  { path: '/api/history', method: 'GET' },
  { path: '/api/history/clear', method: 'POST' },
  { path: '/api/auto-update-settings', method: 'POST' },
  { path: '/api/topbar', method: 'POST' },
  { path: '/api/topbar-position', method: 'POST' },
  { path: '/api/project-root', method: 'POST' },
  { path: '/api/install', method: 'POST' },
  { path: '/api/check-update', method: 'POST' },
  { path: '/api/check-all-updates', method: 'POST' },
  { path: '/api/update', method: 'POST' },
  { path: '/api/convert', method: 'POST' },
  { path: '/api/uninstall', method: 'POST' },
  { path: '/api/open-dir', method: 'POST' },
];

function renderIndexHtml({ standalone = false } = {}) {
  const html = readWebAsset('index.html');
  const css = readWebAsset('styles.css');
  const js = readWebAsset('app.js').replace(/<\/script>/gi, '<\\/script>');
  let out = html
    .replace('<link rel="stylesheet" href="/styles.css">', `<style>\n${css}\n</style>`)
    .replace('<script src="/app.js"></script>', `<script>\n${js}\n</script>`);
  if (standalone) {
    out = out.replace('<script src="/preload.js"></script>', '');
  }
  return out;
}

async function startWithSidecarSdk() {
  try {
    await applyPendingUpdates();
  } catch {
    // non-fatal on boot
  }
  const { Response, SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => new Response(renderIndexHtml(), {
    contentType: 'text/html; charset=utf-8',
    headers: NO_STORE_HEADERS,
  }));

  app.page('/styles.css', () => new Response(readWebAsset('styles.css'), {
    contentType: 'text/css; charset=utf-8',
    headers: NO_STORE_HEADERS,
  }));

  app.page('/app.js', () => new Response(readWebAsset('app.js'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: NO_STORE_HEADERS,
  }));

  for (const route of ROUTES) {
    app.api(
      route.path,
      async (data, req) => {
        const out = await dispatchApi(route.path, route.method, data, req);
        return new Response(out.body, {
          status: out.status,
          contentType: out.contentType,
          headers: out.headers,
        });
      },
      route.method
    );
  }

  app.run();
  scheduleAutoCheck();
  if (readState().showTopbar) {
    startTopbarLoop(getPluginSummary, dispatchApi);
  }
}

function startStandalone() {
  void applyPendingUpdates().catch(() => {});
  const port = Number(process.env.PORT || 18421);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const pathname = url.pathname;

    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE_HEADERS });
      res.end(renderIndexHtml({ standalone: true }));
      return;
    }
    if (pathname === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', ...NO_STORE_HEADERS });
      res.end(readWebAsset('styles.css'));
      return;
    }
    if (pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE_HEADERS });
      res.end(readWebAsset('app.js'));
      return;
    }

    if (pathname.startsWith('/api/')) {
      let body = {};
      if (req.method === 'POST') {
        const chunks = [];
        let totalBytes = 0;
        let tooLarge = false;
        for await (const chunk of req) {
          totalBytes += chunk.length;
          if (totalBytes > MAX_BODY_BYTES) {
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
      const out = await dispatchApi(pathname, req.method || 'GET', body, req);
      res.writeHead(out.status, { 'Content-Type': out.contentType, ...out.headers });
      res.end(out.body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`AgyPull standalone UI running at http://127.0.0.1:${port}`);
  });
}

const isMainModule = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
})();

if (isMainModule) {
  if (process.argv.includes('--standalone')) {
    startStandalone();
  } else {
    startWithSidecarSdk().catch((err) => {
      if (err?.code === 'ERR_MODULE_NOT_FOUND' && String(err.message).includes('sidecar_sdk')) {
        console.error('[agypull] 未检测到 sidecar_sdk，自动切换为本地调试模式 (--standalone)');
        startStandalone();
      } else {
        console.error('[agypull] 启动失败:', err);
        process.exit(1);
      }
    });
  }
}
