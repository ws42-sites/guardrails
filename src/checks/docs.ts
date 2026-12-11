import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { CONFIG_MD } from '../config.js';
import type { CheckContext, CheckOutput, Violation } from '../types.js';
import { lineCount, listFiles, matchesAny, mergeBase, readText, showAt, violation } from '../util.js';

/** Other prose formats that count as docs even when docs.extensions leaves them out, so a rename cannot dodge DOC-1. */
const EXTRA_DOC_EXT = ['.markdown', '.mdown', '.mkd', '.adoc', '.asciidoc', '.org', '.textile'];
/** A pointer is one short line; a long single line can carry a whole instruction file. */
const POINTER_MAX_CHARS = 200;

/** DOC-1 allowlist (incl. doc-in-disguise), DOC-2 one agent file, DOC-3 length caps. */
export function checkDocs(ctx: CheckContext, files = listFiles(ctx.cwd)): CheckOutput {
  const { docs } = ctx.config;
  const v: Violation[] = [];
  const exts = docs.extensions.map((e) => e.toLowerCase());
  const pointers = new Set(docs.pointerFiles);

  for (const f of files) {
    if (pointers.has(f) || f === CONFIG_MD) continue;
    const isDoc = exts.includes(extname(f).toLowerCase()) || EXTRA_DOC_EXT.includes(extname(f).toLowerCase());
    const disguised = matchesAny(f, docs.disguise);
    // A basename-only ignore (**/LICENSE*) must not hide a disguised plan such as docs/LICENSE-plan.md; folder ignores still apply.
    const hits = docs.ignore.filter((g) => matchesAny(f, [g]));
    if (hits.length && !(disguised && hits.every((g) => /^[*][*]\/[^/]+$/.test(g)))) continue;
    if (!isDoc && !disguised) continue;
    if (matchesAny(f, docs.runtime)) continue;
    if (matchesAny(f, docs.allow) || f === docs.agentFile || (ctx.config.runbook.enabled && f === ctx.config.runbook.file)) {
      const cap = docs.maxLines[f] ?? docs.maxLines[basename(f)] ?? docs.maxLines.default;
      const n = lineCount(readText(ctx.cwd, f));
      if (cap && n > cap) v.push(violation('DOC-3', f, `${n} lines (cap ${cap}). Move rules into checks and trim it.`, 'cap'));
      continue;
    }
    v.push(
      violation('DOC-1', f, disguised && !isDoc
        ? 'looks like a doc in disguise (notes/todo/plan file). Put it in an allowlisted doc or delete it.'
        : `not in docs.allow. Move the content into ${docs.agentFile}, another allowlisted doc or a check, then delete it.`, 'file'),
    );
  }

  const agent = docs.agentFile;
  if (!existsSync(join(ctx.cwd, agent))) v.push(violation('DOC-2', agent, `missing ${agent}, the canonical agent instruction file. Run "guardrails init".`, 'missing'));
  else if (!readText(ctx.cwd, agent).trim()) v.push(violation('DOC-2', agent, `${agent} is empty. It is the one canonical agent instruction file.`, 'empty'));
  else if (ctx.base) {
    // Diff mode: gutting the instruction file in a PR is worth a look even though it still exists.
    const before = showAt(ctx.cwd, mergeBase(ctx.cwd, ctx.base), agent);
    const was = before ? lineCount(before) : 0;
    const now = lineCount(readText(ctx.cwd, agent));
    if (was >= 20 && now * 2 < was) v.push(violation('DOC-2', agent, `${agent} shrank from ${was} to ${now} lines in this change. Confirm the instructions were moved on purpose, not removed.`, 'shrank'));
  }
  for (const p of docs.pointerFiles) {
    const abs = join(ctx.cwd, p);
    if (!existsSync(abs)) continue;
    if (lstatSync(abs).isSymbolicLink() && basename(readlinkSync(abs)) === basename(agent)) continue;
    const body = readText(ctx.cwd, p).trim();
    const oneLine = body.split('\n').filter((l) => l.trim()).length <= 1;
    if (!oneLine || body.length > POINTER_MAX_CHARS || !body.includes(basename(agent)))
      v.push(violation('DOC-2', p, `must be a one-line pointer to ${agent} (e.g. "See ${agent}."), or a symlink to it. Move its content into ${agent}.`, 'pointer'));
  }

  for (const [doc, links] of Object.entries(docs.requiredLinks)) {
    if (!existsSync(join(ctx.cwd, doc))) continue;
    const body = readText(ctx.cwd, doc);
    for (const l of links) if (!body.includes(l)) v.push(violation('DOC-1', doc, `must link to ${l}.`, `link:${l}`));
  }
  return { violations: v };
}
