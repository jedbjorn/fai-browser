// Only these observed gaps may pass the release's stronger checks. Each has an executable FINDING todo;
// an unknown verdict is a regression, and an empty todo turns green when the input implementation is fixed.
export const DETECTION_FINDINGS = {
  reveal_far_without_wheel: { title: 'Reveal Load more results scrolls without wheel input', effort: 'small', targets: ['far'],
    observable: 'A site sees Reveal Load more results jump to the distant button without corresponding wheel input.' },
  reveal_section_without_wheel: { title: 'Reveal Jump to results scrolls without wheel input', effort: 'small', targets: ['section'],
    observable: 'A site sees Reveal Jump to results return to the link without corresponding wheel input.' },
  hidden_input: { title: 'ordinary input dispatches on a hidden document', effort: 'medium',
    observable: 'A site receives input while document.hidden is true; the deterministic test shims visibility in both worlds.' },
  firefox_boundary_order: { title: 'pointer entry order differs from native Firefox', effort: 'medium',
    observable: 'A site sees mouse boundary events before the first pointermove where native Firefox sends pointermove first.' },
  firefox_boundary_composition: { title: 'pointer and mouse boundary events cross shadow roots', effort: 'medium',
    observable: 'A site sees composed enter and leave events cross a shadow boundary that native Firefox keeps local.' },
  footprint_fai: { title: 'Test-site dev hook leaves a non-enumerable FAI marker', effort: 'medium', targets: ['window'],
    observable: 'A site can find window.__faiDevHook with its own-property descriptor even though Object.keys omits it.' },
};

export function unknownDetectionChecks(checks, { scenario = 'ordinary' } = {}) {
  return checks.filter(check => {
    const finding = DETECTION_FINDINGS[check.name];
    if (!finding || (finding.targets && !finding.targets.includes(check.target))) return true;
    if (check.name === 'footprint_fai' && scenario !== 'dev-hook') return true;
    if (check.name === 'footprint_fai' && !/^(?:added|changed|present_at_load) (?:__faiDevHook|fetch|alert|confirm|prompt)$/.test(check.detail)) return true;
    return false;
  });
}
