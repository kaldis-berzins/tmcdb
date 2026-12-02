// Fixture-only browser regression: no AI or database calls.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const rows = Array.from({ length: 2541 }, (_, i) => ({ outcome: i < 100 ? 'Preview' : 'Beyond preview', score: String(i < 100 ? 1 : 2), date: '2025-01-01' }));
const columns = Object.keys(rows[0]);
const category = { field: 'outcome', type: 'nominal' };
const count = { aggregate: 'count', type: 'quantitative' };
const number = { field: 'score', type: 'quantitative' };
function chartEvents(id, definition, resultId = 'sql') {
  const chart = { resultId, ...definition };
  return [
    { type: 'tool-input-available', toolCallId: id, toolName: 'createChart', input: chart },
    { type: 'tool-output-available', toolCallId: id, output: { ok: true, chart, rowCount: rows.length } }
  ];
}
const first = [
  { type: 'start', messageId: 'chart-test' },
  { type: 'tool-input-available', toolCallId: 'sql', toolName: 'runSql', input: { title: 'All outcomes', sql: 'SELECT fixture' } },
  { type: 'tool-output-available', toolCallId: 'sql', output: { ok: true, resultId: 'sql', rows, columns, rowCount: rows.length } },
  ...chartEvents('bar', { title: 'All outcome counts', mark: 'bar', x: category, y: count }),
  ...chartEvents('histogram', { title: 'Score distribution', mark: 'bar', x: { ...number, bin: true }, y: count }),
  ...chartEvents('scatter', { title: 'All score points', mark: 'point', x: number, y: number }),
  { type: 'finish' }
];
const second = [
  { type: 'start', messageId: 'followup' },
  ...chartEvents('pie', { title: 'Outcome shares', mark: 'arc', color: category, theta: count }),
  ...chartEvents('line', { title: 'Score trend', mark: 'line', x: { field: 'date', type: 'temporal', timeUnit: 'yearmonth' }, y: { ...number, aggregate: 'sum' } }),
  ...chartEvents('area', { title: 'Score area', mark: 'area', x: { field: 'date', type: 'temporal' }, y: { ...number, aggregate: 'sum' } }),
  ...chartEvents('heatmap', { title: 'Outcome heatmap', mark: 'rect', x: category, y: { field: 'date', type: 'ordinal' }, color: count }),
  ...chartEvents('missing', { title: 'Unavailable source', mark: 'bar', x: category, y: count }, 'missing'),
  { type: 'finish' }
];
const browser = await chromium.launch({ headless: true });
let page;
async function downloadBytes(region, format) {
  const pending = page.waitForEvent('download');
  await region.getByRole('button', { name: `Download chart as ${format}` }).click();
  const download = await pending;
  assert.ok(download.suggestedFilename().endsWith(`.${format.toLowerCase()}`));
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
try {
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  const requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/chat', (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' }, body: (requests.length === 1 ? first : second).map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n' });
  });
  await page.goto(process.env.TABLE_TEST_URL ?? 'http://127.0.0.1:5173/');
  await page.locator('form input').fill('Chart all outcomes and scores');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const bar = page.getByRole('region', { name: 'All outcome counts', exact: true });
  await bar.getByRole('button', { name: 'Download chart as SVG' }).waitFor();
  await bar.locator('svg').waitFor();
  await bar.getByText('Chart · 2541 source rows', { exact: true }).waitFor();
  const svg = await bar.locator('svg').elementHandle();
  assert.match(await bar.locator('svg').innerHTML(), /Count: 2441/);
  const scatter = page.getByRole('region', { name: 'All score points', exact: true });
  await scatter.locator('svg').waitFor();
  assert.equal(await scatter.locator('g.mark-symbol.role-mark path').count(), 2541);
  const histogram = page.getByRole('region', { name: 'Score distribution', exact: true });
  await histogram.locator('svg').waitFor();
  assert.match(await histogram.locator('svg').innerHTML(), /Count: 2441/);
  await bar.locator('g.mark-rect.role-mark path').last().hover();
  await page.locator('#vg-tooltip-element.visible').waitFor();
  assert.match(await page.locator('#vg-tooltip-element').innerText(), /2441/);
  assert.match((await downloadBytes(bar, 'SVG')).toString(), /Count: 2441/);
  assert.deepEqual((await downloadBytes(bar, 'PNG')).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  await page.locator('form input').fill('Make a pie chart and trends from that table');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const pie = page.getByRole('region', { name: 'Outcome shares', exact: true });
  await pie.locator('svg').waitFor();
  assert.match(await pie.locator('svg').innerHTML(), /Count: 2441/);
  const previous = requests[1].messages.flatMap((message) => message.parts).find((part) => part.type === 'tool-runSql').output;
  assert.equal(previous.rows.length, 100);
  assert.equal(previous.rowCount, 2541);
  assert.equal(await bar.locator('svg').evaluate((node, original) => node === original, svg), true, 'Streaming should preserve an existing Vega view');
  for (const title of ['Score trend', 'Score area', 'Outcome heatmap']) await page.getByRole('region', { name: title, exact: true }).locator('svg').waitFor();
  await page.getByRole('region', { name: 'Unavailable source', exact: true }).getByRole('alert').waitFor();
  await bar.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/tmcdb-charts-desktop.png' });
  const width = await bar.locator('svg').evaluate((node) => node.getBoundingClientRect().width);
  await page.setViewportSize({ width: 700, height: 950 });
  await page.waitForFunction((oldWidth) => document.querySelector('.chart-plot svg').getBoundingClientRect().width < oldWidth, width);
  assert.equal(await bar.locator('svg').evaluate((node, original) => node === original, svg), true);
  await bar.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/tmcdb-charts-narrow.png' });
  assert.deepEqual(errors, []);
  console.log('Passed: all seven chart types, all 2541 rows, preview-independent follow-up, stable views, tooltips, SVG/PNG export, responsive sizing and missing-source errors.');
} catch (error) {
  console.error(error);
  await page?.screenshot({ path: '/tmp/tmcdb-charts-failure.png', fullPage: true });
  throw error;
} finally { await browser.close(); }
