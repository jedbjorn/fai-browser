import { mkdir, readFile, lstat, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { faiDownloadFolder, saveName } from './browser-files.js';

// The spool is exclusively FAI's file. Every accepted generation is removed before another save opens, so an intact
// old PDF cannot be mistaken for the next job. afterprint is deliberately not a completion signal.
export class PrintSpool {
  constructor(env, {authorize = async()=>true, stableMs=200, onSave=async()=>{}} = {}) {
    this.onSave=onSave;this.authorize=authorize; this.opening=false; this.stableMs=stableMs;
    this.env = env; this.path = join(env.FAI_HOME, 'print-spool', 'spool.pdf');
    this.job = null; this.last = null; this.records = []; this.pageTimes = new Map(); this.busy = null;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, 200);
    this.timer.unref();
  }
  async open(requestId, tab) {
    if(this.job && (!this.job.marked || Date.now() >= this.job.expires)) this.job=null;
    if(this.opening || this.job) return null;
    this.opening=true;
    try {
    await this.tick();
    await this.tick();
    if(await lstat(this.path).then(()=>true,()=>false)) return null;
    const token = randomUUID();
    this.job = { token, requestId, tab, marked:false, saved:null, expires:Date.now()+60_000 };
    this.last = null;
    return token;
    } finally { this.opening=false; }
  }
  mark(token) { if (this.job?.token === token) this.job.marked = true; }
  async tick() {
    if (this.busy) return this.busy;
    this.busy = this.scan().finally(() => { this.busy = null; });
    return this.busy;
  }
  async scan() {
    if(this.job && Date.now() >= this.job.expires) this.job=null;
    if(!(await this.authorize())) return;
    const stat = await lstat(this.path).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink()) { this.last = null; return; }
    const key = `${stat.size}:${stat.mtimeMs}`;
    if (this.last?.key !== key) { this.last = {key,at:Date.now()}; return; }
    if(Date.now()-this.last.at<this.stableMs)return;
    const bytes = await readFile(this.path);
    if (bytes.subarray(0,5).toString() !== '%PDF-' || !/%%EOF\s*$/.test(bytes.subarray(-128).toString())) {
      if(Date.now()-this.last.at>=60_000){await unlink(this.path);this.last=null;}
      return;
    }
    if (this.job && !this.job.marked) return;
    const job = this.job;
    const tab = job?.tab ?? this.pageTab;
    const pageRequestId=this.pageRequestId;
    this.pageTab=undefined;this.pageRequestId=undefined;
    const by = job ? 'agent' : 'page';
    if (!job && tab !== undefined && Date.now() - (this.pageTimes.get(tab) ?? 0) < 10_000) {
      await unlink(this.path); this.last = null; return;
    }
    const folder = await faiDownloadFolder(this.env);
    await mkdir(folder, {recursive:true});
    if((await lstat(folder)).isSymbolicLink())throw new Error('The PDF folder must not be a symbolic link');
    const name = saveName(`page-${Date.now()}.pdf`, 'application/pdf');
    let target;
    for (let i=0;;i++) {
      target=join(folder,i?`${i}-${name}`:name);
      try { await writeFile(target,bytes,{flag:'wx',mode:0o600}); break; } catch(error) {if(error.code!=='EEXIST')throw error;}
    }
    await unlink(this.path); this.last=null;
    const receipt={kind:'pdf',name:target.split(/[\\/]/).pop(),path:target,bytes:bytes.length,mime:'application/pdf'};
    if(job) {job.saved=receipt; this.job=null;}
    else if(tab !== undefined)this.pageTimes.set(tab,Date.now());
    this.records.unshift({id:`s-${randomUUID()}`,kind:'pdf',name:receipt.name,bytes:receipt.bytes,mime:receipt.mime,
      at:new Date().toISOString(),by,requestId:job?.requestId ?? pageRequestId});
    this.records=this.records.slice(0,20);
    if(job) this.completed={token:job.token,saved:receipt};
    await this.onSave(this.records[0]).catch(()=>{});
  }
  async close() {clearInterval(this.timer);await this.busy;}
}
