// Run against the dev server; browser responses are fixtures, without AI or database calls.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const row = (id) => ({ id: 'legitimate duplicate', caseNumber: `Case ${id}`, evidence: `Full evidence ${id}` });
const chunks = [
  { type: 'start', messageId: 'pagination-test' },
  { type: 'tool-input-available', toolCallId: 'sql', toolName: 'runSql', input: { title: 'Complete SQL results', sql: 'SELECT fixture' } },
  { type: 'tool-output-available', toolCallId: 'sql', output: { ok: true, rows: Array.from({ length: 2541 }, (_, i) => row(i + 1)), rowCount: 2541 } },
  { type: 'tool-input-available', toolCallId: 'empty', toolName: 'runSql', input: { title: 'Empty query', sql: 'SELECT empty_fixture' } },
  { type: 'tool-output-available', toolCallId: 'empty', output: { ok: true, rows: [], rowCount: 0 } },
  { type: 'finish' }
];
const browser = await chromium.launch({ headless: true });
let page;
try {
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const chatRequests = [];
  let sqlRequests = 0;
  await page.route('**/api/chat', (route) => {
    chatRequests.push(route.request().postDataJSON());
    return route.fulfill({
      headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
      body: (chatRequests.length === 1 ? chunks : [{ type: 'start', messageId: 'follow-up' }, { type: 'finish' }]).map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
    });
  });
  await page.route('**/api/sql', (route) => { sqlRequests++; return route.abort(); });
  await page.goto(process.env.TABLE_TEST_URL ?? 'http://127.0.0.1:5173/');
  await page.locator('form input').fill('Show complete SQL results');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const sql = page.getByRole('region', { name: 'Complete SQL results', exact: true });
  await sql.getByRole('grid').waitFor();
  const grid = await sql.getByRole('grid').elementHandle();
  await sql.getByText('All query rows shown.', { exact: true }).waitFor();
  const empty = page.getByRole('region', { name: 'Empty query', exact: true });
  await empty.getByText('All query rows shown.', { exact: true }).waitFor();
  assert.equal(await empty.getByRole('button', { name: 'Load more' }).count(), 0);
  await sql.getByRole('button', { name: 'Columns', exact: true }).click();
  await sql.getByRole('checkbox', { name: 'evidence', exact: true }).uncheck();
  await sql.getByRole('button', { name: /^Collapse table:/ }).click();

  await sql.getByText('Table · 2541 rows · Collapsed', { exact: true }).waitFor();
  assert.equal(await sql.getByRole('button', { name: 'Load more' }).count(), 0);
  await sql.getByRole('button', { name: 'Expand table to fullscreen' }).click();
  assert.equal(await sql.getByRole('grid').evaluate((node, original) => node === original, grid), true);
  assert.equal(await sql.getByRole('checkbox', { name: 'evidence', exact: true }).isChecked(), false);
  assert.ok(await sql.getByRole('row').count() < 2541, 'The complete dataset is virtualized');
  const downloaded = page.waitForEvent('download');
  await sql.getByRole('button', { name: 'CSV', exact: true }).click();
  const stream = await (await downloaded).createReadStream();
  const buffers = [];
  for await (const buffer of stream) buffers.push(buffer);
  const csv = Buffer.concat(buffers).toString();
  for (let i = 1; i <= 2541; i++) assert.ok(csv.includes(`Full evidence ${i}`));
  assert.equal(csv.match(/legitimate duplicate/g).length, 2541);
  await sql.getByRole('button', { name: 'Exit fullscreen table' }).click();

  await page.locator('form input').fill('Summarize that result');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('form input').disabled);
  const sent = chatRequests[1].messages.flatMap((message) => message.parts).find((part) => part.type === 'tool-runSql' && part.toolCallId === 'sql').output;
  assert.equal(sent.rowCount, 2541);
  assert.equal(sent.rows.length, 100);
  assert.equal(sent.modelRowsOmitted, 2441);
  await sql.getByText('Table · 2541 rows · Collapsed', { exact: true }).waitFor();
  const again = page.waitForEvent('download');
  await sql.getByRole('button', { name: 'CSV', exact: true }).click();
  const afterFollowup = await (await again).createReadStream();
  const afterBuffers = [];
  for await (const buffer of afterFollowup) afterBuffers.push(buffer);
  assert.equal(Buffer.concat(afterBuffers).toString(), csv);
  assert.equal(sqlRequests, 0);
  assert.deepEqual(errors, []);
  await page.screenshot({ path: '/tmp/tmcdb-pagination.png', fullPage: true });
  console.log('Passed: 2541 complete SQL rows, virtual rendering, full CSV before and after compacted follow-up history, preserved grid state, and no pagination requests.');
} catch (error) {
  await page?.screenshot({ path: '/tmp/tmcdb-pagination-failure.png', fullPage: true });
  throw error;
} finally {
  await browser.close();
}
