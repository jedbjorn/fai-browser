// A pi extension for test/pi-host.test.js only: registers pi's built-in faux provider (provider `faux`, model `faux-1`,
// no API key, no network) with scripted answers, and records each model call to $FAUX_LOG as one JSON line. A user
// message containing CALLSTATUS makes the model call mcp__fai_browser__fai_browser_status once; anything else gets a
// short text answer. Loaded by pi with `-e`; `@earendil-works/pi-ai` resolves to pi's own copy.
import { setTimeout as delay } from 'node:timers/promises';
import { VERSION } from '@earendil-works/pi-coding-agent';
import { appendFileSync, existsSync } from 'node:fs';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';

const textOf = message => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(part => part?.text ?? '').join('') : '';
};

export default function piFaux(pi) {
  const log = entry => {
    if (process.env.FAUX_LOG) appendFileSync(process.env.FAUX_LOG, `${JSON.stringify(entry)}\n`);
  };
  pi.on('session_start', event => log({ event: 'session_start', reason: event.reason, version: VERSION }));
  pi.on('input', event => log({ event: 'input', source: event.source, text: event.text,
    streamingBehavior: event.streamingBehavior ?? null }));
  pi.on('before_agent_start', async event => {
    if (event.prompt?.includes('Slow wake:')) await delay(2500);
    log({ event: 'before_agent_start', messageType: event.messageType, prompt: event.prompt });
  });
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1' }] });
  faux.setResponses(Array.from({ length: 50 }, () => async context => {
    const last = context.messages.at(-1);
    const lastUser = [...context.messages].reverse().find(message => message.role === 'user');
    // pi carries the system prompt, its sections and the tool declarations in system messages.
    const system = JSON.stringify(context.messages.filter(message => message.role === 'system'));
    log({ event: 'model_call', lastRole: last?.role, lastUser: textOf(lastUser).slice(0, 2000),
      faiSection: system.includes('<fai-browser>') && system.includes('mcp__fai_browser__fai_browser_open'),
      tools: [...new Set(system.match(/mcp__fai_browser__[a-z_]+/g) ?? [])] });
    if (last?.role === 'user' && textOf(last) === 'HOLD_FOR_WAKE') {
      const deadline = Date.now() + 30_000;
      while (!existsSync(process.env.FAUX_RELEASE)) {
        if (Date.now() > deadline) throw new Error('test did not release the faux turn');
        await delay(20);
      }
    }
    if (last?.role === 'user' && textOf(last).includes('CALLSTATUS')) {
      return fauxAssistantMessage(fauxToolCall('mcp__fai_browser__fai_browser_status', {}), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  }));
  pi.registerProvider(faux.provider);
}
