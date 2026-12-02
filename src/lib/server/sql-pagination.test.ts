import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqlPagination } from './sql-pagination';
import { validateReadOnlySql } from './sql';

function fixture(initialRows: unknown[]) {
  let rows = initialRows;
  const queries: string[] = [];
  const pager = createSqlPagination(validateReadOnlySql, async (sql) => {
    queries.push(sql);
    const limits = [...sql.matchAll(/LIMIT (\d+)/g)].map((match) => Number(match[1]));
    return rows.slice(0, Math.min(...limits));
  });
  return { pager, queries, replace(next: unknown[]) { rows = next; } };
}

test('SQL pages detect more rows, preserve duplicates and stop exactly at the end', async () => {
  const rows = [{ id: 1 }, { id: 1 }, { id: 3 }, { id: 4 }, { id: 5 }];
  const { pager } = fixture(rows);
  const first = await pager.first('SELECT id FROM example ORDER BY id', 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.rowCount, 2);
  assert.ok(first.nextCursor);
  const second = await pager.next(first.nextCursor);
  assert.equal(second.hasMore, true);
  const last = await pager.next(second.nextCursor!);
  assert.deepEqual([...first.rows, ...second.rows, ...last.rows], rows);
  assert.equal(last.hasMore, false);
  assert.equal(last.truncated, false);
  assert.equal(last.nextCursor, null);
  assert.equal(last.completeness, 'unknown');
  assert.deepEqual(await pager.next(first.nextCursor), second, 'Retrying the same page is safe');
});

test('empty, exact-size and explicitly limited queries do not advertise another page', async () => {
  const { pager, queries, replace } = fixture([]);
  assert.equal((await pager.first('SELECT id FROM example', 2)).hasMore, false);
  replace([{ id: 1 }, { id: 2 }]);
  assert.equal((await pager.first('SELECT id FROM example', 2)).hasMore, false);
  replace([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
  const first = await pager.first('SELECT id FROM example ORDER BY id LIMIT 3;', 2);
  const last = await pager.next(first.nextCursor!);
  assert.deepEqual(last.rows, [{ id: 3 }]);
  assert.equal(last.hasMore, false);
  assert.match(queries.at(-1)!, /ORDER BY id LIMIT 3\n/);
});

test('changed or reordered loaded rows cannot cause silent omissions on continuation', async () => {
  const { pager, replace } = fixture([{ id: 1 }, { id: 2 }, { id: 3 }]);
  const first = await pager.first('SELECT id FROM example', 2);
  for (const changed of [[{ id: 2 }, { id: 1 }, { id: 3 }], [{ id: 1 }], [{ id: 1 }, { id: 4 }, { id: 3 }]]) {
    replace(changed);
    await assert.rejects(async () => pager.next(first.nextCursor!), /results or their order changed/);
  }
});

test('page fingerprints use JSON-safe values and page sizes remain bounded', async () => {
  const row = { count: 9007199254740993n, date: new Date('2026-01-01T00:00:00Z') };
  const { pager } = fixture(Array.from({ length: 501 }, () => row));
  const first = await pager.first('SELECT count, date FROM example', 10_000);
  assert.equal(first.rows.length, 500);
  const last = await pager.next(first.nextCursor!);
  assert.deepEqual(last.rows, [{ count: '9007199254740993', date: '2026-01-01T00:00:00.000Z' }]);
  assert.equal(last.hasMore, false);
});

test('tampered and expired cursors and write queries are rejected before execution', async (t) => {
  const { pager, queries } = fixture([{ id: 1 }, { id: 2 }]);
  const first = await pager.first('SELECT id FROM example', 1);
  const [payload, signature] = first.nextCursor!.split('.');
  const modified = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString()), sql: 'DELETE FROM example' })).toString('base64url');
  for (const token of ['invalid', `${modified}.${signature}`, `${first.nextCursor}.extra`]) {
    await assert.rejects(async () => pager.next(token), /invalid or expired/);
  }
  await assert.rejects(async () => pager.first('DELETE FROM example'), /Only SELECT or WITH/);
  t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
  await assert.rejects(async () => pager.next(first.nextCursor!), /invalid or expired/);
  assert.equal(queries.length, 1);
});
