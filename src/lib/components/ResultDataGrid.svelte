<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Grid, WillowDark, type IApi, type IColumnConfig, type IRow } from '@svar-ui/svelte-grid';

  let { data, columns, caption = 'Results', fileName = 'results', rowHeight = 76, children,
    hasMore, loading = false, loadError = '', onLoadMore, paginationNote }: {
    data: IRow[];
    columns: IColumnConfig[];
    caption?: string | undefined;
    fileName?: string;
    rowHeight?: number;
    children?: Snippet | undefined;
    hasMore?: boolean | undefined;
    loading?: boolean;
    loadError?: string;
    onLoadMore?: (() => void) | undefined;
    paginationNote?: string | undefined;
  } = $props();

  let api = $state<IApi>();
  let expanded = $state(false);
  let collapsed = $state(false);
  let choosingColumns = $state(false);
  let columnOptions = $state<{ id: string | number; label: string; hidden: boolean }[]>([]);
  let dialog: HTMLDialogElement;
  let exportError = $state('');
  const id = $props.id();
  const sizes = $derived({ rowHeight, headerHeight: 44 });
  // SVAR mutates widths and visibility; each table needs its own column objects.
  const gridColumns = $derived(columns.map((column) => ({ ...column })));
  const tableVisible = $derived(!collapsed || expanded);
  const hiddenCount = $derived(columnOptions.filter((column) => column.hidden).length);

  $effect(() => {
    if (!api) return;
    return api.getReactiveState().columns.subscribe((currentColumns) => {
      columnOptions = currentColumns.flatMap((column) => {
        if (column.id === undefined) return [];
        const headers = Array.isArray(column.header) ? column.header : [column.header];
        const label = headers.map((header) => typeof header === 'string' ? header : header?.text).filter(Boolean).join(' / ');
        return [{ id: column.id, label: label || String(column.id), hidden: Boolean(column.hidden) }];
      });
    });
  });

  async function setColumnHidden(id: string | number, hidden: boolean) {
    if (!api || Boolean(api.getColumn(id).hidden) === hidden) return;
    if (hidden && columnOptions.length - hiddenCount <= 1) return;
    await api.exec('hide-column', { id, mode: hidden });
  }

  async function showAllColumns() {
    for (const column of columnOptions.filter((column) => column.hidden)) {
      await setColumnHidden(column.id, false);
    }
  }

  function toggleTable() {
    if (expanded) {
      expanded = false;
      collapsed = true;
    } else {
      collapsed = !collapsed;
    }
  }

  // Move the same grid into the dialog so widths, selection, and scroll position survive.
  function fullscreenSurface(node: HTMLElement, fullscreen: boolean) {
    const parent = node.parentElement!;
    let previousFocus: HTMLElement | null = null;
    let previousOverflow = '';
    let active = false;

    function update(value: boolean) {
      if (value === active) return;
      active = value;
      if (value) {
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        dialog.append(node);
        dialog.showModal();
        node.querySelector<HTMLButtonElement>('[data-fullscreen-toggle]')?.focus();
      } else {
        dialog.close();
        parent.append(node);
        document.body.style.overflow = previousOverflow;
        previousFocus?.focus({ preventScroll: true });
      }
    }

    update(fullscreen);
    return {
      update,
      destroy() {
        if (active) update(false);
      }
    };
  }

  async function exportCsv() {
    exportError = '';
    try {
      await api?.exec('export-data', {
        format: 'csv', fileName,
        csv: { header: true, footer: false, cols: ',', rows: '\r\n' }
      });
    } catch {
      exportError = 'Unable to download CSV. Please try again.';
    }
  }
</script>

<div class="table-host" style:--table-height={`${Math.min(460, data.length * rowHeight + 60)}px`}>
  <section class="table-surface" class:expanded class:collapsed={!tableVisible} use:fullscreenSurface={expanded} aria-label={caption}>
    <div class="table-toolbar">
      <button class="table-heading" type="button" onclick={toggleTable} aria-expanded={tableVisible} aria-controls={`${id}-body`} aria-label={`${tableVisible ? 'Collapse' : 'Show'} table: ${caption}`}>
        <svg class="table-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M9 9v12" /></svg>
        <span class="heading-text"><strong>{caption}</strong><span class="table-meta">Table · {data.length} loaded row{data.length === 1 ? '' : 's'}{!tableVisible ? ' · Collapsed' : ''}</span></span>
        <svg class="chevron" class:open={tableVisible} viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>
      </button>
      <div class="table-actions">
        <button type="button" onclick={() => choosingColumns = !choosingColumns} disabled={!api || !columnOptions.length} aria-expanded={choosingColumns} aria-controls={`${id}-columns`}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M9 3v18M15 3v18" /></svg>
          <span>Columns{hiddenCount ? ` (${hiddenCount} hidden)` : ''}</span>
        </button>
        <button type="button" onclick={exportCsv} disabled={!api || !data.length} title="Download all columns and loaded rows with full text as CSV">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M5 16v5h14v-5" /></svg>
          <span>CSV</span>
        </button>
        <button data-fullscreen-toggle type="button" onclick={() => expanded = !expanded} aria-label={expanded ? 'Exit fullscreen table' : 'Expand table to fullscreen'} title={expanded ? 'Exit fullscreen (Esc)' : 'Expand table to fullscreen'}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {#if expanded}<path d="m6 6 12 12M6 18 18 6" />{:else}<path d="M8 3H3v5m0-5 6 6m7-6h5v5m0-5-6 6M3 16v5h5m-5 0 6-6m12 1v5h-5m5 0-6-6" />{/if}
          </svg>
        </button>
      </div>
    </div>
    <div class="column-chooser" id={`${id}-columns`} hidden={!choosingColumns}>
      <div class="column-chooser-heading"><span>Choose columns to show. Hidden columns are included in CSV.</span><button type="button" onclick={showAllColumns} disabled={!hiddenCount}>Show all</button></div>
      <fieldset>
        <legend class="sr-only">Visible columns</legend>
        {#each columnOptions as column (column.id)}
          <label><input type="checkbox" checked={!column.hidden} disabled={!column.hidden && columnOptions.length - hiddenCount === 1} onchange={(event) => setColumnHidden(column.id, !event.currentTarget.checked)} />{column.label}</label>
        {/each}
      </fieldset>
    </div>
    {#if exportError}<p class="export-error" role="alert">{exportError}</p>{/if}
    <div class="table-body" id={`${id}-body`} hidden={!tableVisible}>
      {#if children}<div class="table-notes">{@render children()}</div>{/if}
      {#if data.length && columns.length}
        <div class="grid-container">
          <WillowDark fonts={false}>
            <Grid {data} columns={gridColumns} {sizes} init={(grid) => api = grid} />
          </WillowDark>
        </div>
      {:else}<p class="empty-result">No rows returned.</p>{/if}
    </div>
    {#if hasMore !== undefined || paginationNote}
      <div class="table-pagination" aria-busy={loading}>
        <p role="status">{paginationNote ?? (hasMore ? 'More rows available.' : 'All query rows loaded.')}</p>
        {#if hasMore && onLoadMore}<button type="button" onclick={onLoadMore} disabled={loading}>{loading ? 'Loading…' : 'Load more'}</button>{/if}
        {#if loadError}<p class="load-error" role="alert">{loadError} Loaded rows remain available.</p>{/if}
      </div>
    {/if}
  </section>
</div>

<dialog bind:this={dialog} aria-label={`${caption} — fullscreen table`} oncancel={(event) => { event.preventDefault(); expanded = false; }}></dialog>

<style>
  .table-host { min-width: 0; margin: 1rem 0; }
  .table-surface { min-width: 0; border: 1px solid #4b5563; border-radius: 0.6rem; overflow: hidden; background: #111827; color: #e5e7eb; }
  .table-surface.expanded { display: flex; flex-direction: column; height: 100%; box-sizing: border-box; border: 0; border-radius: 0; }
  .table-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem 1rem; padding: 0.75rem; border-bottom: 1px solid #374151; background: #182231; flex-shrink: 0; }
  .collapsed .table-toolbar { border-bottom: 0; }
  .table-heading { flex: 1; justify-content: flex-start; gap: 0.65rem; min-width: min(16rem, 100%); height: auto; padding: 0.25rem; border: 0; background: transparent; text-align: left; }
  .heading-text { display: flex; flex-direction: column; gap: 0.3rem; min-width: 0; }
  .table-heading strong { overflow-wrap: anywhere; font-size: 1rem; font-weight: 700; line-height: 1.4; }
  .table-meta { color: #aeb9c8; font-size: 0.75rem; }
  .table-icon { width: 1.2rem; height: 1.2rem; color: #a5b4fc; flex-shrink: 0; }
  .chevron { flex-shrink: 0; margin-left: auto; }
  .chevron.open { transform: rotate(90deg); }
  .table-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-left: auto; }
  button { display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem; min-width: 2.25rem; height: 2.25rem; padding: 0.4rem 0.55rem; border: 1px solid #4b5563; border-radius: 0.4rem; background: #1f2937; color: #e5e7eb; font: inherit; font-size: 0.8rem; cursor: pointer; }
  button:hover { background: #374151; }
  button:focus-visible { outline: 2px solid #a5b4fc; outline-offset: 2px; }
  button:disabled { opacity: 0.5; cursor: default; }
  svg { width: 1rem; height: 1rem; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  .column-chooser { flex-shrink: 0; max-height: min(16rem, 35vh); overflow: auto; padding: 0.75rem; border-bottom: 1px solid #374151; }
  .column-chooser-heading { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; color: #cbd5e1; font-size: 0.8rem; }
  .column-chooser-heading button { flex-shrink: 0; }
  fieldset { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: 0.6rem 1rem; margin: 0.75rem 0 0; padding: 0; border: 0; }
  label { display: flex; align-items: center; gap: 0.5rem; font-size: 0.85rem; overflow-wrap: anywhere; cursor: pointer; }
  input { accent-color: #a5b4fc; width: 1rem; height: 1rem; flex-shrink: 0; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  [hidden] { display: none !important; }
  .table-notes { padding: 0 0.75rem; max-height: 30vh; overflow: auto; flex-shrink: 0; }
  .expanded .table-body { display: flex; flex-direction: column; flex: 1; min-height: 0; }
  .grid-container { height: var(--table-height); max-height: 60vh; min-height: 120px; }
  .expanded .grid-container { flex: 1; height: 0; max-height: none; min-height: 0; }
  .grid-container :global(.wx-willow-dark-theme) { --wx-font-family: 'Inter', system-ui, sans-serif; --wx-background: #111827; --wx-background-alt: #1f2937; --wx-table-header-background: #1f2937; --wx-border-color: #374151; --wx-color-primary: #a5b4fc; }
  dialog { position: fixed; inset: 0; margin: 0; padding: 0; width: 100%; height: 100dvh; max-width: none; max-height: none; border: 0; background: #111827; color: #e5e7eb; }
  dialog::backdrop { background: rgb(3 7 18 / 0.8); }
  .export-error { padding: 0.5rem 0.75rem; margin: 0; color: #fecaca; }
  .empty-result { padding: 0.75rem; margin: 0; }
  .table-pagination { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem 1rem; padding: 0.65rem 0.75rem; border-top: 1px solid #374151; flex-shrink: 0; font-size: 0.8rem; color: #cbd5e1; }
  .table-pagination p { margin: 0; }
  .table-pagination button { flex-shrink: 0; }
  .table-pagination .load-error { flex-basis: 100%; color: #fecaca; }
</style>
