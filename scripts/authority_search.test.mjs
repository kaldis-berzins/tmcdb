// Run against the dev server. Fixture responses exercise authority selection and shared SQL tables.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const authorities = [
  { key: 'ecli:EU:C:2017:776', title: 'Raimund v Aigner', caseNumber: 'C-425/16', ecli: 'EU:C:2017:776' },
  { key: 'ecli:EU:T:2016:618', title: 'Raimund Schmitt / Brauwelt', caseNumber: 'T-56/15', ecli: 'EU:T:2016:618' }
];
const rows = Array.from({ length: 125 }, (_, i) => ({
  caseNumber: `Decision ${i + 1}`, decisionUrl: `https://example.com/decision/${i + 1}`,
  matchedReference: 'EU:C:2017:776', matchBasis: 'ECLI text candidate',
  evidence: `Passage ${i + 1} mentions EU:C:2017:776. Context requires review.`
}));
const stream = (chunks) => chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const requests = [];
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let legacyRequests = 0;
  await page.route('**/api/citations', (route) => { legacyRequests++; return route.abort(); });
  await page.route('**/api/chat', (route) => {
    requests.push(route.request().postDataJSON());
    const first = requests.length === 1;
    return route.fulfill({
      headers: { 'Content-Type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
      body: stream([
        { type: 'start', messageId: `authority-${requests.length}` },
        { type: 'data-case-resolution', data: first
          ? { status: 'ambiguous', candidates: authorities, explanation: 'Choose the intended authority before searching.' }
          : { status: 'resolved', candidates: [authorities[0]], explanation: 'Use this authority for the citation search.' } },
        ...(!first ? [
          { type: 'tool-input-available', toolCallId: 'matches', toolName: 'runSql', input: { title: 'Find citation candidates', sql: 'SELECT fixture_citation_candidates' } },
          { type: 'tool-output-available', toolCallId: 'matches', output: { ok: true, rows, rowCount: rows.length, limitation: 'ECLI matches are candidates for context review.' } },
          { type: 'data-sql-result-label', data: { resultId: 'matches', title: 'Citation candidates for Raimund v Aigner', role: 'final' } }
        ] : []),
        { type: 'finish' }
      ])
    });
  });
  await page.goto(process.env.TABLE_TEST_URL ?? 'http://127.0.0.1:5173/');
  await page.locator('form input').fill('Find decisions citing Raimund');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const choice = page.getByRole('button', { name: 'Raimund v Aigner · C-425/16', exact: true });
  await choice.waitFor();
  await page.waitForFunction(() => !document.querySelector('form input').disabled);
  assert.equal(await page.getByRole('grid').count(), 0, 'Ambiguity should show choices before a result table');
  await choice.click();
  const table = page.getByRole('region', { name: 'Final result: Citation candidates for Raimund v Aigner', exact: true });
  await table.getByRole('grid').waitFor();
  assert.match(requests[1].messages.at(-1).parts[0].text, /C-425\/16; EU:C:2017:776/);
  await table.getByText('Table · 125 rows', { exact: true }).waitFor();
  await table.getByText('All query rows shown.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Load more', exact: true }).count(), 0);
  assert.equal(await page.getByRole('region', { name: 'Citation search results', exact: true }).count(), 0);
  const downloaded = page.waitForEvent('download');
  await table.getByRole('button', { name: 'CSV', exact: true }).click();
  const download = await downloaded;
  assert.equal(download.suggestedFilename(), 'sql-results.csv');
  const buffers = [];
  for await (const buffer of await download.createReadStream()) buffers.push(buffer);
  const csv = Buffer.concat(buffers).toString();
  assert.ok(csv.includes('Passage 125 mentions EU:C:2017:776.'));
  assert.ok(csv.includes('matchBasis'));
  assert.equal(legacyRequests, 0);
  assert.deepEqual(errors, []);
  console.log('Passed: authority choices, selected identity in follow-up, citation candidates in the shared SQL table, and complete CSV without citation pagination.');
} finally {
  await browser.close();
}
