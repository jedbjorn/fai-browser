// Only these observed gaps may pass the release's stronger checks. Each has an executable FINDING todo;
// an unknown verdict is a regression, and an empty todo turns green when the input implementation is fixed.
export const DETECTION_FINDINGS = {
  submit_beforeinput: { title: 'Enter submission omits Firefox beforeinput', effort: 'small', targets: ['q'],
    observable: 'A site misses the insertLineBreak beforeinput that native Firefox emits before submitting this single-line search field.' },
  tab_focus_order: { title: 'Tab releases on the old control before moving focus', effort: 'medium', targets: ['sequence-start'],
    observable: 'A site sees Tab keyup on the old field before blur and focus on the next field.' },
  named_key_default: { title: 'named arrows omit the editable caret default', effort: 'large', targets: ['sequence-next'],
    observable: 'A site sees arrow key events without the caret movement native Firefox performs before keyup.' },
  cancelled_beforeinput: { title: 'typing overrides cancelled beforeinput', effort: 'medium', targets: ['cancel'],
    observable: 'A site receives input and a changed value after it cancelled beforeinput.' },
  input_event_kind: { title: 'cancelled typing falls back to generic input events', effort: 'medium', targets: ['cancel'],
    observable: 'A site receives Event rather than InputEvent when the fill falls back after cancellation.' },
};

export function unknownDetectionChecks(checks) {
  return checks.filter(check => {
    const finding = DETECTION_FINDINGS[check.name];
    if (!finding || (finding.targets && !finding.targets.includes(check.target))) return true;
    return false;
  });
}
