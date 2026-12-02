<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { buildChart, chartSchema, type ChartDefinition, type ChartSource } from '../charts';
  import type { Result } from 'vega-embed';

  let { chart, source }: { chart: ChartDefinition; source?: ChartSource | undefined } = $props();
  let container: HTMLDivElement;
  let error = $state('');
  let loading = $state(true);
  let omittedRows = $state(0);
  let exporting = $state(false);
  let embedded = $state.raw<Result>();

  // Tool outputs are immutable; stream updates clone them. Keep one view per chart tool call.
  const initial = untrack(() => ({ chart, source }));
  onMount(() => {
    let disposed = false;
    let observer: ResizeObserver | undefined;
    let frame = 0;
    async function render() {
      try {
        if (!initial.source) throw new Error('The source table is unavailable. Run the SQL query again to create this chart.');
        const built = buildChart(chartSchema.parse(initial.chart), initial.source);
        omittedRows = built.omittedRows;
        const { default: embed } = await import('vega-embed');
        if (disposed) return;
        const result = await embed(container, built.spec, { actions: false, renderer: 'svg', tooltip: true });
        if (disposed) { result.finalize(); return; }
        embedded = result;
        let previousWidth = container.clientWidth;
        observer = new ResizeObserver(() => {
          const width = container.clientWidth;
          if (width === previousWidth) return;
          previousWidth = width;
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(() => { void result.view.resize().runAsync(); });
        });
        observer.observe(container);
      } catch (cause) {
        if (!disposed) error = cause instanceof Error ? cause.message : 'Unable to render this chart.';
      } finally {
        if (!disposed) loading = false;
      }
    }
    void render();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      embedded?.finalize();
    };
  });

  async function download(format: 'png' | 'svg') {
    if (!embedded) return;
    exporting = true;
    try {
      const url = await embedded.view.toImageURL(format, 2);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${initial.chart.title.replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'chart'}.${format}`;
      anchor.click();
    } catch {
      error = 'Unable to export this chart. Please try again.';
    } finally { exporting = false; }
  }
</script>

<section class="chart-card" aria-label={chart.title}>
  <div class="chart-header">
    <div>
      <h3>{chart.title}</h3>
      {#if initial.source}<p>Chart · {initial.source.rowCount} source rows</p>{/if}
    </div>
    <div class="exports">
      <button type="button" disabled={loading || exporting || !embedded} onclick={() => download('png')} aria-label="Download chart as PNG">PNG</button>
      <button type="button" disabled={loading || exporting || !embedded} onclick={() => download('svg')} aria-label="Download chart as SVG">SVG</button>
    </div>
  </div>
  {#if loading}<p role="status">Drawing chart…</p>{/if}
  {#if error}<p class="chart-error" role="alert">{error}</p>{/if}
  <div class="chart-plot" bind:this={container}></div>
  {#if !loading && !error}
    <p class="chart-note">All query rows supplied to the chart.{omittedRows ? ` ${omittedRows} rows omitted because a numeric or date field is missing or invalid.` : ''} SQL filters and explicit limits define its scope.</p>
  {/if}
  {#if initial.source?.limitation}
    <details><summary>Source scope</summary><p>{initial.source.limitation}</p></details>
  {/if}
</section>

<style>
  .chart-card { margin-top: 0.75rem; padding: 0.85rem; border: 1px solid #4b5563; border-radius: 0.6rem; min-width: 0; }
  .chart-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 0.6rem; margin-bottom: 1rem; }
  h3 { margin: 0; font-size: 1rem; overflow-wrap: anywhere; }
  p { margin: 0.35rem 0 0; }
  .chart-header p, .chart-note, details { color: #9ca3af; font-size: 0.8rem; }
  .exports { display: flex; gap: 0.4rem; }
  button { background: #1f2937; border: 1px solid #6b7280; border-radius: 0.3rem; color: #e5e7eb; padding: 0.3rem 0.5rem; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  .chart-plot { width: 100%; min-width: 0; overflow-x: auto; }
  .chart-plot :global(svg) { display: block; }
  .chart-error { color: #fca5a5; }
  details { margin-top: 0.5rem; }
  summary { cursor: pointer; }
</style>
