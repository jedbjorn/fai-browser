// Only these observed gaps may pass the release's stronger checks. Each has an executable FINDING todo;
// an unknown verdict is a regression, and an empty todo turns green when the input implementation is fixed.
export const DETECTION_FINDINGS = {
};

export function unknownDetectionChecks(checks) {
  return checks.filter(check => {
    const finding = DETECTION_FINDINGS[check.name];
    if (!finding || (finding.targets && !finding.targets.includes(check.target))) return true;
    return false;
  });
}
