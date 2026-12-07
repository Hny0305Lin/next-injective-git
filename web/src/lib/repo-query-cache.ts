const queryCache = new Map<string, { value: unknown; timestamp: number }>();
const CACHE_TTL_MS = 30_000;

export async function cachedRepoQuery<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = queryCache.get(key);
  if (hit && Date.now() - hit.timestamp < CACHE_TTL_MS) return hit.value as T;
  const value = await load();
  queryCache.set(key, { value, timestamp: Date.now() });
  return value;
}

export function clearQueryCache(): void {
  queryCache.clear();
}
