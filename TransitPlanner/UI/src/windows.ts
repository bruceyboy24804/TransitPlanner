import { TICKS_PER_DAY } from "./types";

// Day windows as the game stores them ({start, end}, frames of the day: start == end = all day,
// start > end runs over midnight) and as plain spans [a, b) inside one day, for set maths: the
// stop matrix turns "this stop skips / waits / is timed in this band" on and off by adding or
// cutting the band's spans out of whatever windows the stop already has.

const DAY = TICKS_PER_DAY;
export type Span = [number, number];
export interface Window { start: number; end: number }

/** A window's spans within the day (two when it runs over midnight). */
export const spansOf = (w: Window): Span[] =>
    w.start === w.end ? [[0, DAY]] : w.start < w.end ? [[w.start, w.end]] : [[w.start, DAY], [0, w.end]];

/** Sorted, merged spans. */
export const merge = (spans: Span[]): Span[] => {
    const s = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    const out: Span[] = [];
    for (const [a, b] of s) {
        const last = out[out.length - 1];
        if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]);
    }
    return out;
};

export const union = (a: Span[], b: Span[]) => merge([...a, ...b]);

export const subtract = (a: Span[], b: Span[]): Span[] => {
    let out = merge(a);
    for (const [c, d] of merge(b)) {
        out = out.flatMap(([x, y]): Span[] => (d <= x || c >= y ? [[x, y]] : ([[x, Math.min(y, c)], [Math.max(x, d), y]] as Span[]).filter(([p, q]) => q > p)));
    }
    return out;
};

/** How much of `b` the spans cover, 0..1. */
export const coverage = (a: Span[], b: Span[]): number => {
    const total = merge(b).reduce((s, [x, y]) => s + (y - x), 0);
    if (total <= 0) return 0;
    const left = subtract(b, a).reduce((s, [x, y]) => s + (y - x), 0);
    return 1 - left / total;
};

/** Spans back to windows: the whole day is one all-day window, a run past midnight one wrapping window. */
export const toWindows = (spans: Span[]): Window[] => {
    const m = merge(spans);
    if (m.length === 1 && m[0][0] <= 0 && m[0][1] >= DAY) return [{ start: 0, end: 0 }];
    if (m.length >= 2 && m[0][0] <= 0 && m[m.length - 1][1] >= DAY) {
        const first = m.shift()!, last = m.pop()!;
        return [{ start: last[0], end: first[1] }, ...m.map(([a, b]) => ({ start: a, end: b }))];
    }
    // A span to midnight ends at 0: start > end, i.e. [start, 24:00) (the game stores it mod the day).
    return m.map(([a, b]) => ({ start: a, end: b >= DAY ? 0 : b }));
};
