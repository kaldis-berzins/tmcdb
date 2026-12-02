import test from 'node:test';
import assert from 'node:assert/strict';
import { compile } from 'vega-lite';
import { parse, View } from 'vega';
import { buildChart, chartSchema, chartSources, validateChart, type ChartDefinition, type ChartSource } from './charts';
import { compactSqlMessages } from './sql-model-output';
import type { UIMessage } from 'ai';

const source: ChartSource = {
  resultId: 'sql', columns: ['group.name', 'total[EUR]', 'date'], rowCount: 2541,
  rows: Array.from({ length: 2541 }, (_, i) => ({ 'group.name': i < 100 ? 'Preview' : 'Beyond preview', 'total[EUR]': String(i < 100 ? 1 : 2), date: '2025-01-01' }))
};
const chart: ChartDefinition = { resultId: 'sql', title: 'Counts', mark: 'bar', x: { field: 'group.name', type: 'nominal' }, y: { aggregate: 'count', type: 'quantitative' } };

test('Vega computes aggregates from all 2541 rows, preserving the original SQL result', async () => {
  const original = JSON.stringify(source);
  const built = buildChart(chart, source);
  const view = new View(parse(compile(built.spec).spec), { renderer: 'none' });
  try {
    await view.runAsync();
    const svg = await view.toSVG();
    assert.match(svg, /Count: 2441/);
    assert.match(svg, /Count: 100/);
    assert.equal(built.omittedRows, 0);
    assert.equal(JSON.stringify(source), original);
  } finally { view.finalize(); }
});

test('supported encodings compile and render, including numeric strings and SQL aliases', async () => {
  const x = { field: 'total[EUR]', type: 'quantitative' as const };
  const y = { field: 'total[EUR]', type: 'quantitative' as const, aggregate: 'sum' as const };
  const category = chart.x;
  const definitions: ChartDefinition[] = [
    { ...chart, mark: 'point', x, y: x },
    { ...chart, mark: 'line', x: { field: 'date', type: 'temporal', timeUnit: 'yearmonth' }, y },
    { ...chart, mark: 'area', x: { field: 'date', type: 'temporal' }, y },
    { resultId: 'sql', title: 'Pie', mark: 'arc', color: category, theta: y },
    { ...chart, x: { ...x, bin: true } },
    { ...chart, mark: 'rect', x: category, y: { field: 'date', type: 'ordinal' }, color: y }
  ];
  for (const definition of definitions) {
    const view = new View(parse(compile(buildChart(definition, source).spec).spec), { renderer: 'none' });
    try { await view.runAsync(); assert.match(await view.toSVG(), /role="graphics-object"/); }
    finally { view.finalize(); }
  }
});

test('history retains source metadata but compacted previews cannot be rendered', () => {
  const messages: UIMessage[] = [{ id: 'm', role: 'assistant', parts: [{ type: 'tool-runSql', toolCallId: 'sql', state: 'output-available', input: {}, output: { ok: true, ...source } }] }];
  const full = chartSources(messages).get('sql')!;
  const compacted = chartSources(compactSqlMessages(messages)).get('sql')!;
  assert.equal(full.rows.length, 2541);
  assert.equal(compacted.rows.length, 100);
  assert.equal(compacted.rowCount, 2541);
  assert.doesNotThrow(() => validateChart(chart, compacted));
  assert.throws(() => buildChart(chart, compacted), /complete SQL result/);
});

test('unknown results, columns, incomplete/empty sources and unsafe chart specs are rejected', () => {
  assert.throws(() => validateChart(chart, undefined), /successful SQL/);
  assert.throws(() => validateChart(chart, { ...source, truncated: true }), /incomplete/);
  assert.throws(() => validateChart(chart, { ...source, rowCount: 0 }), /no rows/);
  assert.throws(() => validateChart({ ...chart, x: { field: 'invented', type: 'nominal' } }, source), /Unknown SQL column/);
  assert.throws(() => validateChart({ ...chart, y: { field: 'date', type: 'nominal', aggregate: 'sum' } }, source), /quantitative/);
  assert.throws(() => validateChart({ ...chart, y: { field: 'date', type: 'quantitative', aggregate: 'count' } }, source), /count without a field/);
  assert.equal(chartSchema.safeParse({ ...chart, data: { url: 'https://example.com' } }).success, false);
  assert.equal(chartSchema.safeParse({ ...chart, transform: [{ calculate: '1', as: 'x' }] }).success, false);
  assert.equal(chartSchema.safeParse({ ...chart, x: { ...chart.x, scale: { domain: [0, 1] } } }).success, false);
});

test('missing values are disclosed, never coerced to zero; pies reject negative or all-zero values', () => {
  const data = { ...source, rowCount: 5, rows: [null, '', 'wrong', '0', '2'].map((n) => ({ 'total[EUR]': n })) };
  const scatter: ChartDefinition = { ...chart, mark: 'point', x: { field: 'total[EUR]', type: 'quantitative' }, y: { field: 'total[EUR]', type: 'quantitative' } };
  assert.equal(buildChart(scatter, data).omittedRows, 3);
  const pie: ChartDefinition = { resultId: 'sql', title: 'Pie', mark: 'arc', color: chart.x, theta: scatter.y };
  assert.throws(() => buildChart(pie, { ...source, rowCount: 1, rows: [{ 'total[EUR]': -1 }] }), /nonnegative/);
  assert.throws(() => buildChart(pie, { ...source, rowCount: 1, rows: [{ 'total[EUR]': 0 }] }), /positive/);
});
