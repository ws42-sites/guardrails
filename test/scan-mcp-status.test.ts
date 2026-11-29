import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createServer } from '../src/mcp.js';
import { repo } from './helpers/repo.js';
import { config } from './helpers/scan-core.js';

const body = '() => { expect(1).toBe(1); }';
const specTest = (id: string) => `import { describe, it, expect } from 'vitest';\ndescribe('${id} Formats prices with two decimals', () => { it('rounds', ${body}); });\n`;
const withJourney = () => config({ journeys: { items: { 'CUJ-WAIT': { title: 'A user waits for approval', priority: 'P1', steps: ['open', 'wait'], approved: false } } } });

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text);
  return { client, call };
}

describe('MCP-03 MCP scan tools only read: they list and explain proposals and hand the human the confirm command', () => {
  it('MCP-03 status reports no list, then a current list, then stale once the project changes', async () => {
    const r = repo({ 'src/lib/fmt.test.ts': specTest('NEWX-01') }, withJourney());
    const { client, call } = await connect();
    const none = await call('guardrails_scan_status', { cwd: r.dir });
    expect([none.exists, none.digest, none.stale]).toEqual([false, null, false]);
    expect(none.unapprovedJourneys).toEqual(['CUJ-WAIT']);
    const scan = await call('guardrails_scan_proposals', { cwd: r.dir });
    const now = await call('guardrails_scan_status', { cwd: r.dir });
    expect([now.exists, now.digest, now.stale]).toEqual([true, scan.digest, false]);
    expect(now.pending.recommended).toBeGreaterThanOrEqual(1);
    r.write({ 'src/lib/more.test.ts': specTest('NEWX-02') });
    expect((await call('guardrails_scan_status', { cwd: r.dir })).stale).toBe(true);
    await client.close();
  });

  it('MCP-03 status counts what a person already decided', async () => {
    const r = repo({ 'src/lib/fmt.test.ts': specTest('NEWX-01'), '.guardrails/confirmations.jsonl': `${JSON.stringify({ accepted: [{ id: 'p-aaaaaaaaaaaa' }], rejected: ['p-bbbbbbbbbbbb', 'p-cccccccccccc'] })}\n` });
    const { client, call } = await connect();
    await call('guardrails_scan_proposals', { cwd: r.dir });
    const s = await call('guardrails_scan_status', { cwd: r.dir });
    expect(s.decided).toEqual({ accepted: 1, rejected: 2 });
    await client.close();
  });

  it('MCP-03 registers no tool that confirms, accepts, approves or writes', async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['guardrails_scan_proposals', 'guardrails_explain_proposal', 'guardrails_scan_status']));
    expect(names.filter((n) => /confirm|accept|approve|write/i.test(n))).toEqual([]);
    await client.close();
  });
});
