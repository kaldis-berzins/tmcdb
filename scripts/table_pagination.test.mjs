// Run against the dev server; browser responses are fixtures, without AI or database calls.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const citation = {
  ok: true, target: { key: 'test', title: 'Test authority', identitySource: 'Fixture' },
  decisions: [], hasMore: true, nextCursor: 'citations-1', total: null, candidateTotal: null,
  verifiedSoFar: 0, candidatesSoFar: 0, status: 'partial', scanned: 100,
  coverage: { decisions: 400, missingTexts: 0, unprocessedDecisions: 0, unresolvedReferences: 0 }, limitations: []
};
const row = (id) => ({ id: 'legitimate duplicate', caseNumber: `Case ${id}`, evidence: `Full evidence ${id}` });
const chunks = [
  { type: 'start', messageId: 'pagination-test' },
  { type: 'data-citation-result', data: citation },
  { type: 'tool-input-available', toolCallId: 'sql', toolName: 'runSql', input: { title: 'SQL pagination', sql: 'SELECT fixture' } },
  { type: 'tool-output-available', toolCallId: 'sql', output: { ok: true, rows: [row(1), row(2)], rowCount: 2, hasMore: true, nextCursor: 'sql-1', truncated: true } },
  { type: 'tool-input-available', toolCallId: 'empty', toolName: 'runSql', input: { title: 'Empty query', sql: 'SELECT empty_fixture' } },
  { type: 'tool-output-available', toolCallId: 'empty', output: { ok: true, rows: [], rowCount: 0, hasMore: false, nextCursor: null } },
  { type: 'finish' }
];
const browser = await chromium.launch({ headless: true });
let page;
try {
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let sqlNotify, citationNotify;
  let sqlRequests = 0, citationRequests = 0;
  await page.route('**/api/chat', (route) => route.fulfill({
    headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
    body: chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
  }));
  await page.route('**/api/sql', (route) => { sqlRequests++; sqlNotify(route); });
  await page.route('**/api/citations', (route) => { citationRequests++; citationNotify(route); });
  await page.goto(process.env.TABLE_TEST_URL ?? 'http://127.0.0.1:5173/');
  // APIRequestContext bypasses browser interception: check the actual endpoint rejects malformed requests.
  for (const data of ['{broken', JSON.stringify({ cursor: 'not-a-signed-cursor' }), '{}']) {
    const response = await page.request.post(new URL('/api/sql', page.url()).href, { data, headers: { 'Content-Type': 'application/json' } });
    assert.equal(response.status(), 400);
    assert.equal((await response.json()).ok, false);
  }
  await page.locator('form input').fill('Show paginated tables');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const sql = page.getByRole('region', { name: 'SQL pagination', exact: true });
  await sql.getByRole('grid').waitFor();
  const grid = await sql.getByRole('grid').elementHandle();
  await sql.getByText('More rows available.', { exact: true }).waitFor();
  const empty = page.getByRole('region', { name: 'Empty query', exact: true });
  await empty.getByText('All query rows loaded.', { exact: true }).waitFor();
  assert.equal(await empty.getByRole('button', { name: 'Load more' }).count(), 0);
  await sql.getByRole('button', { name: 'Columns', exact: true }).click();
  await sql.getByRole('checkbox', { name: 'evidence', exact: true }).uncheck();
  await sql.getByRole('button', { name: /^Collapse table:/ }).click();

  // Retry a failed page while collapsed. Both the row count and cursor must survive.
  let received = new Promise((resolve) => sqlNotify = resolve);
  await sql.getByRole('button', { name: 'Load more', exact: true }).click();
  let route = await received;
  assert.deepEqual(route.request().postDataJSON(), { cursor: 'sql-1' });
  assert.equal(await sql.getByRole('button', { name: 'Loading…', exact: true }).isDisabled(), true);
  assert.equal(sqlRequests, 1);
  await route.fulfill({ status: 503, json: { ok: false, error: 'Temporary connection failure.' } });
  await sql.getByRole('alert').filter({ hasText: 'Temporary connection failure.' }).waitFor();
  await sql.getByText('Table · 2 loaded rows · Collapsed', { exact: true }).waitFor();
  received = new Promise((resolve) => sqlNotify = resolve);
  await sql.getByRole('button', { name: 'Load more', exact: true }).click();
  route = await received;
  assert.deepEqual(route.request().postDataJSON(), { cursor: 'sql-1' });
  await route.fulfill({ json: { ok: true, rows: [row(3), row(4)], hasMore: true, nextCursor: 'sql-2' } });
  await sql.getByText('Table · 4 loaded rows · Collapsed', { exact: true }).waitFor();
  assert.equal(await sql.getByRole('alert').count(), 0);

  // Continue in fullscreen without losing the grid or column choices.
  await sql.getByRole('button', { name: 'Expand table to fullscreen' }).click();
  assert.equal(await sql.getByRole('grid').evaluate((node, original) => node === original, grid), true);
  assert.equal(await sql.getByRole('checkbox', { name: 'evidence', exact: true }).isChecked(), false);
  received = new Promise((resolve) => sqlNotify = resolve);
  await sql.getByRole('button', { name: 'Load more', exact: true }).click();
  route = await received;
  assert.deepEqual(route.request().postDataJSON(), { cursor: 'sql-2' });
  await route.fulfill({ json: { ok: true, rows: [row(5)], hasMore: false, nextCursor: null } });
  await sql.getByText('Table · 5 loaded rows', { exact: true }).waitFor();
  await sql.getByText('All query rows loaded.', { exact: true }).waitFor();
  assert.equal(await sql.getByRole('button', { name: 'Load more', exact: true }).count(), 0);
  assert.equal(await sql.getByRole('grid').evaluate((node, original) => node === original, grid), true);
  assert.equal(await sql.getByRole('checkbox', { name: 'evidence', exact: true }).isChecked(), false);
  const downloaded = page.waitForEvent('download');
  await sql.getByRole('button', { name: 'CSV', exact: true }).click();
  const stream = await (await downloaded).createReadStream();
  const buffers = [];
  for await (const buffer of stream) buffers.push(buffer);
  const csv = Buffer.concat(buffers).toString();
  for (let i = 1; i <= 5; i++) assert.ok(csv.includes(`Full evidence ${i}`));
  assert.equal(csv.match(/legitimate duplicate/g).length, 5);
  await sql.getByRole('button', { name: 'Exit fullscreen table' }).click();

  // An empty citation page still needs a continuation, and the two groups share it.
  const verified = page.getByRole('region', { name: 'Verified citing decisions', exact: true });
  const uncertain = page.getByRole('region', { name: 'Docket mentions requiring document verification', exact: true });
  await verified.getByText('No rows returned.', { exact: true }).waitFor();
  received = new Promise((resolve) => citationNotify = resolve);
  await verified.getByRole('button', { name: 'Load more', exact: true }).click();
  route = await received;
  assert.equal(route.request().postDataJSON().cursor, 'citations-1');
  assert.equal(await uncertain.getByRole('button', { name: 'Loading…', exact: true }).isDisabled(), true);
  await route.fulfill({ json: { ...citation, scanned: 200, nextCursor: 'citations-2' } });
  await uncertain.getByRole('button', { name: 'Load more', exact: true }).waitFor();
  received = new Promise((resolve) => citationNotify = resolve);
  await uncertain.getByRole('button', { name: 'Load more', exact: true }).click();
  route = await received;
  assert.equal(route.request().postDataJSON().cursor, 'citations-2');
  await route.fulfill({ status: 503, json: { ok: false, error: 'Citation timeout.' } });
  await verified.getByRole('alert').filter({ hasText: 'Citation timeout.' }).waitFor();
  received = new Promise((resolve) => citationNotify = resolve);
  await verified.getByRole('button', { name: 'Load more', exact: true }).click();
  route = await received;
  assert.equal(route.request().postDataJSON().cursor, 'citations-2');
  await route.fulfill({ json: { ...citation, hasMore: false, nextCursor: null, status: 'complete', total: 1, candidateTotal: 0,
    decisions: [{ id: '1', sourceKey: 'fixture:1', caseNumber: 'Citation 1', date: null, institution: 'GC', decisionUrl: null, badFaithOutcome: null, verification: 'verified', evidence: [], evidenceCount: 0 }] } });
  await verified.getByText('Table · 1 loaded row', { exact: true }).waitFor();
  await verified.getByRole('grid').waitFor();
  for (const table of [verified, uncertain]) {
    await table.getByText('Search finished. All retrieved decisions are shown.', { exact: true }).waitFor();
    assert.equal(await table.getByRole('button', { name: 'Load more', exact: true }).count(), 0);
    assert.equal(await table.getByRole('alert').count(), 0);
  }
  assert.equal(sqlRequests, 3);
  assert.equal(citationRequests, 3);
  assert.deepEqual(errors, []);
  await page.screenshot({ path: '/tmp/tmcdb-pagination.png', fullPage: true });
  console.log('Passed: shared pagination, collapsed/fullscreen loading, retries, empty candidate pages, synchronized citation groups, preserved columns, appended CSV, and actual API validation.');
} catch (error) {
  await page?.screenshot({ path: '/tmp/tmcdb-pagination-failure.png', fullPage: true });
  throw error;
} finally {
  await browser.close();
}
