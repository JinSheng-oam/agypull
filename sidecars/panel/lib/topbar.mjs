import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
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

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin) {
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
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const token = String(req.headers['x-agypull-token'] || '');
    if (!token || token !== bridgeToken) {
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
      for await (const chunk of req) chunks.push(chunk);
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

function buildMountExpression(payload, bridge) {
  const plugins = Array.isArray(payload?.plugins) ? payload.plugins : [];
  const safePayload = JSON.stringify({
    total: Number(payload?.total ?? plugins.length),
    updates: Number(payload?.updates || 0),
    pendingRestart: Number(payload?.pendingRestart || 0),
    topbarMode: String(payload?.topbarMode || 'auto-left'),
    topbarOffsetX: Number(payload?.topbarOffsetX || 0),
    autoCheckUpdates: Boolean(payload?.autoCheckUpdates ?? true),
    autoUpdate: Boolean(payload?.autoUpdate),
    bridgePort: Number(bridge?.port || 0),
    bridgeToken: String(bridge?.token || ''),
    plugins: plugins.slice(0, 50).map((p) => ({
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
      isSelf: Boolean(p.isSelf),
      updateAvailable: Boolean(p.updateAvailable),
      pendingRestart: Boolean(p.pendingRestart),
    })),
  });

  return `(() => {
    const ID = ${JSON.stringify(HOST_ELEMENT_ID)};
    const UM_ID = ${JSON.stringify(USAGE_MONITOR_CAPSULE_ID)};
    const payload = ${safePayload};

    window.__agypullBridge = { port: payload.bridgePort, token: payload.bridgeToken };

    const esc = (s) => String(s ?? '')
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

    const getColors = () => {
      const d = detectDark();
      return {
        bg: d ? 'rgba(32, 32, 36, 0.97)' : 'rgba(255, 255, 255, 0.98)',
        cardBg: d ? '#27272c' : '#f4f5f7',
        border: d ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.10)',
        fg: d ? '#f4f4f5' : '#18181b',
        muted: d ? '#a1a1aa' : '#6b7280',
        accent: d ? '#60a5fa' : '#2563eb',
        accentBg: d ? 'rgba(96, 165, 250, 0.16)' : 'rgba(37, 99, 235, 0.10)',
        danger: d ? '#f87171' : '#dc2626',
        dangerBg: d ? 'rgba(248, 113, 113, 0.16)' : 'rgba(220, 38, 38, 0.10)',
        warn: d ? '#fbbf24' : '#d97706',
        warnBg: d ? 'rgba(251, 191, 36, 0.16)' : 'rgba(217, 119, 6, 0.12)',
        ok: d ? '#4ade80' : '#16a34a',
        okBg: d ? 'rgba(74, 222, 128, 0.16)' : 'rgba(22, 163, 74, 0.12)',
        shadow: d
          ? '0 12px 34px rgba(0,0,0,0.48), 0 0 0 1px rgba(255,255,255,0.07)'
          : '0 12px 32px rgba(0,0,0,0.14), 0 2px 6px rgba(0,0,0,0.06)',
      };
    };

    const api = async (path, method = 'GET', body) => {
      const br = window.__agypullBridge;
      if (!br || !br.port || !br.token) {
        throw new Error('桥接未就绪，请稍候。');
      }
      const res = await fetch('http://127.0.0.1:' + br.port + path, {
        method,
        headers: {
          'X-AgyPull-Token': br.token,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || ('请求失败 (' + res.status + ')'));
      }
      return data;
    };

    let host = document.getElementById(ID);
    const isNew = !host;
    if (!host) {
      host = document.createElement('div');
      host.id = ID;
      host.setAttribute('aria-label', 'AgyPull');
      host.attachShadow({ mode: 'open' });
      host.__state = {
        open: false,
        busy: false,
        banner: null,
        convertId: null,
        uninstallId: null,
        unmanagedConfirmed: false,
        plugins: payload.plugins,
        total: payload.total,
        updates: payload.updates,
        pendingRestart: payload.pendingRestart,
        topbarMode: payload.topbarMode,
        topbarOffsetX: payload.topbarOffsetX,
        autoCheckUpdates: payload.autoCheckUpdates,
        autoUpdate: payload.autoUpdate,
      };
      document.body.appendChild(host);
    } else {
      host.__state.plugins = payload.plugins;
      host.__state.total = payload.total;
      host.__state.updates = payload.updates;
      host.__state.pendingRestart = payload.pendingRestart;
      host.__state.topbarMode = payload.topbarMode;
      host.__state.topbarOffsetX = payload.topbarOffsetX;
      host.__state.autoCheckUpdates = payload.autoCheckUpdates;
      host.__state.autoUpdate = payload.autoUpdate;
    }

    const st = host.__state;
    const root = host.shadowRoot;

    const getUsageMonitorRect = () => {
      const um = document.getElementById(UM_ID);
      if (!um) return null;
      const ur = um.getBoundingClientRect();
      return ur.width > 0 && ur.left > 80 && ur.top < 80 ? ur : null;
    };

    const getPaneRightEdge = () => {
      let edge = window.innerWidth - 180;
      const sash = document.querySelector('[data-testid="aux-pane-sash"]');
      if (sash) {
        const sr = sash.getBoundingClientRect();
        if (sr.left > 160 && sr.left < window.innerWidth - 40) {
          edge = Math.min(edge, sr.left - 8);
        }
      }
      const toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
      if (toggleBtn) {
        const tr = toggleBtn.getBoundingClientRect();
        if (tr.width > 0 && tr.left > 80 && tr.top < 80) {
          edge = Math.min(edge, tr.left - 6);
        }
      }
      return edge;
    };

    // Anchor that ALWAYS moves with the open/close/resize state of the side panel.
    const getLiveLeftOfBarAnchor = () => {
      const umRect = getUsageMonitorRect();
      if (umRect) return Math.min(getPaneRightEdge(), umRect.left - 6);
      return getPaneRightEdge();
    };

    const positionPill = () => {
      try {
        const pill = root.querySelector('.pill');
        const pillWidth = pill ? pill.getBoundingClientRect().width : 84;
        const paneEdge = getPaneRightEdge();
        const umRect = getUsageMonitorRect();
        const liveAnchor = umRect ? Math.min(paneEdge, umRect.left - 6) : paneEdge;

        let left;
        if (st.topbarMode === 'custom') {
          const safeOffset = Math.max(0, Number(st.topbarOffsetX || 0));
          left = liveAnchor - pillWidth - safeOffset;
        } else if (st.topbarMode === 'auto-right') {
          left = paneEdge - pillWidth;
        } else {
          left = liveAnchor - pillWidth;
        }

        const maxLeft = Math.max(8, window.innerWidth - pillWidth - 8);
        left = Math.max(120, Math.min(maxLeft, Math.round(left)));
        host.style.left = left + 'px';
        host.style.right = 'auto';

        // Vertical align flush with usage-monitor or aux sidebar toggle button
        const refRect = umRect || (() => {
          const tb = document.querySelector('[data-testid="toggle-aux-sidebar"]');
          if (!tb) return null;
          const r = tb.getBoundingClientRect();
          return r.height > 0 && r.top < 80 ? r : null;
        })();
        if (refRect) {
          host.style.top = Math.max(1, Math.round(refRect.top + (refRect.height - 26) / 2)) + 'px';
        }
      } catch {}
    };

    const setBanner = (text, type = 'info') => {
      st.banner = text ? { text, type } : null;
      renderPopover();
    };

    const refreshState = async () => {
      const data = await api('/api/state', 'GET');
      st.plugins = data.plugins || [];
      st.total = st.plugins.length;
      st.updates = st.plugins.filter((p) => p.updateAvailable).length;
      st.pendingRestart = st.plugins.filter((p) => p.pendingRestart).length;
      if (typeof data.autoCheckUpdates === 'boolean') st.autoCheckUpdates = data.autoCheckUpdates;
      if (typeof data.autoUpdate === 'boolean') st.autoUpdate = data.autoUpdate;
      renderPill();
      renderPopover();
    };

    const renderPill = () => {
      const pill = root.querySelector('.pill');
      if (!pill) return;
      const c = getColors();
      const updateText = st.updates > 0
        ? '<span class="sep">|</span><span class="badge update">' + st.updates + ' 更新</span>'
        : '';
      const restartText = st.pendingRestart > 0
        ? '<span class="sep">|</span><span class="badge warn">' + st.pendingRestart + ' 待重启</span>'
        : '';
      pill.classList.toggle('active', st.open);
      pill.innerHTML =
        '<span class="dot" style="background:' + (st.updates > 0 ? c.accent : c.ok) + '"></span>' +
        '<span class="name">AgyPull</span>' +
        '<span class="count">' + st.total + '</span>' +
        updateText + restartText;
      positionPill();
    };

    const renderPopover = () => {
      const pop = root.querySelector('.popover');
      if (!pop) return;
      pop.hidden = !st.open;
      if (!st.open) return;

      const sub = root.querySelector('.pop-sub');
      if (sub) {
        sub.textContent = st.total + ' 个已安装' + (st.updates > 0 ? ' · ' + st.updates + ' 个可更新' : '');
      }

      const checkBtn = root.querySelector('#pop-check-all');
      if (checkBtn) {
        checkBtn.disabled = st.busy;
        checkBtn.classList.toggle('spinning', st.busy);
      }
      const installBtn = root.querySelector('#pop-install-btn');
      if (installBtn) installBtn.disabled = st.busy;
      const autoCheckEl = root.querySelector('#pop-auto-check');
      if (autoCheckEl) autoCheckEl.checked = Boolean(st.autoCheckUpdates);
      const autoUpdateEl = root.querySelector('#pop-auto-update');
      if (autoUpdateEl) autoUpdateEl.checked = Boolean(st.autoUpdate);
      root.querySelectorAll('[data-pos]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.pos === st.topbarMode);
      });

      const bannerEl = root.querySelector('#pop-banner');
      if (bannerEl) {
        if (st.banner) {
          bannerEl.hidden = false;
          bannerEl.className = 'banner ' + st.banner.type;
          bannerEl.innerHTML = '<span>' + esc(st.banner.text) + '</span><button class="banner-close" type="button">×</button>';
          bannerEl.querySelector('.banner-close').onclick = () => setBanner(null);
        } else {
          bannerEl.hidden = true;
        }
      }

      const body = root.querySelector('.pop-body');
      if (!body) return;
      const c = getColors();

      if (!st.plugins.length) {
        body.innerHTML = '<div class="empty">暂无已安装插件，可在上方输入 GitHub 仓库地址安装。</div>';
        return;
      }

      body.innerHTML = st.plugins.map((p) => {
        const dotColor = p.updateAvailable ? c.accent : p.sourceType === 'unmanaged' ? c.warn : c.ok;
        const srcLabel = p.sourceType === 'managed' ? 'AgyPull' : p.sourceType === 'git-manual' ? 'Git' : '未托管';
        const scopeLabel = p.scope === 'project' ? '项目' : '全局';
        const ver = [p.version ? 'v' + p.version : '', p.shortSha].filter(Boolean).join(' · ');
        const tagHtml = p.updateAvailable
          ? '<span class="tag update">可更新</span>'
          : p.pendingRestart
            ? '<span class="tag warn">待重启</span>'
            : '<span class="tag">' + esc(srcLabel) + '</span>';
        const repoHtml = p.repoWebUrl && /^https:\\/\\/github\\.com\\//.test(p.repoWebUrl)
          ? '<a class="row-link" href="' + esc(p.repoWebUrl) + '" target="_blank" rel="noopener noreferrer" title="' + esc(p.repoSlug) + '">' + esc(p.repoSlug || 'GitHub') + '</a>'
          : '<span class="row-dir">' + esc(p.dirName) + '</span>';

        const hasRepo = Boolean(p.repoUrl);
        const convertOpen = st.convertId === p.id;
        const uninstallOpen = st.uninstallId === p.id;

        const actionsHtml =
          '<div class="row-actions">' +
            (p.updateAvailable && hasRepo ? '<button class="act primary" type="button" data-act="update" data-id="' + esc(p.id) + '"' + (st.busy ? ' disabled' : '') + '>更新</button>' : '') +
            (hasRepo ? '<button class="act" type="button" data-act="check" data-id="' + esc(p.id) + '"' + (st.busy ? ' disabled' : '') + '>检查</button>' : '') +
            (!hasRepo && !p.isSelf ? '<button class="act" type="button" data-act="toggle-convert" data-id="' + esc(p.id) + '"' + (st.busy ? ' disabled' : '') + '>转为 GitHub</button>' : '') +
            '<button class="act" type="button" data-act="open-dir" data-id="' + esc(p.id) + '">目录</button>' +
            (!p.isSelf ? '<button class="act danger" type="button" data-act="toggle-uninstall" data-id="' + esc(p.id) + '"' + (st.busy ? ' disabled' : '') + '>卸载</button>' : '') +
          '</div>';

        const convertHtml = convertOpen
          ? '<div class="inline-panel">' +
              '<input class="in-input" type="text" data-role="convert-repo" placeholder="owner/repo 或 GitHub URL" spellcheck="false" />' +
              '<div class="in-row">' +
                '<input class="in-input" type="text" data-role="convert-ref" placeholder="分支/Tag（可选）" spellcheck="false" />' +
                '<button class="act primary" type="button" data-act="do-convert" data-id="' + esc(p.id) + '">转换</button>' +
                '<button class="act" type="button" data-act="cancel-inline">取消</button>' +
              '</div>' +
              '<div class="in-hint">自动备份原目录并保留 .env / *.local.* 配置</div>' +
            '</div>'
          : '';

        const uninstallHtml = uninstallOpen
          ? '<div class="inline-panel danger-box">' +
              (p.sourceType === 'unmanaged'
                ? '<label class="in-check"><input type="checkbox" data-role="confirm-unmanaged"' + (st.unmanagedConfirmed ? ' checked' : '') + ' /><span>确认删除此本地/未托管目录</span></label>'
                : '<div class="in-hint">确定卸载「' + esc(p.name) + '」？</div>') +
              '<div class="in-row end">' +
                '<button class="act" type="button" data-act="cancel-inline">取消</button>' +
                '<button class="act danger-solid" type="button" data-act="do-uninstall" data-id="' + esc(p.id) + '"' + (p.sourceType === 'unmanaged' && !st.unmanagedConfirmed ? ' disabled' : '') + '>确认卸载</button>' +
              '</div>' +
            '</div>'
          : '';

        return (
          '<div class="row' + (p.updateAvailable ? ' has-update' : '') + '">' +
            '<div class="row-main">' +
              '<span class="row-dot" style="background:' + dotColor + '"></span>' +
              '<span class="row-name" title="' + esc(p.name) + '">' + esc(p.name) + '</span>' +
              tagHtml +
            '</div>' +
            '<div class="row-meta">' +
              '<span class="meta-chip">' + esc(scopeLabel) + '</span>' +
              (ver ? '<span class="mono">' + esc(ver) + '</span>' : '') +
              repoHtml +
            '</div>' +
            actionsHtml +
            convertHtml +
            uninstallHtml +
          '</div>'
        );
      }).join('');
    };

    const runAction = async (fn, pendingText) => {
      st.busy = true;
      if (pendingText) setBanner(pendingText, 'info');
      else renderPopover();
      try {
        await fn();
      } catch (err) {
        setBanner(err?.message || '操作失败。', 'error');
      } finally {
        st.busy = false;
        renderPopover();
      }
    };

    const mountShell = () => {
      const c = getColors();
      root.innerHTML =
        '<style>' +
          ':host { position: fixed; top: 6px; z-index: 2147482900; pointer-events: auto; -webkit-app-region: no-drag; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; -webkit-font-smoothing: antialiased; }' +
          '* { box-sizing: border-box; }' +
          '.wrap { position: relative; display: flex; flex-direction: column; align-items: flex-end; }' +
          '.pill { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 8px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: ' + c.fg + '; font-size: 11.5px; line-height: 1; white-space: nowrap; font-variant-numeric: tabular-nums; cursor: grab; user-select: none; transition: background 0.12s ease, border-color 0.12s ease; }' +
          '.pill:hover { background: ' + c.cardBg + '; border-color: ' + c.border + '; }' +
          '.pill.active { background: ' + c.cardBg + '; border-color: ' + c.accent + '; }' +
          '.pill.dragging { cursor: grabbing; background: ' + c.cardBg + '; border-color: ' + c.accent + '; }' +
          '.dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }' +
          '.name { font-weight: 600; letter-spacing: -0.01em; }' +
          '.count { color: ' + c.muted + '; font-variant-numeric: tabular-nums; }' +
          '.sep { color: ' + c.border + '; margin: 0 1px; }' +
          '.badge.update { color: ' + c.accent + '; font-weight: 600; }' +
          '.badge.warn { color: ' + c.warn + '; font-weight: 600; }' +
          '@keyframes popIn { from { opacity: 0; transform: translateY(-4px) scale(0.985); } to { opacity: 1; transform: translateY(0) scale(1); } }' +
          '.popover { position: absolute; top: 32px; right: 0; width: 364px; max-height: min(520px, calc(100vh - 64px)); display: flex; flex-direction: column; border-radius: 12px; border: 1px solid ' + c.border + '; background: ' + c.bg + '; color: ' + c.fg + '; box-shadow: ' + c.shadow + '; backdrop-filter: blur(18px); overflow: hidden; transform-origin: top right; animation: popIn 0.14s ease-out; }' +
          '.popover[hidden] { display: none; }' +
          '.pop-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border-bottom: 1px solid ' + c.border + '; }' +
          '.pop-head-left { display: flex; align-items: baseline; gap: 7px; min-width: 0; }' +
          '.pop-title { font-size: 13px; font-weight: 650; letter-spacing: -0.01em; }' +
          '.pop-sub { font-size: 11px; color: ' + c.muted + '; font-variant-numeric: tabular-nums; }' +
          '.pop-head-right { display: flex; align-items: center; gap: 4px; }' +
          '.icon-btn { width: 24px; height: 24px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: ' + c.muted + '; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; transition: background 0.12s ease, color 0.12s ease; }' +
          '.icon-btn:hover:not(:disabled) { background: ' + c.cardBg + '; color: ' + c.fg + '; }' +
          '.icon-btn:disabled { opacity: 0.45; cursor: not-allowed; }' +
          '.install-bar { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid ' + c.border + '; }' +
          '.in-input { flex: 1; min-width: 0; height: 29px; padding: 0 9px; border-radius: 7px; border: 1px solid ' + c.border + '; background: ' + c.cardBg + '; color: ' + c.fg + '; font-family: inherit; font-size: 12px; outline: none; transition: border-color 0.12s ease, box-shadow 0.12s ease; }' +
          '.in-input::placeholder { color: ' + c.muted + '; opacity: 0.8; }' +
          '.in-input:focus { border-color: ' + c.accent + '; box-shadow: 0 0 0 2px ' + c.accentBg + '; }' +
          '.auto-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 12px; border-bottom: 1px solid ' + c.border + '; font-size: 11px; color: ' + c.muted + '; }' +
          '.auto-group { display: inline-flex; align-items: center; gap: 12px; }' +
          '.auto-toggle { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }' +
          '.auto-toggle input { position: absolute; opacity: 0; width: 0; height: 0; }' +
          '.sw { position: relative; width: 24px; height: 14px; border-radius: 999px; background: ' + c.border + '; transition: background 0.14s ease; flex-shrink: 0; }' +
          '.sw::after { content: ""; position: absolute; top: 2px; left: 2px; width: 10px; height: 10px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,0.2); transition: transform 0.14s ease; }' +
          '.auto-toggle input:checked + .sw { background: ' + c.accent + '; }' +
          '.auto-toggle input:checked + .sw::after { transform: translateX(10px); }' +
          '.pos-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 12px; border-bottom: 1px solid ' + c.border + '; font-size: 11px; color: ' + c.muted + '; }' +
          '.pos-btns { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: 6px; background: ' + c.cardBg + '; border: 1px solid ' + c.border + '; }' +
          '.pos-btn { height: 19px; padding: 0 7px; border-radius: 4px; border: none; background: transparent; color: ' + c.muted + '; font-family: inherit; font-size: 10.5px; cursor: pointer; transition: background 0.12s ease, color 0.12s ease; }' +
          '.pos-btn.active { color: ' + c.fg + '; background: ' + c.bg + '; font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,0.08); }' +
          '.pos-btn:hover { color: ' + c.fg + '; }' +
          '.banner { margin: 8px 10px 0; padding: 6px 9px; border-radius: 7px; font-size: 11.5px; display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; word-break: break-word; }' +
          '.banner[hidden] { display: none; }' +
          '.banner.info { background: ' + c.accentBg + '; color: ' + c.accent + '; }' +
          '.banner.success { background: ' + c.okBg + '; color: ' + c.ok + '; }' +
          '.banner.warning { background: ' + c.warnBg + '; color: ' + c.warn + '; }' +
          '.banner.error { background: ' + c.dangerBg + '; color: ' + c.danger + '; }' +
          '.banner-close { border: none; background: transparent; color: inherit; cursor: pointer; font-size: 13px; line-height: 1; padding: 0 2px; opacity: 0.75; }' +
          '.banner-close:hover { opacity: 1; }' +
          '.pop-body { overflow-y: auto; padding: 8px 10px 10px; display: flex; flex-direction: column; gap: 6px; scrollbar-width: thin; }' +
          '.pop-body::-webkit-scrollbar { width: 6px; }' +
          '.pop-body::-webkit-scrollbar-thumb { background: ' + c.border + '; border-radius: 999px; }' +
          '.pop-body::-webkit-scrollbar-track { background: transparent; }' +
          '.row { padding: 9px 10px; border-radius: 9px; background: ' + c.cardBg + '; border: 1px solid ' + c.border + '; display: flex; flex-direction: column; gap: 5px; transition: border-color 0.12s ease; }' +
          '.row:hover { border-color: ' + c.muted + '; }' +
          '.row.has-update { border-color: ' + c.accent + '; }' +
          '.row-main { display: flex; align-items: center; gap: 6px; min-width: 0; }' +
          '.row-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }' +
          '.row-name { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; letter-spacing: -0.01em; }' +
          '.tag { font-size: 10px; padding: 1.5px 6px; border-radius: 999px; color: ' + c.muted + '; background: ' + c.bg + '; border: 1px solid ' + c.border + '; flex-shrink: 0; font-weight: 500; }' +
          '.tag.update { color: ' + c.accent + '; border-color: ' + c.accent + '; background: ' + c.accentBg + '; font-weight: 600; }' +
          '.tag.warn { color: ' + c.warn + '; border-color: ' + c.warn + '; background: ' + c.warnBg + '; font-weight: 600; }' +
          '.row-meta { display: flex; align-items: center; gap: 6px; font-size: 11px; color: ' + c.muted + '; min-width: 0; font-variant-numeric: tabular-nums; }' +
          '.meta-chip { padding: 0 5px; border-radius: 4px; background: ' + c.bg + '; border: 1px solid ' + c.border + '; font-size: 10px; flex-shrink: 0; }' +
          '.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; flex-shrink: 0; }' +
          '.row-link { color: ' + c.muted + '; text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; transition: color 0.12s ease; }' +
          '.row-link:hover { color: ' + c.accent + '; text-decoration: underline; }' +
          '.row-dir { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }' +
          '.row-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 2px; }' +
          '.act { height: 22px; padding: 0 8px; border-radius: 5px; border: 1px solid ' + c.border + '; background: ' + c.bg + '; color: ' + c.fg + '; font-family: inherit; font-size: 11px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: border-color 0.12s ease, background 0.12s ease, opacity 0.12s ease; }' +
          '.act:hover:not(:disabled) { border-color: ' + c.accent + '; }' +
          '.act:active:not(:disabled) { transform: scale(0.97); }' +
          '.act:disabled { opacity: 0.45; cursor: not-allowed; }' +
          '.act.primary { background: ' + c.accent + '; color: #fff; border-color: transparent; }' +
          '.act.primary:hover:not(:disabled) { opacity: 0.92; }' +
          '.act.danger { color: ' + c.danger + '; }' +
          '.act.danger:hover:not(:disabled) { border-color: ' + c.danger + '; background: ' + c.dangerBg + '; }' +
          '.act.danger-solid { background: ' + c.danger + '; color: #fff; border-color: transparent; }' +
          '.inline-panel { margin-top: 4px; padding: 8px; border-radius: 8px; border: 1px solid ' + c.border + '; background: ' + c.bg + '; display: flex; flex-direction: column; gap: 6px; }' +
          '.danger-box { border-color: ' + c.danger + '; }' +
          '.in-row { display: flex; align-items: center; gap: 6px; }' +
          '.in-row.end { justify-content: flex-end; }' +
          '.in-hint { font-size: 10.5px; color: ' + c.muted + '; }' +
          '.in-check { display: flex; align-items: center; gap: 5px; font-size: 11px; color: ' + c.danger + '; cursor: pointer; }' +
          '.empty { padding: 24px 12px; text-align: center; font-size: 12px; color: ' + c.muted + '; }' +
          '@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }' +
          '.spinning svg { animation: spin 0.9s linear infinite; }' +
        '</style>' +
        '<div class="wrap">' +
          '<button class="pill" type="button" title="点击展开 AgyPull · 拖动调整位置"></button>' +
          '<div class="popover" hidden>' +
            '<div class="pop-head">' +
              '<div class="pop-head-left">' +
                '<span class="pop-title">AgyPull</span>' +
                '<span class="pop-sub"></span>' +
              '</div>' +
              '<div class="pop-head-right">' +
                '<button id="pop-check-all" class="icon-btn" type="button" title="刷新并检查全部更新">' +
                  '<svg viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/></svg>' +
                '</button>' +
                '<button id="pop-close" class="icon-btn" type="button" title="收起">' +
                  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>' +
                '</button>' +
              '</div>' +
            '</div>' +
            '<form id="pop-install-form" class="install-bar" autocomplete="off">' +
              '<input id="pop-repo-input" class="in-input" type="text" placeholder="owner/repo 或 GitHub URL" spellcheck="false" />' +
              '<button id="pop-install-btn" class="act primary" type="submit" style="height:29px;padding:0 12px;font-size:12px;">安装</button>' +
            '</form>' +
            '<div class="auto-bar">' +
              '<div class="auto-group">' +
                '<label class="auto-toggle"><input id="pop-auto-check" type="checkbox" /><span class="sw" aria-hidden="true"></span><span>自动检测</span></label>' +
                '<label class="auto-toggle"><input id="pop-auto-update" type="checkbox" /><span class="sw" aria-hidden="true"></span><span>自动更新</span></label>' +
              '</div>' +
            '</div>' +
            '<div class="pos-bar">' +
              '<span>顶栏位置（可拖拽）</span>' +
              '<div class="pos-btns">' +
                '<button class="pos-btn" type="button" data-pos="auto-left">靠左</button>' +
                '<button class="pos-btn" type="button" data-pos="auto-right">靠右</button>' +
                '<button class="pos-btn" type="button" data-pos="reset">复位</button>' +
              '</div>' +
            '</div>' +
            '<div id="pop-banner" class="banner" hidden></div>' +
            '<div class="pop-body"></div>' +
          '</div>' +
        '</div>';

      const pillEl = root.querySelector('.pill');
      let dragState = null;
      let suppressClick = false;
      pillEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        dragState = {
          startX: e.clientX,
          startLeft: host.getBoundingClientRect().left,
          moved: false,
        };
        pillEl.setPointerCapture?.(e.pointerId);
      });
      pillEl.addEventListener('pointermove', (e) => {
        if (!dragState) return;
        const dx = e.clientX - dragState.startX;
        if (!dragState.moved && Math.abs(dx) > 4) {
          dragState.moved = true;
          pillEl.classList.add('dragging');
        }
        if (dragState.moved) {
          const pillWidth = pillEl.getBoundingClientRect().width || 84;
          const liveAnchor = getLiveLeftOfBarAnchor();
          const newLeft = Math.max(120, Math.min(liveAnchor - pillWidth, dragState.startLeft + dx));
          st.topbarMode = 'custom';
          st.topbarOffsetX = Math.max(0, Math.round(liveAnchor - pillWidth - newLeft));
          positionPill();
        }
      });
      const endDrag = () => {
        if (!dragState) return;
        const wasMoved = dragState.moved;
        dragState = null;
        pillEl.classList.remove('dragging');
        if (wasMoved) {
          suppressClick = true;
          void api('/api/topbar-position', 'POST', {
            topbarMode: 'custom',
            topbarOffsetX: st.topbarOffsetX,
          }).catch(() => {});
          setTimeout(() => { suppressClick = false; }, 120);
        }
      };
      pillEl.addEventListener('pointerup', endDrag);
      pillEl.addEventListener('pointercancel', endDrag);

      pillEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (suppressClick) return;
        st.open = !st.open;
        renderPill();
        renderPopover();
        if (st.open) void refreshState().catch(() => {});
      });

      root.querySelector('.pos-btns')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-pos]');
        if (!btn) return;
        const mode = btn.dataset.pos === 'reset' ? 'auto-left' : btn.dataset.pos;
        st.topbarMode = mode;
        st.topbarOffsetX = 0;
        positionPill();
        renderPopover();
        void api('/api/topbar-position', 'POST', { topbarMode: mode, topbarOffsetX: 0 }).catch(() => {});
      });

      root.querySelector('#pop-close').addEventListener('click', () => {
        st.open = false;
        renderPill();
        renderPopover();
      });

      root.querySelector('#pop-check-all').addEventListener('click', () => {
        void runAction(async () => {
          const res = await api('/api/check-all-updates', 'POST');
          await refreshState();
          const errs = (res.results || []).filter((r) => !r.ok);
          if (errs.length) {
            setBanner('检查完成：' + res.updatesCount + ' 个可更新，' + errs.length + ' 个失败（' + errs[0].error + '）', 'warning');
          } else if (res.updatesCount > 0) {
            setBanner('发现 ' + res.updatesCount + ' 个插件有新版本。', 'info');
          } else {
            setBanner('已检查 ' + res.checkedCount + ' 个仓库，全部为最新。', 'success');
          }
        }, '正在检查更新...');
      });

      root.querySelector('#pop-install-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const input = root.querySelector('#pop-repo-input');
        const repoUrl = input ? input.value.trim() : '';
        if (!repoUrl) {
          input?.focus();
          return;
        }
        void runAction(async () => {
          const res = await api('/api/install', 'POST', { repoUrl, scope: 'global', autoInstallDeps: false });
          if (input) input.value = '';
          await refreshState();
          setBanner('已安装 ' + res.name + (res.shortSha ? ' (' + res.shortSha + ')' : '') + (res.depsWarning ? '，' + res.depsWarning : ''), res.depsWarning ? 'warning' : 'success');
        }, '正在拉取并校验 ' + repoUrl + '...');
      });

      root.querySelector('#pop-auto-check')?.addEventListener('change', (e) => {
        const autoCheckUpdates = Boolean(e.target.checked);
        void api('/api/auto-update-settings', 'POST', { autoCheckUpdates })
          .then((res) => {
            st.autoCheckUpdates = Boolean(res.autoCheckUpdates);
            st.autoUpdate = Boolean(res.autoUpdate);
            setBanner(st.autoCheckUpdates ? '已开启自动检测更新。' : '已关闭自动检测更新。', 'success');
          })
          .catch((err) => setBanner(err.message, 'error'));
      });

      root.querySelector('#pop-auto-update')?.addEventListener('change', (e) => {
        const autoUpdate = Boolean(e.target.checked);
        void api('/api/auto-update-settings', 'POST', { autoUpdate })
          .then((res) => {
            st.autoCheckUpdates = Boolean(res.autoCheckUpdates);
            st.autoUpdate = Boolean(res.autoUpdate);
            renderPopover();
            setBanner(st.autoUpdate ? '已开启自动更新（同时开启自动检测）。' : '已关闭自动更新。', 'success');
          })
          .catch((err) => setBanner(err.message, 'error'));
      });

      root.querySelector('.pop-body').addEventListener('change', (e) => {
        if (e.target?.dataset?.role === 'confirm-unmanaged') {
          st.unmanagedConfirmed = Boolean(e.target.checked);
          const btn = root.querySelector('[data-act="do-uninstall"]');
          if (btn) btn.disabled = !st.unmanagedConfirmed;
        }
      });

      root.querySelector('.pop-body').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const act = btn.dataset.act;
        const id = btn.dataset.id;

        if (act === 'cancel-inline') {
          st.convertId = null;
          st.uninstallId = null;
          st.unmanagedConfirmed = false;
          renderPopover();
          return;
        }
        if (act === 'toggle-convert') {
          st.uninstallId = null;
          st.convertId = st.convertId === id ? null : id;
          renderPopover();
          root.querySelector('[data-role="convert-repo"]')?.focus();
          return;
        }
        if (act === 'toggle-uninstall') {
          st.convertId = null;
          st.unmanagedConfirmed = false;
          st.uninstallId = st.uninstallId === id ? null : id;
          renderPopover();
          return;
        }
        if (act === 'open-dir') {
          void api('/api/open-dir', 'POST', { pluginId: id }).catch((err) => setBanner(err.message, 'error'));
          return;
        }
        if (act === 'check') {
          void runAction(async () => {
            const res = await api('/api/check-update', 'POST', { pluginId: id });
            await refreshState();
            setBanner(res.message, res.updateAvailable ? 'info' : 'success');
          }, '正在检查更新...');
          return;
        }
        if (act === 'update') {
          void runAction(async () => {
            const res = await api('/api/update', 'POST', { pluginId: id, autoInstallDeps: true });
            await refreshState();
            setBanner(res.message, res.pendingRestart ? 'warning' : 'success');
          }, '正在更新...');
          return;
        }
        if (act === 'do-convert') {
          const repoInput = root.querySelector('[data-role="convert-repo"]');
          const refInput = root.querySelector('[data-role="convert-ref"]');
          const repoUrl = repoInput ? repoInput.value.trim() : '';
          if (!repoUrl) {
            repoInput?.focus();
            return;
          }
          const ref = refInput ? refInput.value.trim() : '';
          st.convertId = null;
          void runAction(async () => {
            const res = await api('/api/convert', 'POST', { pluginId: id, repoUrl, ref, autoInstallDeps: false });
            await refreshState();
            setBanner(res.message + (res.depsWarning ? '，' + res.depsWarning : ''), res.pendingRestart || res.depsWarning ? 'warning' : 'success');
          }, '正在转为 GitHub 仓库版...');
          return;
        }
        if (act === 'do-uninstall') {
          const plugin = st.plugins.find((p) => p.id === id);
          const isUnmanaged = plugin?.sourceType === 'unmanaged';
          if (isUnmanaged && !st.unmanagedConfirmed) return;
          st.uninstallId = null;
          st.unmanagedConfirmed = false;
          void runAction(async () => {
            const res = await api('/api/uninstall', 'POST', { pluginId: id, confirmUnmanaged: isUnmanaged });
            await refreshState();
            setBanner(res.message, 'success');
          }, '正在卸载...');
        }
      });
    };

    if (isNew || !root.querySelector('.popover') || !root.querySelector('#pop-install-form')) {
      mountShell();
    }

    renderPill();
    // Never blow away focused inputs while popover is open; only re-render body when closed or idle.
    if (!st.open) {
      renderPopover();
    } else if (!root.activeElement) {
      renderPopover();
    }

    if (isNew) {
      document.addEventListener('click', (e) => {
        const h = document.getElementById(ID);
        if (!h || !h.__state?.open) return;
        const path = e.composedPath ? e.composedPath() : [];
        if (path.includes(h)) return;
        h.__state.open = false;
        h.shadowRoot?.querySelector('.pill')?.classList.remove('active');
        const p = h.shadowRoot?.querySelector('.popover');
        if (p) p.hidden = true;
      });
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const h = document.getElementById(ID);
        if (!h || !h.__state?.open) return;
        h.__state.open = false;
        h.shadowRoot?.querySelector('.pill')?.classList.remove('active');
        const p = h.shadowRoot?.querySelector('.popover');
        if (p) p.hidden = true;
      });
    }

    window.__agypullPositionPill = positionPill;
    if (!window.__agypullTopbarResizeBound) {
      window.__agypullTopbarResizeBound = true;
      let rafId = 0;
      const syncNow = () => {
        if (!document.getElementById(ID)) {
          window.__agypullTopbarResizeBound = false;
          return;
        }
        window.__agypullPositionPill?.();
      };
      const schedulePosition = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          syncNow();
        });
      };

      const bindUmObserver = () => {
        const um = document.getElementById(UM_ID);
        if (!um) return;
        if (window.__agypullRO && !um.__agypullObserved) {
          um.__agypullObserved = true;
          window.__agypullRO.observe(um);
        }
        if (typeof MutationObserver === 'function' && !um.__agypullAttrObserved) {
          um.__agypullAttrObserved = true;
          const attrMo = new MutationObserver(syncNow);
          attrMo.observe(um, { attributes: true, attributeFilter: ['style', 'class'] });
        }
      };

      window.addEventListener('resize', syncNow);
      window.addEventListener('pointermove', (e) => {
        if (e.buttons === 1) syncNow();
      }, { passive: true });
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(syncNow);
        ro.observe(document.documentElement);
        window.__agypullRO = ro;
      }
      if (typeof MutationObserver === 'function') {
        const mo = new MutationObserver(() => {
          bindUmObserver();
          schedulePosition();
        });
        mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
        window.__agypullMO = mo;
      }
      bindUmObserver();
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

export async function syncTopbarNow({ enabled, summary, dispatchFn } = {}) {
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

  let expr;
  if (enabled) {
    const bridge = await ensureBridgeServer(dispatchFn);
    expr = buildMountExpression(cachedSummary, bridge);
  } else {
    expr = buildUnmountExpression();
  }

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
  syncTimer = setInterval(run, 8000);
  syncTimer.unref?.();
}

export function stopTopbarLoop() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}
