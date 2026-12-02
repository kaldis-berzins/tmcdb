// Start `npm run dev -- --host 127.0.0.1`, then run `node scripts/table_viewer.test.mjs`.
// All API responses are fixtures; this test does not query the database or an AI provider.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const passage = 'The decision cites C-17/24 and discusses "bad faith", evidence and café trademarks.\n' + 'A long passage that remains readable and selectable. '.repeat(85) + '\nEND OF EVIDENCE';
const decisions = [1, 2, 3].map((id) => ({
  id: String(id), sourceKey: `euipo:${id}`, caseNumber: `Cancellation ${id}`, date: '2026-01-12', institution: 'EUIPO',
  decisionUrl: `https://example.com/decision/${id}`, badFaithOutcome: 'Rejected', verification: id === 3 ? 'case_only' : 'verified',
  evidenceCount: 6, evidence: [
    { reference: 'C-17/24', passage, offset: 1500, source: 'decision_text', verification: id === 3 ? 'case_only' : 'verified' },
    { reference: 'C-17/24', passage: 'Another full passage: C-17/24.', offset: null, source: 'citation', verification: 'case_only' }
  ]
}));
const citationResult = {
  ok: true, target: { key: 'test-case', title: 'Test authority', caseNumber: 'C-17/24', ecli: null, date: null, court: null, documentType: 'judgment', scope: 'document', identitySource: 'Test fixture' },
  decisions, hasMore: true, nextCursor: 'next-page', total: null, candidateTotal: null, verifiedSoFar: 2, candidatesSoFar: 1,
  status: 'partial', scanned: 3, coverage: { decisions: 40, missingTexts: 0, unprocessedDecisions: 0, unresolvedReferences: 0 }, limitations: ['Test fixture coverage.']
};
const sqlRows = Array.from({ length: 35 }, (_, i) => ({ id: 'duplicate SQL id', rowHeight: 99999, decision_url: `https://example.com/${i}`, tradeMarkName: `Trademark ${i + 1}`, case_number: `C ${i + 1}`, evidence: passage, metadata: { index: i }, empty: null }));
const chunks = [
  { type: 'start', messageId: 'table-test' },
  { type: 'data-citation-result', data: citationResult },
  { type: 'tool-input-available', toolCallId: 'sql-test', toolName: 'runSql', input: { title: 'Find decisions with supporting evidence', sql: 'SELECT test_fixture' } },
  { type: 'tool-output-available', toolCallId: 'sql-test', output: { ok: true, rows: sqlRows, columns: Object.keys(sqlRows[0]), rowCount: sqlRows.length } },
  { type: 'data-sql-result-label', id: 'sql-test', data: { resultId: 'sql-test', title: 'Decisions with supporting evidence', role: 'final' } },
  { type: 'finish', finishReason: 'stop' }
];

function parseCsv(text) {
  const rows = [];
  let row = [], value = '', quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && char === ',') { row.push(value); value = ''; }
    else if (!quoted && (char === '\r' || char === '\n')) {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(value); rows.push(row); row = []; value = '';
    } else value += char;
  }
  row.push(value); rows.push(row);
  return rows;
}

const browser = await chromium.launch({ headless: true });
let page;
try {
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/chat', (route) => route.fulfill({
    headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
    body: chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
  }));
  await page.route('**/api/citations', (route) => route.fulfill({ json: {
    ...citationResult, decisions: [{ ...decisions[0], id: '4', caseNumber: 'Cancellation 4' }], hasMore: false, nextCursor: null, status: 'complete', total: 3, candidateTotal: 1
  } }));
  await page.goto(process.env.TABLE_TEST_URL ?? 'http://127.0.0.1:5173/');
  await page.locator('form input').fill('Show test tables');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const sql = page.getByRole('region', { name: 'Final result: Decisions with supporting evidence', exact: true });
  await sql.getByRole('grid').waitFor();
  assert.equal(await sql.locator('.table-heading').getAttribute('aria-expanded'), 'true');
  const initialGrid = await sql.getByRole('grid').elementHandle();
  const downloadCsv = async (table, expectedName) => {
    const downloaded = page.waitForEvent('download');
    await table.getByRole('button', { name: 'CSV', exact: true }).click();
    const download = await downloaded;
    assert.equal(download.suggestedFilename(), expectedName);
    const stream = await download.createReadStream();
    const buffers = [];
    for await (const buffer of stream) buffers.push(buffer);
    return parseCsv(Buffer.concat(buffers).toString('utf8'));
  };
  const csv = await downloadCsv(sql, 'sql-results.csv');
  assert.equal(csv.length, 36);
  assert.deepEqual(csv[0].slice(0, 3), ['decision_url', 'tradeMarkName', 'case_number']);
  assert.equal(csv[1][csv[0].indexOf('id')], 'duplicate SQL id');
  assert.equal(csv[1][csv[0].indexOf('rowHeight')], '99999');
  assert.equal(csv[1][csv[0].indexOf('evidence')], passage);
  assert.equal(csv[35][csv[0].indexOf('metadata')], '{"index":34}');

  await sql.getByRole('button', { name: /^Collapse table:/ }).click();
  assert.equal(await sql.getByRole('grid').count(), 0);
  await sql.getByText('Table · 35 loaded rows · Collapsed', { exact: true }).waitFor();
  await sql.screenshot({ path: '/tmp/tmcdb-table-collapsed.png' });
  await sql.getByRole('button', { name: 'Columns', exact: true }).click();
  await sql.getByRole('checkbox', { name: 'evidence', exact: true }).uncheck();
  await sql.getByRole('button', { name: 'Columns (1 hidden)', exact: true }).waitFor();
  const collapsedCsv = await downloadCsv(sql, 'sql-results.csv');
  assert.deepEqual(collapsedCsv, csv, 'Collapsing the table or hiding columns must not remove data from CSV');
  await sql.getByRole('button', { name: 'Expand table to fullscreen' }).click();
  await page.locator('dialog:modal').waitFor();
  await sql.getByRole('grid').waitFor();
  assert.equal(await sql.getByRole('columnheader', { name: 'evidence', exact: true }).count(), 0);
  assert.equal(await sql.getByRole('grid').evaluate((node, original) => node === original, initialGrid), true);
  await sql.getByRole('button', { name: 'Exit fullscreen table' }).click();
  await sql.getByRole('button', { name: /^Show table:/ }).waitFor();
  assert.equal(await sql.getByRole('grid').count(), 0, 'Exit fullscreen should restore the collapsed state');
  const choices = await sql.getByRole('checkbox').all();
  for (const checkbox of choices.slice(1)) if (await checkbox.isChecked()) await checkbox.uncheck();
  assert.equal(await choices[0].isDisabled(), true, 'Keep at least one column visible');
  await sql.getByRole('button', { name: 'Show all', exact: true }).click();
  await sql.getByRole('button', { name: 'Columns', exact: true }).waitFor();
  for (const checkbox of choices) assert.equal(await checkbox.isChecked(), true);
  await sql.getByRole('button', { name: 'Columns', exact: true }).click();
  await sql.getByRole('button', { name: /^Show table:/ }).click();
  await sql.getByRole('grid').waitFor();

  const firstHeader = sql.getByRole('columnheader').first();
  await firstHeader.scrollIntoViewIfNeeded();
  const beforeWidth = (await firstHeader.boundingBox()).width;
  const grip = firstHeader.locator('.wx-grip');
  const gripBounds = await grip.boundingBox();
  await page.mouse.move(gripBounds.x + gripBounds.width / 2, gripBounds.y + gripBounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(gripBounds.x + gripBounds.width / 2 + 70, gripBounds.y + gripBounds.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const resizedWidth = (await firstHeader.boundingBox()).width;
  assert.ok(resizedWidth >= beforeWidth + 60, `Column should resize: ${beforeWidth} -> ${resizedWidth}`);
  const gridElement = await sql.getByRole('grid').elementHandle();
  await sql.getByRole('button', { name: 'Expand table to fullscreen' }).click();
  const modal = page.locator('dialog:modal');
  await modal.waitFor();
  assert.equal(await modal.getByRole('grid').evaluate((node, original) => node === original, gridElement), true);
  assert.equal((await firstHeader.boundingBox()).width, resizedWidth);
  const modalBox = await modal.boundingBox();
  assert.equal(modalBox.width, 1440);
  assert.equal(modalBox.height, 1000);
  assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden');

  const evidence = sql.locator('[role="gridcell"][data-col-id=":column5"] .cell-preview').first();
  await evidence.hover();
  const popup = page.locator('[popover]:popover-open');
  await popup.waitFor();
  assert.equal(await popup.getAttribute('aria-modal'), 'false');
  assert.ok((await popup.textContent()).includes('END OF EVIDENCE'));
  await popup.hover();
  await page.waitForTimeout(250);
  assert.equal(await popup.count(), 1);
  await popup.evaluate((node) => node.scrollTop = node.scrollHeight);
  assert.ok(await popup.evaluate((node) => node.scrollTop > 0));
  await page.screenshot({ path: '/tmp/tmcdb-table-fullscreen.png' });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[popover]:popover-open').count(), 0);
  assert.equal(await page.locator('dialog:modal').count(), 1);
  await evidence.focus();
  await popup.waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('dialog:modal').count(), 0);
  assert.equal(await sql.getByRole('grid').evaluate((node, original) => node === original, gridElement), true);
  assert.equal(await page.evaluate(() => document.body.style.overflow), '');
  assert.equal(await sql.getByRole('button', { name: 'Expand table to fullscreen' }).evaluate((node) => node === document.activeElement), true);
  assert.equal((await firstHeader.boundingBox()).width, resizedWidth);

  const verified = page.getByRole('region', { name: 'Verified citing decisions', exact: true });
  await verified.getByRole('button', { name: 'Expand table to fullscreen' }).click();
  await verified.locator('[data-col-id=":evidence"] .cell-preview').first().hover();
  await popup.waitFor();
  assert.equal(await popup.locator('mark').first().textContent(), 'C-17/24');
  assert.ok((await popup.textContent()).includes('6 passages found; first 2 shown.'));
  await page.mouse.move(20, 20);
  await page.waitForTimeout(250);
  assert.equal(await popup.count(), 0);
  await verified.getByRole('button', { name: 'Exit fullscreen table' }).click();
  await verified.getByRole('button', { name: 'Columns', exact: true }).click();
  await verified.getByRole('checkbox', { name: 'Date / institution', exact: true }).uncheck();
  await verified.getByRole('button', { name: 'Load more', exact: true }).click();
  await verified.getByText('Table · 3 loaded rows', { exact: true }).waitFor();
  assert.equal(await verified.getByRole('checkbox', { name: 'Date / institution', exact: true }).isChecked(), false);
  const uncertain = page.getByRole('region', { name: 'Docket mentions requiring document verification', exact: true });
  assert.equal(await uncertain.getByRole('columnheader', { name: 'Date / institution', exact: true }).count(), 1, 'Column visibility must remain independent between tables');
  await verified.getByRole('button', { name: 'Show all', exact: true }).click();
  await verified.getByRole('button', { name: 'Columns', exact: true }).click();
  const citationCsv = await downloadCsv(verified, 'citations-verified.csv');
  assert.equal(citationCsv.length, 4);
  assert.ok(citationCsv[1][2].includes(passage));
  assert.ok(citationCsv[1][2].includes('character 1500'));
  assert.equal(citationCsv[1][3], 'https://example.com/decision/1');
  await page.screenshot({ path: '/tmp/tmcdb-table-inline.png', fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await verified.getByRole('button', { name: 'Expand table to fullscreen' }).click();
  await page.locator('dialog:modal').waitFor();
  const mobileBox = await page.locator('dialog:modal').boundingBox();
  assert.equal(mobileBox.width, 390);
  await verified.getByRole('button', { name: 'Exit fullscreen table' }).click();
  assert.deepEqual(errors, []);
  console.log('Passed: tables shown by default, collapse with usable toolbar, hide/show columns and restore all, full CSV while collapsed, persistent fullscreen/column state, resizing, hover popups, citation pagination, mobile fullscreen, and no browser errors.');
} catch (error) {
  await page?.screenshot({ path: '/tmp/tmcdb-table-failure.png', fullPage: true });
  console.error(await page?.locator('[role="gridcell"]').evaluateAll((cells) => cells.slice(0, 12).map((cell) => ({ column: cell.getAttribute('data-col-id'), text: cell.textContent?.slice(0, 80) }))));
  throw error;
} finally {
  await browser.close();
}
