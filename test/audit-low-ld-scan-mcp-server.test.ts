import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../src/mcp.js';
import { isStale, scanRepo, writeScan } from '../src/scan/index.js';
import type { Producer } from '../src/scan/schema.js';
import { repo } from './helpers/repo.js';
import { config, specDraft } from './helpers/scan-core.js';

// The scan reads PRODUCERS at run time, so tests swap what is in this one list.
const state = vi.hoisted(() => ({ producers: [] as Producer[] }));
vi.mock('../src/scan/producers.js', () => ({ PRODUCERS: state.producers }));
beforeEach(() => { state.producers.length = 0; });

async function call(name: string, args: Record<string, unknown>) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  const out = JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text);
  await client.close();
  return out;
}

describe('MCP-01 the scan tools stay responsive, bounded and cheap to ask about', () => {
  it('MCP-01 a stale check scans once when nothing was ever rejected', () => {
    let runs = 0;
    state.producers.push({ name: 'counter', run: () => { runs++; return { proposals: [] }; } });
    const r = repo({}, config()).commit();
    const { digest } = writeScan(r.dir, scanRepo(r.dir));
    runs = 0;
    expect(isStale(r.dir, digest)).toBe(false);
    expect(runs).toBe(1);
  });

  it('MCP-01 the scan gives the event loop a turn between producers, so the server can answer other requests mid-scan', async () => {
    let turned = false;
    const seen: boolean[] = [];
    const producer = (name: string): Producer => ({
      name,
      run: () => {
        seen.push(turned);
        setImmediate(() => { turned = true; });
        return { proposals: [] };
      },
    });
    state.producers.push(producer('one'), producer('two'), producer('three'));
    const r = repo({}, config()).commit();
    await call('guardrails_scan_proposals', { cwd: r.dir });
    expect(seen).toEqual([false, true, true]);
  });

  it('MCP-01 a long proposal list is cut to 50 items with the count left out and a pointer to the CLI', async () => {
    state.producers.push({ name: 'many', run: () => ({ proposals: Array.from({ length: 60 }, (_, i) => specDraft(`ITEM-${String(i + 1).padStart(2, '0')}`)) }) });
    const r = repo({}, config()).commit();
    const out = await call('guardrails_scan_proposals', { cwd: r.dir });
    expect(out.items).toHaveLength(50);
    expect(out.itemsOmitted).toBe(10);
    expect(out.omittedNote).toContain('npx guardrails proposals');
  });
});
