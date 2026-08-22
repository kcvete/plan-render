/**
 * A tiny cost-bounded LRU map.
 *
 * Every cache in this app is keyed by something a *slider* produces — a tint
 * amount, a colour, a texture resolution, a symbol seed — so an unbounded map
 * is an unbounded leak: one sweep of the Tint slider mints ~100 distinct keys,
 * and at export scale each of them pins a 2048² `ImageBitmap` (16 MB). Bounding
 * by cost rather than by entry count is what keeps a 512² preview cache
 * generous and a 2048² export cache small.
 *
 * Dependency-free and DOM-free on purpose: `src/engine` and `src/assets` both
 * use it and neither may depend on the other.
 */

interface Entry<V> {
  value: V;
  cost: number;
}

export interface LruOptions<V> {
  /** Total cost the cache may hold — bytes, entries, whatever `set` counts in. */
  maxCost: number;
  /**
   * Hard cap on entries, whatever they cost. A byte budget alone lets a cache
   * of cheap entries (a 64² texture is 16 KB) grow into thousands of keys.
   */
  maxEntries?: number;
  /** Never evict below this many entries, however costly they are. */
  minEntries?: number;
  /** Called for each entry dropped to stay inside the budget. Not called by `delete`. */
  onEvict?: (value: V, key: string) => void;
}

export class LruCache<V> {
  private readonly map = new Map<string, Entry<V>>();
  private readonly maxCost: number;
  private readonly maxEntries: number;
  private readonly minEntries: number;
  private readonly onEvict: ((value: V, key: string) => void) | undefined;
  private total = 0;

  constructor(options: LruOptions<V>) {
    this.maxCost = Math.max(1, options.maxCost);
    this.maxEntries = Math.max(1, options.maxEntries ?? Number.POSITIVE_INFINITY);
    this.minEntries = Math.max(1, Math.min(options.minEntries ?? 1, this.maxEntries));
    this.onEvict = options.onEvict;
  }

  get size(): number {
    return this.map.size;
  }

  /** Total cost currently held. */
  get cost(): number {
    return this.total;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Look up and mark as most recently used. */
  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // Re-inserting moves the key to the end of Map's insertion order.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  /** Look up without touching recency. */
  peek(key: string): V | undefined {
    return this.map.get(key)?.value;
  }

  set(key: string, value: V, cost = 1): void {
    const previous = this.map.get(key);
    if (previous) {
      this.total -= previous.cost;
      this.map.delete(key);
    }
    const entry: Entry<V> = { value, cost: Math.max(0, cost) };
    this.map.set(key, entry);
    this.total += entry.cost;
    this.trim();
  }

  /** Remove without reporting an eviction (used for failed promises). */
  delete(key: string): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    this.total -= entry.cost;
    this.map.delete(key);
    return true;
  }

  /** Drop everything. `evict` also runs `onEvict` for each entry. */
  clear(evict = false): void {
    if (evict && this.onEvict) {
      for (const [key, entry] of this.map) this.onEvict(entry.value, key);
    }
    this.map.clear();
    this.total = 0;
  }

  /** Oldest first, without touching recency. */
  *entries(): IterableIterator<[string, V]> {
    for (const [key, entry] of this.map) yield [key, entry.value];
  }

  *values(): IterableIterator<V> {
    for (const entry of this.map.values()) yield entry.value;
  }

  private trim(): void {
    while (
      (this.total > this.maxCost || this.map.size > this.maxEntries) &&
      this.map.size > this.minEntries
    ) {
      const oldest = this.map.keys().next();
      if (oldest.done) return;
      const key = oldest.value;
      const entry = this.map.get(key);
      this.map.delete(key);
      if (!entry) continue;
      this.total -= entry.cost;
      this.onEvict?.(entry.value, key);
    }
  }
}
