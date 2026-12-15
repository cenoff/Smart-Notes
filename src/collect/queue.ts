import { WORD_GROUPS, type WordGroup } from "./words";

export interface QueueItem {
  /** Identifies the item for good: the round and the text, so a changed list never loses progress. */
  key: string;
  text: string;
  group: string;
  round: number;
}

function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Small seeded generator, so the order is the same on every launch and in tests. */
function random(seed: string): () => number {
  let a = hash(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: readonly T[], seed: string): T[] {
  const out = [...items];
  const rnd = random(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * Round after round through the whole list, every round in a different mixed order: writing the
 * same word three times in a row makes three copies of one movement, not three samples.
 */
export function buildQueue(groups: readonly WordGroup[] = WORD_GROUPS): QueueItem[] {
  const rounds = Math.max(0, ...groups.map((g) => g.repeats));
  const queue: QueueItem[] = [];
  for (let r = 1; r <= rounds; r++) {
    const round: QueueItem[] = [];
    for (const g of groups) {
      if (r > g.repeats) continue;
      for (const text of g.items) round.push({ key: `${r}|${text}`, text, group: g.id, round: r });
    }
    queue.push(...shuffled(round, `round-${r}`));
  }
  return queue;
}

/** The first item that is not done yet, or null when everything is written. */
export function pending(queue: readonly QueueItem[], done: ReadonlySet<string>): QueueItem | null {
  return queue.find((q) => !done.has(q.key)) ?? null;
}

export function progress(queue: readonly QueueItem[], done: ReadonlySet<string>): { done: number; total: number } {
  let n = 0;
  for (const q of queue) if (done.has(q.key)) n++;
  return { done: n, total: queue.length };
}
