import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqlQuery } from './sql-results';
import { validateReadOnlySql } from './sql';
import { Prisma } from '../../../generated/prisma/client';

test('complete SQL results exceed former page limits and preserve duplicate rows', async () => {
  const rows = Array.from({ length: 2541 }, () => ({ id: 'duplicate', count: 9007199254740993n }));
  const queries: string[] = [];
  const run = createSqlQuery(validateReadOnlySql, async (sql) => { queries.push(sql); return rows; });
  const result = await run('SELECT id, count FROM example ORDER BY id;');
  assert.equal(result.rowCount, 2541);
  assert.equal(result.rows.length, 2541);
  assert.deepEqual(result.rows[2540], { id: 'duplicate', count: '9007199254740993' });
  assert.deepEqual(result.columns, ['id', 'count']);
  assert.equal(result.completeness, 'unknown');
  assert.equal('nextCursor' in result, false);
  assert.equal('hasMore' in result, false);
  assert.match(queries[0]!, /ORDER BY id\n\) AS llm_query_result LIMIT 100001$/);
});

test('explicit SQL limits are preserved and empty results remain valid', async () => {
  const run = createSqlQuery(validateReadOnlySql, async (sql) => {
    assert.match(sql, /ORDER BY id LIMIT 5\n/);
    return [];
  });
  const result = await run('SELECT id FROM example ORDER BY id LIMIT 5;');
  assert.equal(result.rowCount, 0);
  assert.deepEqual(result.rows, []);
  assert.match(result.limitation, /explicit LIMIT/);
});

test('oversized queries fail explicitly instead of returning a partial result', async () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const run = createSqlQuery(validateReadOnlySql, async () => rows, { maxRows: 2, maxBytes: 1000 });
  await assert.rejects(run('SELECT id FROM example'), /row result limit.*No partial table/);
  const exact = createSqlQuery(validateReadOnlySql, async () => rows.slice(0, 2), { maxRows: 2, maxBytes: 1000 });
  assert.equal((await exact('SELECT id FROM example')).rowCount, 2);
});

test('the byte limit uses serialized UTF-8 values including JSON punctuation', async () => {
  const rows = [{ evidence: '案件🙂', pct: new Prisma.Decimal('0.1234567890123456789'), date: new Date('2026-01-01Z') }];
  const expected = [{ evidence: '案件🙂', pct: '0.1234567890123456789', date: '2026-01-01T00:00:00.000Z' }];
  const size = Buffer.byteLength(JSON.stringify(expected));
  const run = (maxBytes: number) => createSqlQuery(validateReadOnlySql, async () => rows, { maxRows: 10, maxBytes })('SELECT evidence, pct, date FROM example');
  assert.deepEqual((await run(size)).rows, expected);
  await assert.rejects(run(size - 1), /byte result limit.*No partial table/);
});

test('read-only validation still rejects writes before execution', async () => {
  let executions = 0;
  const run = createSqlQuery(validateReadOnlySql, async () => { executions++; return []; });
  await assert.rejects(run('DELETE FROM "Decision"'), /Only SELECT or WITH/);
  await assert.rejects(run('SELECT 1; DROP TABLE "Decision"'), /Only one SQL statement/);
  assert.equal(executions, 0);
});
