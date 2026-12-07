export type WindowCountRow<T> = T & { _total?: unknown };

export async function pageFromWindowRows<T extends object>(
  rows: Array<WindowCountRow<T>>,
  offset: number,
  countFallback: () => Promise<number>,
) {
  if (rows.length > 0) {
    const totalResults = Number(rows[0]._total || 0);
    const items = rows.map((row) => {
      const { _total, ...item } = row;
      return item as T;
    });
    return { items, totalResults };
  }
  // COUNT(*) OVER() has no row on an out-of-range page. Only that uncommon
  // recovery path needs a second query; the first/ordinary page uses one pool
  // checkout instead of two concurrent checkouts.
  return {
    items: [],
    totalResults: offset > 0 ? await countFallback() : 0,
  };
}
