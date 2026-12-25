import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const GLOBAL_PLUGINS_DIR = join(homedir(), '.gemini', 'config', 'plugins');

export const PROJECT_PLUGIN_SUBDIRS = [
  join('.agents', 'plugins'),
  join('.agent', 'plugins'),
  join('_agents', 'plugins'),
  join('_agent', 'plugins'),
];

const SAFE_DIR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_HISTORY_ENTRIES = 100;

export function getGeminiBaseDir() {
  const fromEnv = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim();
  return fromEnv ? resolve(fromEnv) : join(homedir(), '.gemini');
}

export function getGlobalPluginsDir(overrideDir) {
  if (overrideDir) return resolve(overrideDir);
  const fromEnv = String(process.env.AGYPULL_GLOBAL_PLUGINS_DIR || '').trim();
  return fromEnv ? resolve(fromEnv) : join(getGeminiBaseDir(), 'config', 'plugins');
}

export function getProjectPluginsDir(projectRoot) {
  if (!projectRoot || typeof projectRoot !== 'string') return '';
  const root = resolve(projectRoot.trim());
  return join(root, '.agents', 'plugins');
}

export function getProjectPluginScanDirs(projectRoot) {
  if (!projectRoot || typeof projectRoot !== 'string') return [];
  const root = resolve(projectRoot.trim());
  if (!existsSync(root)) return [];
  const seen = new Set();
  const dirs = [];
  for (const sub of PROJECT_PLUGIN_SUBDIRS) {
    const candidate = join(root, sub);
    if (!seen.has(candidate) && existsSync(candidate)) {
      seen.add(candidate);
      dirs.push(candidate);
    }
  }
  return dirs;
}

export function getDataDir(overrideDir) {
  if (overrideDir) return resolve(overrideDir);
  const explicit = String(process.env.AGYPULL_DATA_DIR || '').trim();
  if (explicit) return resolve(explicit);
  const hostData = String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (hostData) return resolve(hostData);
  return join(getGeminiBaseDir(), 'antigravity', 'plugin_data', 'agypull');
}

export function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function isValidDirName(name) {
  if (typeof name !== 'string') return false;
  if (!SAFE_DIR_NAME_RE.test(name)) return false;
  if (name === '.' || name === '..' || name.includes('..')) return false;
  if (/[\\/:*?"<>|]/.test(name)) return false;
  return true;
}

export function sanitizeDirName(raw, fallback = 'plugin') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 80);
  return isValidDirName(cleaned) ? cleaned : fallback;
}

/**
 * Ensures `targetPath` is strictly a descendant inside `baseDir` (never equal to `baseDir`,
 * never escaping via `..` or symlinks).
 */
export function isPathStrictlyInside(baseDir, targetPath) {
  if (!baseDir || !targetPath) return false;
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);

  if (resolvedTarget === resolvedBase) return false;

  const rel = relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;

  // If both exist on disk, verify real paths to defend against symlink escape.
  if (existsSync(resolvedBase) && existsSync(resolvedTarget)) {
    try {
      const realBase = realpathSync(resolvedBase);
      const realTarget = realpathSync(resolvedTarget);
      if (realTarget === realBase) return false;
      const realRel = relative(realBase, realTarget);
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) return false;
    } catch {
      return false;
    }
  }

  return true;
}

export function isDirectChildOf(baseDir, targetPath) {
  if (!isPathStrictlyInside(baseDir, targetPath)) return false;
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return !rel.includes(sep) && !rel.includes('/') && !rel.includes('\\');
}

export function getStateFilePath(dataDir) {
  return join(ensureDir(getDataDir(dataDir)), 'state.json');
}

function createDefaultState() {
  return {
    projectRoot: '',
    showTopbar: false,
    topbarMode: 'auto-left',
    topbarOffsetX: 0,
    autoCheckUpdates: true,
    autoUpdate: false,
    autoCheckIntervalMin: 60,
    lastAutoCheckAt: '',
    plugins: {},
    pendingUpdates: {},
    history: [],
  };
}

function normalizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const action = String(entry.action || '').trim();
  if (!action) return null;
  return {
    id:
      typeof entry.id === 'string' && entry.id
        ? entry.id
        : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp:
      typeof entry.timestamp === 'string' && entry.timestamp
        ? entry.timestamp
        : new Date().toISOString(),
    action,
    trigger:
      entry.trigger === 'auto' || entry.trigger === 'startup' ? entry.trigger : 'manual',
    status:
      entry.status === 'pending-restart' || entry.status === 'failed'
        ? entry.status
        : 'success',
    pluginId: String(entry.pluginId || ''),
    pluginName: String(entry.pluginName || ''),
    scope: entry.scope === 'project' ? 'project' : 'global',
    repoSlug: String(entry.repoSlug || ''),
    fromVersion: String(entry.fromVersion || ''),
    toVersion: String(entry.toVersion || ''),
    fromSha: String(entry.fromSha || '').slice(0, 7),
    toSha: String(entry.toSha || '').slice(0, 7),
    summary: String(entry.summary || ''),
    error: String(entry.error || '').slice(0, 300),
  };
}

export function appendHistory(state, entry) {
  const normalized = normalizeHistoryEntry(entry);
  if (!normalized) return state;
  const list = Array.isArray(state.history) ? state.history : [];
  state.history = [normalized, ...list].slice(0, MAX_HISTORY_ENTRIES);
  return state;
}

export function readState(dataDir) {
  const filePath = getStateFilePath(dataDir);
  if (!existsSync(filePath)) {
    return createDefaultState();
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const rawInterval = Number(parsed.autoCheckIntervalMin);
    const autoCheckIntervalMin =
      Number.isFinite(rawInterval) && rawInterval >= 10 && rawInterval <= 1440
        ? Math.round(rawInterval)
        : 60;
    const rawMode = String(parsed.topbarMode || 'auto-left');
    const topbarMode =
      rawMode === 'auto-left' || rawMode === 'auto-right' || rawMode === 'custom'
        ? rawMode
        : 'auto-left';
    const rawOffsetX = Number(parsed.topbarOffsetX);
    const topbarOffsetX =
      Number.isFinite(rawOffsetX) && rawOffsetX >= -2000 && rawOffsetX <= 4000
        ? Math.round(rawOffsetX)
        : 0;
    const rawHistory = Array.isArray(parsed.history) ? parsed.history : [];
    const history = rawHistory
      .map(normalizeHistoryEntry)
      .filter(Boolean)
      .slice(0, MAX_HISTORY_ENTRIES);
    return {
      projectRoot: typeof parsed.projectRoot === 'string' ? parsed.projectRoot : '',
      showTopbar: Boolean(parsed.showTopbar),
      topbarMode,
      topbarOffsetX,
      autoCheckUpdates:
        typeof parsed.autoCheckUpdates === 'boolean' ? parsed.autoCheckUpdates : true,
      autoUpdate: Boolean(parsed.autoUpdate),
      autoCheckIntervalMin,
      lastAutoCheckAt: typeof parsed.lastAutoCheckAt === 'string' ? parsed.lastAutoCheckAt : '',
      plugins: parsed.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : {},
      pendingUpdates:
        parsed.pendingUpdates && typeof parsed.pendingUpdates === 'object'
          ? parsed.pendingUpdates
          : {},
      history,
    };
  } catch {
    return createDefaultState();
  }
}

export function writeState(state, dataDir) {
  const filePath = getStateFilePath(dataDir);
  const payload = JSON.stringify(state, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, payload, 'utf8');
    renameSync(tmpPath, filePath);
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    writeFileSync(filePath, payload, 'utf8');
  }
  return state;
}

let stateQueue = Promise.resolve();

/**
 * Serialize state read-modify-write operations in-process to prevent concurrent overwrites.
 */
export function mutateState(mutatorFn, dataDir) {
  const run = stateQueue.then(async () => {
    const current = readState(dataDir);
    const next = (await mutatorFn(current)) || current;
    writeState(next, dataDir);
    return next;
  });
  stateQueue = run.catch(() => {});
  return run;
}

/**
 * Create a temporary working directory on the same drive/filesystem as `preferredBaseDir`
 * whenever possible so `renameSync` stays atomic and avoids cross-drive `EXDEV`.
 */
export function createSameDriveTempDir(preferredBaseDir, prefix = '.agypull-tmp-', dataDir) {
  const candidates = [];
  if (preferredBaseDir) {
    const absPref = resolve(preferredBaseDir);
    const dataTmp = join(getDataDir(dataDir), 'tmp');
    const sameRoot =
      parse(absPref).root.toLowerCase() === parse(resolve(dataTmp)).root.toLowerCase();
    if (sameRoot) {
      candidates.push(dataTmp);
    }
    candidates.push(absPref);
    if (!sameRoot) {
      candidates.push(dataTmp);
    }
  } else {
    candidates.push(join(getDataDir(dataDir), 'tmp'));
  }
  candidates.push(tmpdir());

  let lastErr = null;
  for (const dir of candidates) {
    try {
      ensureDir(dir);
      return mkdtempSync(join(dir, prefix));
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('无法创建临时工作目录。');
}

export function makePluginKey(scope, pluginDirPath) {
  return `${scope}:${resolve(pluginDirPath).toLowerCase()}`;
}

export function getBackupsDir(dataDir) {
  return ensureDir(join(getDataDir(dataDir), 'backups'));
}

export function getStagingDir(dataDir) {
  return ensureDir(join(getDataDir(dataDir), 'staging'));
}
