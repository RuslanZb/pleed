/**
 * The streams of a Meet call: every remote audio receiver is a lane (Meet mixes the loudest
 * speakers onto a few of them; the CSRCs say who is on which), the outgoing audio sender track
 * is the mic. Names are unique per session (the core refuses a reused one): `lane0`, `lane1`, …
 * in order of appearance, a receiver that comes after a renegotiation or an ICE restart gets the
 * next index; `mic`, then `mic2`, `mic3`, … when Meet swaps the microphone track.
 *
 * With an encoded-frame tap (Chrome), a lane waits up to `TAP_WAIT_MS` for Meet to take the
 * receiver's encoded audio (it does so right when the receiver appears): then the lane records the
 * audio decoded from the tapped frames and reads its CSRCs from them; otherwise it records the
 * receiver track as before (and moves to the decoded frames, as a new stream, if the page takes
 * the encoded audio later). The lane's life still follows the receiver track.
 */

import type { AdapterContext } from "../types";
import { MicFollower, senderAudioTrack } from "../common/mic";
import type { TappedAudio } from "../../tap";
import { FrameSources, type PolledLane } from "./csrc";
import type { Report } from "./sync";

/** How long a new lane waits for the page to take its receiver's encoded audio. */
export const TAP_WAIT_MS = 500;

export interface Lane extends PolledLane {
  /** The receiver track: the lane is live while it is. */
  track: MediaStreamTrack;
  /** Releases what the lane holds (a pending wait, a decoder). */
  close?: () => void;
}

export interface StreamsHooks {
  report: Report;
  log: (...args: unknown[]) => void;
  /** A lane's track ended (the adapter closes its activity). */
  onLaneGone: (stream: string) => void;
  /** performance.now(): frame CSRCs are stamped on the clock the tracker ages them on. */
  perfNow: () => number;
}

export class Streams {
  private lanes: Lane[] = [];
  private nextLane = 0;
  private tracks = new WeakSet<MediaStreamTrack>();
  private readonly mic: MicFollower;

  private readonly report: Report;

  constructor(
    private readonly ctx: AdapterContext,
    private readonly hooks: StreamsHooks,
  ) {
    this.report = hooks.report;
    this.mic = new MicFollower(ctx);
  }

  /** A remote audio track: record it as the next lane. A track seen before is ignored. */
  addLane(receiver: RTCRtpReceiver, track: MediaStreamTrack, mid: string | null): void {
    if (this.tracks.has(track)) return;
    this.tracks.add(track);
    const lane: Lane = { stream: `lane${this.nextLane++}`, receiver, track };
    this.lanes.push(lane);
    track.addEventListener("ended", () => {
      try {
        this.dropLane(lane);
      } catch (error) {
        this.report("lane", error);
      }
    });
    // The mid ties the lane to Meet's transceiver; kept for diagnostics (stream_added has no field for it).
    this.ctx.emit({ type: "raw", t: this.ctx.now(), kind: "meet.lane", data: { stream: lane.stream, mid, track: track.id } });
    if (this.ctx.audioTap) this.awaitTap(lane, receiver);
    else this.ctx.recordTrack(lane.stream, "lane", track);
  }

  /** Records the decoded frames if the page takes the receiver's encoded audio soon, else the track. */
  private awaitTap(lane: Lane, receiver: RTCRtpReceiver): void {
    const tap = this.ctx.audioTap!;
    let decided = false;
    let cancel: () => void = () => undefined;
    /** `taken`: the page took the encoded audio (then a null `tapped` means its decoder could not be built). */
    const decide = (tapped: TappedAudio | null, taken: boolean) => {
      if (decided) return;
      decided = true;
      clearTimeout(timer);
      cancel();
      this.ctx.emit({ type: "raw", t: this.ctx.now(), kind: "meet.lane_source", data: { stream: lane.stream, source: tapped ? "tap" : "track" } });
      if (tapped) return this.recordTapped(lane, receiver, tapped);
      // Taken after the recording started on the track: that track is silent from now on, so the
      // lane moves to the decoded frames (`switchToTap`). (Taken already but not decodable: the
      // tap has said why.)
      if (!taken) lane.close = tap.whenTapped(receiver, guarded(() => this.switchToTap(lane, receiver)));
      this.ctx.recordTrack(lane.stream, "lane", lane.track);
    };
    const guarded = (fn: () => void) => () => {
      try {
        fn();
      } catch (error) {
        this.report("tap", error);
      }
    };
    const timer = setTimeout(guarded(() => decide(null, false)), TAP_WAIT_MS);
    cancel = tap.whenTapped(receiver, guarded(() => decide(tap.open(receiver), true)));
    if (!decided) {
      lane.close = () => {
        decided = true;
        clearTimeout(timer);
        cancel();
      };
    }
  }

  /** The page took a lane's encoded audio after its recording started on the receiver track (a slow
   *  machine, a lazy setup): that recording stops and the lane goes on as a new stream (`lane0t`)
   *  on the decoded frames. A new name, because a stream name is never reused in a session. */
  private switchToTap(lane: Lane, receiver: RTCRtpReceiver): void {
    if (!this.lanes.includes(lane)) return; // gone meanwhile
    const tapped = this.ctx.audioTap?.open(receiver) ?? null;
    if (!tapped) return; // not decodable: the tap has said why; the track goes on as it is
    const from = lane.stream;
    this.hooks.log(`meet: the page took the encoded audio of ${from} after its recording started; the lane goes on from the decoded frames`);
    this.hooks.onLaneGone(from);
    this.ctx.stopTrack(from);
    lane.stream = `${from}t`;
    this.ctx.emit({ type: "raw", t: this.ctx.now(), kind: "meet.lane_source", data: { stream: lane.stream, source: "tap", late: true, from } });
    this.recordTapped(lane, receiver, tapped);
  }

  private recordTapped(lane: Lane, receiver: RTCRtpReceiver, tapped: TappedAudio): void {
    const sources = new FrameSources(this.hooks.perfNow);
    lane.receiver = sources;
    tapped.onFrame = (frame) => sources.record(frame.contributingSources);
    tapped.onDetach = () => void (lane.receiver = receiver); // back to polling the receiver
    lane.close = () => tapped.close();
    this.ctx.recordTrack(lane.stream, "lane", tapped.track);
  }

  /** Lanes whose track is still live. */
  live(): Lane[] {
    return this.lanes.filter((lane) => lane.track.readyState === "live");
  }

  /** The audio track Meet sends: a new one (another microphone) is a new mic stream; a mic no
   *  sender carries any more is stopped, and coming back it is a new stream too. */
  pollMic(pcs: Iterable<RTCPeerConnection>): void {
    this.mic.follow(senderAudioTrack(pcs, this.report));
  }

  /** True when the call looks left: lanes exist and every live one is `muted` (the browser says no
   *  packets arrive; remote tracks stay unmuted while Meet sends comfort noise, so silence alone is
   *  not this), and the mic that was recorded is gone. */
  quiet(): boolean {
    const live = this.live();
    return live.length > 0 && live.every((lane) => lane.track.muted) && this.mic.everHad && this.mic.current === null;
  }

  /** A new session: names start over (they are unique per session). */
  reset(): void {
    for (const lane of this.lanes) this.closeLane(lane);
    this.lanes = [];
    this.nextLane = 0;
    this.tracks = new WeakSet();
    this.mic.reset();
  }

  private dropLane(lane: Lane): void {
    const at = this.lanes.indexOf(lane);
    if (at === -1) return; // a lane of a session that is over
    this.lanes.splice(at, 1);
    this.hooks.onLaneGone(lane.stream);
    this.ctx.stopTrack(lane.stream);
    this.closeLane(lane);
  }

  private closeLane(lane: Lane): void {
    const close = lane.close;
    lane.close = undefined;
    try {
      close?.();
    } catch (error) {
      this.report("lane", error);
    }
  }
}
