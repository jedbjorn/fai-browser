// Choices come from program output, including future/custom words. No installed agent or model completion needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { opencodeModelArgs, parseModelCatalogue, turnCommand } from '../src/chat-providers.js';

const fixture = name => readFile(new URL(`./fixtures/chat-effort/${name}`, import.meta.url), 'utf8');

test('captured Codex catalogue keeps each model\'s own effort strings, descriptions and default', async () => {
  const stdout = await fixture('codex-0.180.0.json');
  const catalogue = parseModelCatalogue('codex', stdout);
  for (const model of JSON.parse(stdout).models.filter(item => item.visibility === 'list')) {
    assert.ok(catalogue.models.includes(model.slug));
    assert.deepEqual(catalogue.efforts[model.slug], { default: model.default_reasoning_level,
      levels: model.supported_reasoning_levels.map(level => ({ value: level.effort, description: level.description })) });
  }
});

test('captured Claude control initialization reports levels per model, without inventing descriptions', async () => {
  const stdout = await fixture('claude-2.1.358.jsonl');
  const catalogue = parseModelCatalogue('claude', stdout);
  for (const model of JSON.parse(stdout).response.response.models) {
    assert.ok(catalogue.models.includes(model.value));
    assert.deepEqual(catalogue.efforts[model.value].levels,
      model.supportedEffortLevels.map(value => ({ value, description: '' })));
    assert.equal(catalogue.efforts[model.resolvedModel], undefined, 'a resolved id is not a listed model value');
  }
});

test('captured supported OpenCode model metadata exposes only the variant ids, including empty variants', async () => {
  const stdout = await fixture('opencode-2.6.3.json');
  const catalogue = parseModelCatalogue('opencode', stdout);
  assert.deepEqual(catalogue.efforts['opencode/deepseek-v4.1-flash-free'].levels.map(level => level.value), ['low', 'high', 'max']);
  assert.equal(catalogue.efforts['opencode/iceman-free'], undefined, 'no variants means no inferred levels');
  assert.ok(catalogue.models.includes('opencode/big-pickle'));
});

test('future words, no levels, unsafe values, and unknown/hidden models require no guessed catalogue', () => {
  const stdout = JSON.stringify({ models: [
    { slug: 'future-model', visibility: 'list', default_reasoning_level: 'ponder', supported_reasoning_levels: [
      { effort: 'ponder', description: 'Words from the program.' }, { effort: '--help', description: 'unsafe' },
      { effort: 'line\nbreak' }, { effort: 'ponder', description: 'duplicate' }] },
    { slug: 'plain-model', visibility: 'list' },
    { slug: 'hidden-model', visibility: 'hide', supported_reasoning_levels: [{ effort: 'secret' }] }] });
  const got = parseModelCatalogue('codex', stdout);
  assert.deepEqual(got.models, ['future-model', 'plain-model']);
  assert.deepEqual(got.efforts, { 'future-model': { default: 'ponder', levels: [{ value: 'ponder', description: 'Words from the program.' }] } });
  const control = models => JSON.stringify({ type: 'control_response', response: { subtype: 'success', response: { models } } });
  const claude = parseModelCatalogue('claude', control([{ value: 'a', supportsEffort: true, supportedEffortLevels: ['ponder'] },
    { value: 'b', supportsEffort: false, supportedEffortLevels: ['secret'] }, { value: 'c', supportsEffort: true }]));
  assert.deepEqual(Object.keys(claude.efforts), ['a']);
  assert.deepEqual(parseModelCatalogue('claude', "  --model <model>  Alias 'a'\n  --effort <level>  Effort (ponder)\n").efforts, {},
    'help is a model-only fallback when per-model control discovery fails');
  const open = parseModelCatalogue('opencode', JSON.stringify({ data: [null, {},
    { providerID: 'p', id: 'a', type: 'chat', variants: [{ id: 'ponder' }, { id: '--help' }, { id: 'hidden', disabled: true }] },
    { providerID: 'p', id: 'b', capabilities: { reasoning: true } }] }));
  assert.deepEqual(open.models, ['p/a', 'p/b']);
  assert.deepEqual(open.efforts, { 'p/a': { default: null, levels: [{ value: 'ponder', description: '' }] } });
  assert.throws(() => parseModelCatalogue('opencode', '{"data":{}}'));

});

const BASE = { text: '[FAI Browser] hello', model: 'p/model', filesDir: '/chat/files', root: '/chat',
  server: { command: '/node', args: ['/mcp.js'] }, tools: [], platform: 'linux' };

test('effort arguments use argv on new and resumed turns; omission preserves the program default', () => {
  for (const provider of ['codex', 'claude', 'opencode']) {
    for (const conversationId of [null, 'conversation']) {
      const args = turnCommand(provider, { ...BASE, conversationId, effort: 'ponder' }).args;
      if (provider === 'codex') assert.ok(args.includes('model_reasoning_effort="ponder"'));
      else if (provider === 'claude') assert.equal(args[args.indexOf('--effort') + 1], 'ponder');
      else assert.equal(args[args.indexOf('-m') + 1], 'p/model#ponder');
      assert.deepEqual(turnCommand(provider, { ...BASE, conversationId }).args,
        turnCommand(provider, { ...BASE, conversationId, effort: null }).args);
    }
    for (const effort of ['--help', 'line\nbreak', '', 3]) assert.throws(() => turnCommand(provider, { ...BASE, effort }));
  }
  assert.ok(turnCommand('codex', { ...BASE, effort: 'a"b' }).args.includes('model_reasoning_effort="a\\"b"'));
});

test('production source never adds a literal model or effort name from the captured or synthetic catalogues', async () => {
  const { readdir } = await import('node:fs/promises');
  const baseline = JSON.parse(await fixture('literal-baseline.json'));
  const words = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'ponder', 'reflect', 'custom-variant']);
  const codex = JSON.parse(await fixture('codex-0.180.0.json'));
  for (const model of codex.models) {
    words.add(model.slug);
    for (const level of model.supported_reasoning_levels ?? []) words.add(level.effort);
  }
  for (const model of JSON.parse(await fixture('claude-2.1.358.jsonl')).response.response.models) {
    words.add(model.value);
    words.add(model.resolvedModel);
    for (const value of model.supportedEffortLevels ?? []) words.add(value);
  }
  for (const model of JSON.parse(await fixture('opencode-2.6.3.json')).data) {
    words.add(`${model.providerID}/${model.id}`);
    for (const variant of model.variants) words.add(variant.id);
  }
  const root = new URL('../', import.meta.url);
  const failures = [];
  async function check(dir) {
    const entries = await readdir(new URL(dir, root), { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      const path = `${dir}/${entry.name}`;
      // Installed dependencies (scripts/firefox-tools/node_modules) are not FAI's source.
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') await check(path); }
      else if (/\.(?:[cm]?js|ts|html|css)$/.test(entry.name)) {
        const source = await readFile(new URL(path, root), 'utf8');
        for (const word of words) {
          const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const count = [...source.matchAll(new RegExp(`(['"\x60])${escaped}\\1`, 'g'))].length;
          if (count > (baseline[path]?.[word] ?? 0)) failures.push(`${path}: literal ${JSON.stringify(word)} (${count})`);
        }
      }
    }
  }
  for (const dir of ['src', 'extension', 'scripts', 'integrations', 'tasks', 'skills']) await check(dir);
  assert.deepEqual(failures, [], 'Get model and effort values from the program, not a source literal. Baseline exceptions are documented beside the captures.');
});

test('OpenCode 2 variant selection is a single argv value', () => {
  assert.deepEqual(opencodeModelArgs('p/model', 'ponder'), ['-m', 'p/model#ponder']);
  assert.deepEqual(opencodeModelArgs('p/model', null), ['-m', 'p/model']);
});
