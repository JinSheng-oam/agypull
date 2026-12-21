import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGitEnv,
  parseGitHubInput,
  parseGitHubRemoteOrigin,
  validateRef,
} from '../sidecars/panel/lib/github.mjs';

test('parseGitHubInput accepts owner/repo and full https URLs', () => {
  const a = parseGitHubInput('octocat/hello-world');
  assert.equal(a.slug, 'octocat/hello-world');
  assert.equal(a.url, 'https://github.com/octocat/hello-world.git');
  assert.equal(a.webUrl, 'https://github.com/octocat/hello-world');
  assert.equal(a.ref, '');

  const b = parseGitHubInput('https://github.com/octocat/hello-world.git');
  assert.equal(b.slug, 'octocat/hello-world');

  const c = parseGitHubInput('https://github.com/octocat/hello-world/tree/release/v1.0');
  assert.equal(c.slug, 'octocat/hello-world');
  assert.equal(c.ref, 'release/v1.0');
});

test('parseGitHubInput rejects non-GitHub hosts, credentials, and injection attempts', () => {
  assert.throws(() => parseGitHubInput(''));
  assert.throws(() => parseGitHubInput('--upload-pack=evil'));
  assert.throws(() => parseGitHubInput('http://github.com/a/b'));
  assert.throws(() => parseGitHubInput('https://evil.com/a/b'));
  assert.throws(() => parseGitHubInput('https://user:pass@github.com/a/b'));
  assert.throws(() => parseGitHubInput('octocat/../evil'));
  assert.throws(() => parseGitHubInput('https://github.com/octocat/repo?foo=bar'));
});

test('validateRef blocks unsafe refs', () => {
  assert.equal(validateRef('main'), 'main');
  assert.equal(validateRef('v1.2.3-beta.1'), 'v1.2.3-beta.1');
  assert.throws(() => validateRef('-bad'));
  assert.throws(() => validateRef('a..b'));
  assert.throws(() => validateRef('branch.lock'));
  assert.throws(() => validateRef('a@{1}'));
});

test('parseGitHubRemoteOrigin handles https and ssh origins', () => {
  assert.equal(
    parseGitHubRemoteOrigin('https://github.com/foo/bar.git')?.slug,
    'foo/bar'
  );
  assert.equal(
    parseGitHubRemoteOrigin('git@github.com:foo/bar.git')?.slug,
    'foo/bar'
  );
  assert.equal(
    parseGitHubRemoteOrigin('ssh://git@github.com/foo/bar')?.slug,
    'foo/bar'
  );
  assert.equal(parseGitHubRemoteOrigin('https://gitlab.com/foo/bar.git'), null);
});

test('buildGitEnv disables interactive prompts and preserves proxy vars', () => {
  const prev = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
  try {
    const env = buildGitEnv();
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GCM_INTERACTIVE, 'never');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  } finally {
    if (prev === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prev;
  }
});
