import { createInterface } from 'node:readline/promises';
import { loadConfig } from '../config.js';
import { assertHuman } from '../journeys.js';
import { ConfirmError, confirmProposals } from './confirm.js';
import { readScan, scanRepo, writeScan } from './index.js';
import { explainText, numbered, reviewJson, reviewText } from './review.js';
import type { Proposal, ScanFile } from './schema.js';

// Terminal side of scan / proposals / confirm. Wording lives here and in review.ts; cli.ts only wires flags.
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const list = (v?: string) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function scanSummary(file: ScanFile): string {
  const shown = file.proposals.filter((p) => p.source !== 'inferred');
  const rec = shown.filter((p) => p.recommended).length;
  const hidden = file.proposals.length - shown.length;
  const parts = [`Found ${plural(file.proposals.length, 'proposal', 'proposals')}: ${rec} recommended, ${shown.length - rec} not ticked${hidden ? ` (${plural(hidden, 'guess', 'guesses')} hidden)` : ''}.`];
  if (file.skipped.length) parts.push(`${plural(file.skipped.length, 'rule', 'rules')} ${file.skipped.length === 1 ? 'was' : 'were'} left alone (npx guardrails proposals lists them).`);
  if (file.partial) parts.push('The list may be incomplete.');
  return parts.join(' ');
}

export async function runScan(cwd: string, o: { json?: boolean; all?: boolean }): Promise<number> {
  try {
    const file = scanRepo(cwd, { all: o.all });
    const { digest } = writeScan(cwd, file);
    if (o.json) console.log(JSON.stringify(reviewJson(file, digest), null, 2));
    else console.log(`${scanSummary(file)}\nNext: npx guardrails proposals (or ask your agent to review them with you)`);
    return 0;
  } catch (e) {
    console.error(msg(e));
    return 1;
  }
}

export function runProposals(cwd: string, o: { json?: boolean; explain?: string; includeInferred?: boolean }): number {
  try {
    const saved = readScan(cwd);
    if (!saved) {
      console.error('No proposals yet. Run npx guardrails scan first.');
      return 1;
    }
    if (o.explain) console.log(explainText(saved.file, o.explain));
    else if (o.json) console.log(JSON.stringify(reviewJson(saved.file, saved.digest, { includeInferred: o.includeInferred }), null, 2));
    else console.log(reviewText(saved.file, saved.digest, { includeInferred: o.includeInferred }));
    return 0;
  } catch (e) {
    console.error(msg(e));
    return 1;
  }
}

/** What a person typed at the prompt: Enter = recommended, numbers from the shown list, IDs, or none. */
export function parseSelection(input: string, shown: Proposal[]): { accept: string[] } | { error: string } {
  const text = input.trim();
  if (!text) return { accept: ['recommended'] };
  if (text.toLowerCase() === 'none') return { accept: [] };
  const ids = new Set(shown.map((p) => p.id));
  const out: string[] = [];
  for (const token of list(text)) {
    if (token === 'recommended' || ids.has(token)) out.push(token);
    else if (/^\d+$/.test(token)) {
      const p = shown[Number(token) - 1];
      if (!p) return { error: `${token} is not on the list (1 to ${shown.length}).` };
      out.push(p.id);
    } else return { error: `${token.slice(0, 40)} is not a number or ID from the list.` };
  }
  return { accept: [...new Set(out)] };
}

const commandForm = 'npx guardrails confirm --accept <ids|recommended> --digest <digest from npx guardrails proposals>';

export interface ConfirmFlags {
  accept?: string;
  reject?: string;
  digest?: string;
  by?: string;
  tty: boolean;
  /** Test seam for the prompt; defaults to readline on the real terminal. */
  ask?: (question: string) => Promise<string>;
}

const PROMPT = 'Accept which? Enter = the recommended items, numbers or IDs separated by commas, or none: ';

async function prompt(ask?: ConfirmFlags['ask']): Promise<string> {
  if (ask) return ask(PROMPT);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(PROMPT);
  } finally {
    rl.close();
  }
}

export async function runConfirm(cwd: string, f: ConfirmFlags): Promise<number> {
  let accept = list(f.accept);
  const reject = list(f.reject);
  let digest = f.digest ?? '';
  try {
    if (!accept.length && !reject.length) {
      if (!f.tty) {
        console.error(`Say what to confirm. Run: ${commandForm}`);
        return 1;
      }
      // Check first so an agent never gets as far as seeing a prompt.
      assertHuman(process.env, 'guardrails confirm');
      const saved = readScan(cwd);
      if (!saved) throw new ConfirmError('No proposals yet. Run npx guardrails scan first.');
      console.log(reviewText(saved.file, saved.digest));
      const picked = parseSelection(await prompt(f.ask), numbered(saved.file));
      if ('error' in picked) throw new ConfirmError(`${picked.error} Nothing was changed.`);
      if (!picked.accept.length) {
        console.log('Nothing accepted. Nothing was changed.');
        return 0;
      }
      accept = picked.accept;
      digest = saved.digest;
    }
    const r = await confirmProposals(cwd, { accept, reject, digest, by: f.by });
    const cfg = loadConfig(cwd);
    const out: string[] = [];
    if (r.accepted.length) out.push('Added to guardrails.config.json:', ...r.accepted.map((p) => `  ${p.title}`));
    if (r.alreadyPresent.length) out.push(`Already there: ${r.alreadyPresent.join(', ')}.`);
    if (r.rejected.length) out.push(`Rejected (they will not be proposed again): ${r.rejected.join(', ')}.`);
    if (!r.accepted.length && !r.rejected.length && !r.alreadyPresent.length) out.push('Nothing to change.');
    if (r.baselined) out.push(`${plural(r.baselined, 'existing violation', 'existing violations')} recorded in ${cfg.baselineFile} so only new ones block. This PR will need the ${cfg.labels.rebaseline} label.`);
    if (r.baselineError) out.push(r.baselineError);
    for (const p of r.accepted.filter((x) => x.kind === 'journey'))
      out.push(`Journeys do nothing until a person approves them: run npx guardrails journeys approve ${p.fragment.id} when you have checked it.`);
    const files = [...(r.configChanged ? ['guardrails.config.json'] : []), r.logFile, ...(r.baselined ? [cfg.baselineFile] : [])];
    out.push(`Commit ${files.join(', ').replace(/, ([^,]*)$/, ' and $1')}.`);
    if (r.accepted.length || r.rejected.length) out.push('The saved list is out of date until you run npx guardrails scan again.');
    console.log(out.join('\n'));
    return 0;
  } catch (e) {
    console.error(msg(e));
    return 1;
  }
}
