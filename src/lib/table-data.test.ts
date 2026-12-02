import test from 'node:test';
import assert from 'node:assert/strict';
import { citationGridRows, orderColumns, safeUrl, sqlGridRows } from './table-data';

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

test('citation exports retain evidence, provenance, verification, URLs, and passage limits', () => {
  const rows = citationGridRows([{
    id: 'decision-1', sourceKey: 'euipo:1', caseNumber: 'C 1', date: null, institution: 'EUIPO',
    decisionUrl: 'https://example.com/decision', badFaithOutcome: 'Rejected', verification: 'case_only',
    evidenceCount: 3, evidence: [{ reference: 'C-1/24', passage: 'Full passage with C-1/24.', offset: 1234, source: 'decision_text', verification: 'case_only' }]
  }]);
  assert.match(rows[0]!.evidence, /Full passage with C-1\/24\./);
  assert.match(rows[0]!.evidence, /document uncertain/);
  assert.match(rows[0]!.evidence, /character 1234/);
  assert.match(rows[0]!.evidence, /3 passages found; first 1 shown/);
  assert.match(rows[0]!.caseNumber, /Source: euipo:1\nRejected/);
  assert.equal(rows[0]!.decisionUrl, 'https://example.com/decision');
});
