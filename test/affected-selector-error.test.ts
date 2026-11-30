import { afterEach, describe, expect, it, vi } from 'vitest';
import { affectedTests } from '../src/affected.js';
import { repo } from './helpers/repo.js';

// CI-02: guardrails affected selects tests whose import graph reaches, or whose source names, a changed file; global files select all.
// The graph step is replaced so a crash or a hang can be produced on demand.
const graph = vi.hoisted(() => ({ run: (): Promise<never> => new Promise(() => undefined) }));
vi.mock('../src/affected-graph.js', () => ({ importGraph: () => graph.run() }));

const FILES = { 'package.json': '{"name":"app"}\n', 'src/core/a.ts': 'export const a = 1;\n', 'src/core/a.test.ts': "import { a } from './a';\nvoid a;\n" };

afterEach(() => { vi.useRealTimers(); });

describe('CI-02 a selector that fails or hangs selects all with SELECTOR_ERROR', () => {
  it('CI-02 an exception in the graph step selects every test and says why', async () => {
    graph.run = () => Promise.reject(new Error('boom'));
    const r = repo(FILES).commit();
    r.write({ 'src/core/a.ts': 'export const a = 2;\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.code, out.reason, out.tests]).toEqual([true, 'SELECTOR_ERROR', 'the selector failed (boom)', ['src/core/a.test.ts']]);
  });

  it('CI-02 a graph step that never finishes is cut off at the timeout', async () => {
    graph.run = () => new Promise<never>(() => undefined);
    vi.useFakeTimers();
    const r = repo(FILES).commit();
    r.write({ 'src/core/a.ts': 'export const a = 2;\n' });
    const pending = affectedTests(r.dir, r.ctx().config, 'HEAD', { timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    const out = await pending;
    expect([out.all, out.code, out.reason]).toEqual([true, 'SELECTOR_ERROR', 'the selector failed (selection timed out)']);
  });
});
