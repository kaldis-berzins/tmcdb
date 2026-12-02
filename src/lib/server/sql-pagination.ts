import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { QueryValidationError } from './read-only';
import { serializeRows } from './sql-serialization';

type Cursor = { sql: string; pageSize: number; offset: number; fingerprint: string; started: number };
const fingerprint = (rows: unknown[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

export function createSqlPagination(validate: (sql: string) => string, execute: (sql: string) => Promise<unknown[]>) {
  // Like citation cursors, these expire after 30 minutes or a server restart.
  const secret = randomBytes(32);
  function encode(cursor: Cursor) {
    const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url');
    return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
  }
  function decode(token: string): Cursor {
    try {
      const [payload, signature, extra] = token.split('.');
      if (!payload || !signature || extra !== undefined) throw new Error();
      const expected = createHmac('sha256', secret).update(payload).digest();
      const actual = Buffer.from(signature, 'base64url');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
      const cursor: Cursor = JSON.parse(Buffer.from(payload, 'base64url').toString());
      if (Date.now() - cursor.started > 30 * 60_000) throw new Error();
      return cursor;
    } catch {
      throw new QueryValidationError('This table continuation is invalid or expired. Run the query again to load more rows.');
    }
  }
  async function page(cursor: Cursor) {
    const sql = validate(cursor.sql);
    const end = cursor.offset + cursor.pageSize;
    // Recheck the loaded prefix: arbitrary SQL has no guaranteed unique sort key.
    // Never append a page if changes or unstable ordering would skip/repeat rows.
    const rows = serializeRows(await execute(`SELECT * FROM (\n${sql}\n) AS llm_query_result LIMIT ${end + 1}`));
    if (cursor.offset && (rows.length < cursor.offset || fingerprint(rows.slice(0, cursor.offset)) !== cursor.fingerprint)) {
      throw new QueryValidationError('The query results or their order changed. Run the query again to load more rows consistently.');
    }
    const hasMore = rows.length > end;
    const loaded = rows.slice(cursor.offset, end);
    return {
      rows: loaded, rowCount: loaded.length, truncated: hasMore, hasMore,
      nextCursor: hasMore ? encode({ ...cursor, offset: end, fingerprint: fingerprint(rows.slice(0, end)) }) : null,
      completeness: 'unknown' as const,
      limitation: 'All query rows loaded does not establish completeness of the underlying search. The query may contain its own LIMIT.'
    };
  }
  return {
    first(sql: string, maxRows = 100) {
      const pageSize = Number.isFinite(maxRows) ? Math.min(Math.max(Math.floor(maxRows), 1), 500) : 100;
      return page({ sql, pageSize, offset: 0, fingerprint: '', started: Date.now() });
    },
    next(token: string) { return page(decode(token)); }
  };
}
