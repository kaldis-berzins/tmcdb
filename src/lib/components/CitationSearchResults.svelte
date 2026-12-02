<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import ResultDataGrid from './ResultDataGrid.svelte';
  import CitationResultCell from './CitationResultCell.svelte';
  import { citationGridRows } from '../table-data';
  import type { CitationSearchResult } from '../citations/types';
  import { citationSummary, mergeCitationPages } from '../citations/presentation';
  const columns = [
    { id: 'caseNumber', header: 'Decision', width: 230, resize: true, cell: CitationResultCell },
    { id: 'context', header: 'Date / institution', width: 190, resize: true, cell: CitationResultCell },
    { id: 'evidence', header: 'Evidence', width: 420, resize: true, cell: CitationResultCell },
    { id: 'decisionUrl', header: 'Decision URL', width: 150, resize: true, cell: CitationResultCell }
  ];
  let { result }: { result: CitationSearchResult } = $props();
  let shown = $state(untrack(() => result));
  let loading = $state(false);
  let error = $state('');
  let request: AbortController | null = null;
  // Ignore cloned stream data and never roll back pages fetched by the user.
  const resultVersion = $derived(JSON.stringify([result.target.key, result.nextCursor, result.scanned, result.hasMore, result.verifiedSoFar, result.candidatesSoFar]));
  $effect(() => {
    resultVersion;
    untrack(() => {
      if (shown.target.key === result.target.key && shown.scanned > result.scanned) return;
      request?.abort();
      request = null;
      shown = mergeCitationPages(shown, result);
      loading = false;
      error = '';
    });
  });
  onDestroy(() => request?.abort());
  function safeUrl(value: string | null) {
    try { const url = new URL(value ?? ''); return ['http:', 'https:'].includes(url.protocol) ? url.href : null; } catch { return null; }
  }
  async function loadMore() {
    if (!shown.hasMore || !shown.nextCursor || loading) return;
    const controller = request = new AbortController();
    loading = true;
    error = '';
    try {
      const response = await fetch('/api/citations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: shown.target.key, cursor: shown.nextCursor, pageSize: 25 }), signal: controller.signal });
      const next = await response.json();
      if (request !== controller) return;
      if (!response.ok || !next.ok) throw new Error(next.error ?? 'Unable to continue the search.');
      shown = mergeCitationPages(shown, next);
    } catch (cause) { if (request === controller) error = cause instanceof Error ? cause.message : 'Unable to load more search results.'; }
    finally { if (request === controller) { loading = false; request = null; } }
  }
</script>

<section class="citation-results" aria-label="Citation search results">
  <h2>{shown.target.title}</h2>
  <p>{shown.target.caseNumber ?? ''} · {shown.target.ecli ?? ''} {shown.target.date ? `· ${shown.target.date}` : ''}</p>
  {#if safeUrl(shown.target.identitySource)}
    <a href={shown.target.identitySource} target="_blank" rel="noreferrer">Authority identity source</a>
  {:else}
    <p>{shown.target.identitySource}</p>
  {/if}
  <p class="status" role="status">{citationSummary(shown)}</p>
  {#each ['verified', 'case_only'] as verification}
    {@const decisions = shown.decisions.filter((decision) => decision.verification === verification)}
    <h3>{verification === 'verified' ? 'Verified citing decisions' : 'Docket mentions requiring document verification'} ({decisions.length} displayed)</h3>
      <ResultDataGrid
        data={citationGridRows(decisions)}
        {columns}
        caption={verification === 'verified' ? 'Verified citing decisions' : 'Docket mentions requiring document verification'}
        fileName={`citations-${verification}`}
        rowHeight={94}
        hasMore={shown.hasMore}
        {loading}
        loadError={error}
        onLoadMore={loadMore}
        paginationNote={shown.hasMore ? 'More candidates to check. Loading updates both citation tables.' : 'Search finished. All retrieved decisions are shown.'}
      />
  {/each}
  <details><summary>Coverage and search limitations</summary>
    <p>{shown.coverage.decisions} stored decisions; {shown.coverage.unresolvedReferences} citation rows have unresolved targets.</p>
    <ul>{#each shown.limitations as limitation}<li>{limitation}</li>{/each}</ul>
  </details>
</section>

<style>
  h2 { font-size: 1.1rem; }
  h3 { font-size: 1rem; margin-top: 1.5rem; }
  .citation-results { border: 1px solid #4b5563; padding: 1rem; border-radius: 0.6rem; }
  .status { background: #1e293b; padding: 0.75rem; border-radius: 0.4rem; }
  a { color: #a5b4fc; }
  details { margin: 0.6rem 0; }
  summary { cursor: pointer; }
</style>
