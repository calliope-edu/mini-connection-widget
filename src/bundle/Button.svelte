<script lang="ts">
  /**
   * The widget's connect button, either in an element of the editor's header
   * (`floating` off) or floating over the page at a corner. `openPanel()`
   * opens its connection panel from outside (the editor's own connection
   * button).
   */
  import ConnectButton from '../ui/ConnectButton.svelte';

  type Props = {
    appearance?: 'dark' | 'light' | 'icon';
    theme?: 'light' | 'dark' | 'inherit';
    panelTheme?: 'light' | 'dark' | 'inherit';
    advanced?: boolean;
    /** Floating at a corner of the window; off: in the element it is mounted in. */
    floating?: boolean;
    /** CSS offsets of the floating button. */
    position?: { top?: string; right?: string; bottom?: string; left?: string };
    zIndex?: number;
  };

  let {
    appearance = 'icon',
    theme,
    panelTheme = 'dark',
    advanced = false,
    floating = true,
    position = { top: '0.5rem', right: '0.75rem' },
    zIndex = 1500,
  }: Props = $props();

  let open = $state(false);

  export function openPanel(): void {
    open = true;
  }

  const style = $derived(
    floating
      ? [
          `z-index:${zIndex}`,
          ...(['top', 'right', 'bottom', 'left'] as const)
            .filter((side) => position[side] !== undefined)
            .map((side) => `${side}:${position[side]}`),
        ].join(';')
      : undefined,
  );
</script>

<div class="calliope-connect" class:floating class:chip={floating && appearance === 'icon'} {style}>
  <ConnectButton {appearance} {theme} {panelTheme} {advanced} bind:open />
</div>

<style>
  .calliope-connect {
    display: inline-flex;
    font-family: var(--cui-font-family-sans);
    line-height: normal;
  }

  .floating {
    position: fixed;
  }

  /* A dark chip behind the icon, so the white Calliope mark stays visible on
     a light editor, as on Campus's /ki-training. */
  .chip {
    padding: 3px;
    border-radius: 999px;
    background: #1f2023;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.28);
  }
</style>
