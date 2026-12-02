import test from 'node:test';
import assert from 'node:assert/strict';
import type { UIMessage } from 'ai';
import { compactSqlMessages, sqlModelOutput, SQL_MODEL_MAX_BYTES, SQL_MODEL_MAX_ROWS } from './sql-model-output';

test('model previews preserve full counts without changing application rows', () => {
  const output = { ok: true, rowCount: 2541, rows: Array.from({ length: 2541 }, (_, id) => ({ id })) };
  const preview = sqlModelOutput(output) as typeof output & { modelRowsOmitted: number };
  assert.equal(preview.rows.length, SQL_MODEL_MAX_ROWS);
  assert.equal(preview.rowCount, 2541);
  assert.equal(preview.modelRowsOmitted, 2541 - SQL_MODEL_MAX_ROWS);
  assert.equal(output.rows.length, 2541);
  assert.deepEqual(sqlModelOutput(preview), preview, 'History compaction is idempotent');
});

test('large evidence rows are omitted, never silently shortened or rounded', () => {
  const output = { ok: true, rowCount: 2, rows: [{ evidence: '案件'.repeat(SQL_MODEL_MAX_BYTES), pct: '0.1234567890123456789' }, { evidence: 'Later row', pct: '1' }] };
  const preview = sqlModelOutput(output) as typeof output & { columns: string[]; modelRowsOmitted: number; modelNote: string };
  assert.deepEqual(preview.rows, []);
  assert.deepEqual(preview.columns, ['evidence', 'pct']);
  assert.equal(preview.modelRowsOmitted, 2);
  assert.match(preview.modelNote, /targeted records\/passages/);
  assert.equal(output.rows[0]!.evidence.length, 2 * SQL_MODEL_MAX_BYTES);
});

test('small aggregates, empty results and errors are preserved', () => {
  const rows = [{ outcome: 'CANCELLED', count: '2541', pct: '0.1234567890123456789' }];
  assert.deepEqual((sqlModelOutput({ ok: true, rows }) as { rows: unknown[] }).rows, rows);
  assert.equal((sqlModelOutput({ ok: true, rows: [] }) as { modelRowsOmitted: number }).modelRowsOmitted, 0);
  const error = { ok: false, error: 'Query too large' };
  assert.equal(sqlModelOutput(error), error);
});

test('follow-up requests compact SQL outputs without mutating tables or authority metadata', () => {
  const output = { ok: true, rowCount: 2541, rows: Array.from({ length: 2541 }, (_, id) => ({ id })) };
  const messages: UIMessage[] = [{ id: 'result', role: 'assistant', parts: [
    { type: 'tool-runSql', toolCallId: 'sql', state: 'output-available', input: { sql: 'SELECT id' }, output },
    { type: 'data-case-resolution', data: { status: 'resolved', candidates: [{ key: 'case:C-1/24' }] } }
  ] }];
  const compacted = compactSqlMessages(messages);
  assert.match(JSON.stringify(compacted), /modelRowsOmitted/);
  assert.doesNotMatch(JSON.stringify(compacted), /"id":2540/);
  assert.equal(output.rows.length, 2541);
  assert.equal(compacted[0]!.parts[1], messages[0]!.parts[1]);
  assert.deepEqual(compactSqlMessages(compacted), compacted);
});
