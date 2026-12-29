// Firefox supplies no tab id. Keep the whole act window and withhold paths on ambiguity, rather than choosing the
// newest browser download. No listener cancels, removes or changes an unrelated browser download.
(() => {
  const pending = new Map();
  const lateWindows=new Map();
  const finished = new Map();
  const completedStates=new Map();
  // Viewer navigation may pause a lease before its receipt is delivered. Only those page-boundary notices wait
  // until the act result; the user's Pause and Stop still go to the service immediately.
  let collecting=false;
  const statuses=[];
  function address(value) {
    try {const url=new URL(value);url.hash='';return url.href;}catch{return value;}
  }
  function matches(item, window) {
    const at = Date.parse(item.startTime);
    if (!(at >= window.start && at <= window.end) || item.byExtensionId) return false;
    const referrer=address(item.referrer), page=address(window.page);
    if(referrer){
      if(referrer===page || referrer===`${window.origin}/`)return true;
      try {return item.url===window.url && new URL(referrer).origin===window.frameOrigin;}catch{return false;}
    }
    return item.url === window.url || (typeof item.url === 'string' && item.url.startsWith(`blob:${window.origin}/`));
  }

  function nameOf(item) {
    const name=String(item.filename ?? 'download').split(/[\\/]/).pop();
    return name;
  }
  async function complete(item, window, ambiguous) {
    const name = nameOf(item);
    if (item.state === 'in_progress') return { kind: 'download', name, state: 'pending' };
    if (item.state !== 'complete') return { kind: 'download', name, state: item.error === 'USER_CANCELED' ? 'cancelled' : 'failed' };
    if(ambiguous)return {kind:'download',name,state:'ambiguous'};
    const receipt = { kind: 'download', name, bytes: item.fileSize >= 0 ? item.fileSize : item.bytesReceived, mime: item.mime || 'application/octet-stream' };
    if (!ambiguous) {
      const verified = await send('download_receipt', { leaseId: window.leaseId, item: {
        filename: item.filename, bytes: item.fileSize >= 0 ? item.fileSize : item.bytesReceived, mime: receipt.mime } }).catch(() => ({}));
      Object.assign(receipt, verified);
    }
    const record = { id: `s-download-${item.id}`, kind: 'download', name: receipt.name,
      bytes: receipt.bytes, mime: receipt.mime, at: new Date().toISOString() };
    const saves = mergeTaskSaves(window.requestId,[record]);
    await chrome.storage.session.set({ savedFiles: saves });
    return receipt;
  }
  async function refresh() {
    if(!chrome.downloads)return;
    for(const [requestId,window] of lateWindows){
      const items=(await chrome.downloads.search({startedAfter:new Date(window.start-1).toISOString()})).filter(item=>matches(item,window));
      if(items.length){
        lateWindows.delete(requestId);
        const ambiguous=items.length>1 || !window.uniqueOrigin;
        for(const item of items){
          if(item.state==='in_progress')pending.set(item.id,{window,ambiguous});
          else {
            const receipt=await complete(item,window,ambiguous);
            const store=receipt.state?completedStates:finished;
            store.set(requestId,[...(store.get(requestId) ?? []),receipt].slice(-20));
          }
        }
      } else if(Date.now()>window.end)lateWindows.delete(requestId);
    }
    for (const [id, entry] of pending) {
      const [item] = await chrome.downloads.search({ id });
      if (item && item.state !== 'in_progress') {
        pending.delete(id);
        const receipt=await complete(item, entry.window, entry.ambiguous);
        if(receipt.state)completedStates.set(entry.window.requestId,[...(completedStates.get(entry.window.requestId) ?? []),receipt].slice(-20));
        if(!receipt.state)finished.set(entry.window.requestId,[...(finished.get(entry.window.requestId) ?? []),receipt].slice(-20));
      }
    }
  }
  globalThis.faiDownloads = {
    deferStatus(body){if(collecting && ['child_tab','origin_changed','tab_changed'].includes(body.reason)){statuses.push(body);return true;}return false;},
    async flush(){collecting=false;for(const body of statuses.splice(0))await send('status',body);},
    takeStatuses(requestId){const result=completedStates.get(requestId);completedStates.delete(requestId);return result;},
    take(requestId){const receipts=finished.get(requestId);finished.delete(requestId);return receipts;},
    matches,
    async run(command, run) {
      if (!['full', 'testing'].includes(minLevel(cleanLevel(command.args?.level) ?? 'read-only', grantedLevel()))
        || ['wait', 'scroll', 'hover', 'save_page_pdf'].includes(command.args?.action?.type)) return run();
      const tab = await assertTab();
      const before = await observePage(tab.id, 'observe', [{terms:session.terms ?? [],forbid:session.forbid ?? [],allow:commandCapabilities(command),sites:sessionSites(),expectText:session.expectText ?? []}]);
      const control = before.controls?.find(c => c.id === command.args.action.target);
      const exportClick=command.args.action.type==='click' && (control?.download || /\b(download|export)\b/i.test(control?.label ?? '') || /\.(?:csv|pdf|zip|xlsx?|eml)(?:[?#]|$)/i.test(control?.href ?? ''));
      lateWindows.delete(session.requestId);
      const origin=new URL(tab.url).origin;
      const tabs=await chrome.tabs?.query?.({}) ?? [];
      const same=tabs.filter(t=>{try{return new URL(t.url).origin===origin;}catch{return false;}});
      const uniqueOrigin=same.length===1 && same[0].id===tab.id && tabs.every(t=>typeof t.url==='string');
      const uniquePage=tabs.filter(t=>address(t.url)===address(tab.url)).length===1 && tabs.every(t=>typeof t.url==='string');
      const window = { origin, uniqueOrigin, uniquePage, frameOrigin:control?.frameOrigin, start: Date.now(), end: Infinity, page: tab.url, url: control?.href,
        leaseId: session.leaseId, requestId: session.requestId };
      const allowed = await chrome.permissions?.contains?.({ permissions: ['downloads'] }).catch(() => false);
      collecting=true;
      let failure;
      const outcome = await run().catch(error=>{
        if(['stale','blocked_risky','target_unavailable','save_requires_act'].includes(error.code))throw error;
        failure=error;return {};
      });
      window.end = Date.now();
      if (!allowed || !chrome.downloads) {
        if (exportClick) outcome.downloads = [{ state: 'unseen' }];
        if(failure){Object.assign(failure,outcome);throw failure;}
        return outcome;
      }
      await refresh();
      let items = (await chrome.downloads.search({ startedAfter: new Date(window.start - 1).toISOString() }))
        .filter(item => matches(item, window));
      if(exportClick && !failure && !items.length){
        const until=Math.min(command.deadline-700,Date.now()+2500);
        while(!items.length && Date.now()<until){
          await delay(Math.min(100,until-Date.now()));window.end=Date.now();
          items=(await chrome.downloads.search({startedAfter:new Date(window.start-1).toISOString()})).filter(item=>matches(item,window));
        }
        if(!items.length){window.end=Date.now()+10_000;lateWindows.set(window.requestId,window);outcome.downloads=[{kind:'download',state:'waiting'}];return outcome;}
      }
      if (!items.length) {
        const activity=await chrome.downloads.search({startedAfter:new Date(window.start-1).toISOString()});
        if(activity.some(item=>Date.parse(item.startTime)<=window.end))outcome.downloads=[{kind:'download',state:'unmatched'}];
        if(failure){Object.assign(failure,outcome);throw failure;}return outcome;
      }
      let ambiguous = items.length > 1 || items.some(item=>(!item.referrer && !window.uniqueOrigin) || (address(item.referrer)===`${origin}/` && !uniqueOrigin) || (address(item.referrer)===address(tab.url) && !uniquePage));
      const receipts = [];
      while (items.some(item => item.state === 'in_progress') && Date.now() < command.deadline - 700) {
        await delay(Math.min(100, Math.max(0, command.deadline - Date.now() - 700)));
        items = (await chrome.downloads.search({startedAfter:new Date(window.start-1).toISOString()})).filter(item=>matches(item,window));
        ambiguous ||= items.length>1;
      }
      outcome.downloads = [];
      for (const item of items) {
        const result = await complete(item, window, ambiguous);
        if (result.state) {
          outcome.downloads.push(result);
          if (result.state === 'pending') pending.set(item.id, { window, ambiguous });
        } else receipts.push(result);
      }
      if (receipts.length) outcome.saved = [...(outcome.saved ?? []), ...receipts];
      if(failure){Object.assign(failure,outcome);throw failure;}
      return outcome;
    },
    refresh,
  };
})();
