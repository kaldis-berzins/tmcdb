import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLanguageModelV4 } from 'ai/test';
import { simulateReadableStream } from 'ai';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { createChatResponse as createRoutedChatResponse } from './chat';
import { authorityRoutingContext, routeAuthorityRequest, type AuthorityIntent } from './authority-routing';
import type { SqlResultLabel } from '../sql-results';
import { compactSqlMessages, SQL_MODEL_MAX_ROWS } from '../sql-model-output';
import type { UIMessage } from 'ai';
import { resolveCase } from '../citations/authorities';
import type { ChartDefinition } from '../charts';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const request = (text: string) => new Request('http://localhost/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text }] }] }) });
function stream(chunks: LanguageModelV4StreamPart[]) { return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) }; }
const finish = (tools = false): LanguageModelV4StreamPart => ({ type: 'finish', usage, finishReason: { unified: tools ? 'tool-calls' : 'stop', raw: tools ? 'tool_calls' : 'stop' } });
const sqlOutput = (rows: Record<string, string>[]) => ({ rows, rowCount: rows.length, columns: Object.keys(rows[0] ?? {}), completeness: 'unknown' as const, limitation: 'The query may contain its own LIMIT.' });
const labelResponse = (labels: SqlResultLabel[]) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ labels }) }], usage, finishReason: { unified: 'stop' as const, raw: 'stop' }, warnings: [] });
const chart: ChartDefinition = { resultId: 'all', title: 'Decisions by outcome', mark: 'bar', x: { field: 'outcome', type: 'nominal' }, y: { aggregate: 'count', type: 'quantitative' } };
function events(body: string) {
  return body.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)));
}

// Keep research/label-review fixtures independent of the classifier's separate model call.
// The real routing function still grounds and resolves these simulated classifier decisions.
function createChatResponse(request: Request, model: MockLanguageModelV4, runSql?: Parameters<typeof createRoutedChatResponse>[2]) {
  return createRoutedChatResponse(request, model, runSql, async (_model, messages, signal) => {
    const { userText } = authorityRoutingContext(messages);
    const target = ['UnconfiguredParty', 'Raimund', 'CeramTec', 'Lindt'].find((name) => userText.includes(name));
    const followsPrevious = ['Group those decisions by year', 'Find decisions citing it'].includes(userText);
    const intent: AuthorityIntent = { kind: target ? 'new_authority' : followsPrevious ? 'previous_authority' : 'database', target: target ?? null, question: null };
    const router = new MockLanguageModelV4({ doGenerate: async () => ({ ...labelResponse([]), content: [{ type: 'text', text: JSON.stringify(intent) }] }) });
    return routeAuthorityRequest(router, messages, signal);
  });
}

test('the repeated-filing request uses catalog lookup, SQL and charts through the default router', async () => {
  let generations = 0;
  let calls = 0;
  const yearlyChart = { resultId: 'yearly', title: 'Repeated filing by year', mark: 'bar', x: { field: 'year', type: 'ordinal' }, y: { field: 'decisionCount', type: 'quantitative' } };
  const model = new MockLanguageModelV4({
    doGenerate: async () => ++generations === 1
      ? { ...labelResponse([]), content: [{ type: 'text', text: JSON.stringify({ kind: 'database', target: null, question: null }) }] }
      : labelResponse([{ resultId: 'catalog', title: 'Matching factors', role: 'supporting' }, { resultId: 'yearly', title: 'Decisions by year', role: 'final' }]),
    doStream: async (options) => {
      assert.deepEqual(options.tools?.map((entry) => entry.name), ['runSql', 'createChart']);
      calls++;
      if (calls <= 2) return stream([{ type: 'tool-call', toolCallId: calls === 1 ? 'catalog' : 'yearly', toolName: 'runSql', input: JSON.stringify({ title: calls === 1 ? 'Check factor catalog' : 'Count decisions by year', sql: calls === 1 ? 'SELECT factors' : 'SELECT yearly' }) }, finish(true)]);
      if (calls === 3) return stream([{ type: 'tool-call', toolCallId: 'chart', toolName: 'createChart', input: JSON.stringify(yearlyChart) }, finish(true)]);
      return stream([finish()]);
    }
  });
  const queries: string[] = [];
  const body = await (await createRoutedChatResponse(request('ncidents of case citing repeated filing behavior by year chart please'), model, async (sql) => {
    queries.push(sql);
    return sqlOutput(sql === 'SELECT factors' ? [{ id: 'C4', label: 'Re-filing strategy' }] : [{ year: '2024', decisionCount: '12' }]);
  })).text();
  assert.deepEqual(queries, ['SELECT factors', 'SELECT yearly']);
  assert.doesNotMatch(body, /data-case-resolution|No verified alias|tools.*unavailable/);
  assert.equal(events(body).find((event) => event.toolCallId === 'chart' && event.type === 'tool-output-available').output.ok, true);
  assert.equal(events(body).find((event) => event.type === 'data-search-status').data.status, 'finished');
  assert.match(JSON.stringify(model.doGenerateCalls[0]!.prompt), /repeated filing behavior/);
});

test('routing failure is explicit and never masquerades as missing database tools', async () => {
  const model = new MockLanguageModelV4({ doGenerate: async () => { throw new Error('routing unavailable'); } });
  const body = await (await createRoutedChatResponse(request('Chart decisions by year'), model)).text();
  assert.match(body, /could not determine the search type/);
  assert.doesNotMatch(body, /No verified alias|tools.*unavailable/);
  assert.equal(model.doStreamCalls.length, 0);
});

test('AI chart creation references complete SQL data without copying the model preview', async () => {
  let calls = 0;
  const rows = Array.from({ length: 2541 }, (_, i) => ({ outcome: i < 100 ? 'Preview' : 'Beyond preview' }));
  const model = new MockLanguageModelV4({
    doStream: async () => ++calls === 1
      ? stream([{ type: 'tool-call', toolCallId: 'all', toolName: 'runSql', input: JSON.stringify({ title: 'All decisions', sql: 'SELECT outcome' }) }, finish(true)])
      : calls === 2 ? stream([{ type: 'tool-call', toolCallId: 'chart', toolName: 'createChart', input: JSON.stringify(chart) }, finish(true)]) : stream([finish()]),
    doGenerate: async () => labelResponse([{ resultId: 'all', title: 'All decisions', role: 'final' }])
  });
  const body = await (await createChatResponse(request('Plot outcomes for all decisions'), model, async () => sqlOutput(rows))).text();
  const outputs = events(body).filter((event) => event.type === 'tool-output-available');
  assert.equal(outputs[0].output.rows.length, 2541);
  assert.deepEqual(outputs[1].output.chart, chart);
  assert.equal(outputs[1].output.rowCount, 2541);
  assert.equal(outputs[1].output.rows, undefined);
  const chartTool = model.doStreamCalls[0]!.tools?.find((tool) => tool.name === 'createChart');
  assert.ok(chartTool?.type === 'function');
  assert.equal(chartTool.strict, false);
  assert.doesNotMatch(JSON.stringify(model.doStreamCalls[1]!.prompt), /Beyond preview/);
  assert.match(body, /1 chart\(s\) configured/);
});

test('charts can refer to a previous result even when follow-up history is compacted', async () => {
  const messages: UIMessage[] = [
    { id: 'result', role: 'assistant', parts: [{ type: 'tool-runSql', toolCallId: 'all', state: 'output-available', input: { title: 'Outcomes', sql: 'SELECT outcome' }, output: { ok: true, resultId: 'all', ...sqlOutput(Array.from({ length: 2541 }, () => ({ outcome: 'Granted' }))) } }] },
    { id: 'followup', role: 'user', parts: [{ type: 'text', text: 'Chart that table' }] }
  ];
  let calls = 0;
  const model = new MockLanguageModelV4({ doStream: async () => ++calls === 1
    ? stream([{ type: 'tool-call', toolCallId: 'chart', toolName: 'createChart', input: JSON.stringify(chart) }, finish(true)]) : stream([finish()]) });
  const input = new Request('http://localhost/api/chat', { method: 'POST', body: JSON.stringify({ messages: compactSqlMessages(messages) }) });
  const body = await (await createChatResponse(input, model, async () => { throw new Error('A new query was not needed'); })).text();
  const output = events(body).find((event) => event.type === 'tool-output-available').output;
  assert.equal(output.ok, true);
  assert.equal(output.rowCount, 2541);
  assert.equal(output.chart.resultId, 'all');
  assert.match(body, /previous SQL results/);
});

test('chart tool rejects an invented result instead of plotting supplied or guessed values', async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({ doStream: async () => ++calls === 1
    ? stream([{ type: 'tool-call', toolCallId: 'chart', toolName: 'createChart', input: JSON.stringify(chart) }, finish(true)]) : stream([finish()]) });
  const body = await (await createChatResponse(request('Plot outcomes'), model)).text();
  const output = events(body).find((event) => event.type === 'tool-output-available').output;
  assert.equal(output.ok, false);
  assert.match(output.error, /successful SQL query/);
});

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
  assert.match(body, /no SQL query completed/);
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
  assert.equal(model.doStreamCalls.length, 0, 'Unresolved authority choices are shown directly, without a tools-disabled model answer');
  assert.equal(events(body).filter((event) => event.type === 'start').length, 1);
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
  assert.equal(model.doStreamCalls.length, 0);
});

test('an explicit numbered reply selects the previously offered authority', async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => ++calls === 1
      ? stream([{ type: 'tool-call', toolCallId: 'resolve', toolName: 'resolveCase', input: JSON.stringify({ query: 'Raimund' }) }, finish(true)])
      : calls === 2 ? stream([{ type: 'tool-call', toolCallId: 'selected', toolName: 'runSql', input: JSON.stringify({ title: 'Find citation matches for the selected authority', sql: 'SELECT selected' }) }, finish(true)]) : stream([finish()]),
    doGenerate: async () => labelResponse([{ resultId: 'selected', title: 'Selected authority matches', role: 'final' }])
  });
  const input = new Request('http://localhost/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [
    { id: 'question', role: 'user', parts: [{ type: 'text', text: 'Find decisions citing Raimund' }] },
    { id: 'choices', role: 'assistant', parts: [{ type: 'text', text: 'Choose an authority.' }, { type: 'data-case-resolution', data: resolveCase('Raimund') }] },
    { id: 'selection', role: 'user', parts: [{ type: 'text', text: '1' }] }
  ] }) });
  let executions = 0;
  const body = await (await createChatResponse(input, model, async () => { executions++; return sqlOutput([{ caseNumber: 'match' }]); })).text();
  assert.match(body, /"status":"resolved"/);
  assert.match(body, /C-425\/16/);
  assert.doesNotMatch(body, /T-56\/15/);
  assert.equal(executions, 1);
  assert.match(body, /tool-output-available/);
});

test('resolved citation searches and subsequent aggregates use ordinary SQL results and labels', async () => {
  let calls = 0;
  const queries: string[] = [];
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      calls++;
      if (calls === 1) {
        assert.deepEqual(options.toolChoice, { type: 'tool', toolName: 'resolveCase' });
        assert.deepEqual(options.tools?.map((entry) => entry.name), ['resolveCase']);
        return stream([{ type: 'tool-call', toolCallId: 'resolve', toolName: 'resolveCase', input: JSON.stringify({ query: 'Lindt' }) }, finish(true)]);
      }
      assert.ok(options.tools?.some((entry) => entry.name === 'runSql'));
      assert.ok(!options.tools?.some((entry) => entry.name === 'findCitingDecisions'));
      const sql = calls === 2 ? 'SELECT citation_evidence' : 'SELECT outcome_counts';
      return calls <= 3 ? stream([{ type: 'tool-call', toolCallId: `sql-${calls}`, toolName: 'runSql', input: JSON.stringify({ title: sql, sql }) }, finish(true)]) : stream([finish()]);
    },
    doGenerate: async () => labelResponse([
      { resultId: 'sql-2', title: 'Lindt citation candidates', role: 'supporting' },
      { resultId: 'sql-3', title: 'Outcomes of matching decisions', role: 'final' }
    ])
  });
  const body = await (await createChatResponse(request('Find decisions citing Lindt and group them by outcome'), model, async (sql) => {
    queries.push(sql);
    return sqlOutput([{ result: sql }]);
  })).text();
  assert.deepEqual(queries, ['SELECT citation_evidence', 'SELECT outcome_counts']);
  const chunks = events(body);
  const resolution = chunks.find((chunk) => chunk.type === 'tool-output-available' && chunk.toolCallId === 'resolve').output;
  assert.equal(resolution.candidates[0].caseNumber, 'C-529/07');
  assert.ok(resolution.citationPatterns.caseNumber);
  assert.ok(resolution.citationPatterns.ecli);
  assert.equal(chunks.filter((chunk) => chunk.type === 'data-sql-result-label').length, 2);
  assert.doesNotMatch(body, /data-citation-result|nextCursor|hasMore/);
  assert.equal(chunks.find((chunk) => chunk.type === 'data-search-status').data.status, 'finished');
});

for (const name of ['Raimund', 'UnconfiguredParty']) {
  test(`SQL cannot bypass authority clarification for ${name}`, async () => {
    let calls = 0;
    let executions = 0;
    const model = new MockLanguageModelV4({ doStream: async () => ++calls === 1
      ? stream([
        { type: 'tool-call', toolCallId: 'resolve', toolName: 'resolveCase', input: JSON.stringify({ query: 'C-17/24' }) },
        { type: 'tool-call', toolCallId: 'bypass', toolName: 'runSql', input: JSON.stringify({ title: 'Bypass identity', sql: 'SELECT guessed_authority' }) }, finish(true)
      ]) : stream([finish()]) });
    const body = await (await createChatResponse(request(`Find decisions citing ${name}`), model, async () => { executions++; return sqlOutput([]); })).text();
    assert.equal(executions, 0);
    assert.match(body, name === 'Raimund' ? /"status":"ambiguous"/ : /"status":"unresolved"/);
  });
}

for (const [text, expected] of [
  ['Group those decisions by year', 'resolved'],
  ['Find decisions citing it', 'resolved'],
  ['Find decisions citing UnconfiguredParty', 'unresolved'],
  ['Find decisions citing UnconfiguredParty and group those by year', 'unresolved']
] as const) {
  test(`authority history handles follow-up: ${text}`, async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({ doStream: async () => ++calls === 1
      ? stream([{ type: 'tool-call', toolCallId: 'resolve', toolName: 'resolveCase', input: JSON.stringify({ query: 'Lindt' }) }, finish(true)]) : stream([finish()]) });
    const input = new Request('http://localhost/api/chat', { method: 'POST', body: JSON.stringify({ messages: [
      { id: 'previous', role: 'assistant', parts: [{ type: 'data-case-resolution', data: resolveCase('Lindt') }] },
      { id: 'followup', role: 'user', parts: [{ type: 'text', text }] }
    ] }) });
    const body = await (await createChatResponse(input, model)).text();
    const resolution = events(body).find((chunk) => chunk.type === 'data-case-resolution').data;
    assert.equal(resolution.status, expected);
    if (expected === 'resolved') assert.equal(resolution.candidates[0].caseNumber, 'C-529/07');
  });
}

test('a referential follow-up cannot bypass an unanswered authority choice', async () => {
  let calls = 0;
  let executions = 0;
  const model = new MockLanguageModelV4({ doStream: async (options) => {
    if (++calls === 1) {
      assert.deepEqual(options.toolChoice, { type: 'tool', toolName: 'resolveCase' });
      return stream([{ type: 'tool-call', toolCallId: 'resolve', toolName: 'resolveCase', input: JSON.stringify({ query: 'Raimund v Aigner' }) }, finish(true)]);
    }
    assert.deepEqual(options.toolChoice, { type: 'none' });
    return stream([finish()]);
  } });
  const input = new Request('http://localhost/api/chat', { method: 'POST', body: JSON.stringify({ messages: [
    { id: 'choices', role: 'assistant', parts: [{ type: 'data-case-resolution', data: resolveCase('Raimund') }] },
    { id: 'followup', role: 'user', parts: [{ type: 'text', text: 'Group those decisions by year' }] }
  ] }) });
  const body = await (await createChatResponse(input, model, async () => { executions++; return sqlOutput([]); })).text();
  assert.equal(executions, 0);
  assert.match(body, /"status":"ambiguous"/);
});

test('general citation statistics do not require selecting an authority', async () => {
  let calls = 0;
  let executions = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => ++calls === 1
      ? stream([{ type: 'tool-call', toolCallId: 'ranking', toolName: 'runSql', input: JSON.stringify({ title: 'Most cited decisions', sql: 'SELECT citation_counts' }) }, finish(true)]) : stream([finish()]),
    doGenerate: async () => labelResponse([{ resultId: 'ranking', title: 'Most cited decisions', role: 'final' }])
  });
  const body = await (await createChatResponse(request('Which decisions are most cited?'), model, async () => { executions++; return sqlOutput([]); })).text();
  assert.equal(executions, 1);
  assert.doesNotMatch(body, /data-case-resolution/);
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

test('full results reach the UI while research and label review receive a bounded preview', async () => {
  let calls = 0;
  const rows = Array.from({ length: 2541 }, (_, i) => ({ caseNumber: `case-${i + 1}` }));
  const model = new MockLanguageModelV4({
    doStream: async () => ++calls === 1
      ? stream([{ type: 'tool-call', toolCallId: 'all', toolName: 'runSql', input: JSON.stringify({ title: 'Find all decisions', sql: 'SELECT decisions' }) }, finish(true)])
      : stream([finish()]),
    doGenerate: async () => labelResponse([{ resultId: 'all', title: 'All returned decisions', role: 'final' }])
  });
  const body = await (await createChatResponse(request('Find all decisions'), model, async () => sqlOutput(rows))).text();
  const output = events(body).find((event) => event.type === 'tool-output-available').output;
  assert.equal(output.rows.length, 2541);
  assert.equal(output.rowCount, 2541);
  assert.equal(output.rows.at(-1).caseNumber, 'case-2541');
  assert.doesNotMatch(JSON.stringify(model.doStreamCalls[0]!.tools), /maxRows/);
  for (const prompt of [model.doStreamCalls[1]!.prompt, model.doGenerateCalls[0]!.prompt]) {
    const context = JSON.stringify(prompt);
    assert.match(context, /case-100/);
    assert.doesNotMatch(context, /case-101|case-2541/);
    assert.match(context, /modelRowsOmitted/);
    assert.match(context, /2541/);
  }
});

for (const compacted of [false, true]) {
  test(`follow-up context stays bounded with ${compacted ? 'compacted' : 'full'} SQL history`, async () => {
    const messages: UIMessage[] = [
      { id: 'first', role: 'user', parts: [{ type: 'text', text: 'Find decisions' }] },
      { id: 'result', role: 'assistant', parts: [{ type: 'tool-runSql', toolCallId: 'previous', state: 'output-available', input: { title: 'Find decisions', sql: 'SELECT decisions' }, output: { ok: true, ...sqlOutput(Array.from({ length: 2541 }, (_, i) => ({ caseNumber: `case-${i + 1}` }))) } }] },
      { id: 'followup', role: 'user', parts: [{ type: 'text', text: 'How many did that query return?' }] }
    ];
    const model = new MockLanguageModelV4({ doStream: async () => stream([finish()]) });
    const input = new Request('http://localhost/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: compacted ? compactSqlMessages(messages) : messages }) });
    await (await createChatResponse(input, model)).text();
    const context = JSON.stringify(model.doStreamCalls[0]!.prompt);
    assert.match(context, new RegExp(`case-${SQL_MODEL_MAX_ROWS}`));
    assert.doesNotMatch(context, /case-2541/);
    assert.match(context, /2541/);
    assert.match(context, /modelRowsOmitted/);
  });
}
