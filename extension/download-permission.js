// A receipt permission must never decide whether Act succeeds. Cache the pre-click state so requesting it stays
// inside the user's gesture, and ask separately from host access.
let ready = false, declined = true, held = false, origins = [];
async function refresh() {
  const api = globalThis.chrome;
  if (!api?.permissions?.getAll) return;
  const [permissions, saved] = await Promise.all([api.permissions.getAll(), api.storage.local.get(['downloadReceiptsDeclined'])]);
  origins = permissions.origins ?? [];
  held = permissions.permissions?.includes('downloads') === true;
  declined = saved.downloadReceiptsDeclined === true;
  ready = true;
}
if (globalThis.chrome?.permissions) {
  refresh().catch(() => {});
  chrome.permissions.onAdded?.addListener(() => {ready=false; refresh().catch(() => {});});
  chrome.permissions.onRemoved?.addListener(() => {ready=false; refresh().catch(() => {});});
}
export async function requestDownloadReceipts() {
  declined = true;
  chrome.storage.local.set({downloadReceiptsDeclined:true}).catch(()=>{});
  const result = chrome.permissions.request({ permissions: ['downloads'] });
  return Promise.resolve(result).then(async allowed => {
    await chrome.storage.local.set({ downloadReceiptsDeclined: !allowed });
    held = allowed; declined = !allowed;
    return allowed;
  }, async () => {
    declined = true;
    await chrome.storage.local.set({ downloadReceiptsDeclined: true });
    return false;
  });
}
export function cachedSiteAccessHeld(patterns) {
  return ready && patterns.every(pattern => origins.some(grant => {
    if(grant === '<all_urls>' || grant === pattern)return true;
    try {
      const target=new URL(pattern), scope=new URL(grant.replace('*://','https://'));
      if(!grant.startsWith('*://') && scope.protocol!==target.protocol)return false;
      return scope.hostname==='*' || (scope.hostname.startsWith('*.')
        && (target.hostname===scope.hostname.slice(2) || target.hostname.endsWith(scope.hostname.slice(1))));
    } catch {return false;}
  }));
}
export function maybeDownloadReceipts(level, patterns, siteHeld = null) {
  const covered = siteHeld ?? cachedSiteAccessHeld(patterns);
  if (ready && !declined && !held && ['full', 'testing'].includes(level) && covered) {
    // Reserve this attempt before the promise resolves: a second click cannot open another prompt.
    declined = true;
    requestDownloadReceipts().catch(() => {});
  }
}
