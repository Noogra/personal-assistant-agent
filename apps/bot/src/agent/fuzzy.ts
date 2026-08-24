// Word-overlap fuzzy matching. Hebrew morphology makes exact substrings
// brittle ("להגיש" vs "הגשת"), so when a substring match fails we fall back
// to scoring by shared words.

function words(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);
}

// Score = number of shared words. Returns the best-scoring items (all ties),
// requiring at least 2 shared words — or 1 when the needle itself is a single
// word — so unrelated items don't get matched by accident.
export function fuzzyMatches<T>(needle: string, items: T[], text: (item: T) => string): T[] {
  const nWords = words(needle);
  if (nWords.length === 0) return [];
  const minScore = nWords.length === 1 ? 1 : 2;
  let best: T[] = [];
  let bestScore = 0;
  for (const item of items) {
    const itemWords = new Set(words(text(item)));
    const score = nWords.filter((w) => itemWords.has(w)).length;
    if (score > bestScore) {
      best = [item];
      bestScore = score;
    } else if (score === bestScore && score > 0) {
      best.push(item);
    }
  }
  return bestScore >= minScore ? best : [];
}

// Substring first, fuzzy fallback — the standard resolution order for
// matching a user phrase against stored titles.
export function matchByText<T>(needle: string, items: T[], text: (item: T) => string): T[] {
  const lowered = needle.toLowerCase();
  const hits = items.filter((item) => text(item).toLowerCase().includes(lowered));
  return hits.length > 0 ? hits : fuzzyMatches(needle, items, text);
}
