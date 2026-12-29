// When a pulled bottom sheet closes. No DOM here, so it can be tested with exact numbers.

/** Whether a sheet that was pulled down goes away when the finger lets go: it came far enough, or the last tenth of a second was a flick. */
export function pulledAway(trail: Array<{ by: number; at: number }>, now: number, height: number): boolean {
  const last = trail[trail.length - 1];
  if (!last) return false;
  if (last.by > Math.min(120, height / 3)) return true;
  // Where the finger was a tenth of a second ago. One that rested before it let go has not moved since.
  let before = trail[0]!;
  for (const step of trail) if (now - step.at >= 100) before = step;
  return (last.by - before.by) / Math.max(1, now - before.at) > 0.4;
}
