// Line-based liveness check for GitHub Actions steps (no YAML dependency).
// A step or job that is switched off ("if: false") or allowed to fail ("continue-on-error: true") cannot gate anything,
// so a check that wants a real nightly run or smoke test must not count it.
const indentOf = (l: string): number => l.length - l.trimStart().length;
const blank = (l: string): boolean => !l.trim() || /^\s*#/.test(l);
const DEAD = /^\s*(-\s+)?(if:\s*(false|['"]?\$\{\{\s*false\s*\}\}['"]?)|continue-on-error:\s*(true|['"]?\$\{\{\s*true\s*\}\}['"]?))\s*(#.*)?$/;

/** True when line i sits in a step or job that is disabled or non-blocking. */
export function inDeadStep(lines: string[], i: number): boolean {
  const here = indentOf(lines[i]);
  let s = i;
  while (s >= 0 && !(/^\s*-\s/.test(lines[s]) && (s === i || indentOf(lines[s]) < here))) s--;
  if (s < 0) return false;
  const sIndent = indentOf(lines[s]);
  // Step-level keys sit two columns right of the dash (or on the dash line itself).
  for (let k = s; k < lines.length && (k === s || blank(lines[k]) || indentOf(lines[k]) > sIndent); k++)
    if (!blank(lines[k]) && (k === s || indentOf(lines[k]) === sIndent + 2) && DEAD.test(lines[k])) return true;
  let steps = s - 1;
  while (steps >= 0 && !(/^\s*steps:\s*$/.test(lines[steps]) && indentOf(lines[steps]) <= sIndent)) steps--;
  if (steps < 0) return false;
  const jIndent = indentOf(lines[steps]);
  let job = steps - 1;
  while (job >= 0 && (blank(lines[job]) || indentOf(lines[job]) >= jIndent)) job--;
  if (job < 0) return false;
  for (let k = job + 1; k < lines.length && (blank(lines[k]) || indentOf(lines[k]) > indentOf(lines[job])); k++)
    if (!blank(lines[k]) && indentOf(lines[k]) === jIndent && DEAD.test(lines[k])) return true;
  return false;
}
