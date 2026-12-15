<script lang="ts">
  /**
   * Controls for the simulated Calliope mini (simulated-mini.ts), shown in the
   * connection panel in dev mode (`advanced`): turn it on and off, plug its
   * USB cable in and out, put another program onto it, and, while the ML data
   * program runs, move it and press its buttons.
   *
   * A developer tool, so not translated (as the ml-trainer's own simulation
   * panel): its texts are no `ConnectLabels` keys a host has to word.
   */
  import { Button, Icon, SegmentedControl, Switch } from '@calliope-edu/ui';
  import { calliopeState } from '../state';
  import { setSimulatedMiniOn } from '../connect';
  import {
    simulatedMini,
    setSimulatedUsb,
    setSimulatedProgram,
    setSimulatedMotion,
    pressSimulatedButton,
    type SimulatedProgram,
    type SimulatedMotion,
  } from '../simulated-mini';

  const sim = $derived($simulatedMini);
  const flashing = $derived($calliopeState.flashInProgress || $calliopeState.status === 'flashing');

  const programs = [
    { value: 'ml-data', label: 'ML data' },
    { value: 'blocks', label: 'Blocks' },
    { value: 'unknown', label: 'Other' },
    { value: 'none', label: 'None' },
  ];
  const motions = [
    { value: 'still', label: 'Still' },
    { value: 'shake', label: 'Shake' },
    { value: 'circle', label: 'Circle' },
  ];

  function pickProgram(value: string): void {
    setSimulatedProgram(value === 'none' ? null : (value as Exclude<SimulatedProgram, null>));
  }
</script>

<div class="sim" data-testid="simulated-mini">
  <div class="sim-head">
    <span class="sim-name">
      <Icon name="device" size="s" />
      Simulated Calliope mini
    </span>
    <span class="sim-action">
      {#if sim.active}
        <Button size="s" variant="secondary" icon="stop" onclick={() => void setSimulatedMiniOn(false)} disabled={flashing}>
          Stop
        </Button>
      {:else}
        <Button size="s" variant="secondary" icon="play" onclick={() => void setSimulatedMiniOn(true)} disabled={flashing}>
          Simulate
        </Button>
      {/if}
    </span>
  </div>

  {#if !sim.active}
    <p class="hint">
      A mini 3 on USB without hardware: flashing, program detection and the
      KI-Training data stream. Replaces a real USB link while on.
    </p>
  {:else}
    <div class="sim-rows">
      <Switch
        label="USB cable plugged in"
        checked={sim.plugged}
        onCheckedChange={(v) => setSimulatedUsb(v)}
        disabled={flashing}
      />
      <SegmentedControl
        label="Program on the mini"
        labelVisible
        size="s"
        fullWidth
        options={programs}
        value={sim.program ?? 'none'}
        onValueChange={pickProgram}
        disabled={flashing || !sim.plugged}
      />
      {#if sim.program === 'ml-data' && sim.plugged && !flashing}
        <SegmentedControl
          label="Motion"
          labelVisible
          size="s"
          fullWidth
          options={motions}
          value={sim.motion}
          onValueChange={(v) => setSimulatedMotion(v as SimulatedMotion)}
        />
        <div class="sim-buttons">
          <Button size="s" variant="secondary" onclick={() => pressSimulatedButton('A')}>A</Button>
          <Button size="s" variant="secondary" onclick={() => pressSimulatedButton('B')}>B</Button>
          <Button size="s" variant="secondary" onclick={() => pressSimulatedButton('A', 2000)}>Hold A</Button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .sim {
    margin-top: var(--cui-space-3);
    padding: var(--cui-space-3);
    border: var(--cui-border-width-hairline) dashed var(--cui-border-strong);
    border-radius: var(--cui-radius-lg);
    color: var(--cui-text-default);
  }
  .sim-head {
    display: flex;
    align-items: center;
    gap: var(--cui-space-2);
  }
  .sim-name {
    display: inline-flex;
    align-items: center;
    gap: var(--cui-space-1);
    font-weight: var(--cui-font-weight-semibold);
  }
  .sim-action {
    margin-left: auto;
  }
  .sim-rows {
    display: flex;
    flex-direction: column;
    gap: var(--cui-space-3);
    margin-top: var(--cui-space-3);
  }
  .sim-buttons {
    display: flex;
    gap: var(--cui-space-2);
  }
  .sim-buttons > :global(*) {
    flex: 1;
  }
  .hint {
    margin: var(--cui-space-2) 0 0;
    color: var(--cui-text-muted);
    font-size: var(--cui-typography-caption-font-size);
    line-height: var(--cui-typography-prose-line-height);
  }
</style>
