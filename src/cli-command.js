// Recovery hints must also work in a checkout, where the package's bin is usually not on PATH.
import { posix, win32 } from 'node:path';
import { findOnPath } from './install.js';
import { PACKAGE_ROOT, installedByInstaller } from './paths.js';

/** A command to paste in the user's shell (PowerShell on Windows), from any working directory. */
export function cliCommand({ env = process.env, platform = process.platform, root = PACKAGE_ROOT } = {}) {
  if (installedByInstaller(root)) return 'fai-browser';
  if (findOnPath('fai-browser', { env, platform })) return 'fai-browser';
  const file = (platform === 'win32' ? win32 : posix).join(root, 'src', 'cli.js');
  const quote = platform === 'win32'
    ? value => /^[\w:\\/.-]+$/.test(value) ? value
      : !/[$`"]/.test(value) ? `"${value}"` : `'${value.replaceAll("'", "''")}'`
    : value => `'${value.replaceAll("'", "'\\''")}'`;
  return `node ${quote(file)}`;
}
