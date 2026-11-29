// A criterion is *defined* by a list item that starts with its ID. Other mentions don't count (D18).
const DEFINITION = /^\s*(?:[-*+]|\d+[.)])\s+(?:\*\*|__)?(AC-\d+)\b/;
const FENCE = /^\s*(?:```|~~~)/;

export function extractAcceptanceCriteria(markdown: string): string[] {
  const found = new Set<string>();
  let inCode = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inCode = !inCode;
      continue;
    }
    const id = inCode ? undefined : DEFINITION.exec(line)?.[1];
    if (id) found.add(id);
  }
  if (found.size === 0) {
    throw new Error(
      'The spec has no acceptance criteria that Relay can read. ' +
        'Define each one as a list item that starts with its ID, for example "- AC-1: Given ...".',
    );
  }
  return [...found];
}
