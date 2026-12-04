/**
 * Who is audible on each lane: Meet stamps every RTP packet of a lane with the speaker's CSRC,
 * `RTCRtpReceiver.getContributingSources()` lists them with the time of their last packet. A
 * source is active while that packet is younger than 300 ms (Firefox refreshes the timestamps
 * in batches, so "advanced since the last poll" would flicker). Meet also stamps a fixed helper
 * CSRC; it is reported as is, the daemon keeps only sources the directory maps.
 *
 * Where Meet decodes the audio itself (Chrome, encoded streams), the receiver's list stays empty;
 * a tapped lane then reads the CSRCs of its frames through `FrameSources`, shaped like a receiver,
 * so the tracker gives the same events either way.
 */

import type { Report } from "./sync";

export const ACTIVE_MS = 300;
export const CSRC_POLL_MS = 40;
/** Like Chrome's own list: a source not heard for this long is dropped. */
export const FRAME_SOURCE_KEEP_MS = 10_000;
/** Below this a timestamp is on the performance.now() timeline (Chrome, the spec); above, epoch ms (Firefox). */
const EPOCH_THRESHOLD = 1e12;

/** The performance clock: every stamp is aged on it. */
export interface CsrcClock {
  timeOrigin: number;
  /** performance.now() */
  perfNow(): number;
}

interface ContributingSource {
  source: number;
  timestamp: number;
}
export interface PolledLane {
  stream: string;
  receiver: { getContributingSources(): readonly ContributingSource[] };
}
export interface ActivityChange {
  stream: string;
  sources: string[];
}

export const isEpochStamp = (ts: number) => ts >= EPOCH_THRESHOLD;

/** A contributing-source timestamp as epoch ms. */
export const toEpochMs = (ts: number, timeOrigin: number) => (isEpochStamp(ts) ? ts : timeOrigin + ts);

/** The sources heard within the last 300 ms, as decimal strings in numeric order. Every stamp is
 *  aged on the performance clock (`timeOrigin + performance.now()`), never on Date.now(): Firefox
 *  builds its epoch-sized stamps as start wall clock + monotonic time, i.e. on that same timeline,
 *  which falls behind Date.now() after a laptop sleep (the monotonic clock pauses) or with drift. */
export function activeSources(sources: readonly ContributingSource[], clock: CsrcClock): string[] {
  const out: number[] = [];
  const now = clock.timeOrigin + clock.perfNow();
  for (const { source, timestamp } of sources) {
    if (now - toEpochMs(timestamp, clock.timeOrigin) < ACTIVE_MS) out.push(source);
  }
  return out.sort((a, b) => a - b).map(String);
}

/** The contributing sources of a tapped lane: each CSRC stamped (performance.now()) when a frame
 *  carrying it reached the decoder. Polled like a receiver. */
export class FrameSources {
  private readonly seen = new Map<number, number>();

  constructor(private readonly perfNow: () => number) {}

  record(sources: readonly number[]): void {
    const now = this.perfNow();
    for (const source of sources) this.seen.set(source, now);
  }

  getContributingSources(): ContributingSource[] {
    const now = this.perfNow();
    const out: ContributingSource[] = [];
    for (const [source, timestamp] of this.seen) {
      if (now - timestamp > FRAME_SOURCE_KEEP_MS) this.seen.delete(source);
      else out.push({ source, timestamp });
    }
    return out;
  }
}

/** Remembers the audible set per lane and reports only what changed. */
export class ActivityTracker {
  private readonly current = new Map<string, string>();

  constructor(private readonly report: Report) {}

  poll(lanes: Iterable<PolledLane>, clock: CsrcClock): ActivityChange[] {
    const changes: ActivityChange[] = [];
    for (const lane of lanes) {
      let sources: string[];
      try {
        sources = activeSources(lane.receiver.getContributingSources() ?? [], clock);
      } catch (error) {
        this.report("csrc", error);
        continue;
      }
      const key = sources.join(",");
      if (key === (this.current.get(lane.stream) ?? "")) continue; // silence from the start is no change
      this.current.set(lane.stream, key);
      changes.push({ stream: lane.stream, sources });
    }
    return changes;
  }

  /** The lane is gone: an empty set if someone was audible on it. */
  forget(stream: string): ActivityChange | null {
    const was = this.current.get(stream);
    this.current.delete(stream);
    return was ? { stream, sources: [] } : null;
  }

  reset(): void {
    this.current.clear();
  }
}
