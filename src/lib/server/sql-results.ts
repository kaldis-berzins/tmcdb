import { QueryValidationError } from './read-only';
import { serializeRows } from './sql-serialization';

export const SQL_RESULT_LIMITS = { maxRows: 100_000, maxBytes: 10 * 1024 * 1024 };

// These are failure limits, not page sizes: a successful result is never cut short.
export function createSqlQuery(validate: (sql: string) => string, execute: (sql: string) => Promise<unknown[]>, limits = SQL_RESULT_LIMITS) {
  return async (sql: string) => {
    const statement = validate(sql);
    const rawRows = await execute(`SELECT * FROM (\n${statement}\n) AS llm_query_result LIMIT ${limits.maxRows + 1}`);
    if (rawRows.length > limits.maxRows) {
      throw new QueryValidationError(`The query exceeds the ${limits.maxRows.toLocaleString('en-US')}-row result limit. No partial table was returned. Aggregate the data or narrow the query explicitly.`);
    }
    const rows: Record<string, unknown>[] = [];
    let bytes = 2; // JSON array brackets
    for (const rawRow of rawRows) {
      const row = serializeRows([rawRow])[0] as Record<string, unknown>;
      bytes += Buffer.byteLength(JSON.stringify(row), 'utf8') + (rows.length ? 1 : 0);
      if (bytes > limits.maxBytes) {
        throw new QueryValidationError(`The query exceeds the ${limits.maxBytes.toLocaleString('en-US')}-byte result limit. No partial table was returned. Select fewer columns, shorter evidence passages, or aggregate the data.`);
      }
      rows.push(row);
    }
    return {
      rows, rowCount: rows.length, columns: Object.keys(rows[0] ?? {}),
      completeness: 'unknown' as const,
      limitation: 'All query rows are shown. The SQL filters and any explicit LIMIT define the result; this does not establish coverage of all relevant decisions.'
    };
  };
}
