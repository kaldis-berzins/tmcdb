import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLanguageModelV4 } from 'ai/test';
import { simulateReadableStream } from 'ai';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { createChatResponse } from './chat';
import type { SqlResultLabel } from '../sql-results';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const request = (text: string) => new Request('http://localhost/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text }] }] }) });
function stream(chunks: LanguageModelV4StreamPart[]) { return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) }; }
const finish = (tools = false): LanguageModelV4StreamPart => ({ type: 'finish', usage, finishReason: { unified: tools ? 'tool-calls' : 'stop', raw: tools ? 'tool_calls' : 'stop' } });
const sqlOutput = (rows: Record<string, string>[]) => ({ rows, rowCount: rows.length, truncated: false, hasMore: false, nextCursor: null, completeness: 'unknown' as const, limitation: 'The query may contain its own LIMIT.' });
const labelResponse = (labels: SqlResultLabel[]) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ labels }) }], usage, finishReason: { unified: 'stop' as const, raw: 'stop' }, warnings: [] });
function events(body: string) {
  return body.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)));
}

test('tool exhaustion reserves a tools-disabled final step and produces a fallback', async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({ doStream: async (options) => {
    calls++;
    if (options.toolChoice?.type === 'none') return stream([finish()]);
    return stream([{ type: 'tool-call', toolCallId: `tool-${calls}`, toolName: 'resolveCase', input: JSON.stringify({ query: `CeramTec ${calls}` }) }, finish(true)]);
  } });
  const body = await (await createChatResponse(request('Find decisions citing CeramTec'), model)).text();
  assert.equal(calls, 8);
  assert.equal(model.doStreamCalls[7]?.toolChoice?.type, 'none');
  assert.match(body, /data-search-status/);
  assert.match(body, /citation search was not completed/);
  assert.match(body, /fallback-summary/);
});

test('stream errors produce an application status and close unfinished text', async () => {
  const model = new MockLanguageModelV4({ doStream: async () => stream([{ type: 'text-start', id: 'incomplete' }, { type: 'text-delta', id: 'incomplete', delta: 'Searching' }, { type: 'error', error: new Error('provider unavailable') }]) });
  const body = await (await createChatResponse(request('Search citations'), model)).text();
  assert.match(body, /"type":"text-end","id":"incomplete"/);
  assert.match(body, /"status":"failed"/);
  assert.match(body, /Response generation was interrupted/);
});

test('the model cannot silently choose one of the ambiguous Raimund authorities', async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({ doStream: async () => {
    calls++;
    return calls === 1 ? stream([{ type: 'tool-call', toolCallId: 'pick', toolName: 'resolveCase', input: JSON.stringify({ query: 'Raimund Schmitt' }) }, finish(true)]) : stream([finish()]);
  } });
  const body = await (await createChatResponse(request('Find all decisions citing Raimund'), model)).text();
  assert.match(body, /"status":"ambiguous"/);
  assert.match(body, /C-425\/16/);
  assert.match(body, /T-56\/15/);
});

test('a model-supplied identifier cannot replace an unknown requested name', async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({ doStream: async () => {
    calls++;
    return calls === 1 ? stream([{ type: 'tool-call', toolCallId: 'guess', toolName: 'resolveCase', input: JSON.stringify({ query: 'C-17/24' }) }, finish(true)]) : stream([finish()]);
  } });
  const body = await (await createChatResponse(request('Find decisions citing UnconfiguredParty'), model)).text();
  assert.match(body, /"status":"unresolved"/);
  assert.match(body, /Supply a complete case number or ECLI/);
  assert.doesNotMatch(body, /data-citation-result/);
});

test('an explicit numbered reply selects the previously offered authority', async () => {
  const { resolveCase } = await import('../citations/authorities');
  let calls = 0;
  const model = new MockLanguageModelV4({ doStream: async () => {
    calls++;
    return calls === 1 ? stream([{ type: 'tool-call', toolCallId: 'resolve', toolName: 'resolveCase', input: JSON.stringify({ query: 'Raimund' }) }, finish(true)]) : stream([finish()]);
  } });
  const input = new Request('http://localhost/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [
    { id: 'question', role: 'user', parts: [{ type: 'text', text: 'Find decisions citing Raimund' }] },
    { id: 'choices', role: 'assistant', parts: [{ type: 'text', text: 'Choose an authority.' }, { type: 'data-case-resolution', data: resolveCase('Raimund') }] },
    { id: 'selection', role: 'user', parts: [{ type: 'text', text: '1' }] }
  ] }) });
  const body = await (await createChatResponse(input, model)).text();
  assert.match(body, /"status":"resolved"/);
  assert.match(body, /C-425\/16/);
  assert.doesNotMatch(body, /T-56\/15/);
});

test('SQL titles describe intent, then are reviewed using the answer and actual results', async () => {
  const queries = [
    { id: 'factor', title: 'Identify factor I2', sql: 'SELECT factor' },
    { id: 'decisions', title: 'Find five recent decisions for I2', sql: 'SELECT decisions LIMIT 5' },
    { id: 'empty', title: 'Look for alternative evidence', sql: 'SELECT empty' },
    { id: 'failed', title: 'Check additional details', sql: 'SELECT failed' }
  ];
  const labels: SqlResultLabel[] = [
    { resultId: 'factor', title: 'I2 — Inferred from objective circumstances', role: 'supporting' },
    { resultId: 'decisions', title: 'Five recent decisions with I2 evidence (sample)', role: 'final' },
    { resultId: 'empty', title: 'No alternative evidence found by this query', role: 'discarded' },
    { resultId: 'failed', title: 'Additional detail check failed', role: 'discarded' }
  ];
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const query = queries[calls++];
      return query ? stream([{ type: 'tool-call', toolCallId: query.id, toolName: 'runSql', input: JSON.stringify({ title: query.title, sql: query.sql }) }, finish(true)])
        : stream([{ type: 'text-start', id: 'answer' }, { type: 'text-delta', id: 'answer', delta: 'Found five matching decisions. The additional detail check failed.' }, { type: 'text-end', id: 'answer' }, finish()]);
    },
    doGenerate: async () => labelResponse(labels)
  });
  const body = await (await createChatResponse(request('Find five recent decisions with factor I2'), model, async (sql) => {
    if (sql === 'SELECT failed') throw new Error('query failed');
    return sqlOutput(sql === 'SELECT factor' ? [{ label: 'Inferred from objective circumstances' }]
      : sql === 'SELECT empty' ? [] : Array.from({ length: 5 }, (_, i) => ({ caseNumber: `case-${i + 1}` })));
  })).text();
  const chunks = events(body);
  assert.deepEqual(chunks.filter((chunk) => chunk.type === 'data-sql-result-label').map((chunk) => chunk.data), labels);
  const answerEnd = chunks.findIndex((chunk) => chunk.type === 'text-end' && chunk.id === 'answer');
  assert.ok(chunks.findIndex((chunk) => chunk.type === 'data-sql-result-label') > answerEnd);
  assert.equal(model.doGenerateCalls.length, 1);
  const context = JSON.stringify(model.doGenerateCalls[0]!.prompt);
  assert.match(context, /Found five matching decisions/);
  assert.match(context, /objective circumstances/);
  assert.match(context, /case-5/);
  assert.match(context, /The database query failed/);
  assert.equal(chunks.find((chunk) => chunk.type === 'tool-input-available').input.title, queries[0]!.title);
  assert.match(body, /3 SQL query result\(s\) available. Exhaustiveness has not been established/);
  assert.equal(chunks.filter((chunk) => chunk.type === 'finish').length, 1);
});

for (const failure of ['provider error', 'unknown result', 'duplicate result', 'failed final result', 'blank title']) {
  test(`a ${failure} in the label review preserves results and their original purpose titles`, async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => ++calls === 1
        ? stream(['first', 'second'].map((id): LanguageModelV4StreamPart => ({ type: 'tool-call', toolCallId: id, toolName: 'runSql', input: JSON.stringify({ title: `Look up ${id}`, sql: `SELECT ${id}` }) })).concat(finish(true)))
        : stream([finish()]),
      doGenerate: async () => {
        if (failure === 'provider error') throw new Error('provider unavailable');
        return labelResponse([
          { resultId: 'first', title: failure === 'blank title' ? ' ' : 'First result', role: 'final' },
          { resultId: failure === 'duplicate result' ? 'first' : failure === 'unknown result' ? 'unknown' : 'second', title: 'Second result', role: 'supporting' }
        ]);
      }
    });
    const body = await (await createChatResponse(request('Look up decisions'), model, async () => {
      if (failure === 'failed final result') throw new Error('query failed');
      return sqlOutput([{ caseNumber: 'kept-result' }]);
    })).text();
    const chunks = events(body);
    assert.equal(chunks.filter((chunk) => chunk.type === 'data-sql-result-label').length, 0);
    assert.equal(chunks.filter((chunk) => chunk.type === 'tool-output-available').length, 2);
    assert.match(body, /Look up first/);
    assert.match(body, /Table labels could not be reviewed/);
    if (failure !== 'failed final result') assert.match(body, /kept-result/);
    assert.equal(chunks.at(-1).type, 'finish');
  });
}

test('interrupted research retains purpose titles without declaring a final result', async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({ doStream: async () => ++calls === 1
    ? stream([{ type: 'tool-call', toolCallId: 'sql', toolName: 'runSql', input: JSON.stringify({ title: 'Find I2 decisions', sql: 'SELECT decisions' }) }, finish(true)])
    : stream([{ type: 'error', error: new Error('provider unavailable') }]) });
  const body = await (await createChatResponse(request('Find I2 decisions'), model, async () => sqlOutput([{ caseNumber: 'kept' }]))).text();
  assert.equal(model.doGenerateCalls.length, 0);
  assert.doesNotMatch(body, /data-sql-result-label/);
  assert.match(body, /Find I2 decisions/);
  assert.match(body, /"status":"partial"/);
});

test('SQL label review still runs after exhausting the research step budget', async () => {
  let calls = 0;
  const labels: SqlResultLabel[] = [];
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      calls++;
      if (options.toolChoice?.type === 'none') return stream([finish()]);
      const id = `sql-${calls}`;
      labels.push({ resultId: id, title: `Result ${calls}`, role: calls === 1 ? 'final' : 'supporting' });
      return stream([{ type: 'tool-call', toolCallId: id, toolName: 'runSql', input: JSON.stringify({ title: `Lookup ${calls}`, sql: `SELECT ${calls}` }) }, finish(true)]);
    },
    doGenerate: async () => labelResponse(labels)
  });
  const body = await (await createChatResponse(request('Find decisions'), model, async () => sqlOutput([]))).text();
  assert.equal(calls, 8);
  assert.equal(model.doGenerateCalls.length, 1);
  assert.equal(events(body).filter((chunk) => chunk.type === 'data-sql-result-label').length, 7);
  assert.match(body, /fallback-summary/);
});
