// Run the actual privileged workflow script against a fake GitHub API; it must never retry a test failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workflow = await readFile(new URL('../.github/workflows/retry-ci.yml', import.meta.url), 'utf8');
const script = workflow.split('          script: |\n')[1]?.replace(/^ {12}/gm, '');
const runScript = new (Object.getPrototypeOf(async () => {}).constructor)('github', 'context', 'core', script);
const MESSAGE = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const shortage = (id = 10) => ({ id, name: 'Installer (macos-latest)', status: 'completed', conclusion: 'cancelled',
  runner_name: '', runner_id: 0, steps: [], check_run_url: `https://api.github.com/repos/o/r/check-runs/${id}` });
const annotation = (message = MESSAGE) => ({ annotation_level: 'failure', message });

async function exercise({ attempt = 1, eventAttempt = attempt, jobs = [shortage()],
  annotations = [annotation()], apiError, changeBeforeWrite = false, run = {} } = {}) {
  let reads = 0;
  const writes = [];
  const pages = [];
  const github = {
    rest: {
      actions: {
        getWorkflowRun: async () => ({ data: { id: 20, name: 'CI', path: '.github/workflows/ci.yml', status: 'completed',
          conclusion: 'failure', run_attempt: changeBeforeWrite && reads++ ? attempt + 1 : attempt, ...run } }),
        listJobsForWorkflowRun: 'jobs',
        reRunWorkflowFailedJobs: async params => { writes.push(params); },
      },
      checks: { listAnnotations: 'annotations' },
    },
    paginate: async (method, params) => {
      pages.push({ method, params });
      assert.equal(params.per_page, 100);
      if (apiError === method) throw new Error('API unavailable');
      if (method === 'jobs') {
        assert.equal(params.filter, 'latest');
        return jobs;
      }
      return typeof annotations === 'function' ? annotations(params.check_run_id) : annotations;
    },
  };
  try {
    await runScript(github, { repo: { owner: 'o', repo: 'r' }, payload: { workflow_run: { id: 20, run_attempt: eventAttempt } } },
      { info() {} });
  } catch (error) {
    assert.ok(apiError, error.stack);
    assert.match(error.message, /API unavailable/);
  }
  return { writes, pages };
}

test('only runner shortages retry, once per attempt, for attempts one and two', async () => {
  for (const attempt of [1, 2]) {
    const { writes } = await exercise({ attempt, jobs: [shortage(), shortage(11),
      { status: 'completed', conclusion: 'success', steps: [{ conclusion: 'success' }] }],
    annotations: [annotation(), { annotation_level: 'notice', message: 'macOS capacity constraints' }] });
    assert.deepEqual(writes, [{ owner: 'o', repo: 'r', run_id: 20 }], 'one grouped retry, including cancelled jobs');
  }
});

test('attempt three, stale events and a concurrent manual retry cannot request another attempt', async () => {
  for (const options of [{ attempt: 3 }, { attempt: 4 }, { attempt: 0 }, { attempt: 2, eventAttempt: 1 },
    { changeBeforeWrite: true }, { run: { status: 'in_progress' } }, { run: { conclusion: 'success' } },
    { run: { name: 'Release' } }, { run: { path: '.github/workflows/other.yml' } }]) {
    assert.deepEqual((await exercise(options)).writes, [], JSON.stringify(options));
  }
});

test('a started job, a mixed test failure, a timeout or unknown data blocks every retry', async () => {
  for (const bad of [
    { steps: [{ name: 'npm test', conclusion: 'failure' }] },
    { runner_name: 'GitHub Actions 1' }, { runner_id: 42 }, { steps: undefined },
    { conclusion: 'timed_out' }, { conclusion: null }, { status: 'queued' }, { check_run_url: null },
  ]) {
    const { writes } = await exercise({ jobs: [shortage(), { ...shortage(11), ...bad }] });
    assert.deepEqual(writes, [], JSON.stringify(bad));
  }
  assert.deepEqual((await exercise({ jobs: [] })).writes, []);
});

test('every failure needs the exact annotation, with no other failure annotations', async () => {
  for (const annotations of [[], [annotation('test failed')], [annotation(), annotation('test failed')],
    [{ annotation_level: 'notice', message: MESSAGE }]]) {
    assert.deepEqual((await exercise({ annotations })).writes, []);
  }
  const result = await exercise({ jobs: [shortage(), shortage(11)],
    annotations: id => id === 10 ? [annotation()] : [] });
  assert.deepEqual(result.writes, [], 'checking just the first shortage is insufficient');
});

test('pagination includes a late test failure and unreadable APIs fail closed', async () => {
  const successes = Array.from({ length: 100 }, () => ({ status: 'completed', conclusion: 'success' }));
  const { writes, pages } = await exercise({ jobs: [shortage(), ...successes,
    { ...shortage(99), steps: [{ conclusion: 'failure' }] }] });
  assert.deepEqual(writes, []);
  assert.equal(pages[0].method, 'jobs');
  for (const apiError of ['jobs', 'annotations']) assert.deepEqual((await exercise({ apiError })).writes, []);
});

test('retry workflow has no checkout or PR execution and only Actions write and Checks read', async () => {
  assert.match(workflow, /workflow_run:\n {4}workflows: \[CI\]\n {4}types: \[completed\]/);
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(workflow, /permissions:\n {6}actions: write\n {6}checks: read/);
  assert.match(workflow, /uses: actions\/github-script@[a-f0-9]{40}/);
  assert.ok(!/checkout|download-artifact|secrets\.|head_sha|head_branch|child_process/.test(script));
  assert.equal([...workflow.matchAll(/uses:/g)].length, 1);
  // The grouped retry endpoint also restarts dependents; CI currently has none.
  for (const file of ['ci.yml', 'firefox.yml']) {
    const source = await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');
    assert.ok(!/\bneeds:/.test(source), 'review retry scope when adding CI dependencies');
  }
});
