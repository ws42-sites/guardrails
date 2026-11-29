import { describe, expect, it } from 'vitest';
import { checkLanguages } from '../src/checks/unchecked.js';
import { repo } from './helpers/repo.js';

describe('CFG-01 single-file component languages are reported as unread', () => {
  it('reports .vue, .svelte and .astro files so a repo of only those cannot PASS silently', () => {
    const r = repo({ 'src/App.vue': '<script>1</script>\n', 'src/App.svelte': '<script>1</script>\n', 'src/p.astro': '---\n---\n' });
    const found = checkLanguages(r.ctx()).violations.map((v) => v.message.split(' ').slice(0, 3).join(' ')).sort();
    expect(found).toEqual(['1 Astro file', '1 Svelte file', '1 Vue file']);
  });
});
