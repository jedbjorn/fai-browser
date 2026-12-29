// Shared trusted wording: open, observe and wait must describe the same user decision.
export function currentTabRefusal(reason) {
  if (reason === 'cannot_share') return 'The page the user has open cannot be shared. Ask the user to open it in a normal browser window or name the site.';
  if (reason === 'tab_changed') return 'The page changed. Nothing was shared. Do not ask again unless the user asks you to.';
  return 'FAI did not share a current tab. Do not ask again unless the user asks you to.';
}
