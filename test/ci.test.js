// Workflow contracts: the supported browser gates releases and missing binaries cannot turn green by skipping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const read = path => readFile(join(ROOT, path), 'utf8');

test('CI and release share a mandatory Firefox job; signing depends on it', async () => {
  const ci = await read('.github/workflows/ci.yml');
  const release = await read('.github/workflows/release.yml');
  for (const text of [ci, release]) assert.match(text, /firefox:\n {4}uses: \.\/\.github\/workflows\/firefox\.yml/);
  assert.match(release, /release:\n {4}needs: firefox/);
  assert.match(release, /ref: \$\{\{ github\.event\.inputs\.tag \|\| github\.ref_name \}\}/);
  const firefox = await read('.github/workflows/firefox.yml');
  assert.match(firefox, /workflow_call:/);
  assert.match(firefox, /sha512sum --check/);
  assert.match(firefox, /FAI_REQUIRE_FIREFOX: '1'/);
  assert.match(firefox, /npm run smoke:firefox/);
  assert.match(firefox, /node --test --test-concurrency=1 --test-timeout=300000 test\/firefox-approve\.test\.js test\/firefox-panel\.test\.js/);
  assert.ok(!/continue-on-error|secrets: inherit/.test(firefox));
  for (const text of [ci, release, firefox]) {
    for (const [, action] of text.matchAll(/uses: (\S+)/g)) {
      assert.match(action, /^(?:\.\/\.github\/workflows\/firefox\.yml|[\w.-]+\/[\w.-]+@[a-f0-9]{40})$/);
    }
  }
});

test('required Firefox tests fail instead of skipping when the executable is missing', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'fai-ci-required-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  for (const file of ['firefox-approve.test.js', 'firefox-panel.test.js']) {
    const env = { ...process.env, FAI_HOME: scratch, FIREFOX_PATH: join(scratch, 'missing'), FAI_REQUIRE_FIREFOX: '1' };
    // A nested test runner must not inherit Node's child-runner protocol on its ordinary stdout pipe.
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', join(ROOT, 'test', file)], {
      env,
      encoding: 'utf8', timeout: 15_000,
    });
    assert.notEqual(result.status, 0, `${file} must fail with no browser`);
    assert.match(result.stdout + result.stderr, /Firefox is required/);
  }
});

