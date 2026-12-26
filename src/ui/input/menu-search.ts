/** Stable ranking puts direct command names ahead of hits in explanatory text. */
export function searchMenu<T>(items: readonly T[], query: string, fields: (item: T) => [string, string?], fuzzy = false): readonly T[] {
  const fold = (s: string) => s.normalize('NFKC').toLowerCase();
  const terms = fold(query.trim()).split(/\s+/);
  if (!terms[0]) return items;
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const [label, detail = ''] = fields(item);
    const name = fold(label),
      extra = fold(detail);
    let score = 0;
    for (const term of terms) {
      if (name === term) continue;
      if (name.startsWith(term)) score += 1;
      else if (name.includes(term)) score += 2;
      else if (extra.startsWith(term)) score += 3;
      else if (extra.includes(term)) score += 4;
      else if (fuzzy && term.length > 1 && subsequence(name, term)) score += 5;
      else {
        score = -1;
        break;
      }
    }
    if (score >= 0) scored.push({ item, score });
  }
  return scored.sort((a, b) => a.score - b.score).map((match) => match.item);
}
function subsequence(text: string, term: string) {
  let index = 0;
  for (const ch of term) {
    const next = text.indexOf(ch, index);
    if (next < 0) return false;
    index = next + ch.length;
  }
  return true;
}
