<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import ResultDataGrid from './ResultDataGrid.svelte';
  import SqlResultCell from './SqlResultCell.svelte';
  import { columnKey, orderColumns, sqlGridRows } from '../table-data';

  let { resultId, rows = [], columns, caption, children, hasMore, nextCursor, truncated = false }: {
    resultId: string;
    rows?: Record<string, unknown>[];
    columns?: string[] | undefined;
    caption?: string | undefined;
    children?: Snippet | undefined;
    hasMore?: boolean | undefined;
    nextCursor?: string | null | undefined;
    truncated?: boolean | undefined;
  } = $props();

  // Chat clones tool outputs while streaming. Only a new tool result resets local pages.
  const sourceId = $derived(resultId);
  const initial = $derived.by(() => ({ id: sourceId, ...untrack(() => ({ rows, columns, hasMore, nextCursor })) }));

  let shownRows = $state(untrack(() => rows));
  let more = $state(untrack(() => hasMore));
  let cursor = $state(untrack(() => nextCursor));
  let loading = $state(false);
  let error = $state('');
  let request: AbortController | null = null;
  $effect(() => {
    shownRows = initial.rows;
    more = initial.hasMore;
    cursor = initial.nextCursor;
    loading = false;
    error = '';
    return () => { request?.abort(); request = null; };
  });

  async function loadMore() {
    if (!more || !cursor || loading) return;
    const controller = request = new AbortController();
    loading = true;
    error = '';
    try {
      const response = await fetch('/api/sql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cursor }), signal: controller.signal });
      const next = await response.json();
      if (request !== controller) return;
      if (!response.ok || !next.ok) throw new Error(next.error ?? 'Unable to load more rows.');
      shownRows = [...shownRows, ...next.rows];
      more = next.hasMore;
      cursor = next.nextCursor;
    } catch (cause) {
      if (request === controller) error = cause instanceof Error ? cause.message : 'Unable to load more rows.';
    } finally {
      if (request === controller) { loading = false; request = null; }
    }
  }

  const visibleColumns = $derived(orderColumns(initial.columns?.length ? initial.columns : Object.keys(initial.rows[0] ?? {})));
  const gridColumns = $derived(visibleColumns.map((column, index) => ({
    id: `column${index}`,
    header: column,
    width: ['url', 'decisionurl'].includes(columnKey(column)) ? 100
      : /evidence|text|passage|snippet/i.test(column) ? 360 : 180,
    resize: true,
    cell: SqlResultCell,
    link: ['url', 'decisionurl'].includes(columnKey(column))
  })));
  const data = $derived(sqlGridRows(shownRows, visibleColumns));
  const paginationNote = $derived(more && cursor ? 'More rows available.' : more || (more === undefined && truncated)
    ? 'This result was truncated. Run the query again to enable loading more rows.'
    : more === false ? 'All query rows loaded.' : undefined);
</script>

<ResultDataGrid {data} columns={gridColumns} {caption} {children} fileName="sql-results"
  hasMore={more} {loading} loadError={error} onLoadMore={cursor ? loadMore : undefined} {paginationNote} />
