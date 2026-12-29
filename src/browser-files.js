// Browser-originated downloads stay where Firefox put them. Only an attributed Act download may be finalized here.
import { lstat, realpath, readFile, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname, basename, isAbsolute, resolve } from 'node:path';

export function saveName(value, mime = '') {
  let name = String(value ?? '').trim().replace(/[\\/\p{Cc}<>:"|?*]/gu, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = 'file';
  const pdf=mime.split(';')[0].trim().toLowerCase()==='application/pdf';
  const suffix=pdf?'.pdf':(/\.[^.]{1,16}$/.exec(name)?.[0] ?? '');
  let stem=suffix?name.replace(/\.[^.]*$/,''):name;
  while(Buffer.byteLength(stem+suffix)>120)stem=Array.from(stem).slice(0,-1).join('');
  name=stem+suffix;
  return name;
}
export async function downloadsFolder(env = process.env) {
  const home = env.HOME || env.USERPROFILE;
  if (home) {
    let target = join(home, 'Downloads');
    if (process.platform === 'win32' && (!env.HOME || env.HOME === env.USERPROFILE)) {
      const output=await promisify(execFile)('reg.exe',['query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders','/v','{374DE290-123F-4565-9164-39C4925E467B}'],{env,windowsHide:true}).then(value=>value.stdout,()=> '');
      const value=/REG_EXPAND_SZ\s+([^\r\n]+)/.exec(output)?.[1];
      if(value)target=value.trim().replace(/%([^%]+)%/g,(match,key)=>env[key] ?? match);
    }
    if (process.platform === 'linux') {
      const config = await readFile(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'user-dirs.dirs'), 'utf8').catch(() => '');
      const found = /^XDG_DOWNLOAD_DIR="([^"\n]+)"/m.exec(config)?.[1];
      if (found) target = found.replace(/^\$HOME(?=\/|$)/, home);
    }
    const resolved=isAbsolute(target)?await realpath(target).catch(()=>null):null;
    if(resolved && await lstat(resolved).then(s=>s.isDirectory(),()=>false))return resolved;
  }
  const fallback = join(env.FAI_HOME, 'downloads');
  await mkdir(fallback, { recursive: true });
  return fallback;
}
export async function faiDownloadFolder(env) {
  const root=await downloadsFolder(env);
  return env.FAI_HOME && root===join(env.FAI_HOME,'downloads') ? root : join(root,'FAI Browser');
}

export async function finalizeDownload(item, env) {
  const root = await realpath(await downloadsFolder(env));
  if (typeof item?.filename !== 'string' || !isAbsolute(item.filename)) return {};
  const file = await lstat(item.filename).catch(() => null);
  const parent=dirname(await realpath(item.filename).catch(()=>''));
  const expected=parent===root || (parent===join(root,'FAI Browser') && !(await lstat(parent)).isSymbolicLink());
  if (!file?.isFile() || file.isSymbolicLink() || !expected
    || file.size !== item.bytes) return {};
  return { path: resolve(item.filename), name: basename(item.filename), bytes: file.size };
}
