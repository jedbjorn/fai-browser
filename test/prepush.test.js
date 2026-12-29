// Exercise the scan command used before pushing, including its exit status and value-free diagnostics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const BASELINE = 'scripts/secret-scan-baseline.json';
const read = path => readFile(join(ROOT, path), 'utf8');
function scan(root, ...args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join(root, 'scripts/secret-scan.mjs'), ...args],
    { env, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}
async function fixture(t) {
  const scratch = await mkdtemp(join(tmpdir(), 'fai-scan-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const real = join(scratch, 'real');
  const root = join(scratch, 'linked');
  await mkdir(real);
  // Node resolves the module's path but keeps argv's spelling. Exercise the macOS temp-path case on every OS;
  // a junction also lets Windows run this regression without symlink privileges.
  await symlink(real, root, 'junction');
  await mkdir(join(root, 'scripts'));
  await copyFile(join(ROOT, 'scripts/secret-scan.mjs'), join(root, 'scripts/secret-scan.mjs'));
  await writeFile(join(root, '.gitignore'), '');
  await writeFile(join(root, 'existing.txt'), `${'a'.repeat(40)}\n`);
  return root;
}

test('the pre-push scan passes on this tree with its reviewed baseline', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const step = pkg.scripts['test:prepush'].split(' && ')[1];
  const [node, script, ...args] = step.split(' ');
  assert.equal(node, 'node');
  assert.equal(script, 'scripts/secret-scan.mjs');
  const result = scan(ROOT, ...args);
  assert.equal(result.status, 0, result.output);
  for (const path of ['CONTRIBUTING.md', '.github/PULL_REQUEST_TEMPLATE.md']) {
    assert.match(await read(path), /npm run test:prepush/);
  }
});

test('new files and growing existing counts fail without printing matched values', async t => {
  const root = await fixture(t);
  assert.equal(scan(root, '--update-baseline').status, 0);
  const value = 'b'.repeat(40);
  await writeFile(join(root, 'new.txt'), `${value}\n`);
  let result = scan(root, '--baseline');
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /new\.txt: long-hex: 1 over baseline/);
  assert.ok(!result.output.includes(value));
  await rm(join(root, 'new.txt'));
  await writeFile(join(root, 'existing.txt'), `${value}\n${value}\n`);
  result = scan(root, '--baseline');
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /existing\.txt: long-hex: 1 over baseline/);
  assert.ok(!result.output.includes(value));
});

test('higher baseline counts pass; updates are stable, sorted and contain only metadata', async t => {
  const root = await fixture(t);
  const first = scan(root, '--update-baseline');
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /\d+ pairs changed/);
  const before = await readFile(join(root, BASELINE), 'utf8');
  const entries = JSON.parse(before);
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry), ['file', 'rule', 'count']);
    assert.ok(Number.isSafeInteger(entry.count) && entry.count > 0);
  }
  assert.deepEqual(entries.map(({ file, rule }) => `${file}\0${rule}`),
    entries.map(({ file, rule }) => `${file}\0${rule}`).sort());
  assert.match(scan(root, '--update-baseline').output, /0 pairs changed/);
  assert.equal(await readFile(join(root, BASELINE), 'utf8'), before);
  await writeFile(join(root, 'existing.txt'), 'no candidate\n');
  assert.equal(scan(root, '--baseline').status, 0);
  assert.match(scan(root, '--update-baseline').output, /1 pairs changed/);
});

test('malformed or missing baselines and scanner errors exit 2 without content disclosure', async t => {
  const root = await fixture(t);
  assert.equal(scan(root, '--baseline').status, 2);
  for (const text of ['{broken', '{}', '[{"file":"x","rule":"long-hex","count":-1}]',
    '[{"file":"../x","rule":"long-hex","count":1}]',
    '[{"file":"x","rule":"long-hex","count":1,"text":"never print this"}]',
    '[{"file":"x","rule":"long-hex","count":1},{"file":"x","rule":"long-hex","count":1}]']) {
    await writeFile(join(root, BASELINE), text);
    const result = scan(root, '--baseline');
    assert.equal(result.status, 2, result.output);
    assert.ok(!result.output.includes('never print this'));
  }
  await writeFile(join(root, '.gitignore'), '[unsupported]\n');
  assert.equal(scan(root, '--baseline').status, 2);
});

test('the unflagged publication scan still reports every finding and fails', async t => {
  const root = await fixture(t);
  assert.equal(scan(root, '--update-baseline').status, 0);
  const full = scan(root);
  assert.equal(full.status, 1, full.output);
  assert.match(full.output, /existing\.txt:1: long-hex/);
  assert.equal(scan(root, '--list').status, 0);
  assert.equal(scan(root, '--baseline', '--list').status, 2);
});
