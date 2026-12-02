// Start the dev server, then run `node scripts/sql_result_labels.test.mjs`.
// A controlled SSE fixture verifies titles before and after the review; no database or AI calls.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

let response;
let history;
let requestCount = 0;
const citation = {
  ok: true, target: { key: 'stream-test', title: 'Streaming authority', identitySource: 'Fixture' },
  decisions: [], hasMore: true, nextCursor: 'citation-page', total: null, candidateTotal: null,
  verifiedSoFar: 0, candidatesSoFar: 0, status: 'partial', scanned: 1,
  coverage: { decisions: 20, missingTexts: 0, unprocessedDecisions: 0, unresolvedReferences: 0 }, limitations: []
};
const write = (chunk) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
const finish = () => { write({ type: 'finish' }); response.end('data: [DONE]\n\n'); };
const server = createServer(async (request, res) => {
  const buffers = [];
  for await (const buffer of request) buffers.push(buffer);
  history = JSON.parse(Buffer.concat(buffers).toString());
  response = res;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1', 'Access-Control-Allow-Origin': '*' });
  write({ type: 'start', messageId: `label-test-${++requestCount}` });
  if (requestCount > 1) { finish(); return; }
  for (const [id, title, rows] of [
    ['lookup', 'Identify factor I2', [{ factorId: 'I2', factorLabel: 'Inferred from objective circumstances' }]],
    ['answer', 'Find five recent I2 decisions', [{ caseNumber: 'Decision 1', evidence: 'Objective circumstances' }]],
    ['empty', 'Look for alternative evidence', []]
  ]) {
    write({ type: 'tool-input-available', toolCallId: id, toolName: 'runSql', input: { title, sql: `SELECT '${id}'` } });
    write({ type: 'tool-output-available', toolCallId: id, output: { ok: true, rows, rowCount: rows.length, hasMore: id === 'answer', nextCursor: id === 'answer' ? 'next-page' : null } });
  }
  write({ type: 'data-citation-result', id: 'citation-result', data: citation });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/chat', (route) => route.continue({ url: `http://127.0.0.1:${server.address().port}/` }));
  await page.route('**/api/sql', (route) => route.fulfill({ json: { ok: true, rows: [{ caseNumber: 'Decision 2', evidence: 'Further evidence' }], hasMore: false, nextCursor: null } }));
  await page.route('**/api/citations', (route) => route.fulfill({ json: { ...citation, hasMore: false, nextCursor: null, scanned: 10, status: 'complete', total: 1, candidateTotal: 0,
    decisions: [{ id: '1', sourceKey: 'fixture:1', caseNumber: 'Citation 1', date: null, institution: 'GC', decisionUrl: null, badFaithOutcome: null, verification: 'verified', evidence: [], evidenceCount: 0 }] } }));
  await page.goto(process.env.TABLE_TEST_URL ?? 'http://127.0.0.1:5173/');
  await page.locator('form input').fill('Find five decisions for I2');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const headings = page.locator('.tool-result .table-heading strong');
  const titles = async () => (await headings.allTextContents()).map((text) => text.replace(/ · \d+ SQL row\(s\) returned$/, ''));
  await headings.filter({ hasText: 'Find five recent I2 decisions' }).waitFor();
  assert.deepEqual(await titles(), ['Identify factor I2', 'Find five recent I2 decisions', 'Look for alternative evidence']);
  const grid = page.getByRole('region', { name: 'Find five recent I2 decisions', exact: true }).getByRole('grid');
  await grid.waitFor();
  const originalGrid = await grid.elementHandle();
  const table = page.getByRole('region', { name: 'Find five recent I2 decisions', exact: true });
  await table.getByRole('button', { name: 'Load more', exact: true }).click();
  await table.getByText('Table · 2 loaded rows', { exact: true }).waitFor();
  await table.getByRole('button', { name: 'Columns', exact: true }).click();
  await table.getByRole('checkbox', { name: 'evidence', exact: true }).uncheck();
  const verified = page.getByRole('region', { name: 'Verified citing decisions', exact: true });
  await verified.getByRole('button', { name: 'Load more', exact: true }).click();
  await verified.getByText('Table · 1 loaded row', { exact: true }).waitFor();

  write({ type: 'text-start', id: 'answer-text' });
  write({ type: 'text-delta', id: 'answer-text', delta: 'The matching decisions are shown in the results.' });
  write({ type: 'text-end', id: 'answer-text' });
  // A slower server search must not roll back pages already fetched by the user.
  write({ type: 'data-citation-result', id: 'citation-result', data: { ...citation, scanned: 5, nextCursor: 'citation-page-2' } });
  const labels = [
    { resultId: 'lookup', title: 'I2 — Inferred from objective circumstances', role: 'supporting' },
    { resultId: 'answer', title: 'Recent I2 decisions (sample of up to five)', role: 'final' },
    { resultId: 'empty', title: 'No alternative evidence found by this query', role: 'discarded' }
  ];
  for (const label of labels) write({ type: 'data-sql-result-label', id: label.resultId, data: label });
  finish();

  await headings.filter({ hasText: 'Final result: Recent I2 decisions (sample of up to five)' }).waitFor();
  assert.deepEqual(await titles(), [
    'Supporting result: I2 — Inferred from objective circumstances',
    'Final result: Recent I2 decisions (sample of up to five)',
    'Not used: No alternative evidence found by this query'
  ]);
  const renamedTable = page.getByRole('region', { name: 'Final result: Recent I2 decisions (sample of up to five)', exact: true });
  await renamedTable.getByText('Table · 2 loaded rows', { exact: true }).waitFor();
  assert.equal(await renamedTable.getByRole('button', { name: 'Load more', exact: true }).count(), 0);
  assert.equal(await renamedTable.getByRole('checkbox', { name: 'evidence', exact: true }).isChecked(), false);
  await verified.getByText('Table · 1 loaded row', { exact: true }).waitFor();
  assert.equal(await verified.getByRole('button', { name: 'Load more', exact: true }).count(), 0);
  assert.equal(await renamedTable.getByRole('grid').evaluate((node, original) => node === original, originalGrid), true);
  await renamedTable.getByRole('button', { name: 'Expand table to fullscreen' }).click();
  assert.match(await page.locator('dialog:modal').getAttribute('aria-label'), /Final result: Recent I2 decisions/);
  await page.keyboard.press('Escape');
  await page.getByRole('region', { name: 'Not used: No alternative evidence found by this query', exact: true }).getByText('No rows returned.', { exact: true }).waitFor();

  await page.locator('form input').fill('Thanks');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.messages article.assistant').length === 2 && !document.querySelector('form input').disabled);
  assert.deepEqual(history.messages.find((message) => message.id === 'label-test-1').parts.filter((part) => part.type === 'data-sql-result-label').map((part) => part.data), labels);
  assert.equal(await headings.count(), 3);
  await renamedTable.getByText('Table · 2 loaded rows', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Passed: purpose titles while streaming, after-answer labels, non-last final result, empty dead end, retained grid, fullscreen title, and labels in follow-up history.');
} finally {
  response?.end();
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
