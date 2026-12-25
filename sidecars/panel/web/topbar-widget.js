// Injected into the Antigravity renderer window via CDP.
// Wrapped in a single function so it can be syntax-checked with `node --check`
// and invoked cleanly by `sidecars/panel/lib/topbar.mjs`.
function mountAgyPullTopbar(config) {
  const ID = config.hostId;
  const UM_ID = config.usageMonitorId;
  const CSS_TEXT = config.cssText;
  const initialPayload = config.payload;

  // Keep bridge credentials in module-local closure (never exposed on `window`)
  let bridge = {
    port: Number(initialPayload.bridgePort || 0),
    token: String(initialPayload.bridgeToken || ''),
  };

  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const detectDark = () => {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) return 0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3] < 140;
    } catch {
      // ignore
    }
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  };

  const api = async (path, method = 'GET', body) => {
    if (!bridge.port || !bridge.token) {
      throw new Error('桥接未就绪，请稍候。');
    }
    const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
      method,
      headers: {
        'X-AgyPull-Token': bridge.token,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  };

  // Tear down any previous instance cleanly before mounting fresh
  const existing = document.getElementById(ID);
  if (existing) {
    try {
      existing.__agypullCleanup?.();
    } catch {
      // ignore
    }
    existing.remove();
  }

  const host = document.createElement('div');
  host.id = ID;
  host.setAttribute('aria-label', 'AgyPull');
  const root = host.attachShadow({ mode: 'open' });

  const st = {
    open: false,
    busy: false,
    banner: null,
    convertId: null,
    uninstallId: null,
    unmanagedConfirmed: false,
    plugins: initialPayload.plugins || [],
    total: Number(initialPayload.total || 0),
    updates: Number(initialPayload.updates || 0),
    pendingRestart: Number(initialPayload.pendingRestart || 0),
    topbarMode: String(initialPayload.topbarMode || 'auto-left'),
    topbarOffsetX: Number(initialPayload.topbarOffsetX || 0),
    autoCheckUpdates: Boolean(initialPayload.autoCheckUpdates),
    autoUpdate: Boolean(initialPayload.autoUpdate),
  };

  const syncTheme = () => {
    host.dataset.theme = detectDark() ? 'dark' : 'light';
  };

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

  const getLiveLeftOfBarAnchor = () => {
    const umRect = getUsageMonitorRect();
    if (umRect) return Math.min(getPaneRightEdge(), umRect.left - 6);
    return getPaneRightEdge();
  };

  const positionPopoverWithinViewport = () => {
    const pop = root.querySelector('.popover');
    if (!pop || pop.hidden) return;
    const pillRect = host.getBoundingClientRect();
    const popWidth = Math.min(364, window.innerWidth - 16);
    const margin = 8;

    // Default right-aligned to pill right edge
    const defaultLeft = pillRect.right - popWidth;
    if (defaultLeft < margin) {
      // Shift right so popover never clips past left viewport edge
      const shift = Math.min(window.innerWidth - margin - popWidth, margin) - pillRect.left;
      pop.style.left = `${Math.round(shift)}px`;
      pop.style.right = 'auto';
      pop.style.transformOrigin = 'top left';
    } else if (pillRect.right > window.innerWidth - margin) {
      pop.style.right = `${Math.round(pillRect.right - (window.innerWidth - margin))}px`;
      pop.style.left = 'auto';
      pop.style.transformOrigin = 'top right';
    } else {
      pop.style.left = 'auto';
      pop.style.right = '0';
      pop.style.transformOrigin = 'top right';
    }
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
      host.style.left = `${left}px`;
      host.style.right = 'auto';

      const refRect =
        umRect ||
        (() => {
          const tb = document.querySelector('[data-testid="toggle-aux-sidebar"]');
          if (!tb) return null;
          const r = tb.getBoundingClientRect();
          return r.height > 0 && r.top < 80 ? r : null;
        })();
      if (refRect) {
        host.style.top = `${Math.max(1, Math.round(refRect.top + (refRect.height - 26) / 2))}px`;
      }
      positionPopoverWithinViewport();
    } catch {
      // ignore transient layout errors
    }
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
    syncTheme();
    const dotCls = st.updates > 0 ? 'dot update' : 'dot';
    const updateText =
      st.updates > 0 ? `<span class="sep">|</span><span class="badge update">${st.updates} 更新</span>` : '';
    const restartText =
      st.pendingRestart > 0
        ? `<span class="sep">|</span><span class="badge warn">${st.pendingRestart} 待重启</span>`
        : '';
    pill.classList.toggle('active', st.open);
    pill.innerHTML =
      `<span class="${dotCls}"></span>` +
      '<span class="name">AgyPull</span>' +
      `<span class="count">${st.total}</span>` +
      updateText +
      restartText;
    positionPill();
  };

  const renderPopover = () => {
    const pop = root.querySelector('.popover');
    if (!pop) return;
    pop.hidden = !st.open;
    if (!st.open) return;

    syncTheme();
    positionPopoverWithinViewport();

    const sub = root.querySelector('.pop-sub');
    if (sub) {
      sub.textContent = `${st.total} 个已安装${st.updates > 0 ? ` · ${st.updates} 个可更新` : ''}`;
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
        bannerEl.className = `banner ${st.banner.type}`;
        bannerEl.innerHTML = `<span>${esc(st.banner.text)}</span><button class="banner-close" type="button" aria-label="关闭">×</button>`;
        bannerEl.querySelector('.banner-close').onclick = () => setBanner(null);
      } else {
        bannerEl.hidden = true;
      }
    }

    const body = root.querySelector('.pop-body');
    if (!body) return;

    if (!st.plugins.length) {
      body.innerHTML = '<div class="empty">暂无已安装插件，可在上方输入 GitHub 仓库地址安装。</div>';
      return;
    }

    const rowsHtml = st.plugins
      .map((p) => {
        const dotCls = !p.valid
          ? 'row-dot danger'
          : p.updateAvailable
            ? 'row-dot update'
            : p.sourceType === 'unmanaged'
              ? 'row-dot warn'
              : 'row-dot';
        const srcLabel =
          p.sourceType === 'managed' ? 'AgyPull' : p.sourceType === 'git-manual' ? 'Git' : '未托管';
        const scopeLabel = p.scope === 'project' ? '项目' : '全局';
        const ver = [p.version ? `v${p.version}` : '', p.shortSha].filter(Boolean).join(' · ');
        const tagHtml = !p.valid
          ? `<span class="tag danger" title="${esc(p.invalidReason || '清单异常')}">清单异常</span>`
          : p.updateAvailable
            ? '<span class="tag update">可更新</span>'
            : p.pendingRestart
              ? '<span class="tag warn">待重启</span>'
              : `<span class="tag">${esc(srcLabel)}</span>`;
        const validGhLink = p.repoWebUrl && /^https:\/\/github\.com\//.test(p.repoWebUrl);
        const repoHtml = validGhLink
          ? `<a class="row-link" href="${esc(p.repoWebUrl)}" target="_blank" rel="noopener noreferrer" title="${esc(p.repoSlug)}">${esc(p.repoSlug || 'GitHub')}</a>`
          : `<span class="row-dir">${esc(p.dirName)}</span>`;

        const hasRepo = Boolean(p.repoUrl);
        const convertOpen = st.convertId === p.id;
        const uninstallOpen = st.uninstallId === p.id;
        const dis = st.busy ? ' disabled' : '';

        const actionsHtml =
          '<div class="row-actions">' +
          (p.updateAvailable && hasRepo
            ? `<button class="act primary" type="button" data-act="update" data-id="${esc(p.id)}"${dis}>更新</button>`
            : '') +
          (hasRepo
            ? `<button class="act" type="button" data-act="check" data-id="${esc(p.id)}"${dis}>检查</button>`
            : '') +
          (!hasRepo && !p.isSelf
            ? `<button class="act" type="button" data-act="toggle-convert" data-id="${esc(p.id)}"${dis}>转为 GitHub</button>`
            : '') +
          `<button class="act" type="button" data-act="open-dir" data-id="${esc(p.id)}">目录</button>` +
          (validGhLink
            ? `<button class="act" type="button" data-act="copy-url" data-url="${esc(p.repoWebUrl)}">复制链接</button>`
            : '') +
          (!p.isSelf
            ? `<button class="act danger" type="button" data-act="toggle-uninstall" data-id="${esc(p.id)}"${dis}>卸载</button>`
            : '') +
          '</div>';

        const convertHtml = convertOpen
          ? '<div class="inline-panel">' +
            '<input class="in-input" type="text" data-role="convert-repo" placeholder="owner/repo 或 GitHub URL" spellcheck="false" />' +
            '<div class="in-row">' +
            '<input class="in-input" type="text" data-role="convert-ref" placeholder="分支/Tag（可选）" spellcheck="false" />' +
            `<button class="act primary" type="button" data-act="do-convert" data-id="${esc(p.id)}">转换</button>` +
            '<button class="act" type="button" data-act="cancel-inline">取消</button>' +
            '</div>' +
            '<div class="in-hint">自动备份原目录并保留 .env / *.local.* 配置</div>' +
            '</div>'
          : '';

        const uninstallHtml = uninstallOpen
          ? '<div class="inline-panel danger-box">' +
            (p.sourceType === 'unmanaged'
              ? `<label class="in-check"><input type="checkbox" data-role="confirm-unmanaged"${st.unmanagedConfirmed ? ' checked' : ''} /><span>确认删除此本地/未托管目录</span></label>`
              : `<div class="in-hint">确定卸载「${esc(p.name)}」？</div>`) +
            '<div class="in-row end">' +
            '<button class="act" type="button" data-act="cancel-inline">取消</button>' +
            `<button class="act danger-solid" type="button" data-act="do-uninstall" data-id="${esc(p.id)}"${p.sourceType === 'unmanaged' && !st.unmanagedConfirmed ? ' disabled' : ''}>确认卸载</button>` +
            '</div>' +
            '</div>'
          : '';

        return (
          `<div class="row${p.updateAvailable ? ' has-update' : ''}">` +
          '<div class="row-main">' +
          `<span class="${dotCls}"></span>` +
          `<span class="row-name" title="${esc(p.name)}">${esc(p.name)}</span>` +
          tagHtml +
          '</div>' +
          '<div class="row-meta">' +
          `<span class="meta-chip">${esc(scopeLabel)}</span>` +
          (ver ? `<span class="mono">${esc(ver)}</span>` : '') +
          repoHtml +
          '</div>' +
          actionsHtml +
          convertHtml +
          uninstallHtml +
          '</div>'
        );
      })
      .join('');

    const truncHtml =
      st.total > st.plugins.length
        ? `<div class="trunc-note">仅显示前 ${st.plugins.length} / ${st.total} 个插件，完整列表请打开侧边栏。</div>`
        : '';

    body.innerHTML = rowsHtml + truncHtml;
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

  root.innerHTML =
    `<style>${CSS_TEXT}</style>` +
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
    '<button id="pop-install-btn" class="act primary install-submit" type="submit">安装</button>' +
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
      setTimeout(() => {
        suppressClick = false;
      }, 120);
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
        setBanner(
          `检查完成：${res.updatesCount} 个可更新，${errs.length} 个失败（${errs[0].error}）`,
          'warning'
        );
      } else if (res.updatesCount > 0) {
        setBanner(`发现 ${res.updatesCount} 个插件有新版本。`, 'info');
      } else {
        setBanner(`已检查 ${res.checkedCount} 个仓库，全部为最新。`, 'success');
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
      const res = await api('/api/install', 'POST', {
        repoUrl,
        scope: 'global',
        autoInstallDeps: false,
      });
      if (input) input.value = '';
      await refreshState();
      setBanner(
        `已安装 ${res.name}${res.shortSha ? ` (${res.shortSha})` : ''}${res.depsWarning ? `，${res.depsWarning}` : ''}`,
        res.depsWarning ? 'warning' : 'success'
      );
    }, `正在拉取并校验 ${repoUrl}...`);
  });

  root.querySelector('#pop-auto-check')?.addEventListener('change', (e) => {
    const autoCheckUpdates = Boolean(e.target.checked);
    void api('/api/auto-update-settings', 'POST', { autoCheckUpdates })
      .then((res) => {
        st.autoCheckUpdates = Boolean(res.autoCheckUpdates);
        st.autoUpdate = Boolean(res.autoUpdate);
        renderPopover();
        setBanner(
          st.autoCheckUpdates ? '已开启自动检测更新。' : '已关闭自动检测与自动更新。',
          'success'
        );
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
        setBanner(
          st.autoUpdate ? '已开启自动更新（同时开启自动检测）。' : '已关闭自动更新。',
          'success'
        );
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
      void api('/api/open-dir', 'POST', { pluginId: id }).catch((err) =>
        setBanner(err.message, 'error')
      );
      return;
    }
    if (act === 'copy-url') {
      const url = btn.dataset.url || '';
      if (url) {
        navigator.clipboard
          ?.writeText(url)
          .then(() => setBanner('已复制仓库链接。', 'success'))
          .catch(() => setBanner(`仓库链接：${url}`, 'info'));
      }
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
        const res = await api('/api/convert', 'POST', {
          pluginId: id,
          repoUrl,
          ref,
          autoInstallDeps: false,
        });
        await refreshState();
        setBanner(
          res.message + (res.depsWarning ? `，${res.depsWarning}` : ''),
          res.pendingRestart || res.depsWarning ? 'warning' : 'success'
        );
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
        const res = await api('/api/uninstall', 'POST', {
          pluginId: id,
          confirmUnmanaged: isUnmanaged,
        });
        await refreshState();
        setBanner(res.message, 'success');
      }, '正在卸载...');
    }
  });

  // Scoped observers & global listeners with deterministic cleanup
  const onDocClick = (e) => {
    if (!st.open) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (path.includes(host)) return;
    st.open = false;
    renderPill();
    renderPopover();
  };

  const onDocKeydown = (e) => {
    if (e.key !== 'Escape' || !st.open) return;
    st.open = false;
    renderPill();
    renderPopover();
  };

  let rafId = 0;
  const schedulePosition = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      positionPill();
    });
  };

  let observedUm = null;
  let observedSash = null;
  let umAttrMo = null;
  let sashAttrMo = null;

  const ro =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => positionPill())
      : null;
  ro?.observe(document.documentElement);

  const bindAnchorObservers = () => {
    const um = document.getElementById(UM_ID);
    if (um !== observedUm) {
      if (observedUm && ro) ro.unobserve(observedUm);
      umAttrMo?.disconnect();
      umAttrMo = null;
      observedUm = um;
      if (um) {
        ro?.observe(um);
        if (typeof MutationObserver === 'function') {
          umAttrMo = new MutationObserver(() => positionPill());
          umAttrMo.observe(um, { attributes: true, attributeFilter: ['style', 'class'] });
        }
      }
    }

    const sash = document.querySelector('[data-testid="aux-pane-sash"]');
    if (sash !== observedSash) {
      if (observedSash && ro) ro.unobserve(observedSash);
      sashAttrMo?.disconnect();
      sashAttrMo = null;
      observedSash = sash;
      if (sash) {
        ro?.observe(sash);
        if (typeof MutationObserver === 'function') {
          sashAttrMo = new MutationObserver(() => positionPill());
          sashAttrMo.observe(sash, { attributes: true, attributeFilter: ['style', 'class'] });
        }
      }
    }
  };

  // Low-cost childList observer only for detecting mount/unmount of anchors or body theme class changes
  const bodyMo =
    typeof MutationObserver === 'function'
      ? new MutationObserver((mutations) => {
          let themeChanged = false;
          let structureChanged = false;
          for (const m of mutations) {
            if (m.type === 'attributes') {
              themeChanged = true;
            } else if (m.type === 'childList') {
              structureChanged = true;
            }
          }
          if (themeChanged) syncTheme();
          if (structureChanged) {
            bindAnchorObservers();
            schedulePosition();
          }
        })
      : null;

  bodyMo?.observe(document.body, {
    childList: true,
    subtree: true,
  });
  // Watch root & body class/style (non-subtree) for instant theme switches
  const themeMo =
    typeof MutationObserver === 'function'
      ? new MutationObserver(() => syncTheme())
      : null;
  themeMo?.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
  themeMo?.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });

  const mediaQuery = window.matchMedia?.('(prefers-color-scheme: dark)');
  const onMediaChange = () => syncTheme();
  mediaQuery?.addEventListener?.('change', onMediaChange);

  const onResize = () => positionPill();
  const onPointerMove = (e) => {
    if (e.buttons === 1) schedulePosition();
  };

  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKeydown);
  window.addEventListener('resize', onResize);
  window.addEventListener('pointermove', onPointerMove, { passive: true });

  // Incremental sync entry point so backend polling does not re-inject the full shell
  host.__agypullSync = (nextPayload) => {
    if (nextPayload.bridgePort && nextPayload.bridgeToken) {
      bridge = {
        port: Number(nextPayload.bridgePort),
        token: String(nextPayload.bridgeToken),
      };
    }
    st.plugins = nextPayload.plugins || [];
    st.total = Number(nextPayload.total ?? st.plugins.length);
    st.updates = Number(nextPayload.updates || 0);
    st.pendingRestart = Number(nextPayload.pendingRestart || 0);
    st.topbarMode = String(nextPayload.topbarMode || 'auto-left');
    st.topbarOffsetX = Number(nextPayload.topbarOffsetX || 0);
    st.autoCheckUpdates = Boolean(nextPayload.autoCheckUpdates);
    st.autoUpdate = Boolean(nextPayload.autoUpdate);

    bindAnchorObservers();
    renderPill();
    if (!st.open || !root.activeElement) {
      renderPopover();
    }
    return { synced: true };
  };

  host.__agypullCleanup = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onDocKeydown);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('pointermove', onPointerMove);
    mediaQuery?.removeEventListener?.('change', onMediaChange);
    ro?.disconnect();
    umAttrMo?.disconnect();
    sashAttrMo?.disconnect();
    bodyMo?.disconnect();
    themeMo?.disconnect();
  };

  document.body.appendChild(host);
  bindAnchorObservers();
  renderPill();
  renderPopover();

  return { mounted: true };
}
