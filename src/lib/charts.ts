import { z } from 'zod';
import type { TopLevelSpec } from 'vega-lite';

const fieldSchema = z.strictObject({
  field: z.string().min(1).max(200).optional().describe('Exact SQL column name. Omit only for aggregate count.'),
  type: z.enum(['nominal', 'ordinal', 'quantitative', 'temporal']),
  aggregate: z.enum(['count', 'sum', 'mean', 'median', 'min', 'max']).optional(),
  bin: z.boolean().optional().describe('Bin a quantitative field, e.g. for a histogram.'),
  timeUnit: z.enum(['year', 'yearmonth', 'yearmonthdate', 'month', 'day', 'hours']).optional(),
  title: z.string().trim().min(1).max(100).optional(),
  sort: z.enum(['ascending', 'descending', '-x', '-y']).optional()
});

// A deliberately bounded Vega-Lite grammar: models choose encodings, never data or executable expressions.
export const chartSchema = z.strictObject({
  resultId: z.string().min(1).max(200).describe('resultId of a successful runSql result in this conversation.'),
  title: z.string().trim().min(1).max(120),
  mark: z.enum(['bar', 'line', 'area', 'point', 'arc', 'rect']).describe('point = scatter; arc = pie; rect = heatmap. For a histogram use bar, binned x and count y.'),
  x: fieldSchema.optional(),
  y: fieldSchema.optional(),
  color: fieldSchema.optional(),
  theta: fieldSchema.optional().describe('Pie slice size; use only with arc.')
});

export type ChartDefinition = z.infer<typeof chartSchema>;
export type ChartSource = {
  resultId: string;
  columns: string[];
  rowCount: number;
  rows: Record<string, unknown>[];
  truncated?: boolean | undefined;
  limitation?: string | undefined;
};
const channels = ['x', 'y', 'color', 'theta'] as const;

// History may be compacted on the server. The browser must additionally verify that rows are complete.
export function chartSources(messages: { parts: readonly unknown[] }[]): Map<string, ChartSource> {
  const sources = new Map<string, ChartSource>();
  for (const message of messages) for (const part of message.parts) {
    if (!part || typeof part !== 'object') continue;
    const p = part as { type?: string; toolCallId?: string; state?: string; output?: Record<string, unknown> };
    const output = p.output;
    if (p.type !== 'tool-runSql' || p.state !== 'output-available' || !p.toolCallId || output?.ok !== true || !Array.isArray(output.rows)) continue;
    sources.set(p.toolCallId, {
      resultId: p.toolCallId,
      rows: output.rows,
      columns: Array.isArray(output.columns) ? output.columns : Object.keys(output.rows[0] ?? {}),
      rowCount: typeof output.rowCount === 'number' ? output.rowCount : output.rows.length,
      truncated: output.truncated === true,
      limitation: typeof output.limitation === 'string' ? output.limitation : undefined
    });
  }
  return sources;
}

export function validateChart(chart: ChartDefinition, source: ChartSource | undefined): asserts source is ChartSource {
  if (!source || source.resultId !== chart.resultId) throw new Error('Choose the resultId of a successful SQL query before creating a chart.');
  if (source.truncated) throw new Error('This result is incomplete. Run the SQL query again before charting it.');
  if (!source.rowCount) throw new Error('This SQL result has no rows to chart.');
  if (chart.mark === 'arc') {
    if (!chart.theta || chart.theta.type !== 'quantitative' || !chart.color || !['nominal', 'ordinal'].includes(chart.color.type) || chart.x || chart.y) throw new Error('A pie chart requires quantitative theta and categorical color, without x or y.');
  } else if (!chart.x || !chart.y || chart.theta) {
    throw new Error('This chart requires x and y encodings, without theta.');
  }
  if (chart.mark === 'rect' && !chart.color) throw new Error('A heatmap requires a color encoding.');
  for (const channel of channels) {
    const encoding = chart[channel];
    if (!encoding) continue;
    if (encoding.aggregate !== 'count' && !encoding.field) throw new Error(`Choose a SQL column for ${channel}.`);
    if (encoding.field && !source.columns.includes(encoding.field)) throw new Error(`Unknown SQL column: ${encoding.field}. Use the exact returned column name.`);
    if (encoding.aggregate && encoding.type !== 'quantitative') throw new Error('Aggregates must be quantitative.');
    if (encoding.aggregate === 'count' && encoding.field) throw new Error('Use count without a field to count every source row; use SQL for non-null or distinct counts.');
    if (encoding.bin && (encoding.type !== 'quantitative' || encoding.aggregate)) throw new Error('Binning requires a quantitative field without an aggregate.');
    if (encoding.timeUnit && encoding.type !== 'temporal') throw new Error('Time units require a temporal field.');
  }
}

export function buildChart(chart: ChartDefinition, source: ChartSource) {
  validateChart(chart, source);
  if (source.rows.length !== source.rowCount) throw new Error('The complete SQL result is unavailable. Run the query again; charts cannot use a model preview.');
  const encoding: Record<string, unknown> = {};
  for (const channel of channels) {
    const definition = chart[channel];
    if (!definition) continue;
    // Internal names avoid Vega treating punctuation in SQL aliases as nested field access.
    encoding[channel] = {
      ...definition, ...(definition.field ? { field: channel } : {}),
      ...(definition.type === 'temporal' ? { scale: { type: 'utc' }, ...(definition.timeUnit ? { timeUnit: `utc${definition.timeUnit}` } : {}) } : {}),
      title: definition.title ?? definition.field ?? 'Count'
    };
  }
  let omittedRows = 0;
  const values: Record<string, unknown>[] = [];
  for (const row of source.rows) {
    const value: Record<string, unknown> = {};
    let valid = true;
    for (const channel of channels) {
      const definition = chart[channel];
      if (!definition?.field) continue;
      const raw = row[definition.field];
      if (definition.type === 'quantitative') {
        const numeric = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
        if (!Number.isFinite(numeric)) valid = false;
        value[channel] = numeric;
        if (chart.mark === 'arc' && channel === 'theta' && numeric < 0) throw new Error('Pie charts require nonnegative values. Use a bar chart for signed values.');
      } else if (definition.type === 'temporal') {
        const timestamp = typeof raw === 'string' && raw.trim() ? Date.parse(raw) : NaN;
        if (!Number.isFinite(timestamp)) valid = false;
        value[channel] = timestamp;
      } else {
        value[channel] = raw == null ? null : String(raw);
      }
    }
    if (valid) values.push(value);
    else omittedRows++;
  }
  if (!values.length) throw new Error('No rows have valid values for the selected chart fields.');
  if (chart.mark === 'arc' && chart.theta?.aggregate !== 'count' && !values.some((value) => Number(value.theta) > 0)) throw new Error('Pie charts require at least one positive value.');
  const spec = {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
    description: chart.title,
    width: 'container', height: 320,
    autosize: { type: 'fit', contains: 'padding', resize: true },
    data: { values },
    mark: { type: chart.mark, tooltip: true, ...(chart.mark === 'point' ? { filled: true, size: 60 } : {}), ...(chart.mark === 'line' ? { point: true } : {}) },
    encoding,
    config: {
      background: '#111827',
      view: { stroke: null },
      axis: { labelColor: '#d1d5db', titleColor: '#e5e7eb', gridColor: '#374151', domainColor: '#6b7280', tickColor: '#6b7280', labelLimit: 130 },
      legend: { labelColor: '#d1d5db', titleColor: '#e5e7eb', orient: 'bottom', labelLimit: 220 },
      range: { category: ['#818cf8', '#34d399', '#fbbf24', '#f472b6', '#38bdf8', '#fb923c', '#c084fc', '#a3e635'] },
      mark: { color: '#818cf8' }
    }
  } as TopLevelSpec;
  return { spec, omittedRows };
}
