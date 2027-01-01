// The one drawing of a gauge: a track and a fill by value along an arc round 0,0 of the SVG it is in. The
// fill eases to a new value by itself (styles.css), so nothing is drawn again while a number stands.
import React from "react";
import { arcPath, levelOf, share, START, SWEEP } from "./map-gauge";

type Arc = { value?: number; r: number; width: number; start?: number; sweep?: number; drain?: number; plain?: boolean }; // value none: an empty track. drain: seconds in which it runs down by itself. plain: no colour by load
export function Dial({ value, r, width, start = START, sweep = SWEEP, drain, plain }: Arc) {
  const d = arcPath(r, start, sweep), v = share(value ?? 0);
  return (
    <g className={"cm-dial " + (plain ? "plain" : levelOf(value ?? 0))}>
      <path className="cm-dial-track" d={d} strokeWidth={width} />
      <path className="cm-dial-fill" d={d} strokeWidth={width} pathLength={100}
        style={{ strokeDasharray: drain === undefined ? `${(v * 100).toFixed(2)} 200` : "100 200", strokeDashoffset: drain === undefined ? 0 : 100 * (1 - v), animationDuration: drain === undefined ? undefined : `${drain}s`, opacity: v < 0.004 ? 0 : 1 }} />
    </g>
  );
}
