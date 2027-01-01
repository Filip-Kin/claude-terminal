import { test, expect } from "bun:test";
import { BEAT_MS, createGate, createRest, onBeat, toBeat } from "./map-sleep";

function gateRig() {
  let ids = 0, hidden = false, runs = 0;
  const due = new Map<number, (now: number) => void>();
  const gate = createGate({ request: (f) => { due.set(++ids, f); return ids; }, cancel: (id) => due.delete(id), hidden: () => hidden });
  const step = () => { const [[id, f] = []] = due; if (f) { due.delete(id!); f(0); } };
  const run = () => { runs++; gate.dirty.current = false; };
  return { gate, due, step, run, runs: () => runs, hide: (h: boolean) => { hidden = h; } };
}

// the fault: a frame was asked for sixty times a second whether or not anything had changed
test("idle: no frame is scheduled; something changed: one is; hidden: none", () => {
  const p = gateRig();
  p.gate.start(p.run);
  p.step();
  expect([p.runs(), p.due.size]).toEqual([1, 0]);
  p.gate.dirty.current = true;
  p.gate.dirty.current = true; // input and data in one frame
  expect(p.due.size).toBe(1);
  p.step();
  expect([p.runs(), p.due.size]).toEqual([2, 0]);
  p.hide(true);
  p.gate.dirty.current = true;
  expect(p.due.size).toBe(0);
  p.hide(false);
  p.gate.wake();
  p.step();
  expect(p.runs()).toBe(3);
  p.gate.stop();
  p.gate.dirty.current = true;
  expect(p.due.size).toBe(0);
});

test("an effect still on its way schedules the next frame; run ahead of time, that frame does nothing", () => {
  const p = gateRig();
  let left = 3;
  p.gate.start(() => { p.run(); if (--left > 0) p.gate.dirty.current = true; });
  p.step(); p.step(); p.step();
  expect([p.runs(), p.due.size]).toEqual([3, 0]);
  p.gate.dirty.current = true;
  p.gate.flush(0); // the canvas's frame came first
  p.step();
  expect(p.runs()).toBe(4);
});

test("the float's clock stands after the idle time and goes on from there", () => {
  const r = createRest(1000, 8000);
  r.check(8999);
  expect(r.resting()).toBe(false);
  r.check(9000);
  expect([r.resting(), r.time(20_000)]).toEqual([true, 9000]);
  expect(r.input(20_000)).toBe(true);
  expect(r.time(20_000)).toBe(9000);
  expect(r.time(20_100)).toBe(9100);
  expect(r.input(20_200)).toBe(false);
});

test("the beat: starts are moved onto it and a wait ends on it", () => {
  expect(onBeat(100)).toBeCloseTo(2 * BEAT_MS);
  for (const now of [0, 10, 66, 1234.5]) {
    const at = now + toBeat(now, 30, 0);
    expect(at - now).toBeGreaterThanOrEqual(30);
    expect(at / BEAT_MS).toBeCloseTo(Math.round(at / BEAT_MS));
  }
});
