<script lang="ts">
  /**
   * Everything of the widget that is not the button: the connection banner,
   * the dialogs the connect and transfer flows wait on, and the toasts. One
   * per page, at the end of <body>.
   */
  import { Toaster, toast } from '@calliope-edu/ui';
  import ConnectionBanner from '../ui/ConnectionBanner.svelte';
  import UsbPlugRequestModal from '../ui/UsbPlugRequestModal.svelte';
  import ConnectionChoiceModal from '../ui/ConnectionChoiceModal.svelte';
  import BleOfflineModal from '../ui/BleOfflineModal.svelte';
  import Mini2FlashFallbackModal from '../ui/Mini2FlashFallbackModal.svelte';
  import Mini2SerialOfferModal from '../ui/Mini2SerialOfferModal.svelte';
  import Mini12VersionModal from '../ui/Mini12VersionModal.svelte';
  import { connectLabels } from '../ui/labels';

  type Props = { container?: HTMLElement | null };
  let { container = null }: Props = $props();

  /** Shows a toast; errors stay ten seconds. */
  export function showToast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    if (kind === 'error') toast.error(message, { duration: 10_000 });
    else if (kind === 'success') toast.success(message);
    else toast.info(message);
  }
</script>

<div class="calliope-connection-widget-overlays">
  <ConnectionBanner {container} />
  <UsbPlugRequestModal />
  <ConnectionChoiceModal />
  <BleOfflineModal />
  <Mini2FlashFallbackModal />
  <Mini2SerialOfferModal />
  <Mini12VersionModal />
  <Toaster position="bottom-right" closeLabel={$connectLabels.close} />
</div>

<style>
  /* The editor pages bring their own font sizes and resets; the widget's
     parts are sized in rem against the browser default. */
  .calliope-connection-widget-overlays {
    font-family: var(--cui-font-family-sans);
  }
</style>
