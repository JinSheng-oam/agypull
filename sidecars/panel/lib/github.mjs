import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/\-]{0,127}$/;

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

export class GitError extends Error {
  constructor(code, message, detail = '') {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Strictly validate and parse a GitHub repository reference.
 * Accepts:
 *   - owner/repo
 *   - https://github.com/owner/repo
 *   - https://github.com/owner/repo.git
 *   - https://github.com/owner/repo/tree/<ref>
 */
export function parseGitHubInput(rawUrl, explicitRef = '') {
  const input = String(rawUrl || '').trim();
  if (!input) {
    throw new GitError('INVALID_URL', '请输入 GitHub 仓库地址（如 owner/repo）。');
  }
  if (/[\0\r\n]/.test(input) || input.startsWith('-')) {
    throw new GitError('INVALID_URL', '仓库地址包含非法字符。');
  }

  let owner = '';
  let repo = '';
  let urlRef = '';

  const shorthand = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(input);
  if (shorthand) {
    owner = shorthand[1];
    repo = shorthand[2];
  } else {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new GitError(
        'INVALID_URL',
        '仓库地址格式无效，请使用 owner/repo 或 https://github.com/owner/repo。'
      );
    }

    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      throw new GitError('INVALID_URL', '仅支持 https://github.com/ 的公开或可访问仓库。');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new GitError('INVALID_URL', '仓库 URL 不得包含凭据、查询参数或片段。');
    }

    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new GitError('INVALID_URL', 'GitHub 仓库 URL 必须包含 owner/repo。');
    }

    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, '');

    if (parts.length > 2) {
      if (parts[2] === 'tree' && parts.length >= 4) {
        try {
          urlRef = decodeURIComponent(parts.slice(3).join('/'));
        } catch {
          throw new GitError('INVALID_URL', 'GitHub URL 路径包含无效的百分比编码。');
        }
      } else {
        throw new GitError('INVALID_URL', '不支持的 GitHub URL 路径格式。');
      }
    }
  }

  if (!OWNER_RE.test(owner)) {
    throw new GitError('INVALID_URL', `无效的 GitHub 用户名/组织名：${owner}`);
  }
  if (!REPO_RE.test(repo) || repo === '.' || repo === '..' || repo.includes('..')) {
    throw new GitError('INVALID_URL', `无效的仓库名：${repo}`);
  }

  const ref = String(explicitRef || urlRef || '').trim();
  if (ref) validateRef(ref);

  return {
    owner,
    repo,
    slug: `${owner}/${repo}`,
    url: `https://github.com/${owner}/${repo}.git`,
    webUrl: `https://github.com/${owner}/${repo}`,
    ref,
  };
}

/**
 * Parse a git remote origin URL (https or ssh) to identify GitHub owner/repo.
 * Returns null if origin is not GitHub.
 */
export function parseGitHubRemoteOrigin(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return null;

  // https://github.com/owner/repo(.git)
  const httpsMatch = /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(
    raw
  );
  if (httpsMatch) {
    const owner = httpsMatch[1];
    const repo = httpsMatch[2];
    if (OWNER_RE.test(owner) && REPO_RE.test(repo) && !repo.includes('..')) {
      return {
        owner,
        repo,
        slug: `${owner}/${repo}`,
        url: `https://github.com/${owner}/${repo}.git`,
        webUrl: `https://github.com/${owner}/${repo}`,
      };
    }
  }

  // git@github.com:owner/repo(.git) or ssh://git@github.com/owner/repo(.git)
  const sshMatch =
    /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(raw);
  if (sshMatch) {
    const owner = sshMatch[1];
    const repo = sshMatch[2];
    if (OWNER_RE.test(owner) && REPO_RE.test(repo) && !repo.includes('..')) {
      return {
        owner,
        repo,
        slug: `${owner}/${repo}`,
        url: `https://github.com/${owner}/${repo}.git`,
        webUrl: `https://github.com/${owner}/${repo}`,
      };
    }
  }

  return null;
}

export function validateRef(ref) {
  const value = String(ref || '').trim();
  if (
    !value ||
    !REF_RE.test(value) ||
    value.startsWith('-') ||
    value.includes('..') ||
    value.includes('//') ||
    value.endsWith('/') ||
    value.endsWith('.lock') ||
    value.includes('@{')
  ) {
    throw new GitError('INVALID_REF', `无效的分支或 Tag 名称：${value}`);
  }
  return value;
}

export function buildGitEnv(extraEnv = {}) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    LC_ALL: 'C',
    ...extraEnv,
  };
  for (const key of PROXY_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function getActiveProxySummary() {
  const found = {};
  for (const key of PROXY_ENV_KEYS) {
    if (process.env[key]) {
      found[key.toUpperCase()] = process.env[key];
    }
  }
  return found;
}

function classifyGitFailure(stderr, timedOut, spawnError) {
  if (spawnError?.code === 'ENOENT') {
    return new GitError('GIT_MISSING', '未检测到 Git，请先安装 Git 并确保其已加入 PATH。');
  }
  if (timedOut) {
    return new GitError(
      'NETWORK_TIMEOUT',
      'Git 操作超时，请检查网络连接或 HTTP_PROXY / HTTPS_PROXY 代理设置。',
      stderr
    );
  }
  const msg = String(stderr || '');
  if (/repository .* not found|does not appear to be a git repository/i.test(msg)) {
    return new GitError('REPO_NOT_FOUND', '未找到目标仓库，请确认仓库地址正确且具有访问权限。', msg);
  }
  if (/remote branch .* not found|couldn't find remote ref/i.test(msg)) {
    return new GitError('REF_NOT_FOUND', '未找到指定的分支或 Tag。', msg);
  }
  if (/authentication failed|permission denied|could not read username|403|401/i.test(msg)) {
    return new GitError('AUTH_FAILED', '仓库认证或权限失败，请确认仓库公开或本地凭据已配置。', msg);
  }
  if (
    /failed to connect|could not resolve host|proxy|connection reset|timed out|ssl|tls|gnutls|schannel/i.test(
      msg
    )
  ) {
    return new GitError(
      'NETWORK_ERROR',
      '网络连接或代理失败，请检查网络以及 HTTP_PROXY / HTTPS_PROXY 配置。',
      msg
    );
  }
  return new GitError('GIT_ERROR', msg.trim().split('\n')[0] || 'Git 命令执行失败。', msg);
}

/**
 * Execute git with an argument array (never via a shell string).
 */
export function runGit(args, { cwd, timeoutMs = 45_000, env } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn('git', args, {
      cwd,
      env: buildGitEnv(env),
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500).unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(classifyGitFailure(stderr, timedOut, err));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 && !timedOut) {
        resolvePromise({ stdout: stdout.trim(), stderr: stderr.trim() });
      } else {
        rejectPromise(classifyGitFailure(stderr, timedOut, null));
      }
    });
  });
}

export async function checkGitAvailable() {
  try {
    const { stdout } = await runGit(['--version'], { timeoutMs: 8000 });
    return { available: true, version: stdout };
  } catch (err) {
    return { available: false, error: err.message };
  }
}

export async function cloneRepository(repoUrl, destDir, { ref = '', timeoutMs = 60_000 } = {}) {
  const args = ['clone', '--depth', '1'];
  if (ref) {
    validateRef(ref);
    args.push('--branch', ref, '--single-branch');
  }
  args.push('--', repoUrl, destDir);
  await runGit(args, { timeoutMs });
}

function resolveDotGitDir(repoDir) {
  const dotGit = join(repoDir, '.git');
  if (!existsSync(dotGit)) return '';
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const content = readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (match) return resolve(repoDir, match[1].trim());
    }
  } catch {
    // ignore
  }
  return '';
}

function readGitRefSha(gitDir, refName) {
  const loosePath = join(gitDir, ...refName.split('/'));
  if (existsSync(loosePath)) {
    try {
      const sha = readFileSync(loosePath, 'utf8').trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
    } catch {
      // fall through
    }
  }
  const packedPath = join(gitDir, 'packed-refs');
  if (existsSync(packedPath)) {
    try {
      const lines = readFileSync(packedPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const space = line.indexOf(' ');
        if (space === 40 && line.slice(41).trim() === refName) {
          const sha = line.slice(0, 40);
          if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
        }
      }
    } catch {
      // ignore
    }
  }
  return '';
}

function readOriginUrlFromGitConfig(gitDir) {
  const configPath = join(gitDir, 'config');
  if (!existsSync(configPath)) return '';
  try {
    const lines = readFileSync(configPath, 'utf8').split(/\r?\n/);
    let inOrigin = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      if (line.startsWith('[')) {
        inOrigin = /^\[\s*remote\s+"origin"\s*\]$/i.test(line);
        continue;
      }
      if (inOrigin) {
        const m = /^url\s*=\s*(.+)$/i.exec(line);
        if (m) return m[1].trim();
      }
    }
  } catch {
    // ignore
  }
  return '';
}

/**
 * Fast, zero-subprocess local git metadata reader. Returns null if repo layout
 * requires falling back to spawning `git`.
 */
function readLocalGitInfoFast(repoDir) {
  const gitDir = resolveDotGitDir(repoDir);
  if (!gitDir) return null;

  const headPath = join(gitDir, 'HEAD');
  if (!existsSync(headPath)) return null;

  let headText;
  try {
    headText = readFileSync(headPath, 'utf8').trim();
  } catch {
    return null;
  }

  let commitSha = '';
  let branch = '';
  if (headText.startsWith('ref:')) {
    const refName = headText.slice(4).trim();
    if (refName.startsWith('refs/heads/')) {
      branch = refName.slice('refs/heads/'.length);
    }
    commitSha = readGitRefSha(gitDir, refName);
    if (!commitSha) {
      // Could be commondir (worktree) or reftable; fall back to `git`
      const commondirPath = join(gitDir, 'commondir');
      if (existsSync(commondirPath)) {
        try {
          const commonDir = resolve(gitDir, readFileSync(commondirPath, 'utf8').trim());
          commitSha = readGitRefSha(commonDir, refName);
        } catch {
          // ignore
        }
      }
    }
  } else if (/^[0-9a-f]{40}$/i.test(headText)) {
    commitSha = headText;
  }

  if (!commitSha) return null;

  let remoteUrl = readOriginUrlFromGitConfig(gitDir);
  if (!remoteUrl) {
    const commondirPath = join(gitDir, 'commondir');
    if (existsSync(commondirPath)) {
      try {
        const commonDir = resolve(gitDir, readFileSync(commondirPath, 'utf8').trim());
        remoteUrl = readOriginUrlFromGitConfig(commonDir);
      } catch {
        // ignore
      }
    }
  }

  return {
    isGit: true,
    commitSha,
    shortSha: commitSha.slice(0, 7),
    branch,
    remoteUrl,
    github: parseGitHubRemoteOrigin(remoteUrl),
  };
}

export async function getLocalGitInfo(repoDir) {
  const fast = readLocalGitInfoFast(repoDir);
  if (fast) return fast;

  try {
    const commitRes = await runGit(['rev-parse', 'HEAD'], { cwd: repoDir, timeoutMs: 8000 });
    const commitSha = commitRes.stdout;
    const shortSha = commitSha.slice(0, 7);

    let branch = '';
    try {
      const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoDir,
        timeoutMs: 8000,
      });
      if (branchRes.stdout && branchRes.stdout !== 'HEAD') {
        branch = branchRes.stdout;
      }
    } catch {
      // detached HEAD is fine
    }

    let remoteUrl = '';
    try {
      const remoteRes = await runGit(['remote', 'get-url', 'origin'], {
        cwd: repoDir,
        timeoutMs: 8000,
      });
      remoteUrl = remoteRes.stdout;
    } catch {
      // no origin remote
    }

    const github = parseGitHubRemoteOrigin(remoteUrl);
    return {
      isGit: true,
      commitSha,
      shortSha,
      branch,
      remoteUrl,
      github,
    };
  } catch {
    return { isGit: false, commitSha: '', shortSha: '', branch: '', remoteUrl: '', github: null };
  }
}

/**
 * Query remote commit SHA for a ref (or HEAD if ref is empty) using `git ls-remote`.
 */
export async function getRemoteHead(repoUrl, ref = '', { timeoutMs = 20_000 } = {}) {
  const candidates = [];
  if (ref) {
    validateRef(ref);
    candidates.push(`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`, ref);
  } else {
    candidates.push('HEAD');
  }

  const args = ['ls-remote', '--', repoUrl, ...(ref ? [`refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`] : ['HEAD'])];
  const { stdout } = await runGit(args, { timeoutMs });
  if (!stdout) {
    throw new GitError('REF_NOT_FOUND', ref ? `远程未找到引用：${ref}` : '未能获取远程仓库 HEAD。');
  }

  const map = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const [sha, name] = line.trim().split(/\s+/);
    if (sha && name && /^[0-9a-f]{40}$/i.test(sha)) {
      map.set(name, sha);
    }
  }

  for (const candidate of candidates) {
    if (map.has(candidate)) {
      const sha = map.get(candidate);
      return { commitSha: sha, shortSha: sha.slice(0, 7), resolvedRef: candidate };
    }
  }

  // Fallback to first valid line
  const first = map.values().next().value;
  if (first) {
    return { commitSha: first, shortSha: first.slice(0, 7), resolvedRef: ref || 'HEAD' };
  }
  throw new GitError('REF_NOT_FOUND', '未能解析远程仓库最新提交。');
}
