import { inventory } from '../../inventory.js';
import { bridgedLanguage } from '../../ropeline.js';
import { SOURCE_EXT, matchesAny } from '../../util.js';
import { cite, readRepoText, sanitise } from '../evidence.js';
import { clip, fit, safe, unescapeLiteral } from './specs.js';
import type { Draft, Evidence, Producer, ProducerResult, ScanContext } from '../schema.js';

// Existing e2e tests already describe user flows. They become draft journeys that stay unapproved until a human says so.
const TOOL = 'e2e tests';
const CONVENTIONAL = [
  'e2e/**', 'tests/e2e/**', 'test/e2e/**', 'cypress/e2e/**',
  '**/*.cy.{ts,tsx,js,jsx}', 'playwright/**/*.spec.*', '**/*.e2e.{ts,js}',
];
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*)/;
const DESCRIBE = /\b(?:describe|suite)(?:\.\w+)*\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/;
const ROUTE = /(?:\bgoto|\bcy\.visit)\s*\(\s*(['"`])(\/[^'"`\r\n]*)\1/g;
const TOKEN = /[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9]+/g;
const MAX_STEPS = 12;
const MAX_ROUTES = 10;
const ID_MAX = 16;

interface Candidate {
  id: string;
  title: string;
  file: string;
  steps: { title: string; line: number }[];
  specs: string[];
  routes: string[];
  text: string;
  /** Things that would make JRN-1 warn after approval; shown with the proposal so the owner fixes them first. */
  warnings: string[];
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];
const words = (stem: string): string => stem.replace(/[^A-Za-z0-9]+/g, ' ').trim().toLowerCase();

function stemOf(file: string): string {
  let name = file.slice(file.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
  // Playwright and Cypress put the kind in the name (checkout.spec.ts, login.cy.ts).
  while (/\.(spec|test|cy|e2e)$/i.test(name)) name = name.replace(/\.[^.]+$/, '');
  return name;
}

/** CUJ-<STEM> from a file name, kept within the pattern's length limit and unique among ids already taken. */
function derivedId(stem: string, taken: Set<string>, idRe: RegExp): string | null {
  let base = stem.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, ID_MAX);
  while (base.length < 2) base += 'X';
  for (let n = 1; n < 1000; n++) {
    const suffix = n === 1 ? '' : String(n);
    const id = `CUJ-${base.slice(0, ID_MAX - suffix.length)}${suffix}`;
    if (!taken.has(id)) return idRe.test(id) ? id : null;
  }
  return null;
}

export const e2eJourneys: Producer = {
  name: TOOL,
  run(ctx: ScanContext): ProducerResult {
    const cfg = ctx.config;
    const idRe = new RegExp(cfg.journeys.idPattern);
    const notes: string[] = [];
    let partial = false;
    const isE2e = (f: string): boolean =>
      !matchesAny(f, cfg.fixtures.globs) && (matchesAny(f, cfg.journeys.e2eGlobs) || matchesAny(f, CONVENTIONAL));
    const e2eFiles = ctx.files.filter(isE2e).sort();

    const unsupported = uniq(e2eFiles.map((f) => bridgedLanguage(f)).filter((l) => l === 'go' || l === 'python')).map((l) => (l === 'go' ? 'Go' : 'Python')).sort();
    if (unsupported.length) notes.push(`${unsupported.join(' and ')} e2e tests were found but are not read yet, so no journeys are proposed from them.`);

    const taken = new Set<string>(Object.keys(cfg.journeys.items));
    const candidates: Candidate[] = [];
    let unreadable = 0;
    for (const file of e2eFiles.filter((f) => SOURCE_EXT.test(f))) {
      const text = readRepoText(ctx.cwd, file);
      if (text === null) {
        unreadable++;
        continue;
      }
      // The inventory reads test.describe(...) as a test and never opens it, so Playwright groups are renamed first. Line numbers are unchanged.
      const inv = inventory(text.replace(/\btest\.describe(?:\.\w+)*(?=\s*\()/g, 'describe'), cfg.specs.idPattern, file);
      if (inv.parseError) unreadable++;
      const tests = inv.tests.filter((t) => t.title !== '<dynamic title>');
      if (!tests.length) continue;

      const tokens = (s: string): string[] => (s.match(TOKEN) ?? []).filter((t) => idRe.test(t));
      // First describe on a code line, so a comment that mentions describe() is not taken for the file's title.
      let top = '';
      for (const l of text.split('\n')) {
        const m = COMMENT_LINE.test(l) ? null : DESCRIBE.exec(l);
        if (m) {
          top = unescapeLiteral(m[2]);
          break;
        }
      }
      const perTest = tests.map((t) => ({ t, cuj: tokens(t.title) }));
      const testIds = uniq(perTest.flatMap((x) => x.cuj));
      // Untagged tests under a describe that opens with a CUJ ID still belong to that journey.
      const cujs = testIds.length ? testIds : uniq(tokens(top));
      const fresh = cujs.filter((id) => !cfg.journeys.items[id]);
      // A file that only references journeys already in the config is covered; a new draft would duplicate it.
      if (cujs.length && !fresh.length) continue;

      const routes = uniq([...text.matchAll(ROUTE)].map((m) => m[2]).filter((r) => !r.includes('${')).map((r) => safe(r, 300)).filter(Boolean)).slice(0, MAX_ROUTES);
      const specIds = (ts: string[]): string[] => uniq(ts.flatMap((s) => s.match(TOKEN) ?? []).filter((t) => cfg.specs.items[t])).sort();
      const stem = stemOf(file);

      const groups = fresh.length
        ? fresh.map((id) => ({ id, tests: perTest.filter((x) => (testIds.length > 1 ? x.cuj.includes(id) : true)).map((x) => x.t) }))
        : [{ id: derivedId(stem, taken, idRe), tests: tests }];
      for (const g of groups) {
        // A CUJ ID named in two files stays with the first (sorted) file; the second would be a duplicate.
        if (!g.id || (fresh.length && taken.has(g.id))) continue;
        taken.add(g.id);
        const named = safe(top.replace(new RegExp(`^\\[?${g.id}\\]?[\\s:-]*`), ''), 200);
        const steps = g.tests.map((t) => ({ title: safe(t.title, 300), line: t.line })).filter((s) => s.title.length >= 3).slice(0, MAX_STEPS);
        if (!steps.length) continue;
        const warnings: string[] = [];
        const tagged = g.tests.filter((t) => t.title.includes(g.id as string)).length;
        // JRN-1 wants exactly one e2e test titled with the ID, and only looks inside journeys.e2eGlobs.
        if (tagged > 1) warnings.push(`${tagged} tests in this file carry ${g.id}, but JRN-1 needs exactly one: keep the ID on a single test before approving.`);
        if (!matchesAny(file, cfg.journeys.e2eGlobs)) warnings.push(`JRN-1 only looks at files in journeys.e2eGlobs and this one is not covered: add "${file}" to journeys.e2eGlobs in guardrails.config.json before approving.`);
        candidates.push({
          id: g.id,
          title: named.length >= 10 ? named : `User completes the ${words(stem)} flow`,
          file,
          steps,
          specs: specIds(g.tests.map((t) => t.title)).slice(0, 20),
          routes,
          text,
          warnings,
        });
      }
    }
    if (unreadable) {
      partial = true;
      notes.push(`${plural(unreadable, 'e2e file was', 'e2e files were')} unreadable or did not parse, so journeys from them may be missing.`);
    }

    const proposals: Draft[] = [];
    for (const c of candidates.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      const evidence = c.steps.map((s) => cite(ctx.cwd, c.file, s.line, s.line, c.text)).filter((e): e is Evidence => e !== null).map(fit).slice(0, 3);
      if (!evidence.length) continue;
      proposals.push({
        kind: 'journey',
        source: 'observed',
        confidence: 'medium',
        recommended: false,
        tool: TOOL,
        // Slots are budgeted so a long path plus a long title still fits the schema's 300 units.
        title: clip(`Draft journey ${c.id}: "${clip(c.title, 80)}" from ${clip(sanitise(c.file, 120), 80)} (${plural(c.steps.length, 'test', 'tests')}). It lands unapproved; only a human approves journeys.`, 300),
        ...(c.warnings.length ? { detail: clip(c.warnings.join(' '), 600) } : {}),
        evidence,
        fragment: { id: c.id, title: c.title, priority: 'P1', steps: c.steps.map((s) => s.title), specs: c.specs, routes: c.routes },
      });
    }
    return { proposals, ...(notes.length ? { notes } : {}), ...(partial ? { partial } : {}) };
  },
};
