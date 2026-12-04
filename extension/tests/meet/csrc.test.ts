import { describe, expect, it } from "vitest";
import { ACTIVE_MS, ActivityTracker, FRAME_SOURCE_KEEP_MS, FrameSources, activeSources, toEpochMs, type CsrcClock } from "../../src/page/adapters/meet/csrc";

const TIME_ORIGIN = 1_796_292_900_000;
/** A page open for 30 s: performance.now() = 30 000. */
const clock = (perf = 30_000): CsrcClock => ({ timeOrigin: TIME_ORIGIN, perfNow: () => perf });

describe("csrc timestamps", () => {
  it("normalises Chrome (performance timeline) and Firefox (epoch) timestamps to epoch ms", () => {
    expect(toEpochMs(29_900, TIME_ORIGIN)).toBe(TIME_ORIGIN + 29_900);
    expect(toEpochMs(TIME_ORIGIN + 29_900, TIME_ORIGIN)).toBe(TIME_ORIGIN + 29_900);
  });

  it("csrc recency window 300ms (Chrome timestamps)", () => {
    const sources = [
      { source: 2_744_197_215, timestamp: 30_000 - 10 },
      { source: 42, timestamp: 30_000 - (ACTIVE_MS - 1) },
      { source: 2_406_375_204, timestamp: 30_000 - ACTIVE_MS }, // exactly 300 ms old: not active
      { source: 7, timestamp: 30_000 - 5_000 },
    ];
    expect(activeSources(sources, clock())).toEqual(["42", "2744197215"]);
  });

  it("csrc recency window 300ms (Firefox timestamps)", () => {
    const now = TIME_ORIGIN + 30_000;
    const sources = [
      { source: 2_744_197_215, timestamp: now - 10 },
      { source: 42, timestamp: now - (ACTIVE_MS - 1) },
      { source: 2_406_375_204, timestamp: now - ACTIVE_MS },
      { source: 7, timestamp: now - 5_000 },
    ];
    expect(activeSources(sources, clock())).toEqual(["42", "2744197215"]);
  });

  it("every stamp is aged on the performance clock: Firefox stamps live on it too, the wall clock plays no part", () => {
    // Firefox stamps are timeOrigin + monotonic time; after a laptop sleep (the monotonic clock
    // pauses) or long drift they are far behind Date.now(). Only the performance clock is used.
    const slept: CsrcClock = { timeOrigin: TIME_ORIGIN, perfNow: () => 30_000 };
    expect(activeSources([{ source: 1, timestamp: TIME_ORIGIN + 30_000 - 100 }], slept)).toEqual(["1"]);
    expect(activeSources([{ source: 1, timestamp: TIME_ORIGIN + 30_000 - 400 }], slept)).toEqual([]);
    expect(activeSources([{ source: 1, timestamp: 30_000 - 100 }], slept)).toEqual(["1"]); // Chrome
    expect(activeSources([{ source: 1, timestamp: 30_000 - 400 }], slept)).toEqual([]);
  });
});

describe("activity tracker", () => {
  const lane = (stream: string, sources: { source: number; timestamp: number }[]) => ({
    stream,
    receiver: { getContributingSources: () => sources },
  });

  it("activity emitted only on change", () => {
    const tracker = new ActivityTracker(() => undefined);
    const a = { stream: "lane0", sources: [] as { source: number; timestamp: number }[] };
    const lanes = () => [lane("lane0", a.sources), lane("lane1", [])];
    expect(tracker.poll(lanes(), clock())).toEqual([]); // silence from the start is no change
    a.sources = [{ source: 5, timestamp: 29_990 }];
    expect(tracker.poll(lanes(), clock())).toEqual([{ stream: "lane0", sources: ["5"] }]);
    expect(tracker.poll(lanes(), clock(30_040))).toEqual([]); // still 5
    a.sources = [{ source: 5, timestamp: 30_070 }, { source: 42, timestamp: 30_070 }];
    expect(tracker.poll(lanes(), clock(30_080))).toEqual([{ stream: "lane0", sources: ["5", "42"] }]);
    expect(tracker.poll(lanes(), clock(31_000))).toEqual([{ stream: "lane0", sources: [] }]); // aged out
    expect(tracker.poll(lanes(), clock(31_040))).toEqual([]);
  });

  it("a lane that goes away while someone is audible is closed with an empty set", () => {
    const tracker = new ActivityTracker(() => undefined);
    tracker.poll([lane("lane0", [{ source: 5, timestamp: 29_990 }])], clock());
    expect(tracker.forget("lane0")).toEqual({ stream: "lane0", sources: [] });
    expect(tracker.forget("lane0")).toBeNull();
    expect(tracker.forget("lane9")).toBeNull();
  });

  it("a receiver that throws is skipped and reported, the others still polled", () => {
    const reports: string[] = [];
    const tracker = new ActivityTracker((kind) => void reports.push(kind));
    const broken = { stream: "lane0", receiver: { getContributingSources: () => { throw new Error("gone"); } } };
    expect(tracker.poll([broken, lane("lane1", [{ source: 9, timestamp: 29_990 }])], clock())).toEqual([
      { stream: "lane1", sources: ["9"] },
    ]);
    expect(reports).toEqual(["csrc"]);
  });
});

describe("frame sources", () => {
  it("are shaped like a receiver's contributing sources, stamped when the frame arrived", () => {
    let now = 1000;
    const sources = new FrameSources(() => now);
    expect(sources.getContributingSources()).toEqual([]);
    sources.record([5, 7]);
    now = 1100;
    sources.record([7]);
    expect(sources.getContributingSources()).toEqual([
      { source: 5, timestamp: 1000 },
      { source: 7, timestamp: 1100 },
    ]);
    now = 1000 + FRAME_SOURCE_KEEP_MS + 1; // like Chrome's list: sources unheard for 10 s drop out
    expect(sources.getContributingSources()).toEqual([{ source: 7, timestamp: 1100 }]);
  });
});
