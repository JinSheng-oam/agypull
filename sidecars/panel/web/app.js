const INTERVAL_OPTIONS = [
  { value: 10, label: '每 10 分钟' },
  { value: 30, label: '每 30 分钟' },
  { value: 60, label: '每 1 小时' },
  { value: 360, label: '每 6 小时' },
  { value: 1440, label: '每 24 小时' },
];

const state = {
  plugins: [],
  history: [],
  globalDir: '',
  projectRoot: '',
  installScope: 'global',
  autoCheckIntervalMin: 60,
  activeTab: 'plugins', // 'plugins' | 'history'
  historyFilter: 'all', // 'all' | 'update' | 'install' | 'failed'
  historyPluginId: '',
  historyPluginName: '',
  clearHistoryArmed: false,
  clearArmTimer: null,
  git: { available: true, version: '' },
  proxy: {},
  busy: false,
  openMenuId: null,
  pendingUninstall: null,
  pendingConvert: null,
  bannerTimer: null,
};

const el = {
  form: document.getElementById('install-form'),
  repoInput: document.getElementById('repo-input'),
  installBtn: document.getElementById('install-btn'),
  optionsToggle: document.getElementById('options-toggle'),
  optionsDrawer: document.getElementById('install-options'),
  scopeSegment: document.getElementById('scope-segment'),
  refInput: document.getElementById('ref-input'),
  projectRootRow: document.getElementById('project-root-row'),
  projectRootInput: document.getElementById('project-root-input'),
  saveProjectBtn: document.getElementById('save-project-btn'),
  autoDepsCheckbox: document.getElementById('auto-deps-checkbox'),
  autoCheckCheckbox: document.getElementById('auto-check-checkbox'),
  autoUpdateCheckbox: document.getElementById('auto-update-checkbox'),
  intervalSelect: document.getElementById('interval-select'),
  intervalTrigger: document.getElementById('interval-select-trigger'),
  intervalLabel: document.getElementById('interval-select-label'),
  intervalMenu: document.getElementById('interval-select-menu'),
  checkAllBtn: document.getElementById('check-all-btn'),
  banner: document.getElementById('status-banner'),
  viewTabs: document.getElementById('view-tabs'),
  tabPluginsCount: document.getElementById('tab-plugins-count'),
  tabHistoryCount: document.getElementById('tab-history-count'),
  gitBadge: document.getElementById('git-badge'),
  topbarToggle: document.getElementById('topbar-toggle'),
  pluginsView: document.getElementById('plugins-view'),
  summaryLine: document.getElementById('summary-line'),
  pluginList: document.getElementById('plugin-list'),
  historyView: document.getElementById('history-view'),
  historyFilters: document.getElementById('history-filters'),
  historyPluginChip: document.getElementById('history-plugin-chip'),
  clearHistoryBtn: document.getElementById('clear-history-btn'),
  historyList: document.getElementById('history-list'),
  confirmModal: document.getElementById('confirm-modal'),
  confirmTitle: document.getElementById('confirm-title'),
  confirmMessage: document.getElementById('confirm-message'),
  unmanagedConfirmRow: document.getElementById('unmanaged-confirm-row'),
  unmanagedConfirmCheck: document.getElementById('unmanaged-confirm-check'),
  confirmCancelBtn: document.getElementById('confirm-cancel-btn'),
  confirmOkBtn: document.getElementById('confirm-ok-btn'),
  convertModal: document.getElementById('convert-modal'),
  convertForm: document.getElementById('convert-form'),
  convertMessage: document.getElementById('convert-message'),
  convertRepoInput: document.getElementById('convert-repo-input'),
  convertRefInput: document.getElementById('convert-ref-input'),
  convertDepsCheckbox: document.getElementById('convert-deps-checkbox'),
  convertCancelBtn: document.getElementById('convert-cancel-btn'),
  convertOkBtn: document.getElementById('convert-ok-btn'),
};

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  const diffDays = Math.floor(diffSec / 86400);
  if (diffDays === 1) return `昨天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFullTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function showBanner(message, type = 'info', autoHideMs = 0) {
  if (state.bannerTimer) {
    clearTimeout(state.bannerTimer);
    state.bannerTimer = null;
  }
  el.banner.className = `status-banner ${type}`;
  el.banner.innerHTML = `<span>${escapeHtml(message)}</span><button class="status-close" type="button" aria-label="关闭">×</button>`;
  el.banner.querySelector('.status-close').addEventListener('click', () => {
    el.banner.hidden = true;
  });
  el.banner.hidden = false;
  if (autoHideMs > 0) {
    state.bannerTimer = setTimeout(() => {
      el.banner.hidden = true;
    }, autoHideMs);
  }
}

async function sidecarFetch(path, init) {
  if (typeof window !== 'undefined' && typeof window.sidecar?.fetch === 'function') {
    return window.sidecar.fetch(path, init);
  }
  return window.fetch(path, init);
}

async function api(path, method = 'GET', body) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 65_000) : null;
  try {
    const res = await sidecarFetch(path, {
      method,
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = typeof res.text === 'function' ? await res.text() : '';
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: `HTTP ${res.status}` };
    }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.code = data.code;
      throw err;
    }
    return data;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('请求超时，请稍后重试。');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function setBusy(busy) {
  state.busy = busy;
  el.installBtn.disabled = busy;
  el.checkAllBtn.disabled = busy;
  const svg = el.checkAllBtn.querySelector('svg');
  if (svg) svg.classList.toggle('spin', busy);
  renderPlugins();
}

function setInstallScope(scope) {
  state.installScope = scope === 'project' ? 'project' : 'global';
  el.scopeSegment.querySelectorAll('[data-scope]').forEach((btn) => {
    const active = btn.dataset.scope === state.installScope;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
  });
  el.projectRootRow.hidden = state.installScope !== 'project';
}

function formatIntervalLabel(mins) {
  const preset = INTERVAL_OPTIONS.find((o) => o.value === mins);
  if (preset) return preset.label;
  return `每 ${mins} 分钟`;
}

function setIntervalSelectValue(mins) {
  const val = Number(mins) || 60;
  state.autoCheckIntervalMin = val;
  el.intervalSelect.dataset.value = String(val);
  el.intervalLabel.textContent = formatIntervalLabel(val);
  el.intervalMenu.querySelectorAll('.custom-select-option').forEach((opt) => {
    const active = Number(opt.dataset.value) === val;
    opt.classList.toggle('active', active);
    opt.setAttribute('aria-selected', String(active));
  });
}

function setIntervalMenuOpen(open) {
  el.intervalSelect.classList.toggle('open', open);
  el.intervalMenu.hidden = !open;
  el.intervalTrigger.setAttribute('aria-expanded', String(open));
}

function setActiveTab(tab) {
  state.activeTab = tab === 'history' ? 'history' : 'plugins';
  el.viewTabs.querySelectorAll('[data-tab]').forEach((btn) => {
    const active = btn.dataset.tab === state.activeTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  el.pluginsView.hidden = state.activeTab !== 'plugins';
  el.historyView.hidden = state.activeTab !== 'history';
  if (state.activeTab === 'history') {
    renderHistory();
  }
}

function sourceLabel(sourceType) {
  if (sourceType === 'managed') return { text: 'AgyPull', cls: 'success' };
  if (sourceType === 'git-manual') return { text: 'Git 手动', cls: '' };
  return { text: '本地/未托管', cls: 'warn' };
}

function historyActionBadge(item) {
  if (item.action === 'update') {
    return item.trigger === 'auto'
      ? { text: '自动更新', cls: 'update' }
      : { text: '更新', cls: 'update' };
  }
  if (item.action === 'install') return { text: '安装', cls: 'success' };
  if (item.action === 'convert') return { text: '转为 GitHub', cls: 'update' };
  if (item.action === 'apply-pending') return { text: '重启生效', cls: 'success' };
  if (item.action === 'uninstall') return { text: '卸载', cls: '' };
  return { text: item.action || '变更', cls: '' };
}

function formatRevTransition(item) {
  if (item.fromSha && item.toSha && item.fromSha !== item.toSha) {
    return `${item.fromSha} → ${item.toSha}`;
  }
  if (item.toSha) return item.toSha;
  if (item.fromVersion && item.toVersion && item.fromVersion !== item.toVersion) {
    return `v${item.fromVersion} → v${item.toVersion}`;
  }
  if (item.toVersion) return `v${item.toVersion}`;
  if (item.fromSha) return item.fromSha;
  if (item.fromVersion) return `v${item.fromVersion}`;
  return '';
}

function renderPlugins() {
  const plugins = state.plugins;
  const updateCount = plugins.filter((p) => p.updateAvailable).length;
  el.tabPluginsCount.textContent = String(plugins.length);

  if (updateCount > 0) {
    el.summaryLine.textContent = `${updateCount} 个插件有可用更新`;
    el.summaryLine.hidden = false;
  } else {
    el.summaryLine.hidden = true;
  }

  if (!state.git.available) {
    el.gitBadge.textContent = '未检测到 Git';
    el.gitBadge.className = 'meta-pill danger';
    el.gitBadge.hidden = false;
  } else {
    el.gitBadge.hidden = true;
  }

  if (!plugins.length) {
    el.pluginList.innerHTML = '<div class="empty-state">未发现已安装插件，可在上方输入 GitHub 仓库地址安装。</div>';
    return;
  }

  el.pluginList.innerHTML = plugins
    .map((p, idx) => {
      const src = sourceLabel(p.sourceType);
      const scopeText = p.scope === 'global' ? '全局' : '项目';
      const versionPart = p.shortSha
        ? `${p.version ? `v${p.version} · ` : ''}${p.shortSha}`
        : p.version
          ? `v${p.version}`
          : '';
      const dotCls = !p.valid
        ? 'status-dot danger'
        : p.updateAvailable
          ? 'status-dot update'
          : p.pendingRestart || p.sourceType === 'unmanaged'
            ? 'status-dot warn'
            : 'status-dot';
      const menuOpen = state.openMenuId === p.id;
      const openUp = plugins.length >= 2 && idx >= plugins.length - 1;
      const canCheck = Boolean(p.repoUrl);
      const canUninstall = !p.isSelf;
      const busyDis = state.busy ? 'disabled' : '';

      return `
        <article class="plugin-card ${p.updateAvailable ? 'has-update' : ''}" data-id="${escapeHtml(p.id)}">
          <div class="card-top">
            <div class="card-title-group">
              <span class="${dotCls}" aria-hidden="true"></span>
              <span class="plugin-name" title="${escapeHtml(p.displayName)}">${escapeHtml(p.displayName)}</span>
              ${p.updateAvailable ? '<span class="meta-pill update">可更新</span>' : ''}
              ${p.pendingRestart ? '<span class="meta-pill warn">待重启</span>' : ''}
              ${!p.valid ? `<span class="meta-pill danger" title="${escapeHtml(p.invalidReason)}">清单异常</span>` : ''}
            </div>
            <div class="card-actions">
              ${
                p.updateAvailable && canCheck
                  ? `<button class="btn btn-primary btn-xs" type="button" data-action="update" data-id="${escapeHtml(p.id)}" ${busyDis}>更新</button>`
                  : ''
              }
              <div class="menu-wrap">
                <button
                  class="btn btn-icon-xs"
                  type="button"
                  data-action="menu"
                  data-id="${escapeHtml(p.id)}"
                  title="更多操作"
                  aria-label="更多操作"
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
                    <circle cx="3.2" cy="8" r="1.25"/>
                    <circle cx="8" cy="8" r="1.25"/>
                    <circle cx="12.8" cy="8" r="1.25"/>
                  </svg>
                </button>
                ${
                  menuOpen
                    ? `
                    <div class="dropdown-menu${openUp ? ' open-up' : ''}">
                      ${
                        canCheck
                          ? `<button class="dropdown-item" type="button" data-action="check" data-id="${escapeHtml(p.id)}" ${busyDis}>
                              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/></svg>
                              <span>检查更新</span>
                            </button>`
                          : `<button class="dropdown-item" type="button" data-action="convert" data-id="${escapeHtml(p.id)}" ${canUninstall && !state.busy ? '' : 'disabled'}>
                              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h9l-2.5-2.5"/><path d="M13 10H4l2.5 2.5"/></svg>
                              <span>转为 GitHub 版</span>
                            </button>`
                      }
                      <button class="dropdown-item" type="button" data-action="history" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.displayName)}">
                        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.3"/></svg>
                        <span>更新记录</span>
                      </button>
                      <button class="dropdown-item" type="button" data-action="open-dir" data-id="${escapeHtml(p.id)}">
                        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5h4l1.5 1.5h5.5v6.5h-11z"/></svg>
                        <span>打开目录</span>
                      </button>
                      ${
                        p.repoWebUrl
                          ? `<button class="dropdown-item" type="button" data-action="copy-url" data-url="${escapeHtml(p.repoWebUrl)}">
                              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>
                              <span>复制仓库链接</span>
                            </button>`
                          : ''
                      }
                      <div class="dropdown-sep"></div>
                      <button
                        class="dropdown-item danger"
                        type="button"
                        data-action="uninstall"
                        data-id="${escapeHtml(p.id)}"
                        ${canUninstall && !state.busy ? '' : 'disabled'}
                      >
                        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10"/><path d="M6 4.5V3h4v1.5"/><path d="M4.5 4.5 5.2 13h5.6l.7-8.5"/></svg>
                        <span>卸载</span>
                      </button>
                    </div>
                  `
                    : ''
                }
              </div>
            </div>
          </div>
          <div class="card-meta">
            <span class="meta-pill">${scopeText}</span>
            <span class="meta-pill ${src.cls}">${src.text}</span>
            ${versionPart ? `<span class="mono">${escapeHtml(versionPart)}</span>` : ''}
            ${
              p.repoSlug
                ? `<a class="repo-link" href="${escapeHtml(p.repoWebUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(p.repoSlug)}</a>`
                : `<span class="mono">${escapeHtml(p.dirName)}</span>`
            }
          </div>
        </article>
      `;
    })
    .join('');
}

function renderHistory() {
  const all = state.history || [];
  el.tabHistoryCount.textContent = String(all.length);
  el.tabHistoryCount.hidden = all.length === 0;
  el.clearHistoryBtn.hidden = all.length === 0;
  el.clearHistoryBtn.textContent = state.clearHistoryArmed ? '确认清空' : '清空';
  el.clearHistoryBtn.classList.toggle('armed', state.clearHistoryArmed);

  el.historyFilters.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.filter === state.historyFilter);
  });

  if (state.historyPluginId) {
    el.historyPluginChip.hidden = false;
    el.historyPluginChip.innerHTML = `<span>${escapeHtml(state.historyPluginName || '已筛选插件')}</span><button class="chip-clear" type="button" aria-label="清除插件筛选">×</button>`;
    el.historyPluginChip.querySelector('.chip-clear').onclick = () => {
      state.historyPluginId = '';
      state.historyPluginName = '';
      renderHistory();
    };
  } else {
    el.historyPluginChip.hidden = true;
  }

  const filtered = all.filter((item) => {
    if (state.historyPluginId && item.pluginId !== state.historyPluginId) return false;
    if (state.historyFilter === 'update') {
      return item.action === 'update' || item.action === 'apply-pending' || item.action === 'convert';
    }
    if (state.historyFilter === 'install') {
      return item.action === 'install';
    }
    if (state.historyFilter === 'failed') {
      return item.status === 'failed';
    }
    return true;
  });

  if (!filtered.length) {
    el.historyList.innerHTML = `<div class="empty-state">${
      all.length ? '当前筛选条件下暂无记录。' : '暂无更新记录，安装或更新插件后会在此展示。'
    }</div>`;
    return;
  }

  el.historyList.innerHTML = filtered
    .map((item) => {
      const badge = historyActionBadge(item);
      const rev = formatRevTransition(item);
      const dotCls =
        item.status === 'failed'
          ? 'status-dot danger'
          : item.status === 'pending-restart'
            ? 'status-dot warn'
            : item.action === 'update' || item.action === 'convert'
              ? 'status-dot update'
              : 'status-dot';
      const statusPill =
        item.status === 'failed'
          ? '<span class="meta-pill danger">失败</span>'
          : item.status === 'pending-restart'
            ? '<span class="meta-pill warn">待重启</span>'
            : '';
      const noteHtml =
        item.status === 'failed' && item.error
          ? `<div class="history-note error">${escapeHtml(item.error)}</div>`
          : item.status === 'pending-restart' && item.summary
            ? `<div class="history-note warn">${escapeHtml(item.summary)}</div>`
            : '';

      return `
        <article class="history-card${item.status === 'failed' ? ' failed' : ''}">
          <div class="history-top">
            <div class="history-left">
              <span class="${dotCls}" aria-hidden="true"></span>
              <span class="history-name" title="${escapeHtml(item.pluginName)}">${escapeHtml(item.pluginName || '未知插件')}</span>
              <span class="meta-pill ${badge.cls}">${escapeHtml(badge.text)}</span>
              ${statusPill}
            </div>
            <span class="history-time" title="${escapeHtml(formatFullTime(item.timestamp))}">${escapeHtml(formatRelativeTime(item.timestamp))}</span>
          </div>
          <div class="history-meta">
            ${rev ? `<span class="rev-pill">${escapeHtml(rev)}</span>` : ''}
            ${item.repoSlug ? `<span class="mono">${escapeHtml(item.repoSlug)}</span>` : ''}
          </div>
          ${noteHtml}
        </article>
      `;
    })
    .join('');
}

async function loadState() {
  try {
    const data = await api('/api/state', 'GET');
    state.plugins = data.plugins || [];
    state.history = data.history || [];
    state.globalDir = data.globalDir || '';
    state.projectRoot = data.projectRoot || '';
    state.git = data.git || { available: true };
    state.proxy = data.proxy || {};
    if (el.topbarToggle) {
      el.topbarToggle.checked = Boolean(data.showTopbar);
    }
    if (el.autoCheckCheckbox) {
      el.autoCheckCheckbox.checked = Boolean(data.autoCheckUpdates);
    }
    if (el.autoUpdateCheckbox) {
      el.autoUpdateCheckbox.checked = Boolean(data.autoUpdate);
    }
    if (data.autoCheckIntervalMin) {
      setIntervalSelectValue(data.autoCheckIntervalMin);
    }
    if (el.projectRootInput && !el.projectRootInput.value) {
      el.projectRootInput.value = state.projectRoot;
    }
    renderPlugins();
    renderHistory();
    if (!state.git.available) {
      showBanner('未检测到 Git，请先安装 Git 并加入 PATH。', 'error');
    }
  } catch (err) {
    el.pluginList.innerHTML = '<div class="empty-state">加载失败，请点击右上角刷新重试。</div>';
    showBanner(err.message || '扫描插件失败。', 'error');
  }
}

async function handleInstall(event) {
  event.preventDefault();
  const repoUrl = el.repoInput.value.trim();
  if (!repoUrl) {
    el.repoInput.focus();
    return;
  }
  const scope = state.installScope;
  if (scope === 'project' && !state.projectRoot) {
    el.optionsDrawer.hidden = false;
    el.projectRootRow.hidden = false;
    el.optionsToggle.setAttribute('aria-expanded', 'true');
    el.projectRootInput.focus();
    showBanner('请先设置当前项目根目录并点击「应用」。', 'warning');
    return;
  }

  setBusy(true);
  showBanner(`正在拉取并校验 ${repoUrl}...`, 'info');
  try {
    const res = await api('/api/install', 'POST', {
      repoUrl,
      ref: el.refInput.value.trim(),
      scope,
      autoInstallDeps: el.autoDepsCheckbox.checked,
    });
    el.repoInput.value = '';
    el.refInput.value = '';
    const extra = res.depsWarning ? `（${res.depsWarning}）` : '';
    showBanner(
      `已安装 ${res.name}${res.shortSha ? ` (${res.shortSha})` : ''}${extra}`,
      res.depsWarning ? 'warning' : 'success',
      res.depsWarning ? 0 : 4500
    );
    await loadState();
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleCheckAll() {
  setBusy(true);
  showBanner('正在检查更新...', 'info');
  try {
    const res = await api('/api/check-all-updates', 'POST');
    await loadState();
    const errs = (res.results || []).filter((r) => !r.ok);
    if (errs.length) {
      showBanner(
        `已检查 ${res.checkedCount} 个仓库，${res.updatesCount} 个可更新，${errs.length} 个失败：${errs[0].error}`,
        'warning'
      );
    } else if (res.updatesCount > 0) {
      showBanner(`发现 ${res.updatesCount} 个插件有新版本。`, 'info', 4000);
    } else {
      showBanner(`已检查 ${res.checkedCount} 个仓库，全部为最新。`, 'success', 3500);
    }
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleCheckSingle(pluginId) {
  setBusy(true);
  showBanner('正在检查更新...', 'info');
  try {
    const res = await api('/api/check-update', 'POST', { pluginId });
    await loadState();
    showBanner(res.message, res.updateAvailable ? 'info' : 'success', 4000);
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleUpdate(pluginId) {
  const plugin = state.plugins.find((p) => p.id === pluginId);
  setBusy(true);
  showBanner(`正在更新 ${plugin?.displayName || '插件'}...`, 'info');
  try {
    const res = await api('/api/update', 'POST', {
      pluginId,
      autoInstallDeps: true,
    });
    await loadState();
    showBanner(res.message, res.pendingRestart ? 'warning' : 'success', res.pendingRestart ? 0 : 4500);
  } catch (err) {
    await loadState();
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

function openConvertModal(pluginId) {
  const plugin = state.plugins.find((p) => p.id === pluginId);
  if (!plugin) return;
  state.pendingConvert = plugin;
  el.convertMessage.textContent = `将「${plugin.displayName}」替换为 GitHub 仓库版。会自动备份原目录并保留 .env / *.local.* 配置。`;
  el.convertRepoInput.value = '';
  el.convertRefInput.value = '';
  el.convertDepsCheckbox.checked = false;
  el.convertModal.hidden = false;
  setTimeout(() => el.convertRepoInput.focus(), 0);
}

function closeConvertModal() {
  state.pendingConvert = null;
  el.convertModal.hidden = true;
}

async function handleConvertSubmit(event) {
  event.preventDefault();
  const plugin = state.pendingConvert;
  if (!plugin) return;
  const repoUrl = el.convertRepoInput.value.trim();
  if (!repoUrl) {
    el.convertRepoInput.focus();
    return;
  }

  closeConvertModal();
  setBusy(true);
  showBanner(`正在将「${plugin.displayName}」转为 ${repoUrl}...`, 'info');
  try {
    const res = await api('/api/convert', 'POST', {
      pluginId: plugin.id,
      repoUrl,
      ref: el.convertRefInput.value.trim(),
      autoInstallDeps: el.convertDepsCheckbox.checked,
    });
    await loadState();
    const extra = res.depsWarning ? `（${res.depsWarning}）` : '';
    showBanner(
      `${res.message}${extra}`,
      res.pendingRestart || res.depsWarning ? 'warning' : 'success',
      res.pendingRestart || res.depsWarning ? 0 : 4500
    );
  } catch (err) {
    await loadState();
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

function openUninstallModal(pluginId) {
  const plugin = state.plugins.find((p) => p.id === pluginId);
  if (!plugin) return;
  state.pendingUninstall = plugin;
  const isUnmanaged = plugin.sourceType === 'unmanaged';
  el.confirmTitle.textContent = isUnmanaged ? '卸载未托管插件' : '确认卸载';
  el.confirmMessage.textContent = isUnmanaged
    ? `「${plugin.displayName}」为本地/未托管目录，删除后无法从 GitHub 自动恢复。目录：${plugin.path}`
    : `确定要卸载「${plugin.displayName}」吗？目录将被移除：${plugin.path}`;
  el.unmanagedConfirmRow.hidden = !isUnmanaged;
  el.unmanagedConfirmCheck.checked = false;
  el.confirmOkBtn.disabled = isUnmanaged;
  el.confirmModal.hidden = false;
}

function closeUninstallModal() {
  state.pendingUninstall = null;
  el.confirmModal.hidden = true;
}

async function confirmUninstall() {
  const plugin = state.pendingUninstall;
  if (!plugin) return;
  const isUnmanaged = plugin.sourceType === 'unmanaged';
  if (isUnmanaged && !el.unmanagedConfirmCheck.checked) return;

  closeUninstallModal();
  setBusy(true);
  try {
    const res = await api('/api/uninstall', 'POST', {
      pluginId: plugin.id,
      confirmUnmanaged: isUnmanaged,
    });
    await loadState();
    showBanner(res.message, 'success', 3500);
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function saveAutoUpdateSettings(payload) {
  try {
    const res = await api('/api/auto-update-settings', 'POST', payload);
    if (el.autoCheckCheckbox) el.autoCheckCheckbox.checked = Boolean(res.autoCheckUpdates);
    if (el.autoUpdateCheckbox) el.autoUpdateCheckbox.checked = Boolean(res.autoUpdate);
    if (res.autoCheckIntervalMin) setIntervalSelectValue(res.autoCheckIntervalMin);
    showBanner('已保存自动更新设置。', 'success', 2000);
  } catch (err) {
    showBanner(err.message, 'error');
  }
}

// Event wiring
window.addEventListener('error', (event) => {
  showBanner(`界面异常：${event.message || '未知错误'}`, 'error');
});
window.addEventListener('unhandledrejection', (event) => {
  const msg = event.reason?.message || String(event.reason || '未知错误');
  showBanner(`请求异常：${msg}`, 'error');
});

el.form.addEventListener('submit', handleInstall);
el.checkAllBtn.addEventListener('click', handleCheckAll);

el.scopeSegment.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-scope]');
  if (!btn) return;
  setInstallScope(btn.dataset.scope);
});

el.intervalTrigger.addEventListener('click', (e) => {
  e.stopPropagation();
  const nextOpen = el.intervalMenu.hidden;
  setIntervalMenuOpen(nextOpen);
});

el.intervalMenu.addEventListener('click', (e) => {
  const opt = e.target.closest('.custom-select-option');
  if (!opt) return;
  const mins = Number(opt.dataset.value);
  setIntervalSelectValue(mins);
  setIntervalMenuOpen(false);
  void saveAutoUpdateSettings({ autoCheckIntervalMin: mins });
});

el.viewTabs.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tab]');
  if (!btn) return;
  setActiveTab(btn.dataset.tab);
});

el.historyFilters.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  state.historyFilter = btn.dataset.filter;
  renderHistory();
});

el.clearHistoryBtn.addEventListener('click', async () => {
  if (!state.clearHistoryArmed) {
    state.clearHistoryArmed = true;
    renderHistory();
    if (state.clearArmTimer) clearTimeout(state.clearArmTimer);
    state.clearArmTimer = setTimeout(() => {
      state.clearHistoryArmed = false;
      renderHistory();
    }, 3500);
    return;
  }
  state.clearHistoryArmed = false;
  if (state.clearArmTimer) clearTimeout(state.clearArmTimer);
  try {
    await api('/api/history/clear', 'POST');
    state.history = [];
    state.historyPluginId = '';
    state.historyPluginName = '';
    renderHistory();
    showBanner('已清空历史更新记录。', 'success', 2200);
  } catch (err) {
    showBanner(err.message, 'error');
  }
});

if (el.topbarToggle) {
  el.topbarToggle.addEventListener('change', async () => {
    const enabled = el.topbarToggle.checked;
    el.topbarToggle.disabled = true;
    try {
      const res = await api('/api/topbar', 'POST', { enabled });
      if (enabled && res.warning) {
        showBanner(res.warning, 'warning');
      } else {
        showBanner(enabled ? '已在顶栏显示 AgyPull。' : '已关闭顶栏显示。', 'success', 2500);
      }
    } catch (err) {
      el.topbarToggle.checked = !enabled;
      showBanner(err.message, 'error');
    } finally {
      el.topbarToggle.disabled = false;
    }
  });
}

el.autoCheckCheckbox?.addEventListener('change', () => {
  void saveAutoUpdateSettings({ autoCheckUpdates: Boolean(el.autoCheckCheckbox.checked) });
});
el.autoUpdateCheckbox?.addEventListener('change', () => {
  void saveAutoUpdateSettings({ autoUpdate: Boolean(el.autoUpdateCheckbox.checked) });
});

el.optionsToggle.addEventListener('click', () => {
  const next = el.optionsDrawer.hidden;
  el.optionsDrawer.hidden = !next;
  el.optionsToggle.setAttribute('aria-expanded', String(next));
  if (!next) setIntervalMenuOpen(false);
});

el.saveProjectBtn.addEventListener('click', async () => {
  try {
    const res = await api('/api/project-root', 'POST', {
      projectRoot: el.projectRootInput.value.trim(),
    });
    state.projectRoot = res.projectRoot || '';
    state.plugins = res.plugins || [];
    renderPlugins();
    showBanner(state.projectRoot ? `已切换项目目录：${state.projectRoot}` : '已清除项目目录', 'success', 3000);
  } catch (err) {
    showBanner(err.message, 'error');
  }
});

el.pluginList.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;

  if (action === 'menu') {
    event.stopPropagation();
    state.openMenuId = state.openMenuId === id ? null : id;
    renderPlugins();
    return;
  }

  state.openMenuId = null;
  renderPlugins();

  if (action === 'update') {
    await handleUpdate(id);
  } else if (action === 'check') {
    await handleCheckSingle(id);
  } else if (action === 'history') {
    state.historyPluginId = id;
    state.historyPluginName = btn.dataset.name || '';
    state.historyFilter = 'all';
    setActiveTab('history');
  } else if (action === 'open-dir') {
    try {
      await api('/api/open-dir', 'POST', { pluginId: id });
    } catch (err) {
      showBanner(err.message, 'error');
    }
  } else if (action === 'copy-url') {
    const url = btn.dataset.url;
    try {
      await navigator.clipboard.writeText(url);
      showBanner('已复制仓库链接。', 'success', 2500);
    } catch {
      showBanner(`仓库链接：${url}`, 'info', 4000);
    }
  } else if (action === 'convert') {
    openConvertModal(id);
  } else if (action === 'uninstall') {
    openUninstallModal(id);
  }
});

document.addEventListener('click', (event) => {
  if (state.openMenuId && !event.target.closest('.menu-wrap')) {
    state.openMenuId = null;
    renderPlugins();
  }
  if (!el.intervalMenu.hidden && !event.target.closest('#interval-select')) {
    setIntervalMenuOpen(false);
  }
});

el.unmanagedConfirmCheck.addEventListener('change', () => {
  el.confirmOkBtn.disabled = !el.unmanagedConfirmCheck.checked;
});
el.confirmCancelBtn.addEventListener('click', closeUninstallModal);
el.confirmOkBtn.addEventListener('click', confirmUninstall);
el.confirmModal.addEventListener('click', (event) => {
  if (event.target === el.confirmModal) closeUninstallModal();
});
el.convertForm.addEventListener('submit', handleConvertSubmit);
el.convertCancelBtn.addEventListener('click', closeConvertModal);
el.convertModal.addEventListener('click', (event) => {
  if (event.target === el.convertModal) closeConvertModal();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!el.intervalMenu.hidden) {
    setIntervalMenuOpen(false);
  } else if (!el.confirmModal.hidden) {
    closeUninstallModal();
  } else if (!el.convertModal.hidden) {
    closeConvertModal();
  } else if (state.openMenuId) {
    state.openMenuId = null;
    renderPlugins();
  }
});

let lastSilentRefreshAt = 0;
function refreshOnResume() {
  if (state.busy || document.hidden) return;
  const now = Date.now();
  if (now - lastSilentRefreshAt < 3000) return;
  lastSilentRefreshAt = now;
  void loadState();
}

document.addEventListener('visibilitychange', refreshOnResume);
window.addEventListener('focus', refreshOnResume);

loadState();
