import { setSchedule } from "../bindings";
import { BandMode, minutesToFrames, Schedule, StopStat } from "../types";
import { merge, Span, spansOf, subtract, toWindows, union } from "../windows";

// A stop's skip and wait hours: read from and written to the schedule, for the timeline's Skip and Wait rows.

type Kind = "skip" | "wait";
const DEFAULT_WAIT = { minLoad: 0.8, minWait: 0, maxWait: Math.round(minutesToFrames(10)) };

const hasExpress = (sc: Schedule) => sc.enabled && (sc.bands ?? []).some((b) => b.mode === BandMode.Express);

/** When a stop is skipped: while the line has Express bands, ticked stops follow those. */
export const skipSpans = (sc: Schedule, wp: number): Span[] => {
    const own = (sc.skipStops ?? []).filter((k) => k.waypoint === wp);
    if (own.length === 0) return [];
    return hasExpress(sc)
        ? merge((sc.bands ?? []).filter((b) => b.mode === BandMode.Express).flatMap(spansOf))
        : merge(own.flatMap(spansOf));
};
export const waitSpans = (sc: Schedule, wp: number): Span[] =>
    merge((sc.loadWaits ?? []).filter((w) => w.waypoint === wp).flatMap((w) => spansOf({ start: w.start ?? 0, end: w.end ?? 0 })));
/** The hours a stop is both skipped and waited at: the wait can never happen then. */
export const clashSpans = (sc: Schedule, wp: number): Span[] => {
    const a = skipSpans(sc, wp);
    return subtract(a, subtract(a, waitSpans(sc, wp)));
};

/** Replaces a stop's skip or wait hours. Other stops' rules are left alone. */
const withStopSpans = (sc: Schedule, wp: number, kind: Kind, spans: Span[]): Schedule => {
    if (kind === "skip") {
        const rest = (sc.skipStops ?? []).filter((k) => k.waypoint !== wp);
        return { ...sc, skipStops: [...rest, ...toWindows(spans).map((w) => ({ waypoint: wp, ...w }))] };
    }
    const waits = sc.loadWaits ?? [];
    const rest = waits.filter((w) => w.waypoint !== wp);
    const base = waits.find((w) => w.waypoint === wp) ?? waits[0] ?? DEFAULT_WAIT;
    return { ...sc, loadWaits: [...rest, ...toWindows(spans).map((w) => ({ ...base, keepTime: !!(base as { keepTime?: boolean }).keepTime && sc.timetable, waypoint: wp, ...w }))] };
};
export const writeStopSpans = (sc: Schedule, wp: number, kind: Kind, spans: Span[]) => setSchedule(withStopSpans(sc, wp, kind, spans));

/** One block on the timeline's Skip or Wait row: a stretch of hours and the stops sharing exactly it. */
export interface StopBlock { kind: Kind; start: number; end: number; waypoints: number[]; lane: number }
export const stopBlocks = (sc: Schedule, stops: readonly StopStat[], kind: Kind): StopBlock[] => {
    const found = new Map<string, StopBlock>();
    stops.forEach((st) => (kind === "skip" ? skipSpans(sc, st.waypoint) : waitSpans(sc, st.waypoint)).forEach(([start, end]) => {
        const key = `${start}-${end}`;
        const block = found.get(key) ?? { kind, start, end, waypoints: [], lane: 0 };
        block.waypoints.push(st.waypoint);
        found.set(key, block);
    }));
    return [...found.values()];
};
/** Gives overlapping blocks their own lanes, in place. Returns how many lanes that took. */
export const assignLanes = (blocks: StopBlock[]): number => {
    const ends: number[] = [];
    [...blocks].sort((a, b) => a.start - b.start).forEach((b) => {
        const free = ends.findIndex((e) => e <= b.start);
        b.lane = free >= 0 ? free : ends.length;
        ends[b.lane] = b.end;
    });
    return ends.length;
};
/** Moves hours on several stops in one write: `from` comes off each, `to` goes on. */
export const writeBlock = (sc: Schedule, kind: Kind, waypoints: readonly number[], from: Span | null, to: Span | null) => {
    setSchedule(waypoints.reduce((next, wp) => {
        const now = kind === "skip" ? skipSpans(next, wp) : waitSpans(next, wp);
        return withStopSpans(next, wp, kind, union(from ? subtract(now, [from]) : now, to ? [to] : []));
    }, sc));
};
