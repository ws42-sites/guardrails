import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Agent settings and MCP files init merges hook entries into. */
export const AGENT_JSON_FILES = ['.claude/settings.json', '.mcp.json', '.gemini/settings.json', '.agents/hooks.json', '.agents/mcp_config.json', '.codex/hooks.json'];

export const BOM = '\uFEFF';

/** A JSON object from an editor-saved file. The BOM is noted so a rewrite can keep it; null when the text is not a JSON object (comments, trailing commas, a syntax error). */
export function parseAgentJson(text: string): { value: Record<string, unknown>; bom: boolean } | null {
  const bom = text.startsWith(BOM);
  try {
    const value: unknown = JSON.parse(bom ? text.slice(1) : text);
    return value && typeof value === 'object' && !Array.isArray(value) ? { value: value as Record<string, unknown>, bom } : null;
  } catch {
    return null;
  }
}

/** Existing agent files init cannot merge into, so their hooks are not installed. The summary must not call that "nothing to add". */
export function unreadableAgentFiles(cwd: string): string[] {
  return AGENT_JSON_FILES.filter((f) => {
    const file = join(cwd, f);
    try {
      return existsSync(file) && parseAgentJson(readFileSync(file, 'utf8')) === null;
    } catch {
      return false;
    }
  });
}
