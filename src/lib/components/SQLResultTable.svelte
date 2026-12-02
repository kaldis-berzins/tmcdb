<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import ResultDataGrid from './ResultDataGrid.svelte';
  import SqlResultCell from './SqlResultCell.svelte';
  import { columnKey, orderColumns, sqlGridRows } from '../table-data';

  let { resultId, rows = [], columns, caption, children, truncated = false }: {
    resultId: string;
    rows?: Record<string, unknown>[];
    columns?: string[] | undefined;
    caption?: string | undefined;
    children?: Snippet | undefined;
    truncated?: boolean | undefined;
  } = $props();

  // Streaming clones tool outputs. Preserve the grid's columns and selection until a new result arrives.
  const sourceId = $derived(resultId);
  const source = $derived.by(() => ({ id: sourceId, ...untrack(() => ({ rows, columns })) }));
  const visibleColumns = $derived(orderColumns(source.columns?.length ? source.columns : Object.keys(source.rows[0] ?? {})));
  const gridColumns = $derived(visibleColumns.map((column, index) => ({
    id: `column${index}`,
    header: column,
    width: ['url', 'decisionurl'].includes(columnKey(column)) ? 100
      : /evidence|text|passage|snippet/i.test(column) ? 360 : 180,
    resize: true,
    cell: SqlResultCell,
    link: ['url', 'decisionurl'].includes(columnKey(column))
  })));
  const data = $derived(sqlGridRows(source.rows, visibleColumns));
</script>

<ResultDataGrid {data} columns={gridColumns} {caption} {children} fileName="sql-results"
  resultNote={truncated ? 'This older result is incomplete. Run the query again to retrieve all rows.' : 'All query rows shown.'} />
