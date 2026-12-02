<script lang="ts">
  import type { ICellProps } from '@svar-ui/svelte-grid';
  import type { CitingDecision } from '../citations/types';
  import ExpandableTableCell from './ExpandableTableCell.svelte';
  import { safeUrl } from '../table-data';

  let { row, column }: ICellProps = $props();
  const decision: CitingDecision = $derived(row.decision);
  const url = $derived(safeUrl(decision.decisionUrl));
</script>

{#if column.id === 'caseNumber'}
  {#if url}<a href={url} target="_blank" rel="noreferrer">{decision.caseNumber}</a>{:else}<strong>{decision.caseNumber}</strong>{/if}
  <ExpandableTableCell value={[`Source: ${decision.sourceKey}`, decision.badFaithOutcome].filter(Boolean).join('\n')} />
{:else if column.id === 'evidence'}
  <ExpandableTableCell value={row.evidence} alwaysExpand={decision.evidence.length > 0}>
    {#each decision.evidence as evidence}
      {@const matchAt = evidence.passage.indexOf(evidence.reference)}
      <section>
        <strong>{evidence.reference} · {evidence.verification === 'verified' ? 'verified' : 'document uncertain'}</strong>
        <p>{#if matchAt >= 0}{evidence.passage.slice(0, matchAt)}<mark>{evidence.reference}</mark>{evidence.passage.slice(matchAt + evidence.reference.length)}{:else}{evidence.passage}{/if}</p>
        <small>{evidence.source === 'decision_text' ? 'Decision text' : 'Stored citation passage'}{evidence.offset !== null ? ` · character ${evidence.offset}` : ''}</small>
      </section>
    {/each}
    {#if decision.evidenceCount > decision.evidence.length}<small>{decision.evidenceCount} passages found; first {decision.evidence.length} shown.</small>{/if}
  </ExpandableTableCell>
{:else if column.id === 'decisionUrl'}
  {#if url}<a href={url} target="_blank" rel="noreferrer">Open decision ↗</a>{/if}
{:else}
  <ExpandableTableCell value={String(row[column.id] ?? '')} />
{/if}

<style>
  a { color: #a5b4fc; }
  strong { white-space: normal; overflow-wrap: anywhere; }
  section + section { border-top: 1px solid #4b5563; margin-top: 1rem; padding-top: 1rem; }
  p { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0.5rem 0; }
  small { color: #cbd5e1; }
  mark { background: #fde68a; color: #111827; }
</style>
