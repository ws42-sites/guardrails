import { statSync } from 'node:fs';
import { join } from 'node:path';
import { inventory } from '../../inventory.js';
import { BRIDGED, bridgedLanguage, ropelineBinary, runRopeline, type Bridged, type RopelineFile } from '../../ropeline.js';
import { SOURCE_EXT, isE2eFile, isTestFile, matchesAny } from '../../util.js';
import { cite, readRepoText, safeRepoFile, sanitise } from '../evidence.js';
import { sha256, type Draft, type Evidence, type Producer, type ProducerResult, type ScanContext } from '../schema.js';

// Spec IDs that tests already use are the strongest observed signal: a human wrote them in a test title.
const TOOL = 'test titles';
const LEAD_ID = /^\[?([A-Za-z][\w]*-\d+)\]?(?=[\s:])/;
const DESCRIBE = /\b(?:describe|suite)(?:\.\w+)*\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/;
const MAX_EVIDENCE = 3;
// Bridged languages have no e2e glob of their own, so the usual e2e folders stand in.
const E2E_DIR = /(?:^|\/)(?:e2e|cypress)\//;
// En and em dashes, built from code points so no raw non-ASCII lands in the source.
const SEPARATORS = new RegExp(`^[\\s:\\-${String.fromCharCode(0x2013, 0x2014)}]+`);

interface Hit {
  file: string;
  line: number;
  /** Title that carries the ID, when the occurrence is a title rather than a derived name. */
  text: string | null;
  suite: boolean;
}
interface Found {
  hits: Map<string, Hit>;
  tests: number;
  /** A title or doc comment names it. False when it was only decoded from a function or suite name. */
  explicit: boolean;
}

// One ropeline read per unchanged set of files, so repeated scans in a long-lived server do not each launch the binary.
const ropelineMemo = new Map<string, RopelineFile[]>();
function readRopeline(bin: string, cwd: string, candidates: string[]): RopelineFile[] {
  const stampOf = candidates.map((f) => {
    const st = statSync(join(cwd, f), { throwIfNoEntry: false });
    return `${f}:${st?.size ?? -1}:${st?.mtimeMs ?? -1}`;
  });
  const key = `${bin}\0${cwd}\0${sha256(stampOf.join('\0'))}`;
  const hit = ropelineMemo.get(key);
  if (hit) return hit;
  const files = runRopeline(bin, cwd);
  // Keep only the newest few: each entry is a whole repo's tests.
  if (ropelineMemo.size >= 4) ropelineMemo.delete(ropelineMemo.keys().next().value as string);
  ropelineMemo.set(key, files);
  return files;
}

/**
 * Names like SHA-256 or UTF-16 look like spec IDs but are not. An ID is pre-ticked only when more than one test uses it, it is
 * zero-padded the way spec IDs usually are (CORE-01), or its prefix already belongs to a spec in the config.
 */
const looksLikeSpec = (id: string, tests: number, known: Set<string>): boolean => tests >= 2 || /-0\d+$/.test(id) || known.has(id.slice(0, id.lastIndexOf('-')).toUpperCase());

const leadId = (title: string): string | null => LEAD_ID.exec(`${title.trimStart()} `)?.[1] ?? null;

/** Trims to n UTF-16 units, the way the schema counts, without splitting a surrogate pair. */
export function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  let out = '';
  for (const ch of s) {
    if (out.length + ch.length > n - 1) break;
    out += ch;
  }
  return `${out}…`;
}
/** sanitise() caps by code point; the schema caps by UTF-16 unit, so astral characters need the second pass. */
export const safe = (s: string, n: number): string => clip(sanitise(s, n), n);
/** An excerpt of astral characters can pass sanitise() and still overrun the schema's 240-unit limit. */
export const fit = (e: Evidence): Evidence => ({ ...e, excerpt: clip(e.excerpt, 240) });
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Decodes the escapes in a quoted source literal, so a title read by regex matches one the parser decoded. Never evaluates anything. */
export function unescapeLiteral(raw: string): string {
  const esc: Record<string, string> = { n: ' ', t: ' ', r: ' ' };
  return raw.replace(/\\(u\{[0-9a-fA-F]{1,6}\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_m, g: string) => {
    if (g.length > 1) {
      const code = parseInt(g.replace(/^[ux]\{?/, '').replace('}', ''), 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return esc[g] ?? g;
  });
}

// Only called on a title that already leads with the ID.
const stripId = (title: string): string => title.trim().replace(/^\[?[A-Za-z][\w]*-\d+\]?/, '').replace(SEPARATORS, '');

export const testSpecs: Producer = {
  name: TOOL,
  run(ctx: ScanContext): ProducerResult {
    const cfg = ctx.config;
    const idRe = new RegExp(cfg.specs.idPattern);
    const cujRe = new RegExp(cfg.journeys.idPattern);
    const found = new Map<string, Found>();
    const notes: string[] = [];
    let partial = false;

    const wanted = (id: string): boolean => idRe.test(id) && !cfg.specs.items[id] && !cujRe.test(id);
    const add = (id: string, hit: Hit | null, explicit: boolean, test: boolean): void => {
      const f = found.get(id) ?? { hits: new Map(), tests: 0, explicit: false };
      if (hit) f.hits.set(`${hit.file}:${hit.line}`, hit);
      if (test) f.tests++;
      f.explicit ||= explicit;
      found.set(id, f);
    };

    const jsFiles = ctx.files.filter((f) => SOURCE_EXT.test(f) && isTestFile(cfg, f) && !matchesAny(f, cfg.fixtures.globs)).sort();
    let unreadable = 0;
    for (const file of jsFiles) {
      const text = readRepoText(ctx.cwd, file);
      if (text === null) {
        unreadable++;
        continue;
      }
      const inv = inventory(text, cfg.specs.idPattern, file);
      if (inv.parseError) unreadable++;
      const lines = text.replace(/\r/g, '').split('\n');
      const suites: { id: string; line: number; text: string }[] = [];
      lines.forEach((l, i) => {
        const m = DESCRIBE.exec(l);
        const id = m ? leadId(unescapeLiteral(m[2])) : null;
        if (m && id) suites.push({ id, line: i + 1, text: unescapeLiteral(m[2]) });
      });
      const used = new Set<string>();
      for (const t of inv.tests) {
        const id = t.specId;
        if (!id || !wanted(id)) continue;
        used.add(id);
        if (leadId(t.title) === id) {
          const at = [0, 1, 2, 3].map((d) => t.line + d).find((n) => lines[n - 1]?.includes(id)) ?? t.line;
          add(id, { file, line: at, text: t.title, suite: false }, true, true);
        } else {
          const s = suites.filter((x) => x.id === id && x.line <= t.line).pop();
          add(id, s ? { file, line: s.line, text: s.text, suite: true } : { file, line: t.line, text: t.title, suite: false }, true, true);
        }
      }
      for (const s of suites) if (used.has(s.id)) add(s.id, { file, line: s.line, text: s.text, suite: true }, true, false);
    }
    if (unreadable) {
      partial = true;
      notes.push(`${plural(unreadable, 'test file was', 'test files were')} unreadable or did not parse, so spec IDs used only there may be missing.`);
    }

    // Same exclusions as the JS/TS path. A .rs file only counts when it holds tests, or nearly every Rust repo would read as partial.
    const RUST_TESTS = /#\[(?:cfg\(test\)|(?:[\w]+::)*test\b[^\]]*)\]/;
    const candidates = ctx.files.filter(
      (f) =>
        bridgedLanguage(f) &&
        !matchesAny(f, cfg.fixtures.globs) &&
        !isE2eFile(cfg, f) &&
        !E2E_DIR.test(f) &&
        (bridgedLanguage(f) !== 'rust' || RUST_TESTS.test(readRepoText(ctx.cwd, f) ?? '')),
    );
    if (candidates.length) {
      const langs = [...new Set(candidates.map((f) => BRIDGED[bridgedLanguage(f) as Bridged]))].sort().join(' and ');
      const bin = ropelineBinary();
      let files: RopelineFile[] | null = null;
      if (!bin) notes.push(`${langs} tests were not read because ropeline is not installed, so spec IDs used only there are not proposed.`);
      else
        try {
          files = readRopeline(bin, ctx.cwd, candidates);
        } catch (e) {
          notes.push(`${langs} tests were not read because ropeline failed: ${sanitise((e as Error).message.split('\n')[0], 120)}.`);
        }
      if (!files) partial = true;
      const set = new Set(candidates);
      const read = (files ?? []).filter((x) => set.has(x.path) && safeRepoFile(ctx.cwd, x.path)).sort((a, b) => (a.path < b.path ? -1 : 1));
      for (const f of read) {
        if (f.truncated || f.syntax_error) {
          partial = true;
          notes.push(`${sanitise(f.path, 120)} was only partly read, so some of its spec IDs may be missing.`);
        }
        for (const t of f.tests) {
          if (!t.spec || !wanted(t.spec)) continue;
          const explicit = t.spec_source === 'title' || t.spec_source === 'doc';
          add(t.spec, { file: f.path, line: t.line, text: leadId(t.title) === t.spec ? t.title : null, suite: false }, explicit, true);
        }
      }
    }

    const knownPrefixes = new Set(Object.keys(cfg.specs.items).map((k) => k.slice(0, k.lastIndexOf('-')).toUpperCase()));
    const proposals: Draft[] = [];
    const texts = new Map<string, string | null>();
    for (const id of [...found.keys()].sort()) {
      const f = found.get(id) as Found;
      const hits = [...f.hits.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
      // A describe that opens with the ID names the behaviour best; a test title is the fallback.
      const pick = hits.find((h) => h.suite && h.text !== null && leadId(h.text) === id) ?? hits.find((h) => h.text !== null);
      let behaviour = pick?.text ? safe(leadId(pick.text) === id ? stripId(pick.text) : pick.text, 300) : '';
      if (behaviour.length < 3) behaviour = `Behaviour covered by tests tagged ${id}`;
      // Stop at the evidence cap, and read each file once per scan however many hits it holds.
      const evidence: Evidence[] = [];
      for (const h of hits) {
        if (evidence.length >= MAX_EVIDENCE) break;
        if (!texts.has(h.file)) texts.set(h.file, readRepoText(ctx.cwd, h.file));
        const e = cite(ctx.cwd, h.file, h.line, h.line, texts.get(h.file) ?? null);
        if (e) evidence.push(fit(e));
      }
      if (!evidence.length) continue;
      const ticked = f.explicit && looksLikeSpec(id, f.tests, knownPrefixes);
      const guess = !f.explicit
        ? ' The ID was decoded from a test name, so check it is a real spec ID first.'
        : ticked
          ? ''
          : ' It is not pre-ticked: one test uses it and it does not look like this project\'s IDs, so it may be the name of something else (like SHA-256).';
      proposals.push({
        kind: 'spec',
        source: 'observed',
        confidence: f.explicit ? 'high' : 'low',
        recommended: ticked,
        tool: TOOL,
        title: clip(`Add spec ${id} (tier T2): "${clip(behaviour, 150)}". ${plural(f.tests, 'test already uses', 'tests already use')} it.`, 300),
        detail: `T2 is a safe default tier; after confirming, raise it to T1 in guardrails.config.json if breaking this behaviour would be serious.${guess}`,
        evidence,
        fragment: { id, tier: 'T2', behaviour },
      });
    }
    return { proposals, ...(notes.length ? { notes } : {}), ...(partial ? { partial } : {}) };
  },
};
