import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLocalGitInfo } from './github.mjs';
import {
  getGlobalPluginsDir,
  getProjectPluginScanDirs,
  makePluginKey,
  readState,
} from './paths.mjs';

const SELF_PLUGIN_ROOT = (() => {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  try {
    return realpathSync(dir).toLowerCase();
  } catch {
    return dir.toLowerCase();
  }
})();

function isSelfPluginDir(fullPath, scope, name, dirName) {
  try {
    if (realpathSync(fullPath).toLowerCase() === SELF_PLUGIN_ROOT) return true;
  } catch {
    if (resolve(fullPath).toLowerCase() === SELF_PLUGIN_ROOT) return true;
  }
  return scope === 'global' && (name === 'agypull' || dirName === 'agypull');
}

const MANIFEST_CANDIDATES = [
  'plugin.json',
  join('.antigravity-plugin', 'plugin.json'),
  join('.gemini-plugin', 'plugin.json'),
];

/**
 * Strip single-line and multi-line comments plus trailing commas (light JSONC support).
 */
function parseJsonc(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(withoutTrailingCommas);
}

/**
 * Validate whether a directory is a valid Antigravity plugin.
 */
export function validatePluginDir(pluginDir) {
  const absDir = resolve(pluginDir);
  if (!existsSync(absDir)) {
    return { valid: false, reason: '目录不存在。' };
  }

  let manifestPath = '';
  for (const rel of MANIFEST_CANDIDATES) {
    const candidate = join(absDir, rel);
    if (existsSync(candidate)) {
      manifestPath = candidate;
      break;
    }
  }

  if (!manifestPath) {
    return {
      valid: false,
      reason: '未找到有效的插件清单（需要 plugin.json）。',
    };
  }

  let manifest;
  try {
    manifest = parseJsonc(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      valid: false,
      reason: `插件清单 JSON 解析失败：${err.message}`,
    };
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { valid: false, reason: '插件清单必须是 JSON 对象。' };
  }

  const pkgInfo = detectPackageDependencies(absDir);

  return {
    valid: true,
    manifestPath,
    manifest: {
      name: typeof manifest.name === 'string' ? manifest.name.trim() : '',
      displayName: typeof manifest.displayName === 'string' ? manifest.displayName.trim() : '',
      version: typeof manifest.version === 'string' ? manifest.version.trim() : '',
      description: typeof manifest.description === 'string' ? manifest.description.trim() : '',
      repository:
        typeof manifest.repository === 'string'
          ? manifest.repository
          : manifest.repository?.url || '',
      disabled: Boolean(manifest.disabled),
    },
    hasDependencies: pkgInfo.hasDependencies,
    dependencyCount: pkgInfo.dependencyCount,
  };
}

export function detectPackageDependencies(pluginDir) {
  const pkgPath = join(pluginDir, 'package.json');
  if (!existsSync(pkgPath)) {
    return { hasPackageJson: false, hasDependencies: false, dependencyCount: 0 };
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies) : [];
    return {
      hasPackageJson: true,
      hasDependencies: deps.length > 0,
      dependencyCount: deps.length,
    };
  } catch {
    return { hasPackageJson: true, hasDependencies: false, dependencyCount: 0 };
  }
}

async function scanScopeDir(baseDir, scope, state) {
  if (!baseDir || !existsSync(baseDir)) return [];

  let entries;
  try {
    entries = readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = join(baseDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(fullPath).isDirectory();
      } catch {
        continue;
      }
    }
    if (!isDir) continue;
    candidates.push({ entry, fullPath });
  }

  return Promise.all(
    candidates.map(async ({ entry, fullPath }) => {
      const validation = validatePluginDir(fullPath);
      const key = makePluginKey(scope, fullPath);
      const record = state.plugins[key] || null;
      const pending = state.pendingUpdates[key] || null;
      const hasDotGit = existsSync(join(fullPath, '.git'));
      const gitInfo = hasDotGit ? await getLocalGitInfo(fullPath) : null;

      let sourceType = 'unmanaged';
      let repoSlug = '';
      let repoUrl = '';
      let repoWebUrl = '';
      let branch = '';
      let commitSha = '';
      let shortSha = '';

      if (record && record.managedByAgyPull) {
        sourceType = 'managed';
        repoSlug = record.repoSlug || gitInfo?.github?.slug || '';
        repoUrl = record.repoUrl || gitInfo?.github?.url || '';
        repoWebUrl = record.repoWebUrl || gitInfo?.github?.webUrl || '';
        branch = record.ref || gitInfo?.branch || '';
        commitSha = gitInfo?.commitSha || record.commitSha || '';
        shortSha = commitSha ? commitSha.slice(0, 7) : '';
      } else if (gitInfo?.isGit && gitInfo.github) {
        sourceType = 'git-manual';
        repoSlug = gitInfo.github.slug;
        repoUrl = gitInfo.github.url;
        repoWebUrl = gitInfo.github.webUrl;
        branch = gitInfo.branch || '';
        commitSha = gitInfo.commitSha || '';
        shortSha = gitInfo.shortSha || '';
      }

      const displayName =
        validation.manifest?.displayName || validation.manifest?.name || entry.name;
      const name = validation.manifest?.name || entry.name;
      const isSelf = isSelfPluginDir(fullPath, scope, name, entry.name);

      return {
        id: key,
        dirName: entry.name,
        path: fullPath,
        scope,
        name,
        displayName,
        version: validation.manifest?.version || '',
        description: validation.manifest?.description || '',
        valid: validation.valid,
        invalidReason: validation.valid ? '' : validation.reason,
        hasDependencies: validation.valid ? validation.hasDependencies : false,
        dependencyCount: validation.valid ? validation.dependencyCount : 0,
        sourceType, // 'managed' | 'git-manual' | 'unmanaged'
        repoSlug,
        repoUrl,
        repoWebUrl,
        branch,
        commitSha,
        shortSha,
        isSelf,
        installedAt: record?.installedAt || '',
        updatedAt: record?.updatedAt || '',
        lastCheckedAt: record?.lastCheckedAt || '',
        latestCommitSha: record?.latestCommitSha || '',
        latestShortSha: record?.latestCommitSha ? record.latestCommitSha.slice(0, 7) : '',
        updateAvailable: Boolean(
          record?.latestCommitSha && commitSha && record.latestCommitSha !== commitSha
        ),
        pendingRestart: Boolean(pending),
        pendingCommitSha: pending?.commitSha || '',
        pendingShortSha: pending?.commitSha ? pending.commitSha.slice(0, 7) : '',
      };
    })
  );
}

export async function scanAllPlugins({ globalDir, projectRoot, dataDir } = {}) {
  const state = readState(dataDir);
  const resolvedGlobalDir = getGlobalPluginsDir(globalDir);
  const effectiveProjectRoot = projectRoot ?? state.projectRoot ?? '';
  const projectDirs = getProjectPluginScanDirs(effectiveProjectRoot);

  const plugins = [];
  plugins.push(...(await scanScopeDir(resolvedGlobalDir, 'global', state)));
  for (const pDir of projectDirs) {
    plugins.push(...(await scanScopeDir(pDir, 'project', state)));
  }

  plugins.sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'global' ? -1 : 1;
    if (a.updateAvailable !== b.updateAvailable) return a.updateAvailable ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  return {
    globalDir: resolvedGlobalDir,
    projectRoot: effectiveProjectRoot,
    projectDirs,
    plugins,
  };
}
