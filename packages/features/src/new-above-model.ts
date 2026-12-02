export function movedUp(before: readonly string[], after: readonly string[]): ReadonlySet<string> {
  const listed = new Set(after);

  const was = new Map<string, number>();

  for (const key of before) if (listed.has(key)) was.set(key, was.size);

  const kept = after.filter((key) => was.has(key));
  const ranks = kept.map((key) => was.get(key) ?? 0);

  const tops: number[] = [];
  const back: number[] = [];

  ranks.forEach((rank, at) => {
    let low = 0;
    let high = tops.length;

    while (low < high) {
      const middle = (low + high) >> 1;

      if ((ranks[tops[middle] ?? 0] ?? 0) < rank) low = middle + 1;
      else high = middle;
    }

    back[at] = low > 0 ? (tops[low - 1] ?? -1) : -1;
    tops[low] = at;
  });

  const run = new Set<number>();

  for (let at = tops.at(-1) ?? -1; at >= 0; at = back[at] ?? -1) run.add(at);

  return new Set(kept.filter((key, at) => !run.has(at) && at < (was.get(key) ?? 0)));
}
