import { sanitise } from './evidence.js';
import { SCAN_PRODUCER, type Evidence, type Proposal, type ScanFile } from './schema.js';

// Everything a person or agent sees about proposals comes from here, so the wording stays in one place.
// Proposals.json is a local file an agent could have edited: repo-derived text is cleaned again at render time.
export interface ReviewOpts {
  includeInferred?: boolean;
  /** The project has guardrails.md only; confirm cannot write it, so no confirm command is offered. */
  mdOnly?: boolean;
}

const CONFIRM = 'npx guardrails confirm';
const HUMAN_ONLY = 'Only a person can run confirm. Agents can show this list but cannot accept it.';
const INSTRUCTIONS =
  "Show these to the user as numbered choices in these groups, one plain sentence each, with a 'Give me more detail on X' option per item. You cannot accept proposals. Give the user the confirm command to run themselves.";

export interface ReviewItem {
  n: number;
  id: string;
  kind: Proposal['kind'];
  source: Proposal['source'];
  tool: string;
  title: string;
  recommended: boolean;
  confidence: Proposal['confidence'];
  evidence: { path: string; line: number; excerpt: string }[];
}
export interface ReviewJson {
  digest: string;
  revision: string;
  partial: boolean;
  notes: string[];
  items: ReviewItem[];
  hiddenInferred: number;
  skipped: { tool: string; path: string; line: number; reason: string }[];
  commands: { recommended: string | null; pickExample: string | null };
  humanOnly: true;
  instructions: string;
}

/** Display order: recommended first, then unticked observed/imported, then inferred (only when asked). */
export function numbered(file: ScanFile, opts: ReviewOpts = {}): Proposal[] {
  const ps = file.proposals;
  const rec = ps.filter((p) => p.recommended && p.source !== 'inferred');
  const rest = ps.filter((p) => !p.recommended && p.source !== 'inferred');
  const inferred = opts.includeInferred ? ps.filter((p) => p.source === 'inferred') : [];
  return [...rec, ...rest, ...inferred];
}

export function confirmCommand(digest: string, ids: 'recommended' | string[]): string {
  return `${CONFIRM} --accept ${ids === 'recommended' ? 'recommended' : ids.join(',')} --digest ${digest}`;
}

const clean = (s: string, max = 300) => sanitise(s, max);
const cite = (e: Pick<Evidence, 'path' | 'line' | 'excerpt'>) => ({ path: clean(e.path, 512), line: e.line, excerpt: clean(e.excerpt, 240) });
const evLine = (e: Pick<Evidence, 'path' | 'line' | 'excerpt'>) => {
  const c = cite(e);
  return `${c.path} line ${c.line}: "${c.excerpt}"`;
};

const hiddenCount = (file: ScanFile, opts: ReviewOpts) => (opts.includeInferred ? 0 : file.proposals.filter((p) => p.source === 'inferred').length);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function pickExample(items: Proposal[], digest: string): string {
  const pool = items.filter((p) => !p.recommended);
  const pick = (pool.length ? pool : items).slice(0, 2).map((p) => p.id);
  return confirmCommand(digest, pick.length ? pick : ['p-<id>']);
}

export function reviewText(file: ScanFile, digest: string, opts: ReviewOpts = {}): string {
  const items = numbered(file, opts);
  const n = new Map(items.map((p, i) => [p.id, i + 1]));
  const out: string[] = [];
  out.push(items.length ? `Guardrails found ${plural(items.length, 'thing', 'things')} your project already has.` : 'Guardrails found nothing new to turn on.');
  const line = (p: Proposal) => [`  ${n.get(p.id)}. [${p.id}] ${clean(p.title)}`, `     ${evLine(p.evidence[0])}`];
  const group = (heading: string, ps: Proposal[]) => {
    if (!ps.length) return;
    out.push('', `${heading}:`, ...ps.flatMap(line));
  };
  group('Recommended (confirm turns these on)', items.filter((p) => p.recommended && p.source !== 'inferred'));
  group('Not ticked (pick by ID if you want them)', items.filter((p) => !p.recommended && p.source !== 'inferred'));
  group('Guesses (not ticked; pick by ID only if they look right)', items.filter((p) => p.source === 'inferred'));
  const hidden = hiddenCount(file, opts);
  if (hidden) out.push('', `${plural(hidden, 'guess was', 'guesses were')} hidden. Ask to include guesses to see ${hidden === 1 ? 'it' : 'them'}.`);
  if (file.skipped.length) out.push('', 'Left in their own tool (not turned into Guardrails rules):', ...file.skipped.map((s) => `  ${clean(s.evidence.path, 512)} line ${s.evidence.line}: ${clean(s.reason)}`));
  if (file.partial) out.push('', 'This list may be incomplete: some files could not be read or are not supported yet.');
  if (file.notes.length) out.push('', 'Notes:', ...file.notes.map((x) => `  ${clean(x)}`));
  if (items.length && opts.mdOnly) {
    // confirm would refuse to write, so printing its command only sends a first-time user into an error.
    out.push('', 'Confirm cannot add these: this project only has guardrails.md. Add the rules you want to guardrails.md by hand, or create guardrails.config.json first.');
  } else if (items.length) {
    // A recommended command with nothing recommended would only write an empty log line.
    if (items.some((p) => p.recommended)) out.push('', 'To turn on the recommended items:', `  ${confirmCommand(digest, 'recommended')}`);
    out.push('', 'To pick specific ones by ID:', `  ${pickExample(items, digest)}`);
  }
  out.push('', HUMAN_ONLY);
  return out.join('\n');
}

const SOURCE_WORDS = {
  imported: 'It comes from a rule a person already wrote in another tool, so it is the most trustworthy kind.',
  observed: 'It is a fact Guardrails saw in your project, such as an existing test title.',
  inferred: 'It is a guess, so it is never ticked and needs your judgement.',
} as const;
const CONF_WORDS = { high: 'high', medium: 'medium', low: 'low' } as const;

function addsWords(p: Proposal): { plain: string; config: unknown } {
  switch (p.kind) {
    case 'architecture.forbidden':
      return {
        plain: `It adds a rule that code matching "from" must not depend on code matching "to". New violations are blocked straight away; violations that already exist are recorded and left alone.`,
        config: { architecture: { forbidden: [p.fragment] } },
      };
    case 'lock.path':
      return { plain: 'It locks this path so an agent cannot edit it without a person approving.', config: { lock: { paths: [p.fragment.path] } } };
    case 'tier':
      return { plain: `It puts files matching this pattern in tier ${p.fragment.tier}, which sets how strictly their tests are checked.`, config: { tiers: { [p.fragment.tier]: [p.fragment.glob] } } };
    case 'spec':
      return {
        plain: `It registers the behaviour ${p.fragment.id} so tests can use it as their ID.`,
        config: { specs: { items: { [p.fragment.id]: { tier: p.fragment.tier, behaviour: p.fragment.behaviour } } } },
      };
    case 'journey':
      return {
        plain: 'It adds this user journey as a draft. Journeys always land unapproved: only "npx guardrails journeys approve", run by a person, makes one count. Until then it blocks nothing.',
        config: { journeys: { items: { [p.fragment.id]: (({ id: _id, ...j }) => ({ ...j, approved: false, provenance: 'inferred', source: { by: SCAN_PRODUCER, inputs: [...new Set(p.evidence.map((e) => e.path))] } }))(p.fragment) } } },
      };
  }
}

export function explainText(file: ScanFile, id: string): string {
  const p = file.proposals.find((x) => x.id === id);
  if (!p) throw new Error(`No proposal with ID ${clean(id, 40)}. Run "npx guardrails proposals" to see the current list.`);
  const a = addsWords(p);
  const why = p.recommended
    ? 'Ticked: confirm --accept recommended includes it.'
    : p.source === 'inferred'
      ? 'Not ticked: guesses are never included by "recommended".'
      : 'Not ticked: you have to pick it by ID.';
  const out = [
    `${clean(p.title)}`,
    p.detail ? clean(p.detail, 600) : '',
    '',
    'Evidence:',
    ...p.evidence.map((e) => `  ${evLine(e)}${e.endLine > e.line ? ` (to line ${e.endLine})` : ''}`),
    '',
    'If accepted:',
    `  ${a.plain}`,
    'It adds this to guardrails.config.json:',
    JSON.stringify(a.config, null, 2).replace(/^/gm, '  '),
    '',
    `${why} Confidence is ${p.confidence}, and the source is ${clean(p.tool, 60)}. ${SOURCE_WORDS[p.source]}`,
    '',
    HUMAN_ONLY,
  ];
  // A missing detail leaves a blank pair; collapse it.
  return out.filter((l, i) => !(l === '' && out[i - 1] === '')).join('\n');
}

export function reviewJson(file: ScanFile, digest: string, opts: ReviewOpts = {}): ReviewJson {
  const ps = numbered(file, opts);
  return {
    digest,
    revision: clean(file.revision, 64),
    partial: file.partial,
    notes: file.notes.map((x) => clean(x)),
    items: ps.map((p, i) => ({
      n: i + 1, id: p.id, kind: p.kind, source: p.source, tool: clean(p.tool, 60), title: clean(p.title),
      recommended: p.recommended, confidence: p.confidence, evidence: p.evidence.map(cite),
    })),
    hiddenInferred: hiddenCount(file, opts),
    skipped: file.skipped.map((s) => ({ tool: clean(s.tool, 60), path: clean(s.evidence.path, 512), line: s.evidence.line, reason: clean(s.reason) })),
    commands: opts.mdOnly
      ? { recommended: null, pickExample: null }
      : { recommended: ps.some((p) => p.recommended) ? confirmCommand(digest, 'recommended') : null, pickExample: pickExample(ps, digest) },
    humanOnly: true,
    instructions: INSTRUCTIONS,
  };
}
