import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOST_ELEMENT_ID = 'agypull-topbar-pill';
const USAGE_MONITOR_CAPSULE_ID = 'ag-usage-monitor-capsule';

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
  const plugins = Array.isArray(payload?.plugins) ? payload.plugins : [];
  const safeData = JSON.stringify({
    total: Number(payload?.total ?? plugins.length),
    updates: Number(payload?.updates || 0),
    pendingRestart: Number(payload?.pendingRestart || 0),
    plugins: plugins.slice(0, 40).map((p) => ({
      name: String(p.displayName || p.name || p.dirName || ''),
      dirName: String(p.dirName || ''),
      scope: p.scope === 'project' ? '项目' : '全局',
      sourceType: String(p.sourceType || 'unmanaged'),
      version: String(p.version || ''),
      shortSha: String(p.shortSha || ''),
      repoSlug: String(p.repoSlug || ''),
      repoWebUrl: String(p.repoWebUrl || ''),
      updateAvailable: Boolean(p.updateAvailable),
      pendingRestart: Boolean(p.pendingRestart),
    })),
  });

  return `(() => {
    const ID = ${JSON.stringify(HOST_ELEMENT_ID)};
    const UM_ID = ${JSON.stringify(USAGE_MONITOR_CAPSULE_ID)};
    const data = ${safeData};

    const escapeHtml = (s) => String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    const detectDark = () => {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
      if (m) return (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) < 140;
      return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    };

    let host = document.getElementById(ID);
    const isNew = !host;
    if (!host) {
      host = document.createElement('div');
      host.id = ID;
      host.setAttribute('aria-label', 'AgyPull');
      host.attachShadow({ mode: 'open' });
      host.dataset.open = '0';
      document.body.appendChild(host);
    }

    const root = host.shadowRoot;
    const isOpen = host.dataset.open === '1';
    const isDark = detectDark();

    const bg = isDark ? 'rgba(32, 32, 36, 0.96)' : 'rgba(255, 255, 255, 0.98)';
    const cardBg = isDark ? '#27272c' : '#f4f5f7';
    const border = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.10)';
    const fg = isDark ? '#f4f4f5' : '#18181b';
    const muted = isDark ? '#a1a1aa' : '#6b7280';
    const accent = isDark ? '#60a5fa' : '#2563eb';
    const warn = isDark ? '#fbbf24' : '#d97706';
    const ok = isDark ? '#4ade80' : '#16a34a';
    const shadow = isDark
      ? '0 10px 30px rgba(0,0,0,0.45), 0 0 0 1px rgba(255,255,255,0.06)'
      : '0 10px 28px rgba(0,0,0,0.12), 0 2px 6px rgba(0,0,0,0.06)';

    const updateText = data.updates > 0
      ? '<span class="sep">|</span><span class="badge update">' + data.updates + ' 更新</span>'
      : '';
    const restartText = data.pendingRestart > 0
      ? '<span class="sep">|</span><span class="badge warn">' + data.pendingRestart + ' 待重启</span>'
      : '';

    const rowsHtml = data.plugins.length
      ? data.plugins.map((p) => {
          const dotColor = p.updateAvailable ? accent : p.sourceType === 'unmanaged' ? warn : ok;
          const srcLabel = p.sourceType === 'managed' ? 'AgyPull' : p.sourceType === 'git-manual' ? 'Git' : '未托管';
          const ver = [p.version ? 'v' + p.version : '', p.shortSha].filter(Boolean).join(' · ');
          const repoHtml = p.repoWebUrl && /^https:\\/\\/github\\.com\\//.test(p.repoWebUrl)
            ? '<a class="row-link" href="' + escapeHtml(p.repoWebUrl) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(p.repoSlug || 'GitHub') + '</a>'
            : '<span class="row-dir">' + escapeHtml(p.dirName) + '</span>';
          const tagHtml = p.updateAvailable
            ? '<span class="tag update">可更新</span>'
            : p.pendingRestart
              ? '<span class="tag warn">待重启</span>'
              : '<span class="tag">' + escapeHtml(srcLabel) + '</span>';
          return (
            '<div class="row">' +
              '<div class="row-main">' +
                '<span class="row-dot" style="background:' + dotColor + '"></span>' +
                '<span class="row-name" title="' + escapeHtml(p.name) + '">' + escapeHtml(p.name) + '</span>' +
                tagHtml +
              '</div>' +
              '<div class="row-meta">' +
                '<span class="meta-chip">' + escapeHtml(p.scope) + '</span>' +
                (ver ? '<span class="mono">' + escapeHtml(ver) + '</span>' : '') +
                repoHtml +
              '</div>' +
            '</div>'
          );
        }).join('')
      : '<div class="empty">暂无已安装插件</div>';

    root.innerHTML =
      '<style>' +
        ':host { position: fixed; top: 6px; z-index: 2147482900; pointer-events: auto; -webkit-app-region: no-drag; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }' +
        '.wrap { position: relative; display: flex; flex-direction: column; align-items: flex-end; }' +
        '.pill { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 999px; border: 1px solid ' + border + '; background: ' + bg + '; color: ' + fg + '; font-size: 11.5px; line-height: 1; white-space: nowrap; box-shadow: 0 1px 4px rgba(0,0,0,0.08); backdrop-filter: blur(8px); cursor: pointer; user-select: none; }' +
        '.pill:hover, .pill.active { border-color: ' + accent + '; }' +
        '.dot { width: 6px; height: 6px; border-radius: 50%; background: ' + (data.updates > 0 ? accent : ok) + '; flex-shrink: 0; }' +
        '.name { font-weight: 600; }' +
        '.count { color: ' + muted + '; font-variant-numeric: tabular-nums; }' +
        '.sep { color: ' + border + '; }' +
        '.badge.update { color: ' + accent + '; font-weight: 600; }' +
        '.badge.warn { color: ' + warn + '; font-weight: 600; }' +
        '.popover { position: absolute; top: 34px; right: 0; width: 320px; max-height: 360px; display: flex; flex-direction: column; border-radius: 14px; border: 1px solid ' + border + '; background: ' + bg + '; color: ' + fg + '; box-shadow: ' + shadow + '; backdrop-filter: blur(14px); overflow: hidden; }' +
        '.popover[hidden] { display: none; }' +
        '.pop-head { display: flex; align-items: center; justify-content: space-between; padding: 11px 14px 9px; border-bottom: 1px solid ' + border + '; }' +
        '.pop-title { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; }' +
        '.pop-sub { font-size: 11.5px; color: ' + muted + '; }' +
        '.pop-body { overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }' +
        '.row { padding: 8px 10px; border-radius: 10px; background: ' + cardBg + '; display: flex; flex-direction: column; gap: 4px; }' +
        '.row-main { display: flex; align-items: center; gap: 6px; min-width: 0; }' +
        '.row-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }' +
        '.row-name { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }' +
        '.tag { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; color: ' + muted + '; background: ' + bg + '; border: 1px solid ' + border + '; flex-shrink: 0; }' +
        '.tag.update { color: ' + accent + '; border-color: ' + accent + '; font-weight: 600; }' +
        '.tag.warn { color: ' + warn + '; border-color: ' + warn + '; font-weight: 600; }' +
        '.row-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 11px; color: ' + muted + '; }' +
        '.meta-chip { padding: 0 5px; border-radius: 4px; background: ' + bg + '; border: 1px solid ' + border + '; font-size: 10.5px; }' +
        '.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; }' +
        '.row-link { color: ' + muted + '; text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 150px; }' +
        '.row-link:hover { color: ' + accent + '; text-decoration: underline; }' +
        '.row-dir { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; }' +
        '.empty { padding: 20px 10px; text-align: center; font-size: 12px; color: ' + muted + '; }' +
      '</style>' +
      '<div class="wrap">' +
        '<button class="pill' + (isOpen ? ' active' : '') + '" type="button" title="展开/收起 AgyPull 插件列表">' +
          '<span class="dot"></span>' +
          '<span class="name">AgyPull</span>' +
          '<span class="count">' + data.total + '</span>' +
          updateText + restartText +
        '</button>' +
        '<div class="popover"' + (isOpen ? '' : ' hidden') + '>' +
          '<div class="pop-head">' +
            '<span class="pop-title">AgyPull 插件</span>' +
            '<span class="pop-sub">' + data.total + ' 个已安装' + (data.updates > 0 ? ' · ' + data.updates + ' 个可更新' : '') + '</span>' +
          '</div>' +
          '<div class="pop-body">' + rowsHtml + '</div>' +
        '</div>' +
      '</div>';

    const positionPill = () => {
      try {
        const pill = root.querySelector('.pill');
        const pillWidth = pill ? pill.getBoundingClientRect().width : 92;
        const anchorIds = [UM_ID];
        let rightEdge = window.innerWidth - 180;

        for (const aId of anchorIds) {
          const el = document.getElementById(aId);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.left > 80 && r.top < 80) {
            rightEdge = Math.min(rightEdge, r.left - 8);
          }
        }
        const toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
        if (toggleBtn) {
          const r = toggleBtn.getBoundingClientRect();
          if (r.width > 0 && r.left > 80 && r.top < 80) {
            rightEdge = Math.min(rightEdge, r.left - 8);
          }
        }

        const left = Math.max(160, Math.round(rightEdge - pillWidth));
        host.style.left = left + 'px';
        host.style.right = 'auto';

        // Match vertical center with usage-monitor capsule when present
        const um = document.getElementById(UM_ID);
        if (um) {
          const ur = um.getBoundingClientRect();
          if (ur.height > 0 && ur.top < 80) {
            const top = Math.max(2, Math.round(ur.top + (ur.height - 26) / 2));
            host.style.top = top + 'px';
          }
        }
      } catch {}
    };

    const pillBtn = root.querySelector('.pill');
    const popoverEl = root.querySelector('.popover');
    if (pillBtn && popoverEl) {
      pillBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextOpen = host.dataset.open !== '1';
        host.dataset.open = nextOpen ? '1' : '0';
        popoverEl.hidden = !nextOpen;
        pillBtn.classList.toggle('active', nextOpen);
        positionPill();
      });
    }

    positionPill();

    if (isNew) {
      document.addEventListener('click', (e) => {
        const h = document.getElementById(ID);
        if (!h || h.dataset.open !== '1') return;
        const path = e.composedPath ? e.composedPath() : [];
        if (path.includes(h)) return;
        h.dataset.open = '0';
        const p = h.shadowRoot?.querySelector('.popover');
        const b = h.shadowRoot?.querySelector('.pill');
        if (p) p.hidden = true;
        if (b) b.classList.remove('active');
      });
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const h = document.getElementById(ID);
        if (!h || h.dataset.open !== '1') return;
        h.dataset.open = '0';
        const p = h.shadowRoot?.querySelector('.popover');
        const b = h.shadowRoot?.querySelector('.pill');
        if (p) p.hidden = true;
        if (b) b.classList.remove('active');
      });
    }

    window.__agypullPositionPill = positionPill;
    if (!window.__agypullTopbarResizeBound) {
      window.__agypullTopbarResizeBound = true;
      window.addEventListener('resize', () => window.__agypullPositionPill?.());
      // Keep anchored cleanly beside usage-monitor even as its live numbers change width.
      const timer = setInterval(() => {
        if (!document.getElementById(ID)) {
          clearInterval(timer);
          window.__agypullTopbarResizeBound = false;
          return;
        }
        window.__agypullPositionPill?.();
      }, 1200);
    }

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
let cachedSummary = { total: 0, updates: 0, pendingRestart: 0, plugins: [] };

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
