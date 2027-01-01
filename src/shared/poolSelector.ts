export function matchPoolsBySlugOrName<T extends { slug: string; name: string }>(
  pools: readonly T[],
  selector: string
): T[] {
  const lower = selector.toLowerCase();
  const bySlug = pools.find((pool) => pool.slug.toLowerCase() === lower);
  return bySlug ? [bySlug] : pools.filter((pool) => pool.name.toLowerCase() === lower);
}
