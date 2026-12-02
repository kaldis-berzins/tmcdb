<script lang="ts">
  import type { ICellProps } from '@svar-ui/svelte-grid';
  import ExpandableTableCell from './ExpandableTableCell.svelte';
  import { safeUrl } from '../table-data';

  let { row, column }: ICellProps = $props();
  const value = $derived(String(row[column.id] ?? ''));
  const url = $derived((column as ICellProps['column'] & { link?: boolean }).link ? safeUrl(value) : undefined);
</script>

{#if url}
  <a href={url} target="_blank" rel="noreferrer" aria-label="Open decision" title="Open decision">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7m0-7-10 10M11 5H6a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-5" /></svg>
  </a>
{:else}
  <ExpandableTableCell {value} />
{/if}

<style>
  a { display: inline-flex; padding: 0.25rem; color: #a5b4fc; border-radius: 0.25rem; }
  a:hover, a:focus-visible { color: #c7d2fe; background: #312e81; }
  svg { width: 1rem; height: 1rem; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
</style>
