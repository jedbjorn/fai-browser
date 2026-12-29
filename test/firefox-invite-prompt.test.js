// Real native Firefox prompts through Marionette.connect, in disposable profiles. One browser at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
for (const answer of ['allow', 'close', 'deny']) {
  test(
    `Firefox native invite: ${answer}`,
    // Opt-in (FAI_NATIVE_PROMPT=1): it clicks the toolbar popup by coordinates under Xvfb, so it suits a known
    // desktop Firefox, not a hosted runner's.
    { skip: process.env.FAI_NATIVE_PROMPT !== '1' || !existsSync('/usr/bin/firefox') || !existsSync('/usr/bin/Xvfb') },
    async () => {
      const artifacts = await mkdtemp(join(tmpdir(), 'fai-native-prompt-'));
      try {
        const { stdout } = await run(
          process.execPath,
          [new URL('../scripts/firefox-invite-prompt.mjs', import.meta.url).pathname, 'xvfb', answer],
          {
            env: { ...process.env, FAI_HOME: join(artifacts, 'fai'), FAI_FIREFOX_ARTIFACTS: artifacts },
            timeout: 90000,
            maxBuffer: 1000000,
          }
        );
        assert.match(stdout, new RegExp(`verified invite count ${answer === 'deny' ? 0 : 1}`));
      } finally {
        await rm(artifacts, { recursive: true, force: true });
      }
    }
  );
}
