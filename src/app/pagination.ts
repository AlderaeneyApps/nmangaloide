/** One index per result set. API pages can overlap, including within a single response. */
export function unseenItems<T extends { id: number }>(items: readonly T[], seen: Set<number>): T[] {
  return items.filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
