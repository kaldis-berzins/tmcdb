import { openai } from '@ai-sdk/openai';
import { type LanguageModel, convertToModelMessages, createUIMessageStream, createUIMessageStreamResponse, streamText, stepCountIs, tool } from 'ai';
import { z } from 'zod';
import { runReadOnlySql } from './sql';
import { classifyQueryError, QueryValidationError } from './read-only';
import { resolveCase } from '../citations/authorities';
import type { CaseResolution } from '../citations/types';
import { referencePrefilter } from '../citations/references';
import { DATABASE_SCHEMA_PROMPT } from './db-schema-prompt';
import { reviewSqlLabels, sqlTitleSchema } from './sql-labels';
import { sqlModelOutput } from '../sql-model-output';

export async function createChatResponse(request: Request, model: LanguageModel = openai('gpt-5.5'), runSql = runReadOnlySql) {
  const { messages } = await request.json();
  const latestUser = [...messages].reverse().find((message) => message.role === 'user');
  const userText = latestUser?.parts?.filter((part: { type: string }) => part.type === 'text').map((part: { text: string }) => part.text).join(' ') ?? '';
  let userResolution = resolveCase(userText);
  const latestResolution = [...messages].reverse().flatMap((message) => message.parts ?? []).find((part) => part.type === 'data-case-resolution');
  const selection = /^(?:the\s+)?(first|second|\d+)(?:\s+one)?[.!]?$/i.exec(userText.trim());
  if (userResolution.status === 'unresolved' && latestResolution?.data?.status === 'ambiguous' && selection) {
    const choice = selection[1]!.toLowerCase();
    const index = choice === 'first' ? 0 : choice === 'second' ? 1 : Number(choice) - 1;
    const authority = latestResolution.data.candidates[index];
    if (authority) userResolution = resolveCase(authority.ecli ?? authority.caseNumber ?? '');
  }
  // Reuse identity only for a referential follow-up, never for a newly named target.
  const newCitationTarget = /\b(?:cites?|citing|citations?\s+(?:to|of))\s+(?!(?:it|this|that|the same)(?:\s|[.!?]|$))/i.test(userText);
  const followsPrevious = /^(?:please\s+)?(?:continue|more|next|show (?:me )?more|get (?:the )?remaining)(?:\s+(?:results|decisions|citations))?[.!]?$/i.test(userText.trim()) ||
    /\b(?:those|these|them|that (?:case|judgment|authority|result)|same (?:case|judgment|authority)|citing it|citations? (?:to|of) it)\b/i.test(userText);
  if (userResolution.status === 'unresolved' && !newCitationTarget && followsPrevious && latestResolution) {
    const previous = latestResolution.data;
    if (previous.status === 'resolved') {
      const authority = previous.candidates[0];
      if (authority) userResolution = resolveCase(authority.ecli ?? authority.caseNumber ?? '');
    } else {
      userResolution = previous;
    }
  }
  let selectedKey: string | undefined;
  let resolution: CaseResolution | undefined;
  let toolCalls = 0;
  let modelSteps = 0;
  let sqlSuccesses = 0;
  let streamFailed = false;
  let finalText = '';
  let labelReviewFailed = false;
  const sqlResults = new Map<string, { ok: boolean }>();
  let requiresAuthority = Boolean(selection && latestResolution?.data?.status === 'ambiguous') ||
    Boolean(!newCitationTarget && followsPrevious && latestResolution && userResolution.status !== 'resolved') ||
    /\bcit(?:e[sd]?|ing|ations?)\b/i.test(userText) && (userResolution.candidates.length > 0 ||
      /\b(?:cites?|citing)\s+(?!(?:cases?|decisions?|authorities|each|every|other)\b)\S|\bcitations?\s+(?:to|of)\s+\S/i.test(userText));
  const failures = new Map<string, string>();
  const attempts = new Map<string, number>();

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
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
        const chatTools = {
          resolveCase: tool({
            description: 'Resolve an authority name, complete case number or ECLI. Ambiguity requires user selection; a name fragment is not proof.',
            inputSchema: z.object({ query: z.string().min(1).max(500) }),
            execute: ({ query }) => execute('resolve:' + query, async () => {
              requiresAuthority = true;
              // The model cannot silently disambiguate a name the user left ambiguous.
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
                return { ok: true, ...rows };
              });
              sqlResults.set(toolCallId, { ok: output.ok });
              return { ...output, resultId: toolCallId, title };
            }
          })
        };
        const modelMessages = await convertToModelMessages(messages, { tools: chatTools });
        const result = streamText({
          model,
          abortSignal: request.signal,
          system: `You are a legal database research assistant for an EUIPO trademark cancellation database.
For citation questions about a named authority, call resolveCase with the user's wording first. Ask the user to choose if resolution is ambiguous or supply an identifier if unresolved. Once resolved, use the same runSql tool as every other search for citation matching, evidence, filtering and aggregates. Use the returned authority's identifiers, date and document type; keep that target fixed across retries. The returned citationPatterns are PostgreSQL regex candidate filters, not proof of citation to a particular document. Never substitute another case or use runSql to bypass unresolved identity. On follow-ups, use the previously resolved authority only when the user refers to it; resolve any newly named authority afresh.
For all database searches and analytical questions, use read-only runSql with quoted PostgreSQL identifiers and the supplied schema. Never invent decisions, identifiers, dates, URLs or outcomes. Include sourceKey, caseNumber, date, institution and d."url" AS "decisionUrl" for individual decisions.
Give every runSql call a concise title describing what you are looking for with that query, such as "Identify factor I2" or "Find five recent decisions with evidence for factor I2". Do not pre-label a query as exploratory or final: table titles and roles are reviewed after the answer, using the actual results.
Citation SQL results are not automatically verified. Distinguish stored links, exact ECLI evidence, and docket-only or text candidates. A shared case number does not distinguish a judgment from an opinion or order. Review evidence before claiming document-level citations; do not label all matches verified. Include matched identifiers and passages when listing citation evidence, and deduplicate citing decision IDs when counting decisions. Do not claim a complete citation search from resolved links alone; consider unresolved references, matching decision text, and corpus coverage.
A timeout is an incomplete check, not an empty result. Retry an identical failed query at most once; never broaden it to make a query succeed. Correct syntax errors when appropriate. State unresolved failures. SQL tables contain every returned query row, but completeness of the underlying search remains unknown: filters and explicit SQL limits still apply. A bounded model preview is not the full table; use SQL aggregates and targeted evidence queries instead of extrapolating from it.
Do not render result tables in Markdown or plain text: the application displays them. Give a concise final explanation of results, evidence, uncertainty and corpus coverage. If tools are unavailable, summarize the available state and missing checks. For evidence, return passages surrounding the match; document openings are not citation evidence.
${DATABASE_SCHEMA_PROMPT}`,
          messages: modelMessages,
          tools: chatTools,
          prepareStep: ({ stepNumber }) => {
            if (stepNumber >= 7 || toolCalls >= 12 || (resolution && resolution.status !== 'resolved')) return { toolChoice: 'none', activeTools: [] };
            if (requiresAuthority && !selectedKey) return { toolChoice: { type: 'tool', toolName: 'resolveCase' }, activeTools: ['resolveCase'] };
            return {};
          },
          stopWhen: stepCountIs(8),
          onStepEnd: ({ text, toolCalls: calls, finishReason }) => {
            modelSteps++;
            finalText = calls.length ? '' : text;
            console.info('chat_step', { modelSteps, toolCalls, finishReason, searchStatus: resolution?.status ?? 'none' });
          },
          onError: () => { streamFailed = true; console.error('chat_stream_failure', { modelSteps, toolCalls }); }
        });
        const reader = result.toUIMessageStream({ sendFinish: false, onError: () => 'Response generation failed.' }).getReader();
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
      const summary = sqlSuccesses ? `${sqlSuccesses} SQL query result(s) available. Exhaustiveness has not been established.`
        : resolution ? resolution.status === 'resolved' ? 'The authority was resolved, but no SQL query completed.' : resolution.explanation
        : 'No database search was completed.';
      const message = `${summary}${outstanding.length ? ' Unresolved checks: ' + [...new Set(outstanding)].join(' ') : ''}${streamFailed ? ' Response generation was interrupted; the displayed results remain available.' : ''}${labelReviewFailed ? ' Table labels could not be reviewed; query-purpose titles are shown.' : ''}`;
      writer.write({ type: 'data-search-status', id: 'search-status', data: { message, status: outstanding.length || streamFailed ? sqlSuccesses ? 'partial' : 'failed' : sqlSuccesses ? 'finished' : (resolution?.status === 'resolved' ? 'partial' : resolution?.status) ?? 'finished' } });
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
