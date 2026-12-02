import { openai } from '@ai-sdk/openai';
import { type LanguageModel, convertToModelMessages, createUIMessageStream, createUIMessageStreamResponse, streamText, stepCountIs, tool } from 'ai';
import { z } from 'zod';
import { runReadOnlySql } from './sql';
import { classifyQueryError, QueryValidationError } from './read-only';
import type { CaseResolution } from '../citations/types';
import { referencePrefilter } from '../citations/references';
import { DATABASE_SCHEMA_PROMPT } from './db-schema-prompt';
import { reviewSqlLabels, sqlTitleSchema } from './sql-labels';
import { sqlModelOutput } from '../sql-model-output';
import { chartSchema, chartSources, validateChart } from '../charts';
import { routeAuthorityRequest } from './authority-routing';

export async function createChatResponse(request: Request, model: LanguageModel = openai('gpt-5.5'), runSql = runReadOnlySql, routeRequest = routeAuthorityRequest) {
  const { messages } = await request.json();
  let selectedKey: string | undefined;
  let resolution: CaseResolution | undefined;
  let toolCalls = 0;
  let modelSteps = 0;
  let sqlSuccesses = 0;
  let chartSuccesses = 0;
  let streamFailed = false;
  let finalText = '';
  let labelReviewFailed = false;
  const sqlResults = new Map<string, { ok: boolean }>();
  const sources = chartSources(messages);
  const failures = new Map<string, string>();
  const attempts = new Map<string, number>();

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      writer.write({ type: 'start' });
      async function execute<T>(scope: string, operation: () => Promise<T>) {
        toolCalls++;
        const attempt = (attempts.get(scope) ?? 0) + 1;
        attempts.set(scope, attempt);
        try {
          if (toolCalls > 12 || attempt > 2) throw new QueryValidationError('The query budget is exhausted. Summarize the available results and unresolved checks.');
          if (request.signal.aborted) throw new QueryValidationError('The request was interrupted.');
          const output = await operation();
          failures.delete(scope);
          return output;
        } catch (error) {
          const failure = classifyQueryError(error);
          failures.set(scope, failure.error);
          console.info('chat_tool_failure', { kind: failure.kind, toolCalls });
          return failure;
        }
      }
      try {
        let route;
        try { route = await routeRequest(model, messages, request.signal); }
        catch {
          console.error('chat_routing_failure');
          const message = 'I could not determine the search type. Please try again. No database query was run.';
          writer.write({ type: 'data-search-status', id: 'search-status', data: { status: 'failed', message } });
          writer.write({ type: 'text-start', id: 'routing-error' });
          writer.write({ type: 'text-delta', id: 'routing-error', delta: message });
          writer.write({ type: 'text-end', id: 'routing-error' });
          writer.write({ type: 'finish' });
          return;
        }
        console.info('chat_route', { kind: route.kind, authorityStatus: route.kind === 'authority' ? route.resolution.status : 'none' });
        writer.write({ type: 'data-query-route', id: 'query-route', data: route });
        // Clarification is an application state, not a tools-disabled model turn.
        // This avoids generating claims that SQL/chart tools are unavailable.
        if (route.kind === 'clarify' || route.kind === 'authority' && route.resolution.status !== 'resolved') {
          const message = route.kind === 'clarify' ? route.question : route.resolution.explanation;
          if (route.kind === 'authority') writer.write({ type: 'data-case-resolution', id: 'case-resolution', data: route.resolution });
          else {
            writer.write({ type: 'text-start', id: 'routing-question' });
            writer.write({ type: 'text-delta', id: 'routing-question', delta: message });
            writer.write({ type: 'text-end', id: 'routing-question' });
          }
          writer.write({ type: 'data-search-status', id: 'search-status', data: { status: route.kind === 'authority' ? route.resolution.status : 'clarification', message } });
          writer.write({ type: 'finish' });
          return;
        }
        const requiresAuthority = route.kind === 'authority';
        const userResolution = route.kind === 'authority' ? route.resolution : undefined;
        const chatTools = {
          resolveCase: tool({
            description: 'Resolve an authority name, complete case number or ECLI. Ambiguity requires user selection; a name fragment is not proof.',
            inputSchema: z.object({ query: z.string().min(1).max(500) }),
            execute: ({ query }) => execute('resolve:' + query, async () => {
              if (!userResolution) return { required: false, explanation: 'This request concerns a topic or database result, not a named authority. Continue with runSql and createChart.' };
              // The model cannot replace the authority selected from the user's wording.
              resolution = userResolution;
              if (selectedKey && !resolution.candidates.some((candidate) => candidate.key === selectedKey)) throw new QueryValidationError('The selected authority cannot change during this search.');
              if (resolution.status === 'resolved') selectedKey = resolution.candidates[0]!.key;
              writer.write({ type: 'data-case-resolution', id: 'case-resolution', data: resolution });
              const target = resolution.status === 'resolved' ? resolution.candidates[0] : undefined;
              return { ...resolution, ...(target ? { citationPatterns: {
                caseNumber: target.caseNumber ? referencePrefilter(target.caseNumber) : null,
                ecli: target.ecli ? referencePrefilter(target.ecli) : null
              } } : {}) };
            })
          }),
          runSql: tool({
            description: 'Read-only PostgreSQL SELECT/WITH for searches and analysis, including citations after authority resolution. Returns complete query results to the table.',
            inputSchema: z.object({ title: sqlTitleSchema.describe('What this query is looking for; a concise user-facing table title.'), sql: z.string() }),
            toModelOutput: ({ output }) => ({ type: 'text', value: JSON.stringify(sqlModelOutput(output)) }),
            execute: async ({ title, sql }, { toolCallId }) => {
              const output = await execute('sql:' + sql, async () => {
                if (requiresAuthority && !selectedKey) throw new QueryValidationError('Resolve the intended authority before querying. An ambiguous or unknown authority requires user clarification.');
                const rows = await runSql(sql);
                sqlSuccesses++;
                sources.set(toolCallId, { ...rows, resultId: toolCallId });
                return { ok: true, ...rows };
              });
              sqlResults.set(toolCallId, { ok: output.ok });
              return { ...output, resultId: toolCallId, title };
            }
          }),
          createChart: tool({
            description: 'Display a Vega-Lite chart of a successful SQL result, including a previous turn. Supply only the resultId and encodings; the application uses EVERY result row, never the model preview. No data values are accepted.',
            inputSchema: chartSchema,
            // Keep unused encodings optional; Responses can otherwise normalize them into required fields.
            // Zod and validateChart still validate every call before it reaches the renderer.
            strict: false,
            execute: (chart) => execute('chart:' + JSON.stringify(chart), async () => {
              if (requiresAuthority && !selectedKey) throw new QueryValidationError('Resolve the intended authority before charting citation results.');
              const source = sources.get(chart.resultId);
              try { validateChart(chart, source); }
              catch (error) { throw new QueryValidationError(error instanceof Error ? error.message : 'Invalid chart.'); }
              chartSuccesses++;
              return { ok: true, chart, rowCount: source!.rowCount, limitation: source!.limitation };
            })
          })
        };
        const modelMessages = await convertToModelMessages(messages, { tools: chatTools });
        const result = streamText({
          model,
          abortSignal: request.signal,
          system: `You are a legal database research assistant for an EUIPO trademark cancellation database.
Search routing for this turn: ${JSON.stringify(route)}. Follow this routing decision. A database route means SQL and chart tools are available without authority resolution, even if the wording uses "citing" for a factor, topic or provision. Query the factor catalog for topic-to-factor mappings; do not infer a case identity from conduct or factor names.
For an authority route, call resolveCase with the user's wording first. Ask the user to choose if resolution is ambiguous or supply an identifier if unresolved. Once resolved, use the same runSql tool as every other search for citation matching, evidence, filtering and aggregates. Use the returned authority's identifiers, date and document type; keep that target fixed across retries. The returned citationPatterns are PostgreSQL regex candidate filters, not proof of citation to a particular document. Never substitute another case or use runSql to bypass unresolved identity. On follow-ups, use the previously resolved authority only when the user refers to it; resolve any newly named authority afresh.
For all database searches and analytical questions, use read-only runSql with quoted PostgreSQL identifiers and the supplied schema. Never invent decisions, identifiers, dates, URLs or outcomes. Include sourceKey, caseNumber, date, institution and d."url" AS "decisionUrl" for individual decisions.
Give every runSql call a concise title describing what you are looking for with that query, such as "Identify factor I2" or "Find five recent decisions with evidence for factor I2". Do not pre-label a query as exploratory or final: table titles and roles are reviewed after the answer, using the actual results.
Citation SQL results are not automatically verified. Distinguish stored links, exact ECLI evidence, and docket-only or text candidates. A shared case number does not distinguish a judgment from an opinion or order. Review evidence before claiming document-level citations; do not label all matches verified. Include matched identifiers and passages when listing citation evidence, and deduplicate citing decision IDs when counting decisions. Do not claim a complete citation search from resolved links alone; consider unresolved references, matching decision text, and corpus coverage.
A timeout is an incomplete check, not an empty result. Retry an identical failed query at most once; never broaden it to make a query succeed. Correct syntax errors when appropriate. State unresolved failures. SQL tables contain every returned query row, but completeness of the underlying search remains unknown: filters and explicit SQL limits still apply. A bounded model preview is not the full table; use SQL aggregates and targeted evidence queries instead of extrapolating from it.
Create charts automatically when they help answer an analytical question (comparisons, trends, distributions or relationships), and whenever the user requests one. First obtain suitable data with runSql, then call createChart using that resultId and exact column names. You can also chart a prior result by its resultId/tool call ID. The application binds every returned SQL row, independently of your preview: never copy preview values into a chart or calculate totals/distributions from the preview. Query the full relevant dataset without an arbitrary LIMIT; use LIMIT only for a requested top-N or sample and disclose it in the chart title. SQL filters and explicit limits still define the chart's scope, not database-wide coverage. Use SQL GROUP BY for counts, distinct decisions and complex calculations; do not count already aggregated rows again. Bar charts compare categories; line/area show time trends; point charts show numeric relationships; arc shows nonnegative parts of a whole; rect shows heatmaps. Histograms use a quantitative binned x and quantitative count y (omit the field for count). Keep category counts readable using appropriate SQL grouping. The chart tool accepts a bounded Vega-Lite grammar, not arbitrary specs, URLs or values. Explain the result briefly without duplicating the chart in Markdown.
Do not render result tables in Markdown or plain text: the application displays them. Give a concise final explanation of results, evidence, uncertainty and corpus coverage. If tools are unavailable, summarize the available state and missing checks. For evidence, return passages surrounding the match; document openings are not citation evidence.
${DATABASE_SCHEMA_PROMPT}`,
          messages: modelMessages,
          tools: chatTools,
          prepareStep: ({ stepNumber }) => {
            if (stepNumber >= 7 || toolCalls >= 12 || (resolution && resolution.status !== 'resolved')) return { toolChoice: 'none', activeTools: [] };
            if (requiresAuthority && !selectedKey) return { toolChoice: { type: 'tool', toolName: 'resolveCase' }, activeTools: ['resolveCase'] };
            return { activeTools: requiresAuthority ? ['resolveCase', 'runSql', 'createChart'] : ['runSql', 'createChart'] };
          },
          stopWhen: stepCountIs(8),
          onStepEnd: ({ text, toolCalls: calls, finishReason }) => {
            modelSteps++;
            finalText = calls.length ? '' : text;
            console.info('chat_step', { modelSteps, toolCalls, finishReason, searchStatus: resolution?.status ?? 'none' });
          },
          onError: () => { streamFailed = true; console.error('chat_stream_failure', { modelSteps, toolCalls }); }
        });
        const reader = result.toUIMessageStream({ sendStart: false, sendFinish: false, onError: () => 'Response generation failed.' }).getReader();
        const openTexts = new Set<string>();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.type === 'error' || value.type === 'abort') { streamFailed = true; continue; }
            if (value.type === 'text-start') openTexts.add(value.id);
            if (value.type === 'text-end') openTexts.delete(value.id);
            writer.write(value);
          }
        } finally {
          for (const id of openTexts) writer.write({ type: 'text-end', id });
          reader.releaseLock();
        }
        if (sqlResults.size && !streamFailed && !request.signal.aborted) {
          try {
            const researchMessages = (await result.steps).flatMap((step) => step.response.messages);
            const labels = await reviewSqlLabels(model, [...modelMessages, ...researchMessages], sqlResults, request.signal);
            for (const label of labels) writer.write({ type: 'data-sql-result-label', id: label.resultId, data: label });
          } catch {
            labelReviewFailed = true;
            console.error('chat_sql_label_review_failure', { results: sqlResults.size });
          }
        }
      } catch {
        streamFailed = true;
        console.error('chat_generation_failure', { modelSteps, toolCalls });
      }
      const outstanding = [...failures.values()];
      const summary = sqlSuccesses ? `${sqlSuccesses} SQL query result(s) available.${chartSuccesses ? ` ${chartSuccesses} chart(s) configured from complete query results.` : ''} Exhaustiveness has not been established.`
        : chartSuccesses ? `${chartSuccesses} chart(s) configured from previous SQL results. SQL filters and explicit limits define their scope.`
        : resolution ? resolution.status === 'resolved' ? 'The authority was resolved, but no SQL query completed.' : resolution.explanation
        : 'No database search was completed.';
      const message = `${summary}${outstanding.length ? ' Unresolved checks: ' + [...new Set(outstanding)].join(' ') : ''}${streamFailed ? ' Response generation was interrupted; the displayed results remain available.' : ''}${labelReviewFailed ? ' Table labels could not be reviewed; query-purpose titles are shown.' : ''}`;
      writer.write({ type: 'data-search-status', id: 'search-status', data: { message, status: outstanding.length || streamFailed ? sqlSuccesses || chartSuccesses ? 'partial' : 'failed' : sqlSuccesses || chartSuccesses ? 'finished' : (resolution?.status === 'resolved' ? 'partial' : resolution?.status) ?? 'finished' } });
      if (!finalText.trim() || streamFailed) {
        writer.write({ type: 'text-start', id: 'fallback-summary' });
        writer.write({ type: 'text-delta', id: 'fallback-summary', delta: message });
        writer.write({ type: 'text-end', id: 'fallback-summary' });
      }
      writer.write({ type: 'finish' });
    },
    onError: () => 'The response was interrupted. Any displayed results remain usable, but search completion is unconfirmed.'
  });
  return createUIMessageStreamResponse({ stream });
}
