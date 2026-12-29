// Firefox reuses one origin and browsing context across otherwise independent panel fixtures. Its fake local
// storage must persist on reload, while a different fixture starts with that fixture's own saved state.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fakeChromeSource } from './helpers/chat-panel-fake.js';

function context() {
  const values = new Map();
  return vm.createContext({ structuredClone, setTimeout, clearTimeout, sessionStorage: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  } });
}
const load = (ctx, fixture) => vm.runInContext(fakeChromeSource(fixture), ctx);
const savedAgent = { view: 'agent', id: 'ses_1', scroll: 137 };

test('a fresh Settings fixture does not restore an ended agent from the previous fixture', async () => {
  const ctx = context();
  const previous = { agents: [{ sessionId: 'ses_1' }], agentReads: { ses_1: { ended: true } } };
  load(ctx, previous);
  await ctx.chrome.storage.local.set({ panelLocation: savedAgent });
  // A reload of the same fixture must still exercise the panel's real restore path.
  load(ctx, previous);
  assert.equal(JSON.stringify((await ctx.chrome.storage.local.get()).panelLocation), JSON.stringify(savedAgent));
  const oldStore = ctx.chrome.storage.local;
  load(ctx, { agents: [{ sessionId: 'ses_1' }], settings: { appearance: 'light' } });
  assert.equal((await ctx.chrome.storage.local.get()).panelLocation, undefined);
  await oldStore.set({ panelLocation: savedAgent });
  assert.equal((await ctx.chrome.storage.local.get()).panelLocation, undefined, 'late writes from an old fixture stay isolated');
});

test('a fresh effort fixture uses its selected model without inheriting the last Open agent', async () => {
  const ctx = context();
  load(ctx, { agents: [{ sessionId: 'ses_1' }] });
  await ctx.chrome.storage.local.set({ panelLocation: savedAgent });
  const fixture = { settings: { models: { codex: 'p/model' } }, models: { codex: ['p/model'] },
    efforts: { codex: { 'p/model': { levels: [{ value: 'program-choice' }] } } } };
  load(ctx, fixture);
  assert.equal((await ctx.chrome.storage.local.get()).panelLocation, undefined);
  const reply = await ctx.chrome.runtime.sendMessage({ type: 'chat_models', provider: 'codex' });
  assert.equal(reply.efforts['p/model'].levels[0].value, 'program-choice');
  await ctx.chrome.storage.local.set({ panelLocation: { view: 'chat', id: 'fixture-chat', scroll: 42 } });
  load(ctx, fixture);
  assert.equal((await ctx.chrome.storage.local.get()).panelLocation.id, 'fixture-chat');
});
