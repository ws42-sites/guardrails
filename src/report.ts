import type { Finding, Report } from './types.js';
import { ruleInfo } from './rules.js';

const STATUS = { inferred: '○', draft: '○', missing: '✖', covered: '◐', pass: '✔', fail: '✖' } as const;
const loc = (f: Finding) => `${f.file}${f.line ? `:${f.line}` : ''}`;
const group = (fs: Finding[]) => {
  const m = new Map<string, Finding[]>();
  for (const f of fs) m.set(f.rule, [...(m.get(f.rule) ?? []), f]);
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
};

/**
 * CI runners read a line that starts with :: (or ##[) as a workflow command. Messages carry repo text, so a hostile
 * test title could forge annotations or mask output. A backslash in front stops the line being read as a command.
 */
const defuse = (text: string): string =>
  text.replace(/(^|[\r\n\u2028\u2029])([ \t]*)(::|##\[)/g, '$1$2\\$3');

/** The depth label, then what the gate left out and why. Empty when --depth and --changed were not used. */
function depthLines(r: Report): string[] {
  const out: string[] = [];
  if (r.depth) out.push(`• ${r.depth.label}${r.depth.base && r.depth.depth !== 'merge' ? ` (vs ${r.depth.base})` : ''}`);
  if (r.depth?.mergeBase) out.push(`    base ${r.depth.base ?? '?'}, merge base ${r.depth.mergeBase.slice(0, 12)}`);
  if (r.depth?.warn) out.push(`    warning: ${r.depth.warn}`);
  if (r.depth?.note) out.push(`    gating off: ${r.depth.note}`);
  if (r.skipped) {
    out.push(`• Skipped (inputs unchanged): ${r.skipped.map((s) => s.group).join(', ') || 'none'} · Ran: ${(r.ran ?? []).join(', ') || 'none'}`);
    for (const s of r.skipped) out.push(`    ${s.group}: ${s.reason}`);
  }
  return out;
}

export function toText(r: Report, { verbose = false } = {}): string {
  const out: string[] = depthLines(r);
  const live = r.findings.filter((f) => !f.known);
  for (const [rule, fs] of group(live)) {
    const info = ruleInfo(rule);
    out.push(`${fs[0].mode === 'block' ? '✖' : '⚠'} ${rule} ${info?.title ?? ''} (${fs.length})`);
    for (const f of fs.slice(0, verbose ? Infinity : 15)) out.push(`    ${loc(f)}  ${f.message}`);
    if (!verbose && fs.length > 15) out.push(`    … ${fs.length - 15} more (use --verbose)`);
    if (info) out.push(`    fix: ${info.fix}`);
  }
  if (r.counts.known) {
    out.push(`• ${r.counts.known} known (baselined) violations:`);
    for (const [rule, fs] of group(r.findings.filter((f) => f.known))) out.push(`    ${rule}: ${fs.length}`);
  }
  if (r.staleBaseline) out.push(`• ${r.staleBaseline} baseline entries are fixed. Run "guardrails baseline" to shrink it.`);
  if (r.journeys?.length) {
    out.push('• journeys (journey → specs → tests, e2e):');
    for (const j of r.journeys) out.push(`    ${STATUS[j.status]} ${j.id} ${j.priority}${j.status === 'draft' ? ' draft' : j.status === 'inferred' ? ' inferred' : ''}  specs: ${j.specs.map((s) => `${s.id}(${s.tests})`).join(' ') || '-'}  e2e: ${j.e2e.join(', ') || '-'}`);
  }
  for (const m of r.metrics) out.push(`• ${m.name}: ${m.value}${m.detail && !m.detail.includes('\n') ? ` (${m.detail})` : ''}`);
  const narrowedNote = r.narrowed?.includes('lint') ? ', lint limited to changed files and selected tests' : '';
  out.push(`${r.ok ? 'PASS' : 'FAIL'}${r.partial ? ` (partial: ${r.skipped?.length ?? 0} groups left out${narrowedNote}; not a full check)` : ''}: ${r.counts.block} blocking, ${r.counts.warn} warnings, ${r.counts.known} known${r.base ? ` (diff vs ${r.base})` : ''}`);
  return defuse(out.join('\n'));
}

export function toMarkdown(r: Report): string {
  const out: string[] = [];
  out.push(`### Guardrails: ${r.ok ? `✅ pass${r.partial ? ' (partial)' : ''}` : '❌ fail'}`);
  if (r.depth) out.push(`_${r.depth.label}_`);
  if (r.skipped) out.push(`Skipped (inputs unchanged): ${r.skipped.map((s) => `${s.group} (${s.reason})`).join('; ') || 'none'}. Ran: ${(r.ran ?? []).join(', ') || 'none'}.`);
  if (r.narrowed?.includes('lint')) out.push('Lint covered only the changed files and the selected tests.');
  out.push(`${r.counts.block} blocking · ${r.counts.warn} warnings · ${r.counts.known} known (baselined)${r.base ? ` · diff vs \`${r.base}\`` : ''}`);
  const live = r.findings.filter((f) => !f.known);
  if (live.length) {
    out.push('', '| Rule | Mode | Where | What |', '|---|---|---|---|');
    for (const f of live.slice(0, 100))
      out.push(`| ${f.rule} | ${f.mode} | \`${loc(f)}\` | ${f.message.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`);
    if (live.length > 100) out.push(`| … | | | ${live.length - 100} more |`);
  }
  if (r.metrics.length) {
    out.push('', '| Metric | Value | Detail |', '|---|---|---|');
    for (const m of r.metrics) out.push(`| ${m.name} | ${m.value} | ${(m.detail ?? '').replace(/\n/g, '<br>').replace(/\|/g, '\\|')} |`);
  }
  if (r.journeys?.length) {
    out.push('', '| Journey | Priority | Status | Specs (tests) | E2E |', '|---|---|---|---|---|');
    for (const j of r.journeys)
      out.push(`| ${j.id} ${j.title.replace(/\|/g, '\\|')} | ${j.priority} | ${STATUS[j.status]} ${j.status} | ${j.specs.map((s) => `${s.id} (${s.tests})`).join(', ') || '-'} | ${j.e2e.map((e) => `\`${e}\``).join(', ') || '-'} |`);
  }
  if (r.staleBaseline) out.push('', `${r.staleBaseline} baseline entries are fixed; run \`guardrails baseline\` to shrink the baseline.`);
  return out.join('\n');
}

export function toJson(r: Report): string {
  return JSON.stringify(r, null, 2);
}
