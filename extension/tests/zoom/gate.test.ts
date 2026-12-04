import { describe, expect, it } from "vitest";
import { EnergyGate, ZOOM_GATE_HOLD_MS, ZOOM_GATE_RMS } from "../../src/page/adapters/zoom/gate";

describe("EnergyGate", () => {
  it("constants", () => {
    expect(ZOOM_GATE_RMS).toBe(0.015);
    expect(ZOOM_GATE_HOLD_MS).toBe(700);
  });

  it("opens on energy", () => {
    const gate = new EnergyGate();
    expect(gate.update(0, 0)).toBe(false);
    expect(gate.update(0.014, 100)).toBe(false);
    expect(gate.update(ZOOM_GATE_RMS, 200)).toBe(true);
    expect(gate.update(0.175, 300)).toBe(true);
  });

  it("gate closes after the hold", () => {
    const gate = new EnergyGate();
    gate.update(0.1, 1000);
    expect(gate.update(0, 1000 + ZOOM_GATE_HOLD_MS - 1)).toBe(true);
    expect(gate.update(0, 1000 + ZOOM_GATE_HOLD_MS)).toBe(false);
    expect(gate.update(0, 5000)).toBe(false);
  });

  it("stays open across short dips", () => {
    const gate = new EnergyGate();
    let open = true;
    for (let t = 0; t < 3000; t += 100) {
      const loud = t % 500 !== 0 || t === 0; // a 100 ms dip every 500 ms
      open = gate.update(loud ? 0.05 : 0, t);
      expect(open).toBe(true);
    }
  });

  it("takes its own threshold and hold", () => {
    const gate = new EnergyGate(0.5, 100);
    expect(gate.update(0.4, 0)).toBe(false);
    expect(gate.update(0.5, 10)).toBe(true);
    expect(gate.update(0, 109)).toBe(true);
    expect(gate.update(0, 110)).toBe(false);
  });

  it("never opens on NaN", () => {
    expect(new EnergyGate().update(Number.NaN, 0)).toBe(false);
  });
});
