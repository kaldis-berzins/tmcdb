<script module lang="ts">
  // Hiding a popup can expose another cell under a stationary pointer.
  let hoverDismissed = false;
  function resumeHover() { hoverDismissed = false; }
</script>

<script lang="ts">
  import { tick, type Snippet } from 'svelte';

  let { value = '', preview = value, alwaysExpand = false, children }: {
    value?: string;
    preview?: string;
    alwaysExpand?: boolean;
    children?: Snippet;
  } = $props();

  const popupId = $props.id();
  let trigger: HTMLButtonElement;
  let previewEl: HTMLSpanElement;
  let popup: HTMLDivElement;
  let overflowing = $state(false);
  let opened = $state(false);
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const expandable = $derived(alwaysExpand || overflowing);

  function measure(node: HTMLSpanElement) {
    const update = () => overflowing = node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    update();
    return { destroy: () => observer.disconnect() };
  }

  $effect(() => {
    value;
    preview;
    if (previewEl) overflowing = previewEl.scrollHeight > previewEl.clientHeight + 1 || previewEl.scrollWidth > previewEl.clientWidth + 1;
  });

  function keepOpen() {
    clearTimeout(closeTimer);
  }

  function close() {
    keepOpen();
    if (popup?.matches(':popover-open')) popup.hidePopover();
    opened = false;
  }

  function scheduleClose() {
    keepOpen();
    closeTimer = setTimeout(() => {
      if (!popup.matches(':hover') && !trigger.matches(':hover') && !popup.contains(document.activeElement) && document.activeElement !== trigger) close();
    }, 180);
  }

  async function open() {
    keepOpen();
    if (!expandable || opened) return;
    popup.showPopover();
    opened = true;
    await tick();
    const anchor = trigger.getBoundingClientRect();
    const margin = 12;
    const gap = 8;
    const below = window.innerHeight - anchor.bottom - margin - gap;
    const above = anchor.top - margin - gap;
    const useBelow = below >= Math.min(popup.scrollHeight, 300) || below >= above;
    popup.style.maxHeight = `${Math.max(80, Math.min(480, useBelow ? below : above))}px`;
    const bounds = popup.getBoundingClientRect();
    popup.style.left = `${Math.max(margin, Math.min(anchor.left, window.innerWidth - bounds.width - margin))}px`;
    popup.style.top = `${Math.max(margin, useBelow ? anchor.bottom + gap : anchor.top - bounds.height - gap)}px`;
  }

  $effect(() => {
    if (!opened) return;
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        hoverDismissed = true;
        window.addEventListener('pointermove', resumeHover, { once: true });
        const returnFocus = popup.contains(document.activeElement);
        close();
        // Focus without reopening the popup after Escape.
        if (returnFocus) { trigger.focus(); close(); }
      }
    }
    function scroll(event: Event) {
      if (event.target instanceof Node && popup.contains(event.target)) return;
      close();
    }
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', close);
    };
  });

  $effect(() => () => clearTimeout(closeTimer));
</script>

<button
  bind:this={trigger}
  class="cell-preview"
  class:expandable
  type="button"
  tabindex={expandable ? 0 : -1}
  aria-expanded={expandable ? opened : undefined}
  aria-controls={expandable ? popupId : undefined}
  aria-haspopup={expandable ? 'dialog' : undefined}
  onmouseenter={() => { if (!hoverDismissed) open(); }}
  onmouseleave={scheduleClose}
  onfocus={open}
  onblur={scheduleClose}
  onclick={(event) => { event.stopPropagation(); open(); }}
>
  <span bind:this={previewEl} use:measure class="preview-text">{preview}</span>
  {#if expandable}<span class="expand-hint">View full text</span>{/if}
</button>

<div
  bind:this={popup}
  id={popupId}
  popover="auto"
  class="text-popup"
  role="dialog"
  aria-modal="false"
  aria-label="Full cell text"
  tabindex="0"
  onmouseenter={keepOpen}
  onmouseleave={scheduleClose}
  onfocusin={keepOpen}
  onfocusout={scheduleClose}
  onclick={(event) => event.stopPropagation()}
  onkeydown={(event) => event.stopPropagation()}
  ontoggle={(event) => opened = event.newState === 'open'}
>
  {#if opened}
    {#if children}{@render children()}{:else}<div class="full-text">{value}</div>{/if}
  {/if}
</div>

<style>
  .cell-preview { display: block; width: 100%; min-width: 0; padding: 0; border: 0; background: none; color: inherit; text-align: left; font: inherit; line-height: 1.45; cursor: text; }
  .cell-preview.expandable { cursor: pointer; }
  .preview-text { display: -webkit-box; line-clamp: 2; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; white-space: pre-wrap; overflow-wrap: anywhere; }
  .expand-hint { display: block; margin-top: 0.15rem; color: #a5b4fc; font-size: 0.7rem; line-height: 1rem; }
  .cell-preview:focus-visible { outline: 2px solid #a5b4fc; outline-offset: -2px; }
  .text-popup { position: fixed; inset: auto; margin: 0; width: min(42rem, calc(100vw - 24px)); max-height: min(60vh, 30rem); box-sizing: border-box; overflow: auto; overscroll-behavior: contain; padding: 1rem; border: 1px solid #64748b; border-radius: 0.6rem; background: #1f2937; color: #f3f4f6; box-shadow: 0 16px 48px rgb(0 0 0 / 0.5); font-family: 'Inter', system-ui, sans-serif; font-size: 0.9rem; line-height: 1.65; white-space: normal; text-align: left; cursor: text; user-select: text; }
  .text-popup::backdrop { background: transparent; pointer-events: none; }
  .full-text { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
