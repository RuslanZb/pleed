/**
 * The outgoing microphone, shared by the adapters: the audio track a peer connection sends is
 * recorded as the stream `mic`; when the page swaps the microphone the new track is `mic2`, then
 * `mic3`, … (names are unique per session, the core refuses a reused one). A mic no sender carries
 * any more is stopped, and coming back it is a new stream too.
 *
 * The adapter follows the mic only while its session is active, and calls `reset` when a session
 * starts so the names start over; a mic that was already on before the session is then recorded
 * by the first `follow` after the reset.
 */

import type { AdapterContext } from "../types";

export class MicFollower {
  private mic: { stream: string; track: MediaStreamTrack } | null = null;
  private count = 0;

  constructor(private readonly ctx: AdapterContext) {}

  /** The mic track now: a new one replaces (and stops) the stream before it; null stops it. */
  follow(track: MediaStreamTrack | null): void {
    if (track === (this.mic?.track ?? null)) return;
    if (this.mic) this.ctx.stopTrack(this.mic.stream);
    this.mic = null;
    if (!track) return;
    this.count++;
    this.mic = { stream: this.count === 1 ? "mic" : `mic${this.count}`, track };
    this.ctx.recordTrack(this.mic.stream, "mic", track);
  }

  /** The stream name being recorded, null when there is none. */
  get current(): string | null {
    return this.mic?.stream ?? null;
  }

  /** A mic was recorded in this session (it may be gone now). */
  get everHad(): boolean {
    return this.count > 0;
  }

  /** A new session: names start over. Stops nothing: the core closes the old session's recorders. */
  reset(): void {
    this.mic = null;
    this.count = 0;
  }
}

/** The live audio track one of the peer connections sends, null when none does. A connection that
 *  throws is reported (`report("mic", error)`) and skipped. */
export function senderAudioTrack(
  pcs: Iterable<RTCPeerConnection>,
  report: (kind: string, error: unknown) => void,
): MediaStreamTrack | null {
  for (const pc of pcs) {
    try {
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind === "audio" && sender.track.readyState === "live") return sender.track;
      }
    } catch (error) {
      report("mic", error);
    }
  }
  return null;
}
