import { describe, expect, it } from "vitest";
import { fakeAudioGraph } from "../fakes";
import { hookAudioGraph, type AudioGraphHooks, type PlaybackTap } from "../../src/page/adapters/zoom/audio";

const setup = () => {
  const graph = fakeAudioGraph();
  const played: PlaybackTap[] = [];
  const gone: PlaybackTap[] = [];
  const mics: unknown[] = [];
  const logs: unknown[][] = [];
  const hooks: AudioGraphHooks = {
    onPlayback: (tap) => void played.push(tap),
    onPlaybackGone: (tap) => void gone.push(tap),
    onMicSource: (track) => void mics.push(track),
  };
  hookAudioGraph(graph.win as never, hooks, (...a) => void logs.push(a));
  const ctx = graph.context();
  const worklet = new graph.classes.Worklet(ctx);
  return { graph, ctx, worklet, played, gone, mics, logs, hooks };
};

describe("hookAudioGraph", () => {
  it("the playback node connected to the destination is tapped by fan-out", () => {
    const { graph, ctx, worklet, played } = setup();
    const returned = (worklet as { connect(d: unknown, ...r: unknown[]): unknown }).connect(ctx.destination, 0, 1);
    expect(returned).toBe(ctx.destination); // what the original returned
    expect(graph.log).toHaveLength(3);
    expect(graph.log[0]).toEqual({ op: "connect", from: worklet, to: ctx.destination }); // Zoom's connection first
    const targets = graph.log.slice(1).map((entry) => ({ op: entry.op, from: entry.from, to: entry.to }));
    expect(targets).toEqual([
      { op: "connect", from: worklet, to: ctx.streamDestinations[0] },
      { op: "connect", from: worklet, to: ctx.analysers[0] },
    ]);
    expect(ctx.analysers[0]?.fftSize).toBe(2048);
    expect(played).toHaveLength(1);
    expect(played[0]?.track).toBe(ctx.streamDestinations[0]?.track);
  });

  it("taps a node once, however often it is connected", () => {
    const { graph, ctx, worklet, played } = setup();
    worklet.connect(ctx.destination);
    worklet.connect(ctx.destination);
    expect(played).toHaveLength(1);
    expect(graph.log).toHaveLength(4); // two of Zoom's, two of ours
  });

  it("level is the RMS of the analyser's samples", () => {
    const { graph, ctx, worklet, played } = setup();
    worklet.connect(ctx.destination);
    graph.state.sample = 0;
    expect(played[0]?.level()).toBe(0);
    graph.state.sample = 0.1;
    expect(played[0]?.level()).toBeCloseTo(0.1, 6);
    graph.state.sample = -0.25;
    expect(played[0]?.level()).toBeCloseTo(0.25, 6);
  });

  it("other nodes connected to the destination are not tapped", () => {
    const { graph, ctx, played } = setup();
    const oscillator = new graph.classes.Oscillator(ctx);
    const compressor = new graph.classes.Compressor(ctx);
    oscillator.connect(compressor);
    compressor.connect(ctx.destination);
    const worklet2 = new graph.classes.Worklet(ctx);
    worklet2.connect(compressor); // a worklet into a non-destination: not the playback
    expect(played).toHaveLength(0);
    expect(graph.log).toHaveLength(3);
    expect(ctx.analysers).toHaveLength(0);
  });

  it("a mic source connection reports its track once", () => {
    const { graph, ctx, mics } = setup();
    const track = { id: "mic" };
    const source = new graph.classes.MicSource(ctx, { getAudioTracks: () => [track as never] });
    source.connect(ctx.destination);
    source.connect(new graph.classes.Compressor(ctx));
    expect(mics).toEqual([track]);
    expect(graph.log).toHaveLength(2); // nothing added to the mic's graph
  });

  it("disconnect from the destination and a closed context report gone", () => {
    const { graph, ctx, worklet, played, gone } = setup();
    worklet.connect(ctx.destination);
    const tap = played[0]!;
    const sink = ctx.streamDestinations[0]!;
    worklet.disconnect(new graph.classes.Compressor(ctx)); // another node: nothing
    expect(gone).toEqual([]);
    worklet.disconnect(ctx.destination);
    expect(gone).toEqual([tap]);
    expect(sink.track.stopped).toBe(true);
    // our fan-out connections were removed with the natives, only ours
    const removed = graph.log.filter((e) => e.op === "disconnect").map((e) => e.to);
    expect(removed).toContain(sink);
    expect(removed).toContain(ctx.analysers[0]);
    expect(tap.level()).toBe(0);
    worklet.disconnect(ctx.destination);
    expect(gone).toHaveLength(1); // once

    // reconnected: a new tap
    worklet.connect(ctx.destination);
    expect(played).toHaveLength(2);

    // a closed context
    const ctx2 = graph.context();
    const worklet2 = new graph.classes.Worklet(ctx2);
    worklet2.connect(ctx2.destination);
    ctx2.close();
    expect(gone).toHaveLength(2);
    expect(gone[1]).toBe(played[2]);
  });

  it("Firefox: a worklet into the page's own stream sink (played by an <audio> with setSinkId) is tapped", () => {
    const { graph, ctx, worklet, played, gone } = setup();
    const pageSink = new graph.classes.StreamSink(ctx); // Zoom's, not created through our hook
    worklet.connect(pageSink);
    expect(played).toHaveLength(1);
    expect(graph.log[0]).toEqual({ op: "connect", from: worklet, to: pageSink }); // Zoom's connection first
    expect(played[0]?.track).toBe(ctx.streamDestinations[0]?.track); // our own sink, not Zoom's
    worklet.disconnect(new graph.classes.Compressor(ctx));
    expect(gone).toEqual([]);
    worklet.disconnect(pageSink);
    expect(gone).toEqual([played[0]]);
  });

  it("Firefox: other nodes into a stream sink are not tapped (live: a buffer source feeds one)", () => {
    const { graph, ctx, played } = setup();
    const pageSink = new graph.classes.StreamSink(ctx);
    new graph.classes.Oscillator(ctx).connect(pageSink);
    expect(played).toHaveLength(0);
    expect(ctx.analysers).toHaveLength(0);
  });

  it("disconnect() with no argument is gone as well", () => {
    const { ctx, worklet, played, gone } = setup();
    worklet.connect(ctx.destination);
    worklet.disconnect();
    expect(gone).toEqual([played[0]]);
  });

  it("closing the tap frees our nodes without a gone report", () => {
    const { graph, ctx, worklet, played, gone } = setup();
    worklet.connect(ctx.destination);
    played[0]!.close();
    played[0]!.close();
    expect(gone).toEqual([]);
    expect(ctx.streamDestinations[0]?.track.stopped).toBe(true);
    expect(graph.log.filter((e) => e.op === "disconnect")).toHaveLength(2);
    worklet.disconnect(ctx.destination);
    expect(gone).toEqual([]);
  });

  it("the original's exception reaches the page; a failing tap does not", () => {
    const { graph, ctx, worklet, played, logs } = setup();
    const boom = new DOMException("InvalidAccessError");
    graph.state.connectThrows = boom;
    expect(() => worklet.connect(ctx.destination)).toThrow(boom);
    expect(played).toHaveLength(0);
    expect(ctx.streamDestinations).toHaveLength(0); // the original failed first: nothing was built
    graph.state.connectThrows = null;

    graph.state.analyserThrows = true;
    expect(worklet.connect(ctx.destination)).toBe(ctx.destination); // the page is fine
    expect(played).toHaveLength(0);
    expect(logs).toHaveLength(1);
    worklet.connect(ctx.destination); // not retried while it stays connected
    expect(ctx.streamDestinations).toHaveLength(1);
  });

  it("a callback that throws is logged once and stays out of the page", () => {
    const graph = fakeAudioGraph();
    const logs: unknown[][] = [];
    const bad: AudioGraphHooks = {
      onPlayback: () => {
        throw new Error("adapter bug");
      },
      onPlaybackGone: () => {},
      onMicSource: () => {},
    };
    hookAudioGraph(graph.win as never, bad, (...a) => void logs.push(a));
    const ctx = graph.context();
    const worklet = new graph.classes.Worklet(ctx);
    expect(worklet.connect(ctx.destination)).toBe(ctx.destination);
    expect(logs).toHaveLength(1);
  });

  it("our own connections do not pass through the hook's logic", () => {
    const { graph, ctx, worklet, played } = setup();
    worklet.connect(ctx.destination);
    // a page calling connect on our nodes (it cannot know them, but a stray call must not recurse or tap)
    const before = played.length;
    ctx.analysers[0]?.connect(ctx.destination);
    expect(played).toHaveLength(before);
    expect(graph.log.filter((e) => e.op === "connect")).toHaveLength(4);
  });

  it("is installed once per prototype, a missing class leaves the window alone", () => {
    const graph = fakeAudioGraph();
    const first: PlaybackTap[] = [];
    const second: PlaybackTap[] = [];
    const base = { onPlaybackGone() {}, onMicSource() {} };
    hookAudioGraph(graph.win as never, { ...base, onPlayback: (t) => void first.push(t) }, () => {});
    hookAudioGraph(graph.win as never, { ...base, onPlayback: (t) => void second.push(t) }, () => {});
    const ctx = graph.context();
    new graph.classes.Worklet(ctx).connect(ctx.destination);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(graph.log.filter((e) => e.op === "connect")).toHaveLength(3);
    expect(() => hookAudioGraph({}, { ...base, onPlayback() {} }, () => {})).not.toThrow();
  });
});
