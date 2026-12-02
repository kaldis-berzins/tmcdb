// Browser integration using the real chat stream handler; model and database calls are fixtures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { MockLanguageModelV4 } from 'ai/test';
import { simulateReadableStream } from 'ai';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { createChatResponse } from '../src/lib/server/chat';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const generated = (output: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(output) }], usage, finishReason: { unified: 'stop' as const, raw: 'stop' }, warnings: [] });
const finish = (tools = false): LanguageModelV4StreamPart => ({ type: 'finish', usage, finishReason: { unified: tools ? 'tool-calls' : 'stop', raw: 'stop' } });
const stream = (chunks: LanguageModelV4StreamPart[]) => ({ stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
const errors: string[] = [];
const queries: string[] = [];
let requests = 0;
try {
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/chat', async (route) => {
    const first = ++requests === 1;
    let generations = 0;
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => ++generations === 1
        ? generated({ kind: first ? 'new_authority' : 'database', target: first ? 'Raimund' : null, question: null })
        : generated({ labels: [{ resultId: 'yearly', title: 'Repeated filing by year', role: 'final' }] }),
      doStream: async (options) => {
        assert.equal(first, false, 'An unresolved authority should display choices without a model answer');
        assert.deepEqual(options.tools?.map((tool) => tool.name), ['runSql', 'createChart']);
        if (++calls === 1) return stream([{ type: 'tool-call', toolCallId: 'yearly', toolName: 'runSql', input: JSON.stringify({ title: 'Repeated filing by year', sql: 'SELECT yearly_counts' }) }, finish(true)]);
        if (calls === 2) return stream([{ type: 'tool-call', toolCallId: 'chart', toolName: 'createChart', input: JSON.stringify({ resultId: 'yearly', title: 'Repeated filing trend', mark: 'bar', x: { field: 'year', type: 'ordinal' }, y: { field: 'decisionCount', type: 'quantitative' } }) }, finish(true)]);
        return stream([finish()]);
      }
    });
    const response = await createChatResponse(new Request('http://localhost/api/chat', { method: 'POST', body: route.request().postData()! }), model, async (sql) => {
      queries.push(sql);
      return { rows: [{ year: 2023, decisionCount: 14 }, { year: 2024, decisionCount: 22 }], rowCount: 2, columns: ['year', 'decisionCount'], completeness: 'unknown', limitation: 'Fixture query scope.' };
    });
    await route.fulfill({ headers: Object.fromEntries(response.headers), body: await response.text() });
  });
  await page.goto(process.env.TABLE_TEST_URL ?? 'http://127.0.0.1:5173/');
  await page.locator('form input').fill('Find decisions citing Raimund');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('button', { name: /Raimund v Aigner/ }).waitFor();
  assert.equal(await page.getByRole('grid').count(), 0);
  assert.deepEqual(queries, []);
  assert.equal(await page.getByText('Choose the intended authority before searching. These are different authorities.', { exact: true }).count(), 2, 'One visible clarification plus its collapsed status');
  await page.locator('form input').fill('I meant repeated filing behavior, not a named case. Chart those incidents by year please.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const chart = page.getByRole('region', { name: 'Repeated filing trend', exact: true });
  await chart.locator('svg').waitFor();
  assert.match(await chart.locator('svg').innerHTML(), /decisionCount: 22/);
  assert.deepEqual(queries, ['SELECT yearly_counts']);
  assert.doesNotMatch(await page.locator('.messages').innerText(), /tools.*unavailable|not able to access|No verified alias/);
  assert.deepEqual(errors, []);
  console.log('Passed: actual streamed authority clarification, no tool-disabled answer, correction to topic SQL, and rendered chart in the same conversation.');
} catch (error) {
  console.error(error);
  await page.screenshot({ path: '/tmp/tmcdb-routing-failure.png', fullPage: true });
  throw error;
} finally { await browser.close(); }
