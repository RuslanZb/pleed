/**
 * Energy gate for the Zoom WASM mix: the playback tap carries Zoom's whole mixed output, and the speaker signal
 * (`asn1` or the DOM flag) is only believed while the mix itself has sound. The gate is open while the RMS is at
 * or above the threshold, and for `holdMs` after the last such sample (words have gaps; a gate that follows every
 * dip would chop them).
 */

/** RMS 0..1 of the latest 2048 samples. 0.015 = the live probe's «sound» threshold (RMS×1000 > 15); talk peaked at ~175, silence was 0. */
export const ZOOM_GATE_RMS = 0.015;
export const ZOOM_GATE_HOLD_MS = 700;

export class EnergyGate {
  private lastLoud = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly threshold = ZOOM_GATE_RMS,
    private readonly holdMs = ZOOM_GATE_HOLD_MS,
  ) {}

  /** Feed one level sample taken at `now` (ms); returns whether the gate is open. */
  update(rms: number, now: number): boolean {
    if (rms >= this.threshold) this.lastLoud = now;
    return now - this.lastLoud < this.holdMs;
  }
}
