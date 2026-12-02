export function columnKey(column: string) {
  return column.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

export function orderColumns(columns: string[]) {
  const priorities = [['url', 'decisionurl'], ['trademarkname'], ['casenumber']];
  const first = priorities.flatMap((keys) => columns.filter((column) => keys.includes(columnKey(column))));
  return [...first, ...columns.filter((column) => !first.includes(column))];
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// Keep SQL fields (including id, rowHeight, and $-prefixed fields) separate from grid metadata.
export function sqlGridRows(rows: Record<string, unknown>[], columns: string[]): ({ id: number } & Record<string, string | number>)[] {
  return rows.map((row, index) => ({
    id: index + 1,
    ...Object.fromEntries(columns.map((column, columnIndex) => [`column${columnIndex}`, formatValue(row[column])]))
  }));
}
