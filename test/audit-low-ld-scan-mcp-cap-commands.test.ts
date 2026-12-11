import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../src/mcp.js';
import type { Producer } from '../src/scan/schema.js';
import { repo } from './helpers/repo.js';
import { config, specDraft } from './helpers/scan-core.js';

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

describe('MCP-01 a capped proposal list never hands over a command that covers hidden items', () => {
  it('MCP-01 with items omitted, the accept-recommended command is withheld and the note says why', async () => {
    state.producers.push({ name: 'many', run: () => ({ proposals: Array.from({ length: 60 }, (_, i) => specDraft(`ITEM-${String(i + 1).padStart(2, "0")}`, { recommended: true })) }) });
    const r = repo({}, config()).commit();
    const out = await call('guardrails_scan_proposals', { cwd: r.dir });
    expect(out.items.some((i: { recommended: boolean }) => i.recommended)).toBe(true);
    expect(out.commands.recommended).toBeNull();
    expect(out.omittedNote).toContain('recommended');
  });
});
