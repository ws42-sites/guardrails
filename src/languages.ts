// Languages the code and test rules cannot parse yet. When one gains a reader, move it out of this table.
// Shared by CHECK-1 (which finds them) and coverage.acknowledged (which names them), so the two cannot drift.
export const UNREAD_EXT: Record<string, string> = {
  py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin', kts: 'Kotlin', scala: 'Scala', cs: 'C#', rb: 'Ruby',
  php: 'PHP', swift: 'Swift', dart: 'Dart', ex: 'Elixir', exs: 'Elixir',
  c: 'C/C++', h: 'C/C++', cc: 'C/C++', cpp: 'C/C++', cxx: 'C/C++', hpp: 'C/C++', hh: 'C/C++',
  // Single-file components carry script blocks the code rules never open.
  vue: 'Vue', svelte: 'Svelte', astro: 'Astro',
};

/** Language names as CHECK-1 prints them, in table order without repeats. */
export const LANGUAGE_NAMES: string[] = [...new Set(Object.values(UNREAD_EXT))];

export const isLanguageName = (name: string): boolean => LANGUAGE_NAMES.some((n) => n.toLowerCase() === name.toLowerCase());
