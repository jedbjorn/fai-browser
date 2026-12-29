// OpenCode 2's `models` command lists names only. Its private server exposes the same model records the UI uses.
// The runner owns the server's process tree and deadline; this reader owns only bounded loopback HTTP requests.
import { setTimeout as delay } from 'node:timers/promises';

export async function readOpencodeModels(endpoint, password, { signal, maxBuffer, directory }) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) throw new Error('Not a private OpenCode endpoint');
  const headers = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` };
  async function get(path) {
    const request = new URL(path, url);
    request.searchParams.set('location[directory]', directory);
    const response = await fetch(request, { headers, signal, redirect: 'error' });
    if (!response.ok) throw new Error(`OpenCode ${path}: ${response.status}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBuffer) throw new Error('OpenCode catalogue is too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  // Match OpenCode's own CLI readiness check. The initial model snapshot may precede plugin initialization.
  while (true) {
    const plugins = JSON.parse(await get('/api/plugin'));
    if (!Array.isArray(plugins?.data)) throw new Error('Not an OpenCode plugin catalogue');
    if (plugins.data.length) break;
    await delay(25, undefined, { signal });
  }
  return get('/api/model');
}
