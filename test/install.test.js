import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WINDOWS } from './helpers/platform.js';
import { pathToFileURL } from 'node:url';
import { MCP_ENTRY, OPENCODE_PLUGIN_SOURCE, SKILL_SOURCE, TASKS_SOURCE, applyPlan, claudeAddCommandWindows, planInstall,
  refreshUserSkills, runInstall, stampedSkill, taskGuides, commandRunner, claudeAddArgs } from '../src/install.js';
import { ALWAYS_LOAD_META, TOOLS } from '../src/mcp.js';

const CLI = resolve(import.meta.dirname, '..', 'src', 'cli.js');
const NODE = process.execPath;

async function sandbox(t) {
  // realpath: macOS's tmpdir is a symlink (/var -> /private/var), and the CLI reports real paths.
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'fai-install-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(home);
  await mkdir(project);
  const install = (args, env = {}) => {
    const child = spawnSync(NODE, [CLI, 'install', ...args], {
      cwd: project,
      encoding: 'utf8',
      // USERPROFILE: Node's homedir() on Windows (HOME elsewhere); SystemRoot: what node itself needs there.
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...env },
    });
    const lines = child.stdout.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `one JSON line expected: ${child.stdout}${child.stderr}`);
    return { code: child.status, json: JSON.parse(lines[0]), stderr: child.stderr };
  };
  return { root, home, project, install };
}

const read = path => readFileSync(path, 'utf8');
const backups = dir => readdirSync(dir).filter(name => name.includes('.bak-'));

test('archive install copies task guides when the skill tasks symlink was extracted as a text file', async t => {
  const { root, project } = await sandbox(t);
  const source = resolve(import.meta.dirname, '..');
  const archive = join(root, 'archive');
  await mkdir(join(archive, 'src'), { recursive: true });
  for (const file of ['package.json', 'src/install.js', 'src/paths.js', 'src/opencode-plugin.js', 'src/pi-wake.js', 'src/wake-templates.js']) {
    await copyFile(join(source, file), join(archive, file));
  }
  await cp(SKILL_SOURCE, join(archive, 'skills', 'fai-browser'), {
    recursive: true, filter: path => path !== join(SKILL_SOURCE, 'tasks'),
  });
  await cp(TASKS_SOURCE, join(archive, 'tasks'), { recursive: true });
  await writeFile(join(archive, 'skills', 'fai-browser', 'tasks'), '../../tasks');
  const { planInstall, applyPlan } = await import(pathToFileURL(join(archive, 'src', 'install.js')).href);
  for (const partial of [false, true]) {
    for (const host of ['claude', 'codex', 'opencode']) {
      await t.test(`${host}: ${partial ? 'retry old partial install' : 'fresh install'}`, async () => {
        const home = join(root, `${host}-${partial}`);
        const options = { host, scope: 'user', home, cwd: project, env: {} };
        const skill = join(home, host === 'claude' ? '.claude' : '.agents', 'skills', 'fai-browser');
        if (partial) {
          // The old installer wrote these before failing to create tasks/flights/SKILL.md with ENOTDIR.
          await mkdir(skill, { recursive: true });
          await writeFile(join(skill, 'SKILL.md'), stampedSkill(read(join(SKILL_SOURCE, 'SKILL.md'))));
          await writeFile(join(skill, 'tasks'), '../../tasks');
        }
        const plan = planInstall(options);
        if (partial) assert.equal(read(join(skill, 'tasks')), '../../tasks', 'planning does not change disk');
        await applyPlan(plan);
        assert.ok(lstatSync(join(skill, 'tasks')).isDirectory());
        for (const guide of taskGuides()) {
          assert.equal(read(join(skill, guide)), read(join(source, guide)));
        }
        assert.ok(planInstall(options).writes.every(write => write.action === 'unchanged'));
      });
    }
  }
});

test('partial-install recovery preserves foreign skills, foreign tasks files and tasks symlinks', async t => {
  const { root, home, project } = await sandbox(t);
  const skill = join(home, '.claude', 'skills', 'fai-browser');
  const tasks = join(skill, 'tasks');
  const options = { host: 'claude', scope: 'user', home, cwd: project, env: {} };
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), 'My skill\n');
  await writeFile(tasks, '../../tasks');
  assert.throws(() => planInstall(options), /not installed by fai-browser/);
  assert.equal(read(tasks), '../../tasks');

  await writeFile(join(skill, 'SKILL.md'), stampedSkill(read(join(SKILL_SOURCE, 'SKILL.md'))));
  await writeFile(tasks, 'My task notes\n');
  // Windows can report a child of a regular file as ENOENT during planning; applying must still refuse it.
  await assert.rejects(async () => applyPlan(planInstall(options)));
  assert.equal(read(tasks), 'My task notes\n');

  const external = join(root, 'external-tasks');
  await writeFile(external, '../../tasks');
  await rm(tasks);
  await symlink(external, tasks, 'file');
  await assert.rejects(async () => applyPlan(planInstall(options)));
  assert.ok(lstatSync(tasks).isSymbolicLink());
  assert.equal(read(external), '../../tasks');
});

test('claude project install writes .mcp.json and copies the stamped skill; a rerun changes nothing', async t => {
  const { project, install } = await sandbox(t);
  const first = install(['--host', 'claude']);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(read(join(project, '.mcp.json'))), {
    mcpServers: { 'fai-browser': { type: 'stdio', command: NODE, args: [MCP_ENTRY] } },
  });
  const skill = read(join(project, '.claude', 'skills', 'fai-browser', 'SKILL.md'));
  const lines = skill.split('\n');
  const close = lines.indexOf('---', 1);
  assert.match(lines[close + 1], /^<!-- fai-browser \d+\.\d+\.\d+: re-run "fai-browser install" to update -->$/);
  assert.equal(skill.replace(`${lines[close + 1]}\n`, ''), read(join(SKILL_SOURCE, 'SKILL.md')));
  // The task guides the skill points at are installed beside it, at the same relative path, unstamped.
  assert.deepEqual(taskGuides(), ['tasks/flights/SKILL.md', 'tasks/hotels/SKILL.md']);
  for (const guide of taskGuides()) {
    assert.equal(read(join(project, '.claude', 'skills', 'fai-browser', guide)), read(join(TASKS_SOURCE, '..', guide)), guide);
    assert.ok(skill.includes(`\`${guide}\``), `the main skill points at ${guide}`);
  }

  const second = install(['--host', 'claude']);
  assert.equal(second.code, 0);
  assert.ok(second.json.writes.every(write => write.action === 'unchanged'), JSON.stringify(second.json.writes));
  assert.deepEqual(backups(project), []);
});

test('claude install merges an existing .mcp.json, backs it up and adds FAI_HOME', async t => {
  const { root, project, install } = await sandbox(t);
  const path = join(project, '.mcp.json');
  await writeFile(path, JSON.stringify({ mcpServers: { other: { command: 'x' } }, extra: true }));
  const fai = join(root, 'fai home');
  const result = install(['--host', 'claude'], { FAI_HOME: fai });
  assert.equal(result.code, 0, result.stderr);
  const config = JSON.parse(read(path));
  assert.deepEqual(config.mcpServers.other, { command: 'x' });
  assert.equal(config.extra, true);
  assert.deepEqual(config.mcpServers['fai-browser'].env, { FAI_HOME: fai });
  const [backup] = backups(project);
  assert.match(backup, /^\.mcp\.json\.bak-\d{8}T\d{6}Z$/);
  assert.deepEqual(JSON.parse(read(join(project, backup))).mcpServers, { other: { command: 'x' } });
  assert.equal(result.json.writes[0].backup, join(project, backup));
});

test('claude refuses JSONC and prints the snippet with exit 2', async t => {
  const { project, install } = await sandbox(t);
  const original = '{\n  // my servers\n  "mcpServers": {}\n}\n';
  await writeFile(join(project, '.mcp.json'), original);
  const result = install(['--host', 'claude']);
  assert.equal(result.code, 2);
  assert.equal(result.json.error.code, 'manual_edit_required');
  assert.match(result.json.snippet, /"fai-browser"/);
  assert.match(result.stderr, /"mcpServers"/);
  assert.equal(read(join(project, '.mcp.json')), original);
});

test('claude user scope registers through the CLI and installs the skill in ~/.claude', async t => {
  const { root, home, project, install } = await sandbox(t);
  const env = await fakeClaude(root);
  const result = install(['--host', 'claude', '--scope', 'user'], env);
  assert.equal(result.code, 0, result.stderr);
  const calls = read(join(root, 'claude-calls.jsonl')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls[0], ['mcp', 'remove', '--scope', 'user', 'fai-browser']);
  if (process.platform === 'win32') assert.deepEqual(calls[1], claudeAddArgs(result.json.server));
  else assert.deepEqual(JSON.parse(calls[1].at(-1)), { type: 'stdio', command: NODE, args: [MCP_ENTRY] });
  const entry = JSON.stringify({ type: 'stdio', command: NODE, args: [MCP_ENTRY] });
  if (process.platform === 'win32') {
    // A Windows terminal gets plain `claude mcp add` lines (PowerShell 5.1 drops the quotes inside a JSON argument).
    assert.equal(result.json.command, claudeAddCommandWindows({ command: NODE, args: [MCP_ENTRY] }).trimEnd());
  } else {
    assert.equal(result.json.command, 'claude mcp remove --scope user fai-browser 2>/dev/null; '
      + `claude mcp add-json --scope user fai-browser '${entry}'`);
    assert.match(result.stderr, /every project/);
  }
  assert.ok(read(join(home, '.claude', 'skills', 'fai-browser', 'SKILL.md')).includes('name: fai-browser'));
  assert.deepEqual(readdirSync(project), []);
});

test('claude user scope re-install: the skill is unchanged and the command still removes the old entry first', async t => {
  const { root, home, install } = await sandbox(t);
  const env = await fakeClaude(root);
  const first = install(['--host', 'claude', '--scope', 'user'], env);
  assert.equal(first.code, 0, first.stderr);
  const firstCalls = read(join(root, 'claude-calls.jsonl'));
  // add-json refuses an existing name, so every registration removes first, including after --always-load.
  const again = install(['--host', 'claude', '--scope', 'user', '--always-load'], env);
  if (process.platform === 'win32') {
    // A batch shim cannot pass add-json's quotes; report the failure instead of silently omitting alwaysLoad.
    assert.equal(again.code, 1, again.stderr);
    assert.match(again.json.error.message, /Nothing changed/);
    assert.equal(read(join(root, 'claude-calls.jsonl')), firstCalls, 'refusal never invokes the shim');
    return;
  }
  assert.equal(again.code, 0, again.stderr);
  const entry = JSON.stringify({ type: 'stdio', command: NODE, args: [MCP_ENTRY], alwaysLoad: true });
  assert.equal(again.json.command, 'claude mcp remove --scope user fai-browser 2>/dev/null; '
    + `claude mcp add-json --scope user fai-browser '${entry}'`);
  assert.ok(again.json.writes.every(write => write.action === 'unchanged'), JSON.stringify(again.json.writes));
  assert.deepEqual(backups(join(home, '.claude', 'skills', 'fai-browser')), []);
});

test('claude: --always-load writes alwaysLoad with a backup; the default leaves the key out again', async t => {
  const { project, install } = await sandbox(t);
  const path = join(project, '.mcp.json');
  const plain = { type: 'stdio', command: NODE, args: [MCP_ENTRY] };
  await writeFile(path, JSON.stringify({ mcpServers: { 'fai-browser': plain } }));
  const unchanged = install(['--host', 'claude']);
  assert.equal(unchanged.json.writes[0].action, 'unchanged');
  const eager = install(['--host', 'claude', '--always-load']);
  assert.equal(eager.code, 0, eager.stderr);
  assert.equal(eager.json.writes[0].action, 'update');
  assert.equal(JSON.parse(read(path)).mcpServers['fai-browser'].alwaysLoad, true);
  assert.deepEqual(JSON.parse(read(join(project, backups(project)[0]))).mcpServers['fai-browser'], plain);
  const back = install(['--host', 'claude']);
  assert.equal(back.code, 0, back.stderr);
  assert.deepEqual(JSON.parse(read(path)).mcpServers['fai-browser'], plain);
});

test('--always-load is refused for codex and opencode, whose configs have no per-server loading option', async t => {
  const { home, project, install } = await sandbox(t);
  for (const host of ['codex', 'opencode']) {
    const result = install(['--host', host, '--always-load']);
    assert.equal(result.code, 1);
    assert.equal(result.json.error.code, 'invalid_options');
    assert.match(result.json.error.message, /--host claude only/);
  }
  assert.deepEqual(readdirSync(project), []);
  assert.deepEqual(readdirSync(home), []);
});

test('the server marks only its loop to load eagerly (Claude Code _meta anthropic/alwaysLoad)', () => {
  const eager = TOOLS.filter(tool => tool._meta?.[ALWAYS_LOAD_META] === true).map(tool => tool.name);
  assert.deepEqual(eager, ['fai_browser_open', 'fai_browser_act', 'fai_browser_observe']);
  assert.equal(ALWAYS_LOAD_META, 'anthropic/alwaysLoad');
});

test('codex install appends one managed block, is idempotent and refuses a foreign entry without --force', async t => {
  const { home, project, install } = await sandbox(t);
  const config = join(home, '.codex', 'config.toml');
  await mkdir(join(home, '.codex'));
  await writeFile(config, 'model = "gpt-5"\n');
  const result = install(['--host', 'codex']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(read(config), [
    'model = "gpt-5"',
    '',
    '# fai-browser (managed by `fai-browser install --host codex`)',
    '[mcp_servers.fai-browser]',
    `command = ${JSON.stringify(NODE)}`,
    `args = [${JSON.stringify(MCP_ENTRY)}]`,
    'startup_timeout_sec = 20',
    'tool_timeout_sec = 120',
    '# Required for `codex exec`, which cannot answer approval prompts:',
    'default_tools_approval_mode = "approve"',
    '',
  ].join('\n'));
  assert.ok(read(join(project, '.agents', 'skills', 'fai-browser', 'SKILL.md')).includes('fai_browser_open'));
  assert.ok(read(join(project, '.agents', 'skills', 'fai-browser', 'tasks', 'flights', 'SKILL.md')).includes('Top flights'));
  assert.equal(backups(join(home, '.codex')).length, 1);

  const again = install(['--host', 'codex']);
  assert.ok(again.json.writes.every(write => write.action === 'unchanged'));
  assert.equal(backups(join(home, '.codex')).length, 1);

  await writeFile(config, 'model = "gpt-5"\n\n[mcp_servers.fai-browser]\ncommand = "old"\n\n[profiles.x]\na = 1\n');
  const refused = install(['--host', 'codex']);
  assert.equal(refused.code, 2);
  assert.match(refused.json.snippet, /\[mcp_servers\.fai-browser\]/);
  const forced = install(['--host', 'codex', '--force', '--scope', 'user']);
  assert.equal(forced.code, 0, forced.stderr);
  const text = read(config);
  assert.doesNotMatch(text, /command = "old"/);
  assert.match(text, /\[profiles\.x\]\na = 1/);
  assert.equal(text.match(/\[mcp_servers\.fai-browser\]/g).length, 1);
  assert.ok(read(join(home, '.agents', 'skills', 'fai-browser', 'SKILL.md')).length > 100);

  // FAI's own managed block from an earlier node or checkout path is replaced without --force.
  await writeFile(config, read(config).replace(`command = ${JSON.stringify(NODE)}`, 'command = "C:\\\\old\\\\node.exe"'));
  assert.match(read(config), /old/);
  const moved = install(['--host', 'codex']);
  assert.equal(moved.code, 0, moved.stderr);
  assert.doesNotMatch(read(config), /old\\\\node/);
  assert.equal(read(config).match(/\[mcp_servers\.fai-browser\]/g).length, 1);
  assert.equal(read(config).match(/# fai-browser \(managed/g).length, 1);
});

test('codex honours CODEX_HOME', async t => {
  const { root, install } = await sandbox(t);
  const codexHome = join(root, 'codex-home');
  const result = install(['--host', 'codex'], { CODEX_HOME: codexHome });
  assert.equal(result.code, 0, result.stderr);
  assert.match(read(join(codexHome, 'config.toml')), /^# fai-browser/);
});

test('opencode project and user installs write the local MCP entry', async t => {
  const { home, project, install } = await sandbox(t);
  const result = install(['--host', 'opencode']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(read(join(project, 'opencode.json'))), {
    $schema: 'https://opencode.ai/config.json',
    mcp: { 'fai-browser': { type: 'local', command: [NODE, MCP_ENTRY], enabled: true } },
  });
  assert.ok(read(join(project, '.agents', 'skills', 'fai-browser', 'SKILL.md')).length > 100);
  assert.ok(read(join(project, '.agents', 'skills', 'fai-browser', 'tasks', 'flights', 'SKILL.md')).length > 100);
  const user = install(['--host', 'opencode', '--scope', 'user', '--command-name']);
  assert.equal(user.code, 0, user.stderr);
  const config = JSON.parse(read(join(home, '.config', 'opencode', 'opencode.json')));
  assert.deepEqual(config.mcp['fai-browser'].command, ['fai-browser-mcp']);

  await writeFile(join(project, 'opencode.jsonc'), '{}');
  const refused = install(['--host', 'opencode']);
  assert.equal(refused.code, 2);
});

test('opencode installs FAI\'s wake plugin beside its config (project and user), marker-guarded, idempotent', async t => {
  const { home, project, install } = await sandbox(t);
  const source = read(OPENCODE_PLUGIN_SOURCE);
  assert.match(source, /^\/\/ fai-browser-opencode-plugin v1\n/);
  const pluginAt = join(project, '.opencode', 'plugins', 'fai-browser.js');

  const dry = install(['--host', 'opencode', '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.ok(dry.json.writes.some(write => write.path === pluginAt && write.action === 'create'));
  assert.equal(existsSync(pluginAt), false);

  const first = install(['--host', 'opencode']);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(read(pluginAt), source);
  const again = install(['--host', 'opencode']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.json.writes.find(write => write.path === pluginAt).action, 'unchanged');

  // An older FAI plugin is updated; a foreign file is refused without --force (and backed up with it).
  await writeFile(pluginAt, '// fai-browser-opencode-plugin v0\nexport const Old = async () => ({});\n');
  assert.equal(install(['--host', 'opencode']).json.writes.find(write => write.path === pluginAt).action, 'update');
  assert.equal(read(pluginAt), source);
  await writeFile(pluginAt, 'export const Mine = async () => ({});\n');
  const refused = install(['--host', 'opencode']);
  assert.equal(refused.code, 2);
  assert.match(refused.json.error.message, /not FAI Browser's OpenCode plugin/);
  assert.equal(read(pluginAt), 'export const Mine = async () => ({});\n');
  const forced = install(['--host', 'opencode', '--force']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(read(pluginAt), source);
  assert.equal(backups(join(project, '.opencode', 'plugins')).length, 1);

  // --link: a relative symlink to the checkout's plugin.
  const linked = install(['--host', 'opencode', '--link']);
  assert.equal(linked.code, 0, linked.stderr);
  assert.ok(lstatSync(pluginAt).isSymbolicLink());
  assert.equal(realpathSync(pluginAt), realpathSync(OPENCODE_PLUGIN_SOURCE));
  assert.equal(install(['--host', 'opencode', '--link']).json.writes.find(write => write.path === pluginAt).action, 'unchanged');

  // User scope: ~/.config/opencode/plugins/, the directory of the opencode.json it registers in; the updater refreshes it.
  const userPlugin = join(home, '.config', 'opencode', 'plugins', 'fai-browser.js');
  const user = install(['--host', 'opencode', '--scope', 'user']);
  assert.equal(user.code, 0, user.stderr);
  assert.equal(read(userPlugin), source);
  await writeFile(userPlugin, '// fai-browser-opencode-plugin v0\n');
  const refreshed = await refreshUserSkills({ home, env: {} });
  assert.deepEqual(refreshed.find(item => item.path === userPlugin), { host: 'opencode', path: userPlugin, writes: 1 });
  assert.equal(read(userPlugin), source);
  await writeFile(userPlugin, '// mine\n');
  await refreshUserSkills({ home, env: {} });
  assert.equal(read(userPlugin), '// mine\n', 'a foreign plugin file is never refreshed');
});

test('--dry-run lists writes without touching disk; --link symlinks the skill', async t => {
  const { project, install } = await sandbox(t);
  const dry = install(['--host', 'claude', '--dry-run']);
  assert.equal(dry.code, 0);
  assert.deepEqual(dry.json.writes.map(write => write.action), ['create', 'create', 'create', 'create']);
  assert.equal(dry.json.writes[2].path, join(project, '.claude', 'skills', 'fai-browser', 'tasks', 'flights', 'SKILL.md'));
  assert.equal(dry.json.writes[3].path, join(project, '.claude', 'skills', 'fai-browser', 'tasks', 'hotels', 'SKILL.md'));
  assert.equal(dry.json.writes[0].path, join(project, '.mcp.json'));
  assert.match(dry.json.writes[0].content, /"fai-browser"/);
  assert.deepEqual(readdirSync(project), []);

  const linked = install(['--host', 'claude', '--link']);
  assert.equal(linked.code, 0, linked.stderr);
  const target = join(project, '.claude', 'skills', 'fai-browser');
  assert.ok(lstatSync(target).isSymbolicLink());
  assert.equal(realpathSync(target), realpathSync(SKILL_SOURCE));
  assert.ok(!readlinkSync(target).startsWith('/'), 'relative link');
  assert.ok(existsSync(join(target, 'tasks', 'flights', 'SKILL.md')), 'the guide resolves through the linked skill');
  assert.ok(existsSync(join(target, 'tasks', 'hotels', 'SKILL.md')), 'the hotels guide too');
  const again = install(['--host', 'claude']);
  assert.ok(again.json.writes.every(write => write.action === 'unchanged'), 'a link to the source is left alone');
  const bad = install(['--host', 'cursor']);
  assert.equal(bad.code, 1);
});

test('uninstall --host undoes the user-scope registrations and leaves foreign entries alone', async t => {
  const { home, install } = await sandbox(t);
  await mkdir(join(home, '.codex'));
  await writeFile(join(home, '.codex', 'config.toml'), 'model = "gpt-5"\n');
  await mkdir(join(home, '.config', 'opencode'), { recursive: true });
  await writeFile(join(home, '.config', 'opencode', 'opencode.json'), '{"theme":"dark"}\n');
  assert.equal(install(['--host', 'codex', '--scope', 'user']).code, 0);
  assert.equal(install(['--host', 'opencode', '--scope', 'user']).code, 0);
  const { unregisterHost } = await import('../src/install.js');
  const calls = [];
  const run = (file, args) => calls.push([file, ...args]);
  await mkdir(join(home, '.claude', 'skills', 'fai-browser'), { recursive: true });
  await writeFile(join(home, '.claude', 'skills', 'fai-browser', 'SKILL.md'), 'mine, no marker\n');
  const claude = await unregisterHost('claude', { home, env: {}, claudePath: '/bin/claude', run });
  assert.deepEqual(calls, [['/bin/claude', 'mcp', 'remove', '--scope', 'user', 'fai-browser']]);
  assert.deepEqual(claude.kept, [join(home, '.claude', 'skills', 'fai-browser')]);
  const codex = await unregisterHost('codex', { home, env: {}, run });
  assert.equal(read(join(home, '.codex', 'config.toml')), 'model = "gpt-5"\n');
  assert.equal(codex.removed.length, 2);
  assert.ok(!existsSync(join(home, '.agents', 'skills', 'fai-browser')));
  assert.ok(backups(join(home, '.codex')).length >= 1);
  const opencode = await unregisterHost('opencode', { home, env: {}, run });
  assert.deepEqual(JSON.parse(read(join(home, '.config', 'opencode', 'opencode.json'))).mcp, {});
  assert.ok(!existsSync(join(home, '.config', 'opencode', 'plugins', 'fai-browser.js')));
  assert.equal(opencode.removed.length, 2);
  // A hand-written Codex table is not FAI's to remove.
  await writeFile(join(home, '.codex', 'config.toml'), '[mcp_servers.fai-browser]\ncommand = "mine"\n');
  const foreign = await unregisterHost('codex', { home, env: {}, run });
  assert.match(foreign.kept[0], /not written by FAI/);
  assert.match(read(join(home, '.codex', 'config.toml')), /mine/);
  // Nothing registered and no Claude Code on PATH: nothing to say.
  assert.deepEqual(await unregisterHost('claude', { home, env: {}, claudePath: null, run }), { host: 'claude', removed: [], kept: [join(home, '.claude', 'skills', 'fai-browser')] });
});

test('install defaults to user scope only from the package root and reports visibility', async t => {
  const { home, project } = await sandbox(t);
  const root = resolve(import.meta.dirname, '..');
  for (const host of ['claude', 'codex', 'opencode', 'pi']) {
    for (const [cwd, scope, expected] of [[root, undefined, 'user'], [root, 'project', 'project'],
      [project, undefined, 'project']]) {
      let output = '';
      const code = await runInstall({ host, scope, 'dry-run': true }, { cwd, home, env: {},
        stdout: { write: text => { output += text; } }, stderr: { write() {} } });
      assert.equal(code, 0, output);
      const plan = JSON.parse(output);
      assert.equal(plan.scope, expected, `${host}: ${cwd}, ${scope}`);
      assert.ok(plan.notes.some(note => note.includes(expected === 'user' ? 'every project' : project === cwd ? project : root)));
    }
  }
});

test('install runs Claude user registration, including always-load, and reports a failed registration', async t => {
  const { home, project } = await sandbox(t);
  const calls = [];
  let output = '';
  const deps = { cwd: project, home, env: {}, claudePath: '/fake/claude',
    run: (file, args) => calls.push([file, ...args]),
    stdout: { write: text => { output += text; } }, stderr: { write() {} } };
  assert.equal(await runInstall({ host: 'claude', scope: 'user', 'always-load': true }, deps), 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['/fake/claude', 'mcp', 'remove', '--scope', 'user', 'fai-browser']);
  assert.equal(calls[1][2], 'add-json');
  assert.equal(JSON.parse(calls[1].at(-1)).alwaysLoad, true);
  output = '';
  assert.equal(await runInstall({ host: 'claude', scope: 'user' }, { ...deps, claudePath: null }), 1);
  assert.match(output, /Claude Code command not found/);
});

async function fakeClaude(root, platform = process.platform) {
  const bin = join(root, 'bin');
  await mkdir(bin);
  const windows = platform === 'win32';
  const dump = join(root, 'claude-args.cjs');
  await writeFile(dump, `require('node:fs').appendFileSync(${JSON.stringify(join(root, 'claude-calls.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  // Match npm's shim: forward every argument to Node, rather than merely returning success.
  const script = windows ? `@ECHO off\r\n"${process.execPath}" "${dump}" %*\r\n`
    : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(dump)} "$@"\n`;
  await writeFile(join(bin, windows ? 'claude.cmd' : 'claude'), script, { mode: 0o755 });
  return { PATH: bin };
}


test('Windows batch registration and re-install work with only the shim on PATH', async t => {
  const { root, home, project } = await sandbox(t);
  const env = { ...await fakeClaude(root, 'win32'), SystemRoot: 'C:\\Windows' };
  assert.equal(read(join(root, 'bin', 'claude.cmd')), `@ECHO off\r\n"${process.execPath}" "${join(root, 'claude-args.cjs')}" %*\r\n`);
  const calls = [];
  const run = commandRunner({ platform: 'win32', env, exec: (file, args, options) => {
    // Model the Windows child with no ComSpec and no cmd.exe on PATH.
    assert.equal(options.shell, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(options.env, env);
    assert.deepEqual(args, []);
    const parts = [...file.matchAll(/"([^"\r\n]*)"/g)].map(match => match[1]);
    assert.match(parts.shift(), /claude\.cmd$/i);
    const child = spawnSync(process.execPath, [join(root, 'claude-args.cjs'), ...parts], {
      env: options.env, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(child.status, 0, child.stderr);
    calls.push(parts);
  } });
  let output = '';
  const deps = { platform: 'win32', env, home, cwd: project, claudePath: join(root, 'bin', 'claude.cmd'), run,
    stdout: { write: text => { output += text; } }, stderr: { write() {} } };
  for (let round = 0; round < 2; round++) {
    output = '';
    assert.equal(await runInstall({ host: 'claude', scope: 'user' }, deps), 0, output);
    const server = JSON.parse(output).server;
    assert.deepEqual(calls[round * 2], ['mcp', 'remove', '--scope', 'user', 'fai-browser']);
    assert.deepEqual(calls[round * 2 + 1], claudeAddArgs(server));
  }
  assert.deepEqual(read(join(root, 'claude-calls.jsonl')).trim().split('\n').map(line => JSON.parse(line)), calls);
  const before = calls.length;
  output = '';
  assert.equal(await runInstall({ host: 'claude', scope: 'user', 'always-load': true }, deps), 1);
  assert.equal(calls.length, before, 'refusal never removes a working entry');
  assert.match(output, /Nothing changed/);
});

test('Windows native Claude executable preserves alwaysLoad without shell quoting', async t => {
  const { home, project } = await sandbox(t);
  const calls = [];
  const env = { PATH: '', SystemRoot: 'C:\\Windows' };
  const run = commandRunner({ platform: 'win32', env, exec: (file, args, options) => {
    assert.equal(options.shell, undefined);
    assert.equal(options.env, env);
    calls.push({ file, args });
  } });
  let output = '';
  assert.equal(await runInstall({ host: 'claude', scope: 'user', 'always-load': true }, {
    platform: 'win32', env, home, cwd: project, claudePath: 'C:\\Claude\\claude.exe', run,
    stdout: { write: text => { output += text; } }, stderr: { write() {} },
  }), 0, output);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[1], 'remove');
  assert.deepEqual(calls[1].args.slice(0, 5), ['mcp', 'add-json', '--scope', 'user', 'fai-browser']);
  assert.equal(JSON.parse(calls[1].args[5]).alwaysLoad, true);
});

const PI_EXTENSION_PATH = resolve(import.meta.dirname, '..', 'integrations', 'pi', 'fai-browser.js');

test('pi project install writes the stamped loader and the shared skill; a rerun changes nothing', { skip: WINDOWS }, async t => {
  const { project, install } = await sandbox(t);
  const first = install(['--host', 'pi']);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /restart pi \(or run \/reload\)/);
  assert.match(first.stderr, /trust the project/);
  const loader = read(join(project, '.pi', 'extensions', 'fai-browser.js'));
  const lines = loader.trimEnd().split('\n');
  assert.match(lines[0], /^\/\/ fai-browser \d+\.\d+\.\d+ \(managed by `fai-browser install --host pi`\): re-run install to update$/);
  assert.equal(lines[1], "import { VERSION } from '@earendil-works/pi-coding-agent';");
  assert.equal(lines[2], `import activate from ${JSON.stringify(pathToFileURL(PI_EXTENSION_PATH).href)};`);
  const options = JSON.parse(/^export default pi => activate\(pi, (\{.*\}), \{ version: VERSION \}\);$/.exec(lines[3])[1]);
  assert.deepEqual(options, { command: NODE, args: [MCP_ENTRY] });
  assert.ok(existsSync(join(project, '.agents', 'skills', 'fai-browser', 'SKILL.md')));
  const second = install(['--host', 'pi']);
  assert.ok(second.json.writes.every(write => write.action === 'unchanged'), JSON.stringify(second.json.writes));
  assert.deepEqual(backups(join(project, '.pi', 'extensions')), []);
});

test('pi user install honours PI_CODING_AGENT_DIR and FAI_HOME; --command-name; --always-load is refused', { skip: WINDOWS }, async t => {
  const { root, home, install } = await sandbox(t);
  const user = install(['--host', 'pi', '--scope', 'user']);
  assert.equal(user.code, 0, user.stderr);
  assert.ok(existsSync(join(home, '.pi', 'agent', 'extensions', 'fai-browser.js')));
  assert.ok(existsSync(join(home, '.agents', 'skills', 'fai-browser', 'SKILL.md')));

  const agentDir = join(root, 'pi-agent');
  const custom = install(['--host', 'pi', '--scope', 'user', '--command-name'], { PI_CODING_AGENT_DIR: agentDir,
    FAI_HOME: '/data/fai' });
  assert.equal(custom.code, 0, custom.stderr);
  const loader = read(join(agentDir, 'extensions', 'fai-browser.js'));
  assert.match(loader, /activate\(pi, \{"command":"fai-browser-mcp","args":\[\],"env":\{"FAI_HOME":"\/data\/fai"\}\}, \{ version: VERSION \}\);/);

  // A project install next to the user loader (or the other way round) says pi would load both.
  const both = install(['--host', 'pi']);
  assert.equal(both.code, 0);
  assert.match(both.stderr, /is a fai-browser loader too: pi would load both/);

  const always = install(['--host', 'pi', '--always-load']);
  assert.equal(always.code, 1);
  assert.match(always.json.error.message, /--always-load applies to --host claude only/);
});

test('pi: a foreign loader needs --force and a backup; a stamped loader is regenerated without one', { skip: WINDOWS }, async t => {
  const { project, install } = await sandbox(t);
  const dir = join(project, '.pi', 'extensions');
  const path = join(dir, 'fai-browser.js');
  await mkdir(dir, { recursive: true });
  await writeFile(path, 'export default () => {};\n');
  const refused = install(['--host', 'pi']);
  assert.equal(refused.code, 2);
  assert.equal(read(path), 'export default () => {};\n');
  const forced = install(['--host', 'pi', '--force']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(read(path), /managed by `fai-browser install --host pi`/);
  assert.equal(backups(dir).length, 1);

  await writeFile(path, read(path).replace(JSON.stringify(NODE), JSON.stringify('/old/node')));
  const updated = install(['--host', 'pi']);
  assert.equal(updated.code, 0);
  assert.equal(updated.json.writes[0].action, 'update');
  assert.ok(read(path).includes(JSON.stringify(NODE)));
  assert.equal(backups(dir).length, 1, 'regenerating a loader of ours makes no backup');
});

test('pi: a path pi would interpolate is refused with the snippet', { skip: WINDOWS }, async () => {
  const { planInstall, InstallError } = await import('../src/install.js');
  const refusedWith = pattern => error => error instanceof InstallError && error.exitCode === 2
    && pattern.test(error.message) && error.snippet.includes('activate');
  assert.throws(() => planInstall({ host: 'pi', cwd: '/tmp/x', home: '/tmp/h', env: {}, execPath: '/opt/$weird/node' }),
    refusedWith(/interpolate/));
  assert.throws(() => planInstall({ host: 'pi', cwd: '/tmp/x', home: '/tmp/h', env: { FAI_HOME: '/data/${X}' },
    execPath: '/usr/bin/node' }), refusedWith(/interpolate/), 'FAI_HOME is checked too');
});

test('detectHosts: pi needs its agent directory as well as a pi on PATH (Debian ships an unrelated pi)', { skip: WINDOWS }, async t => {
  const { detectHosts } = await import('../src/install.js');
  const root = await mkdtemp(join(tmpdir(), 'fai-detect-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const home = join(root, 'home');
  await mkdir(home);
  const env = { PATH: bin };
  assert.deepEqual(detectHosts({ env, home }).map(item => item.host), [], 'a bare pi on PATH is not the coding agent');
  await mkdir(join(home, '.pi', 'agent'), { recursive: true });
  assert.deepEqual(detectHosts({ env, home }).map(item => item.host), ['pi']);
  assert.deepEqual(detectHosts({ env: { PATH: bin, PI_CODING_AGENT_DIR: join(root, 'nope') }, home }), []);
});

test('refreshUserSkills rewrites a stamped user pi loader with the new node path and keeps its options', { skip: WINDOWS }, async t => {
  const { refreshUserSkills, piLoader } = await import('../src/install.js');
  const root = await mkdtemp(join(tmpdir(), 'fai-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const path = join(home, '.pi', 'agent', 'extensions', 'fai-browser.js');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, piLoader({ command: '/old/node', args: [MCP_ENTRY], env: { FAI_HOME: '/data/fai' } }));
  const refreshed = await refreshUserSkills({ home, env: {}, execPath: '/new/node' });
  assert.deepEqual(refreshed.filter(item => item.host === 'pi'), [{ host: 'pi', path, writes: 1 }]);
  assert.match(read(path), /\{"command":"\/new\/node","args":\[[^\]]+\],"env":\{"FAI_HOME":"\/data\/fai"\}\}/);

  // A November loader has no version argument; updates retain its command-name and home choices too.
  const legacy = piLoader({ command: 'fai-browser-mcp', args: [], env: { FAI_HOME: '/data/fai' } })
    .replace("import { VERSION } from '@earendil-works/pi-coding-agent';\n", '')
    .replace(', { version: VERSION }', '');
  await writeFile(path, legacy);
  assert.equal((await refreshUserSkills({ home, env: {}, execPath: '/new/node' })).filter(item => item.host === 'pi').length, 1);
  assert.match(read(path), /"command":"fai-browser-mcp","args":\[\],"env":\{"FAI_HOME":"\/data\/fai"\}/);
  assert.match(read(path), /version: VERSION/);

  // A foreign file at the same path is never touched.
  await writeFile(path, 'export default () => {};\n');
  const again = await refreshUserSkills({ home, env: {}, execPath: '/new/node' });
  assert.deepEqual(again.filter(item => item.host === 'pi'), []);
  assert.equal(read(path), 'export default () => {};\n');
});

test('pi uninstall removes only a stamped user loader and leaves OpenCode registered', async t => {
  const { root, home, project } = await sandbox(t);
  const { unregisterHost } = await import('../src/install.js');
  const agentDir = join(root, 'agent');
  const options = { host: 'pi', scope: 'user', home, cwd: project, env: { PI_CODING_AGENT_DIR: agentDir } };
  await applyPlan(planInstall(options));
  await applyPlan(planInstall({ ...options, host: 'opencode' }));
  const config = join(home, '.config', 'opencode', 'opencode.json');
  const before = read(config);
  const loader = join(agentDir, 'extensions', 'fai-browser.js');
  const removed = await unregisterHost('pi', options);
  assert.ok(removed.removed.includes(loader));
  assert.equal(existsSync(loader), false);
  assert.equal(read(config), before);
  await writeFile(loader, 'export default () => {};\n');
  assert.ok((await unregisterHost('pi', options)).kept.includes(loader));
  assert.equal(read(loader), 'export default () => {};\n');
});

test('pi agent directory follows pi 1.4 defaults, tilde expansion and file URLs', async t => {
  const { root, home } = await sandbox(t);
  const { piAgentDir } = await import('../src/install.js');
  assert.equal(piAgentDir({}, home), join(home, '.pi', 'agent'));
  assert.equal(piAgentDir({ PI_CODING_AGENT_DIR: '~' }, home), home);
  assert.equal(piAgentDir({ PI_CODING_AGENT_DIR: '~/pi-agent' }, home), join(home, 'pi-agent'));
  assert.equal(piAgentDir({ PI_CODING_AGENT_DIR: pathToFileURL(root).href }, home), root);
});

test('review 2: an explicit home never refreshes an inherited custom pi directory', async t => {
  const { root, home } = await sandbox(t);
  const { piLoader } = await import('../src/install.js');
  const dir = join(root, 'other-agent', 'extensions');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'fai-browser.js');
  const original = piLoader({ command: '/old/node', args: [] });
  await writeFile(path, original);
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'other-agent');
  try { await refreshUserSkills({ home }); }
  finally {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
  }
  assert.equal(read(path), original);
});
test('review 6: a foreign extension in the other scope is not called a managed loader', async t => {
  const { home, project } = await sandbox(t);
  const dir = join(home, '.pi', 'agent', 'extensions');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'fai-browser.js'), 'export default () => {};');
  const plan = planInstall({ host: 'pi', cwd: project, home, env: {} });
  assert.ok(!plan.notes.some(note => note.includes('loader too')));
});
