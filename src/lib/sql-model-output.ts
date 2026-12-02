import type { UIMessage } from 'ai';

export const SQL_MODEL_MAX_ROWS = 100;
export const SQL_MODEL_MAX_BYTES = 32 * 1024;

// Keep exact values in the preview; never shorten evidence or round numbers.
// This also accepts an already compacted history entry without losing its total.
export function sqlModelOutput(output: unknown): unknown {
  if (!output || typeof output !== 'object' || !('ok' in output) || output.ok !== true || !('rows' in output) || !Array.isArray(output.rows)) return output;
  const result = output as Record<string, unknown> & { rows: unknown[] };
  const rowCount = typeof result.rowCount === 'number' ? result.rowCount : result.rows.length;
  const rows: unknown[] = [];
  let bytes = 2;
  const encoder = new TextEncoder();
  for (const row of result.rows.slice(0, SQL_MODEL_MAX_ROWS)) {
    bytes += encoder.encode(JSON.stringify(row)).length + (rows.length ? 1 : 0);
    if (bytes > SQL_MODEL_MAX_BYTES) break;
    rows.push(row);
  }
  return {
    ...result, rows, rowCount,
    columns: result.columns ?? Object.keys(result.rows[0] ?? {}),
    modelRowsIncluded: rows.length,
    modelRowsOmitted: Math.max(0, rowCount - rows.length),
    modelNote: rows.length < rowCount
      ? 'Only a bounded preview is included in model context. The application retains the full returned result. Do not infer totals, distributions or absence from this preview. Query SQL aggregates or targeted records/passages for further analysis.'
      : 'All returned rows are included in model context.'
  };
}

// Compact only the outgoing request, leaving complete tables and CSV data in the UI.
export function compactSqlMessages<T extends UIMessage>(messages: T[]): T[] {
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) => part.type === 'tool-runSql' && 'output' in part
      ? { ...part, output: sqlModelOutput(part.output) } : part)
  }));
}
