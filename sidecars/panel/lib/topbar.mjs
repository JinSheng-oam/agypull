import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOST_ELEMENT_ID = 'agypull-topbar-pill';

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

function cdpEvaluate(wsUrl, expression, timeoutMs = 2500) {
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

function buildMountExpression(payload) {
  const safeData = JSON.stringify({
    total: Number(payload?.total || 0),
    updates: Number(payload?.updates || 0),
    pendingRestart: Number(payload?.pendingRestart || 0),
  });
  return `(() => {
    const ID = ${JSON.stringify(HOST_ELEMENT_ID)};
    const data = ${safeData};
    let host = document.getElementById(ID);
    if (!host) {
      host = document.createElement('div');
      host.id = ID;
      host.setAttribute('aria-label', 'AgyPull');
      host.attachShadow({ mode: 'open' });
      document.body.appendChild(host);
    }
    const root = host.shadowRoot;
    const isDark = (() => {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
      if (m) return (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) < 140;
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    })();

    const bg = isDark ? 'rgba(32, 32, 36, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    const border = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.12)';
    const fg = isDark ? '#f4f4f5' : '#18181b';
    const muted = isDark ? '#a1a1aa' : '#6b7280';
    const accent = isDark ? '#60a5fa' : '#2563eb';
    const warn = isDark ? '#fbbf24' : '#d97706';

    const updateText = data.updates > 0
      ? '<span class="sep">|</span><span class="badge update">' + data.updates + ' 可更新</span>'
      : '';
    const restartText = data.pendingRestart > 0
      ? '<span class="sep">|</span><span class="badge warn">' + data.pendingRestart + ' 待重启</span>'
      : '';

    root.innerHTML =
      '<style>' +
      ':host { position: fixed; top: 6px; z-index: 2147483000; pointer-events: auto; -webkit-app-region: no-drag; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }' +
      '.pill { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 999px; border: 1px solid ' + border + '; background: ' + bg + '; color: ' + fg + '; font-size: 11.5px; line-height: 1; white-space: nowrap; box-shadow: 0 1px 4px rgba(0,0,0,0.08); backdrop-filter: blur(8px); cursor: pointer; user-select: none; }' +
      '.pill:hover { border-color: ' + accent + '; }' +
      '.dot { width: 6px; height: 6px; border-radius: 50%; background: ' + (data.updates > 0 ? accent : '#22c55e') + '; }' +
      '.name { font-weight: 600; }' +
      '.count { color: ' + muted + '; font-variant-numeric: tabular-nums; }' +
      '.sep { color: ' + border + '; }' +
      '.badge.update { color: ' + accent + '; font-weight: 600; }' +
      '.badge.warn { color: ' + warn + '; font-weight: 600; }' +
      '</style>' +
      '<button class="pill" type="button" title="打开/切换 AgyPull 侧边栏">' +
      '<span class="dot"></span>' +
      '<span class="name">AgyPull</span>' +
      '<span class="count">' + data.total + '</span>' +
      updateText + restartText +
      '</button>';

    const positionPill = () => {
      try {
        const pillRect = host.getBoundingClientRect();
        const width = pillRect.width || 110;
        // Anchor left of usage-monitor capsule or aux sidebar toggle button to avoid overlap.
        const candidates = [
          document.getElementById('usage-monitor-overlay-host'),
          document.querySelector('[data-testid="toggle-aux-sidebar"]'),
        ].filter(Boolean);
        let rightEdge = window.innerWidth - 180;
        for (const el of candidates) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.top < 70 && r.left > 120) {
            rightEdge = Math.min(rightEdge, r.left - 8);
          }
        }
        const left = Math.max(200, Math.round(rightEdge - width));
        host.style.left = left + 'px';
        host.style.right = 'auto';
      } catch {}
    };

    const btn = root.querySelector('.pill');
    if (btn) {
      btn.addEventListener('click', () => {
        const toggle = document.querySelector('[data-testid="toggle-aux-sidebar"]');
        if (toggle && typeof toggle.click === 'function') toggle.click();
      });
    }

    positionPill();
    if (!window.__agypullTopbarResizeBound) {
      window.__agypullTopbarResizeBound = true;
      window.addEventListener('resize', () => {
        const h = document.getElementById(ID);
        if (!h) return;
        const ev = new CustomEvent('agypull-reposition');
        h.dispatchEvent(ev);
      });
    }
    host.onagypullReposition = positionPill;
    return { mounted: true };
  })()`;
}

function buildUnmountExpression() {
  return `(() => {
    const el = document.getElementById(${JSON.stringify(HOST_ELEMENT_ID)});
    if (el) el.remove();
    return { removed: Boolean(el) };
  })()`;
}

let syncTimer = null;
let cachedSummary = { total: 0, updates: 0, pendingRestart: 0 };

export async function syncTopbarNow({ enabled, summary } = {}) {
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

  const expr = enabled ? buildMountExpression(cachedSummary) : buildUnmountExpression();
  let successCount = 0;
  for (const target of targets) {
    try {
      await cdpEvaluate(target.webSocketDebuggerUrl, expr);
      successCount++;
    } catch {
      // ignore closed/reloading targets
    }
  }

  return {
    ok: successCount > 0,
    available: true,
    mountedTargets: successCount,
  };
}

export function startTopbarLoop(getSummaryFn) {
  stopTopbarLoop();
  const run = async () => {
    try {
      const summary = await getSummaryFn();
      await syncTopbarNow({ enabled: true, summary });
    } catch {
      // ignore transient errors
    }
  };
  void run();
  syncTimer = setInterval(run, 8000);
  syncTimer.unref?.();
}

export function stopTopbarLoop() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}
