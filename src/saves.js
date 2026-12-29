// tabs.saveAsPDF returns only a status. Its successful receipt must never suggest that Firefox told us a filename,
// size or path. The displayed name describes the user's choice; it is not the suggested filename sent to the picker.
export const DIALOG_PDF_NAME = 'PDF (user-chosen name)';
const SAVE_STATES = new Set(['saved', 'pending', 'cancelled', 'failed']);

export function pdfDialogReceipt() {
  return { kind: 'pdf', name: DIALOG_PDF_NAME, bytes: null, mime: 'application/pdf', userChosen: true };
}

/** Only metadata from the native picker; no arbitrary properties, paths or file contents cross this boundary. */
export function saveEvidence(value) {
  const out = {};
  if (Array.isArray(value?.saved)) {
    const saved = value.saved.filter(item => item?.kind === 'pdf' && item.userChosen === true).slice(0, 20)
      .map(() => pdfDialogReceipt());
    if (saved.length) out.saved = saved;
  }
  if (SAVE_STATES.has(value?.save?.state)) out.save = { kind: 'pdf', state: value.save.state };
  return out;
}

/** The worker's pathless task history, newest first. Native saves have an unknown name and size. */
export function saveHistory(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).filter(item => item?.kind === 'pdf' && typeof item.id === 'string'
    && /^s-[a-z0-9-]{1,60}$/.test(item.id) && typeof item.at === 'string'
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item.at))
    .map(item => ({ id: item.id, kind: 'pdf', name: DIALOG_PDF_NAME, bytes: null, mime: 'application/pdf', at: item.at }));
}
