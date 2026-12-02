import test from 'node:test';
import assert from 'node:assert/strict';
import { orderColumns, safeUrl, sqlGridRows } from './table-data';

test('arbitrary SQL fields cannot overwrite grid row identity or layout metadata', () => {
  const columns = ['id', 'rowHeight', '$level', 'Evidence, quoted', '__proto__'];
  const source = JSON.parse('{"id":"same","rowHeight":99999,"$level":3,"Evidence, quoted":"Full \\"evidence\\"\\nwith commas, accents é","__proto__":"original"}');
  const rows = sqlGridRows([source, source], columns);
  assert.deepEqual(rows.map((row) => row.id), [1, 2]);
  assert.equal(rows[0]?.column0, 'same');
  assert.equal(rows[0]?.column1, '99999');
  assert.equal(rows[0]?.column3, source['Evidence, quoted']);
  assert.equal(rows[0]?.column4, 'original');
  assert.equal('rowHeight' in rows[0]!, false);
});

test('SQL formatting preserves full values and prioritized columns', () => {
  assert.deepEqual(orderColumns(['evidence', 'case_number', 'tradeMarkName', 'decision_url']), ['decision_url', 'tradeMarkName', 'case_number', 'evidence']);
  assert.deepEqual(sqlGridRows([{ empty: null, zero: 0, flag: false, object: { text: 'long' } }], ['empty', 'zero', 'flag', 'object']), [
    { id: 1, column0: '', column1: '0', column2: 'false', column3: '{"text":"long"}' }
  ]);
  assert.equal(safeUrl('javascript:alert(1)'), undefined);
  assert.equal(safeUrl('https://example.com/decision'), 'https://example.com/decision');
});
