import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DockSlots } from "./toolbar-dock";
import classNames from "classnames";
import { goTo } from "../bindings";
import { merge, Span, subtract, union } from "../windows";
import { FlatButton } from "./flat-button";
import { PickDropdown } from "./model-dropdown";
import { WaitSettings } from "./wait-settings";
import { ZoomSlider } from "./zoom-slider";
import { Tooltip } from "cs2/ui";
import { assignLanes, clashSpans, skipSpans, StopBlock, stopBlocks, waitSpans, writeBlock, writeStopSpans } from "./stop-matrix";
import { formatDuration, Schedule, StopStat } from "../types";
import { Band, BandMode, DAY_START, formatTimeOfDay, HourSample, PunctualitySample, minutesToFrames, NIGHT_START, secondsToMinutes, TICKS_PER_DAY } from "../types";
import { SVGBounds, SVGMouseEvent, SVGViewport, vanilla } from "../vanilla";
import { useRegisterSVGContext, useTimelineViewport } from "./svg-viewport";
import styles from "./timeline.module.scss";

// The 24-hour band editor, on the game's own SVG chart kit (game-ui/common/svg/), composed the
// way Traffic's phase editor composes it: our own viewport (svg-viewport.ts, Traffic's recipe, not
// the kit's useSVGSetup) with bounds in DATA units, useSVGInteraction handing every mouse event over with `.point` already converted into
// those units, SVGContext shares the viewport with GridLines, and the bands themselves are raw
// <rect>s placed through viewport.posFromPoint / scaleToViewport (the kit's Rect element sizes in
// rem, so it is for markers, not spans).
//
// Data units are HOURS on x (0..24) so GridLines' "nice" ticks fall on hours, and 0..1 on y with
// inverted: false so y grows downward like the rest of the UI.
//
// Bands are kept sorted, non-overlapping and within a single day; a night band is two bands
// (22:00–24:00 and 00:00–06:00), which is also how the presets create them. The wrap-around form
// the C# side supports is not produced here.

const HOURS = 24;
const SNAP_MIN = 5;
const MIN_WIDTH_MIN = 15;
const BOUNDS: SVGBounds = { min: { x: 0, y: 0 }, max: { x: HOURS, y: 1 } };
const HEADER_REM = 40;
/** The label column: wide enough for a stop's number and shortened name. */
const LABEL_REM = 150;
const STOP_ROW_REM = 22;
const STOP_BAR_REM = 13;
/** With stop rows the bands have no bar of their own: they are dragged in the header. */
const SLIM_SERVICE_REM = 0;
/** Under this a row's bar has no room for text. */
const BAR_TEXT_MIN_REM = 14;
const STOP_NAME_CHARS = 19;
/** The time labels, and a second row under them for a drag's note. */
const AXIS_REM = 42;
const PILL_ROW_REM = 20;
// Side padding leaves room for the edge time labels ("00:00") centred on a band's edge; the top
// holds the header row (band labels, Traffic's StageHeader) and the edge times under it.
/** The day's summary column to the right of the rows, Traffic's "Green per cycle". */
// Traffic's windows view has no summary column: the chart runs to the edge.
const SUMMARY_REM = 8;
const PADDING = { top: HEADER_REM, right: SUMMARY_REM, bottom: AXIS_REM, left: LABEL_REM };
/** Edge grab tolerance, in rem. */
const HANDLE_REM = 8;
const CLIP_ID = "tp-timeline-clip";
// A stable object: the viewport hook depends on it, and a fresh literal per render would
// re-subscribe the wheel listener every frame.
const ZOOM_RANGE = { min: 0.1, max: 1 };

const framesToHours = (f: number) => (f / TICKS_PER_DAY) * HOURS;
const hoursToFrames = (h: number) => (h / HOURS) * TICKS_PER_DAY;
const snapHours = (h: number) => Math.round((h * 60) / SNAP_MIN) * (SNAP_MIN / 60);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const MIN_WIDTH_H = MIN_WIDTH_MIN / 60;

/** A stretch of the day the line does not run, frames of the day, start < end (TP_ClosedPeriod). */
export type ClosedPeriod = { start: number; end: number };
type Closed = ClosedPeriod[] | undefined;

/** The open stretches of the day, in hours: the day minus the closed periods, slivers dropped. */
const openRanges = (closed: Closed): [number, number][] => {
    const out: [number, number][] = [];
    let cursor = 0;
    for (const c of [...(closed ?? [])].sort((a, b) => a.start - b.start)) {
        const a = framesToHours(c.start);
        const b = framesToHours(c.end);
        if (a > cursor) out.push([cursor, a]);
        cursor = Math.max(cursor, b);
    }
    if (cursor < HOURS) out.push([cursor, HOURS]);
    return out.filter(([a, b]) => b - a >= MIN_WIDTH_H);
};

/** True if frame-of-day `f` is inside a closed period. */
const isClosed = (closed: Closed, f: number) => (closed ?? []).some((c) => f >= c.start && f < c.end);

/** The open stretch containing hour `h`, or the nearest one (a band sitting in closed hours is pulled into it). */
const rangeFor = (ranges: [number, number][], h: number): [number, number] =>
    ranges.find(([a, b]) => h >= a && h <= b)
    ?? ranges.reduce((best, r) => (Math.min(Math.abs(h - r[0]), Math.abs(h - r[1])) < Math.min(Math.abs(h - best[0]), Math.abs(h - best[1])) ? r : best), ranges[0] ?? [0, HOURS]);

const modeClass: Record<BandMode, string> = {
    [BandMode.Default]: styles.bandDefault,
    [BandMode.Headway]: styles.bandHeadway,
    [BandMode.Fleet]: styles.bandFleet,
    [BandMode.Off]: styles.bandOff,
    [BandMode.TargetLoad]: styles.bandTarget,
    [BandMode.TargetWait]: styles.bandTarget,
    [BandMode.StationStock]: styles.bandTarget,
    [BandMode.CrowdingCap]: styles.bandTarget,
    [BandMode.FollowDemand]: styles.bandTarget,
    [BandMode.Ramp]: styles.bandHeadway,
    [BandMode.Frequency]: styles.bandHeadway,
    [BandMode.MatchLine]: styles.bandFleet,
    [BandMode.DemandFirst]: styles.bandTarget,
    [BandMode.Convoy]: styles.bandHeadway,
    [BandMode.Capped]: styles.bandFleet,
    [BandMode.Express]: styles.bandHeadway,
};

export const bandLabel = (b: Band) => {
    switch (b.mode) {
        case BandMode.Headway:
            return `every ${Math.round(secondsToMinutes(b.headway))} min`;
        case BandMode.Fleet:
            return `${b.fleet} vehicles`;
        case BandMode.Off:
            return "no service";
        case BandMode.TargetLoad:
            return `load ${Math.round((b.loadMin ?? 0.5) * 100)}–${Math.round((b.loadMax ?? 0.85) * 100)}%`;
        case BandMode.TargetWait:
            return `wait ${Math.round(secondsToMinutes(b.loadMin ?? 0))}–${Math.round(secondsToMinutes(b.loadMax ?? 0))} min`;
        case BandMode.StationStock:
            return `stock ${Math.round((b.loadMin ?? 0.2) * 100)}–${Math.round((b.loadMax ?? 0.6) * 100)}%`;
        case BandMode.CrowdingCap:
            return `fullest ≤ ${Math.round((b.loadMax ?? 0.9) * 100)}%`;
        case BandMode.FollowDemand:
            return `demand @ ${Math.round((b.value ?? 0.7) * 100)}%`;
        case BandMode.Ramp:
            return `${Math.round(secondsToMinutes(b.headway))}→${Math.round(secondsToMinutes(b.value ?? b.headway))} min`;
        case BandMode.Frequency:
            return `${b.value ?? 0}/h`;
        case BandMode.MatchLine:
            return `match ×${b.value ?? 1}`;
        case BandMode.DemandFirst:
            return `waiting ${Math.round((b.loadMin ?? 0.3) * 100)}–${Math.round((b.loadMax ?? 1) * 100)}%`;
        case BandMode.Convoy:
            return `convoy every ${Math.round(secondsToMinutes(b.headway))} min`;
        case BandMode.Capped:
            return `every ${Math.round(secondsToMinutes(b.headway))} min, ≤ ${b.fleet}`;
        case BandMode.Express:
            return `express every ${Math.round(secondsToMinutes(b.headway))} min`;
        default:
            return "vanilla";
    }
};

/** An end of the day reads 24:00, not 00:00. */
const clockEnd = (f: number) => (f >= TICKS_PER_DAY ? "24:00" : formatTimeOfDay(f));
const rangeText = (b: { start: number; end: number }) =>
    b.start <= 0 && b.end >= TICKS_PER_DAY ? "All day" : `${formatTimeOfDay(b.start)}–${clockEnd(b.end)}`;
const lengthText = (frames: number) => {
    const m = Math.round((frames / TICKS_PER_DAY) * 1440);
    const h = Math.floor(m / 60), r = m % 60;
    return h === 0 ? `${r} min` : r === 0 ? `${h}h` : `${h}h ${r < 10 ? "0" : ""}${r}`;
};
const PILL_REM_PER_CHAR = 6.2;
const HEADER_REM_PER_CHAR = 6.8;

/** Traffic's drag pills, for a band: what the drag does, what stopped it, and what it leaves uncovered. */
const bandPill = (bands: Band[], original: Band[], d: Drag, closed: Closed) => {
    const b = bands[d.band], o = original[d.band];
    if (!b || !o) return null;
    const len = (x: { start: number; end: number }) => x.end - x.start;
    const same = (u: number, v: number) => Math.abs(u - v) < 1;
    const before = bands[d.band - 1], after = bands[d.band + 1];
    const cl = closed ?? [];
    const text = d.edge === "move" && same(len(b), len(o))
        ? `${rangeText(o)} → ${rangeText(b)}`
        : `${rangeText(b)} · ${lengthText(len(o))} → ${lengthText(len(b))}`;
    const stopAtStart = before && same(b.start, before.end) ? "next band" : cl.some((c) => same(c.end, b.start)) ? "closed hours" : b.start <= 0 ? "start of day" : "";
    const stopAtEnd = after && same(b.end, after.start) ? "next band" : cl.some((c) => same(c.start, b.end)) ? "closed hours" : b.end >= TICKS_PER_DAY ? "end of day" : "";
    const short = same(len(b), hoursToFrames(MIN_WIDTH_H)) && d.edge !== "move" ? `${MIN_WIDTH_MIN} min minimum` : "";
    const stop = d.edge === "start" ? stopAtStart || short : d.edge === "end" ? stopAtEnd || short : stopAtStart || stopAtEnd;
    const lo = Math.max(before?.end ?? 0, ...cl.filter((c) => c.end <= b.start).map((c) => c.end));
    const hi = Math.min(after?.start ?? TICKS_PER_DAY, ...cl.filter((c) => c.start >= b.end).map((c) => c.start));
    const gap = d.edge === "start" ? b.start - lo : d.edge === "end" ? hi - b.end : Math.max(b.start - lo, hi - b.end);
    return {
        at: d.edge === "end" ? b.end : b.start,
        text: stop ? `${text} · ${stop}` : text,
        alt: gap >= 1 ? `${lengthText(gap)} uncovered: the line's own slider` : "",
    };
};

/** A pill under the track, over the axis labels; kept inside the chart. */
const Pill = ({ viewport, x, text, outlined, next, now, row = 0 }: { viewport: SVGViewport; x: number; text: string; outlined?: boolean; next?: boolean; now?: boolean; row?: number }) => {
    const w = viewport.rem(text.length * PILL_REM_PER_CHAR + 12), h = viewport.rem(17);
    const left = clamp(x, viewport.padding.left, Math.max(viewport.padding.left, viewport.size.width - viewport.padding.right - w));
    const y = viewport.posFromPoint(0, 1).y + viewport.rem(3 + row * PILL_ROW_REM);
    return (
        <g>
            <rect className={now ? styles.pillNow : next ? styles.pillNext : outlined ? styles.pillOutlined : styles.pillFilled} x={left} y={y} width={w} height={h} rx={viewport.rem(3)} />
            <text className={next ? styles.pillFilledText : outlined ? styles.pillOutlinedText : styles.pillFilledText} x={left + viewport.rem(6)} y={y + viewport.rem(12.5)}>{text}</text>
        </g>
    );
};

interface Drag {
    band: number;
    edge: "start" | "end" | "move";
    /** Hours between the mouse and the band start at grab time (move only). */
    grabOffset: number;
}

/** A range line being dragged: band index, and 0 = loadMin, 1 = loadMax. */
interface RangeDrag {
    band: number;
    which: 0 | 1;
}

export interface TimelineProps {
    bands: Band[];
    selected: number;
    onSelect: (index: number) => void;
    /** A band's label (e.g. "every 10 min · 3 veh") and, when the line cannot deliver it, why. */
    describe?: (b: Band) => { text: string; warn?: string; short?: string; vehicles?: number };
    /** Dragging across empty track asks for a band over [start, end) frames (already clipped). */
    onCreate?: (start: number, end: number) => void;
    /** Double-clicking inside a band asks to split it at `at` (frames, snapped). */
    onSplit?: (band: number, at: number) => void;
    /** Committed on mouse-up, never during the drag. */
    onChange: (bands: Band[]) => void;
    /** Current frame of the day, drawn as a marker. */
    now?: number;
    /** A freight line: the history is cargo load and there is no passenger queue to draw. */
    freight?: boolean;
    /** The line's measured hourly history, drawn under the bands. */
    history?: HourSample[];
    /** Closed periods (frames of day), drawn over the bands; bands cannot enter them. */
    closed?: ClosedPeriod[];
    /** Called on mouse-up after a closed block was dragged; without it the blocks are fixed. */
    onClosedChange?: (closed: ClosedPeriod[]) => void;
    /** The selected closed block (index into `closed`), or -1. */
    selectedClosed?: number;
    onSelectClosed?: (index: number) => void;
    /** Timetabled departures from the anchor, frames of the day, drawn as ticks under the track. */
    departures?: number[];
    /** Hourly punctuality (24 entries), drawn as a strip over the track: redder = more late departures. */
    punctuality?: PunctualitySample[];
    /** Passenger lines: the schedule and stops, drawn as one row per stop under the data rows. */
    stopSchedule?: Schedule;
    stops?: readonly StopStat[];
    /** Passenger lines: draws the Skip and Wait rows, whose blocks say which stops they cover. */
    ruleSchedule?: Schedule;
    ruleStops?: readonly StopStat[];
    /** The line right now, for the running band's status. */
    live?: { fleet: number; target: number; short: boolean };
    /** Told the visible span (hours) and the side padding (px) whenever the view zooms or pans, so rows drawn under the timeline can follow it. */
    onViewChange?: (view: TimelineView) => void;
}

/** What the timeline shows: hours from..to, drawn between `left` and `width − right` px. */
export interface TimelineView { from: number; to: number; left: number; right: number; /** The pinned time, hours, if any. */ pin?: number | null }

/**
 * Band modes whose range (loadMin..loadMax) is a share of the track height — load, stock, cargo
 * waiting — with their editor defaults. Their two lines are drawn on the band and drag up/down.
 */
const RANGE_DEFAULTS: Partial<Record<BandMode, [number, number]>> = {
    [BandMode.TargetLoad]: [0.5, 0.85],
    [BandMode.CrowdingCap]: [0.5, 0.9],
    [BandMode.StationStock]: [0.2, 0.6],
    [BandMode.DemandFirst]: [0.3, 1],
};
const rangeOf = (b: Band): [number, number] | null => {
    const d = RANGE_DEFAULTS[b.mode];
    return d ? [b.loadMin ?? d[0], b.loadMax ?? d[1]] : null;
};
/** Highest a range line goes: the load area spills 25 % above the track. */
const RANGE_TOP = 1.25;
const RANGE_STEP = 0.05;

/**
 * The chart's rows, Traffic's windows view: a label column and one thin row per kind of data.
 * Rows without data are left out. Tops and heights are rem under the header.
 */
interface Row { key: "service" | "skip" | "wait" | "load" | "waiting" | "vehicles" | "empty" | "late" | "departures" | "stop"; label: string; top: number; h: number; stop?: StopStat }
type StopKind = "skip" | "wait";
const WHOLE_DAY: Span[] = [[0, TICKS_PER_DAY]];
/** A stop's service hours: the bars on its row. Stored as their opposite, the skip hours. */
const serviceSpans = (sc: Schedule, wp: number): Span[] => subtract(WHOLE_DAY, skipSpans(sc, wp));
const writeService = (sc: Schedule, wp: number, service: Span[]) => writeStopSpans(sc, wp, "skip", subtract(WHOLE_DAY, service));
const overlap = (a: Span[], b: Span[]): Span[] => subtract(a, subtract(a, b));
/** A stop's hours being dragged: the whole set of its spans for one lane, and how the drag changes them. */
interface StopDrag { waypoint: number; kind: StopKind; mode: "create" | "start" | "end" | "move"; others: Span[]; from: number; to: number; lo: number; hi: number; grab: number; moved: boolean }
const ROW_GAP = 3;
/** Every row is this tall, as the rows of Traffic's windows view are. */
const ROW_REM = 22;
const RULE_LANE_REM = ROW_REM;
const RULE_HOLD_MS = 1500;
const CLASH_HATCH_REM = 7;
const CLASH_LABEL = "Skip wins";
/** A 5-minute snap is not a whole number of frames and the game stores whole ones, so a saved block comes back a frame or so off. */
const SPAN_TOLERANCE = 4;
const sameSpan = (a: { start: number; end: number }, b: { start: number; end: number }): boolean =>
    Math.abs(a.start - b.start) <= SPAN_TOLERANCE && Math.abs(a.end - b.end) <= SPAN_TOLERANCE;
/** A Skip or Wait block being dragged. `orig` is null for one being drawn. */
interface RuleDrag { kind: StopKind; mode: "create" | "start" | "end" | "move"; orig: Span | null; waypoints: number[]; start: number; end: number; grab: number; moved: boolean }
/** The shortest end of a Ramp's bar, as a share of the row, so a long headway stays visible. */
const RAMP_MIN_HEIGHT = 0.25;
/** Rem between departures before they are drawn one by one, and before each gets its time. */
const DEPARTURE_TICK_REM = 8;
const DEPARTURE_TIME_REM = 42;
const layoutRows = (o: { measured: boolean; freight?: boolean; range: boolean; late: boolean; departures: boolean; stops: { stop: StopStat; label: string }[]; rules?: { skip: number; wait: number } }) => {
    // With stops, each stop is a row with its own service bar (Traffic's groups): the line-wide rows
    // go, leaving the bands a slim unlabelled strip to drag, and Load only for a range band's lines.
    const wanted: Omit<Row, "top">[] = o.stops.length > 0 ? [
        { key: "service", label: "", h: SLIM_SERVICE_REM },
        ...(o.range ? [{ key: "load" as const, label: "Load", h: 72 }] : []),
        ...o.stops.map((q) => ({ key: "stop" as const, label: q.label, h: STOP_ROW_REM, stop: q.stop })),
    ] : [
        { key: "service", label: "Service", h: ROW_REM },
        ...(o.rules ? [
            { key: "skip" as const, label: "Skip", h: Math.max(1, o.rules.skip) * RULE_LANE_REM },
            { key: "wait" as const, label: "Wait", h: Math.max(1, o.rules.wait) * RULE_LANE_REM },
        ] : []),
        ...(o.measured || o.range ? [{ key: "load" as const, label: "Load", h: o.range ? 72 : ROW_REM }] : []),
        ...(o.measured && !o.freight ? [{ key: "waiting" as const, label: "Waiting", h: ROW_REM }] : []),
        ...(o.measured && o.freight ? [{ key: "vehicles" as const, label: "Vehicles", h: ROW_REM }, { key: "empty" as const, label: "Running empty", h: ROW_REM }] : []),
        ...(o.late ? [{ key: "late" as const, label: "Late", h: ROW_REM }] : []),
        ...(o.departures ? [{ key: "departures" as const, label: "Departures", h: ROW_REM }] : []),
    ];
    let top = ROW_GAP;
    const rows = wanted.map((r) => { const out: Row = { ...r, top }; top += r.h + ROW_GAP; return out; });
    return { rows, total: top };
};
/** A row in px. */
const rowPx = (vp: SVGViewport, r: Row) => ({ y: vp.posFromPoint(0, 0).y + vp.rem(r.top), h: vp.rem(r.h) });
/** The load row's scale runs to RANGE_TOP, so more than full stays visible. */
const loadY = (vp: SVGViewport, r: Row, v: number) => { const p = rowPx(vp, r); return p.y + p.h - p.h * (Math.min(RANGE_TOP, v) / RANGE_TOP); };

/** Which band and edge a data point lands on, edges taking priority within the handle tolerance. */
const hitTest = (bands: Band[], viewport: SVGViewport, x: number): { band: number; edge: Drag["edge"] } | null => {
    const tol = viewport.scaleToPoint(viewport.rem(HANDLE_REM), 0).x;
    for (let i = 0; i < bands.length; i++) {
        const s = framesToHours(bands[i].start);
        const e = framesToHours(bands[i].end);
        if (Math.abs(x - s) <= tol) return { band: i, edge: "start" };
        if (Math.abs(x - e) <= tol) return { band: i, edge: "end" };
    }
    for (let i = 0; i < bands.length; i++) {
        if (x >= framesToHours(bands[i].start) && x < framesToHours(bands[i].end)) return { band: i, edge: "move" };
    }
    return null;
};

/**
 * Axis labels for the visible span: the coarsest step (3 h down to 5 min) that keeps labels
 * about 80rem apart, so zooming in reveals finer times instead of the same 3-hour marks.
 */
const AXIS_STEPS_H = [1 / 12, 0.25, 0.5, 1, 3];
const axisTicks = (viewport: SVGViewport): number[] => {
    const { min, max } = viewport.bounds;
    const pxPerHour = viewport.scaleToViewport(1, 0).x;
    const step = AXIS_STEPS_H.find((s) => s * pxPerHour >= viewport.rem(80)) ?? 3;
    const ticks: number[] = [];
    for (let h = Math.ceil(min.x / step) * step; h < Math.min(max.x, HOURS); h += step) {
        if (h >= 0) ticks.push(Math.round(h * 1e6) / 1e6);
    }
    return ticks;
};

/** Hourly bars in a row: `value` is 0..1 of its height, null where unmeasured. */
const HourBars = ({ row, history, value, className, over }: { row: Row; history: HourSample[]; value: (s: HourSample) => number; className: string; over?: (s: HourSample) => boolean }) => {
    const { viewport } = vanilla.useSVG();
    if (!viewport) return null;
    const p = rowPx(viewport, row);
    const x = (h: number) => viewport.posFromPoint(h, 0).x;
    const gap = viewport.rem(0.5);
    return (
        <g>
            {history.map((s, hr) => {
                if (s.samples === 0) return null;
                const h = Math.max(viewport.rem(1), p.h * Math.min(1, value(s)));
                return <rect key={hr} className={over?.(s) ? styles.barOver : className} x={x(hr) + gap} width={Math.max(1, x(hr + 1) - x(hr) - gap * 2)} y={p.y + p.h - h} height={h} />;
            })}
        </g>
    );
};

/**
 * 45° hatching for a rectangle as one path: each line x − y = c cut to the rectangle by hand
 * (no <pattern> or clip-path needed, so nothing here depends on less-used SVG features).
 */
export const hatch = (x: number, y: number, w: number, h: number, step: number) => {
    let d = "";
    // Line through (k, y + h) rising to the right: points (k + t, y + h − t), t in [0, h].
    for (let k = x - h; k < x + w; k += step) {
        const t0 = Math.max(0, x - k);
        const t1 = Math.min(h, x + w - k);
        if (t1 <= t0) continue;
        d += `M${k + t0},${y + h - t0} L${k + t1},${y + h - t1} `;
    }
    return d;
};

/** Traffic's ruler: a faint line through the rows at each labelled time, ticks under the last row. */
const Ruler = () => {
    const { viewport } = vanilla.useSVG();
    if (!viewport) return null;
    const majors = axisTicks(viewport);
    const step = majors.length > 1 ? majors[1] - majors[0] : 3;
    const minorStep = step >= 3 ? 1 : step >= 1 ? 0.25 : step / 3;
    const top = viewport.posFromPoint(0, 0).y;
    const base = viewport.posFromPoint(0, 1).y;
    const x = (h: number) => viewport.posFromPoint(h, 0).x;
    const { min, max } = viewport.bounds;
    let rule = "", major = "", minor = "";
    for (const h of majors) {
        rule += `M${x(h)},${top} L${x(h)},${base} `;
        major += `M${x(h)},${base} L${x(h)},${base + viewport.rem(7)} `;
    }
    for (let h = Math.ceil(Math.max(0, min.x) / minorStep) * minorStep; h <= Math.min(HOURS, max.x); h += minorStep) {
        if (majors.some((m) => Math.abs(m - h) < 1e-6)) continue;
        minor += `M${x(h)},${base} L${x(h)},${base + viewport.rem(3)} `;
    }
    return (
        <g>
            <path className={styles.rule} d={rule} />
            <path className={styles.baseLine} d={`M${x(0)},${base} L${x(HOURS)},${base}`} />
            <path className={styles.majorTick} d={major} />
            <path className={styles.minorTick} d={minor} />
        </g>
    );
};

const rowSwatch: Record<Row["key"], string> = {
    service: styles.swatchService, load: styles.swatchLoad, waiting: styles.swatchQueue, vehicles: styles.swatchFleet,
    empty: styles.swatchEmpty, late: styles.swatchLate, departures: styles.swatchDeparture, stop: styles.swatchStop, skip: styles.swatchStop, wait: styles.swatchStop,
};

const TimelineBody = ({ rows, bands, original, selected, now, drag, rangeDrag, history, departures, punctuality, closed, closedEditable, closedDrag, selectedClosed, describe, create, hover, hoverY, pin, live, stopSchedule, stopDraft, stopSelected, ruleBlocks, ruleSelected, ruleDragging, ruleSchedule }: {
    ruleBlocks?: StopBlock[];
    ruleDragging?: boolean;
    ruleSchedule?: Schedule;
    ruleSelected?: { kind: StopKind; start: number; end: number } | null;
    hoverY?: number | null;
    stopSelected?: { waypoint: number; start: number; end: number } | null;
    live?: TimelineProps["live"];
    stopSchedule?: Schedule;
    stopDraft?: { waypoint: number; kind: StopKind; spans: Span[] } | null;
    rows: Row[]; pin?: { hour: number; text: string } | null;
    bands: Band[]; original: Band[]; selected: number; now?: number; drag: Drag | null; rangeDrag?: RangeDrag | null; history?: HourSample[]; departures?: number[]; punctuality?: PunctualitySample[];
    closed?: ClosedPeriod[]; closedEditable?: boolean; closedDrag?: Drag | null; selectedClosed?: number;
    describe?: TimelineProps["describe"]; create?: { from: number; to: number } | null; hover?: number | null;
}) => {
    const { viewport } = vanilla.useSVG();
    if (!viewport) return null;
    const rem = viewport.rem;
    const row = (k: Row["key"]) => rows.find((r) => r.key === k);
    const service = rowPx(viewport, row("service") as Row);
    const loadRow = row("load");
    const plotTop = viewport.posFromPoint(0, 0).y, plotBottom = viewport.posFromPoint(0, 1).y;
    const plotL = viewport.padding.left, plotR = viewport.size.width - viewport.padding.right;
    const x = (h: number) => viewport.posFromPoint(h, 0).x;
    const barInset = service.h < rem(BAR_TEXT_MIN_REM) ? rem(1) : rem(2);
    const barRoom = service.h >= rem(BAR_TEXT_MIN_REM);
    const bar = (a: number, b: number) => ({ x: x(a), y: service.y + barInset, width: x(b) - x(a), height: Math.max(0, service.h - barInset * 2) });
    // What marks a stretch of the day while there is no band bar: the header above it.
    const noBar = service.h <= 0;
    const mark = (a: number, b: number) => (noBar ? { x: x(a), y: rem(2), width: x(b) - x(a), height: rem(HEADER_REM - 4) } : bar(a, b));
    const fill = (a: number, b: number) => ({ x: x(a), y: plotTop, width: x(b) - x(a), height: plotBottom - plotTop });
    const labelY = plotBottom + rem(16);
    const pill = drag ? bandPill(bands, original, drag, closed) : null;
    const closedNow = closedDrag && closed ? closed[closedDrag.band] : null;
    const editing = !!drag || !!closedDrag || !!create || !!rangeDrag;

    // What runs at a frame of the day, in words; the same words mean no change for the player.
    const stateAt = (f: number) => {
        if (isClosed(closed, f)) return "no service";
        const b = bands.find((x) => f >= x.start && f < x.end);
        return b ? (describe ? describe(b).text : bandLabel(b)) : "own slider";
    };
    // `live` is absent while the schedule is switched off: then no band is running.
    const activeBand = now === undefined || !live || isClosed(closed, now) ? -1 : bands.findIndex((b) => now >= b.start && now < b.end);
    // The next time the schedule changes, going round midnight; none if the whole day is one setting.
    const nextChange = (() => {
        if (now === undefined || !live) return null;
        const here = stateAt(now);
        const edges = [...bands.flatMap((b) => [b.start, b.end]), ...(closed ?? []).flatMap((c) => [c.start, c.end])]
            .map((f) => (f >= TICKS_PER_DAY ? 0 : f));
        const ahead = [...new Set(edges)].sort((p, q) => ((p - now + TICKS_PER_DAY) % TICKS_PER_DAY) - ((q - now + TICKS_PER_DAY) % TICKS_PER_DAY));
        const at = ahead.find((f) => f !== now && stateAt(f) !== here);
        return at === undefined ? null : { at, what: stateAt(at) };
    })();
    const sortedDepartures = [...(departures ?? [])].sort((p, q) => p - q);
    const departureGaps = sortedDepartures.slice(1).map((f, i) => ({ from: sortedDepartures[i], to: f, gap: f - sortedDepartures[i] }));
    const longestGap = departureGaps.reduce<{ from: number; to: number; gap: number } | null>((best, g) => (!best || g.gap > best.gap ? g : best), null);
    const typicalGap = departureGaps.length ? [...departureGaps].sort((p, q) => p.gap - q.gap)[Math.floor(departureGaps.length / 2)].gap : 0;
    // Open time with no band: the line falls back on its own slider there.
    const uncovered = (() => {
        const taken = [...bands, ...(closed ?? [])].map((b) => ({ start: b.start, end: b.end })).sort((p, q) => p.start - q.start);
        const out: { start: number; end: number }[] = [];
        let cursor = 0;
        taken.forEach((b) => {
            if (b.start > cursor) out.push({ start: cursor, end: b.start });
            cursor = Math.max(cursor, b.end);
        });
        if (cursor < TICKS_PER_DAY) out.push({ start: cursor, end: TICKS_PER_DAY });
        return out.filter((u) => u.end - u.start >= hoursToFrames(MIN_WIDTH_H));
    })();
    const longestUncovered = uncovered.reduce<{ start: number; end: number } | null>((best, u) => (!best || u.end - u.start > best.end - best.start ? u : best), null);
    // One line per row: the day at a glance.
    const summary = (r: Row): { text: string; bad?: boolean } | null => {
        switch (r.key) {
            case "stop": return null;
            case "service": {
                const shut = (closed ?? []).reduce((n, c) => n + c.end - c.start, 0);
                return { text: `${lengthText(TICKS_PER_DAY - shut)} open` };
            }
            case "load": {
                if (!sampled.length) return null;
                const loads = sampled.map((s) => s.load);
                return { text: `${Math.round(Math.min(...loads) * 100)}–${Math.round(Math.max(...loads) * 100)}%`, bad: Math.max(...loads) >= 1 };
            }
            case "waiting": return { text: `avg ${Math.round(sampled.reduce((n, s) => n + s.waiting, 0) / Math.max(1, sampled.length))} · top ${Math.round(peakQueue)}` };
            case "vehicles": return { text: `up to ${Math.round(peakFleet)}` };
            case "empty": return { text: `up to ${Math.round(Math.max(0, ...sampled.map((s) => s.empty ?? 0)) * 100)}%` };
            case "late": {
                const known = (punctuality ?? []).map((q, hr) => ({ q, hr })).filter((p) => p.q.samples > 0);
                if (!known.length) return null;
                const worst = known.reduce((a, b) => (b.q.onTime < a.q.onTime ? b : a));
                return { text: `worst ${formatTimeOfDay(hoursToFrames(worst.hr))}`, bad: worst.q.onTime < 0.5 };
            }
            default: return { text: `${sortedDepartures.length} a day${longestGap ? ` · longest ${lengthText(longestGap.gap)}` : ""}` };
        }
    };
    const sampled = history?.filter((s) => s.samples > 0) ?? [];
    const peakQueue = Math.max(1, ...sampled.map((s) => s.waiting));
    const peakFleet = Math.max(1, ...sampled.map((s) => s.fleet ?? 0));
    const rowLabel = (r: Row) => r.label;
    const hoveredStop = hoverY == null ? undefined : rows.find((r) => { if (!r.label) return false; const p = rowPx(viewport, r); return hoverY >= p.y && hoverY < p.y + p.h; });
    const longestOf = (spans: Span[]) => spans.reduce<Span | null>((best, g) => (!best || g[1] - g[0] > best[1] - best[0] ? g : best), null);
    const stopService = (st: StopStat) => subtract(serviceSpans(stopSchedule as Schedule, st.waypoint), (closed ?? []).map((q) => [q.start, q.end] as Span));

    /** Two lines over a span in the header, Traffic's "S1 / 28 u": whichever options fit, left-aligned at its start. */
    const header = (key: string, a: number, b: number, line1: string[], line2: string[], cls: string, cls2: string) => {
        const x0 = Math.max(x(a), plotL) + rem(4);
        const room = Math.min(x(b), plotR) - x0 - rem(2);
        const fit = (o: string[]) => o.find((t) => rem(t.length * HEADER_REM_PER_CHAR) <= room);
        const t1 = fit(line1), t2 = fit(line2);
        return (
            <g key={key}>
                {t1 && <text className={cls} x={x0} y={rem(14)}>{t1}</text>}
                {t2 && <text className={cls2} x={x0} y={rem(29)}>{t2}</text>}
            </g>
        );
    };

    return (
        <>
            {/* The row under the pointer, label to summary, Traffic's RowHover. */}
            {hoveredStop && (() => {
                const p = rowPx(viewport, hoveredStop);
                return <rect className={styles.rowHover} x={0} y={p.y} width={viewport.size.width} height={p.h} />;
            })()}
            {/* The label column stays put when the time axis zooms. */}
            {rows.map((r) => {
                if (!r.label) return null;
                const p = rowPx(viewport, r);
                const mid = p.y + Math.min(p.h, rem(20)) / 2;
                return (
                    <g key={`${r.key}${r.stop?.waypoint ?? ""}`}>
                        <rect className={rowSwatch[r.key]} x={rem(8)} y={mid - rem(4)} width={rem(8)} height={rem(8)} />
                        {r.stop ? (
                            <>
                                <text className={styles.rowNumber} x={rem(20)} y={mid + rem(4)}>{r.label.split(" ")[0]}</text>
                                <text className={styles.rowLabel} x={rem(40)} y={mid + rem(4)}>{r.label.slice(r.label.indexOf(" ") + 1)}</text>
                            </>
                        ) : <text className={styles.rowLabel} x={rem(20)} y={mid + rem(4)}>{rowLabel(r)}</text>}
                    </g>
                );
            })}

            <defs>
                <clipPath id={CLIP_ID}>
                    <rect x={plotL} y={0} width={plotR - plotL} height={viewport.size.height} />
                </clipPath>
            </defs>
            <g clipPath={`url(#${CLIP_ID})`}>
            <rect className={styles.well} {...fill(0, HOURS)} />
            <Ruler />
            {/* The day's two ends, Traffic's cycle lines. */}
            <path className={styles.dayEdge} d={`M${x(0)},${rem(2)} L${x(0)},${plotBottom} M${x(HOURS)},${rem(2)} L${x(HOURS)},${plotBottom}`} />

            {rows.map((r) => {
                const p = rowPx(viewport, r);
                return <path key={`${r.key}${r.stop?.waypoint ?? ""}`} className={styles.rowLine} d={`M${x(0)},${p.y + p.h + rem(ROW_GAP / 2)} L${x(HOURS)},${p.y + p.h + rem(ROW_GAP / 2)}`} />;
            })}

            {history && loadRow && <HourBars row={loadRow} history={history} className={styles.barLoad} value={(s) => s.load / RANGE_TOP} over={(s) => s.load >= 1} />}
            {loadRow && <path className={styles.fullLine} d={`M${x(0)},${loadY(viewport, loadRow, 1)} L${x(HOURS)},${loadY(viewport, loadRow, 1)}`} />}
            {history && row("waiting") && <HourBars row={row("waiting") as Row} history={history} className={styles.barQueue} value={(s) => s.waiting / peakQueue} />}
            {history && row("vehicles") && <HourBars row={row("vehicles") as Row} history={history} className={styles.barFleet} value={(s) => (s.fleet ?? 0) / peakFleet} />}
            {history && row("empty") && <HourBars row={row("empty") as Row} history={history} className={styles.barEmpty} value={(s) => s.empty ?? 0} />}
            {row("late") && (() => {
                const p = rowPx(viewport, row("late") as Row);
                return (punctuality ?? []).map((q, hr) => q.samples > 0 && (
                    <rect key={hr} className={styles.lateMark} style={{ opacity: Math.min(1, Math.max(0.08, 1 - q.onTime)) }} x={x(hr)} y={p.y} width={x(hr + 1) - x(hr)} height={p.h} />
                ));
            })()}
            {row("departures") && (() => {
                const p = rowPx(viewport, row("departures") as Row);
                const all = [...(departures ?? [])].sort((a, b) => a - b);
                // Zoomed out, ticks are a fence that says nothing: each hour shows its count, shaded by
                // how busy it is. Once the departures are far enough apart they are drawn themselves.
                const gaps = all.slice(1).map((f, i) => f - all[i]).sort((a, b) => a - b);
                const typical = gaps.length ? gaps[Math.floor(gaps.length / 2)] : TICKS_PER_DAY;
                const gapPx = x(framesToHours(typical)) - x(0);
                if (gapPx >= rem(DEPARTURE_TICK_REM)) {
                    const timed = gapPx >= rem(DEPARTURE_TIME_REM);
                    return (
                        <g>
                            <path className={styles.departureTickZoomed} d={all.map((f) => `M${x(framesToHours(f))},${p.y} L${x(framesToHours(f))},${p.y + p.h}`).join(" ")} />
                            {timed && all.map((f) => <text key={f} className={styles.departureCount} x={x(framesToHours(f)) + rem(3)} y={p.y + p.h - rem(4)}>{formatTimeOfDay(f)}</text>)}
                        </g>
                    );
                }
                const counts = Array.from({ length: HOURS }, () => 0);
                for (const f of all) counts[Math.min(HOURS - 1, Math.floor(framesToHours(f)))]++;
                const most = Math.max(1, ...counts);
                return (
                    <g>
                        {counts.map((n, hr) => n > 0 && (
                            <g key={hr}>
                                <rect className={styles.departureCell} style={{ opacity: 0.2 + 0.6 * (n / most) }} x={x(hr) + rem(0.5)} y={p.y} width={Math.max(1, x(hr + 1) - x(hr) - rem(1))} height={p.h} />
                                <text className={styles.departureCount} x={(x(hr) + x(hr + 1)) / 2} y={p.y + p.h - rem(4)} textAnchor="middle">{`${n}`}</text>
                            </g>
                        ))}
                    </g>
                );
            })()}

            {/* Skip and Wait: a block is some hours and the stops they apply to; dashed until it has stops. */}
            {ruleBlocks?.map((b) => {
                const r = row(b.kind);
                if (!r) return null;
                const p = rowPx(viewport, r);
                const x0 = x(framesToHours(b.start)), x1 = x(framesToHours(b.end));
                const y = p.y + rem(b.lane * RULE_LANE_REM + 2), h = rem(RULE_LANE_REM - 4);
                const empty = b.waypoints.length === 0;
                const label = empty ? "Pick stops" : `${b.waypoints.length} ${b.waypoints.length === 1 ? "stop" : "stops"}`;
                const sel = ruleSelected && ruleSelected.kind === b.kind && sameSpan(ruleSelected, b);
                return (
                    <g key={`${b.kind}${b.lane}${b.start}`}>
                        {empty
                            ? <path className={b.kind === "skip" ? styles.ruleSkipEmpty : styles.ruleWaitEmpty} d={`M${x0},${y} L${x1},${y} L${x1},${y + h} L${x0},${y + h} L${x0},${y}`} />
                            : <rect className={b.kind === "skip" ? styles.ruleSkip : styles.ruleWait} x={x0} y={y} width={Math.max(1, x1 - x0)} height={h} rx={rem(1.5)} />}
                        {sel && <rect className={styles.ruleSelected} x={x0} y={y} width={Math.max(1, x1 - x0)} height={h} rx={rem(1.5)} />}
                        {sel && [x0, x1].map((gx) => <rect key={gx} className={ruleDragging ? styles.handleActive : styles.handle} x={gx - rem(2)} y={y + h / 2 - rem(5)} width={rem(4)} height={rem(10)} rx={rem(1)} />)}
                        {rem(label.length * PILL_REM_PER_CHAR + 8) < x1 - x0 && <text className={empty ? styles.ruleTextEmpty : styles.ruleText} x={(x0 + x1) / 2} y={y + h / 2 + rem(4)} textAnchor="middle">{label}</text>}
                    </g>
                );
            })}

            {/* A skip and a wait on the same stop at once: the wait cannot happen. The hours are joined across
                both rows and the cancelled part of the Wait block hatched. Hidden mid-drag: they are the saved hours. */}
            {ruleSchedule && !ruleDragging && row("skip") && row("wait") && ruleBlocks?.filter((b) => b.kind === "wait").map((b) => {
                const clash = merge(b.waypoints.flatMap((wp) => overlap(clashSpans(ruleSchedule, wp), [[b.start, b.end]])));
                const top = rowPx(viewport, row("skip") as Row).y;
                const y = rowPx(viewport, row("wait") as Row).y + rem(b.lane * RULE_LANE_REM + 2), h = rem(RULE_LANE_REM - 4);
                return clash.map(([a, z]) => {
                    const x0 = x(framesToHours(a)), x1 = x(framesToHours(z));
                    const step = rem(CLASH_HATCH_REM);
                    const count = Math.ceil((x1 - x0 + h) / step);
                    const hatch = Array.from({ length: count }, (_, k) => {
                        const from = x0 + k * step;
                        const left = Math.max(x0, from - h), right = Math.min(x1, from);
                        return `M${left},${y + (from - left)} L${right},${y + (from - right)}`;
                    }).join(" ");
                    const pill = rem(CLASH_LABEL.length * PILL_REM_PER_CHAR + 8);
                    return (
                        <g key={`clash${b.lane}${a}`}>
                            <path className={styles.ruleClashHatch} d={hatch} />
                            <path className={styles.ruleClashEdge} d={`M${x0},${top} L${x0},${y + h} M${x1},${top} L${x1},${y + h} M${x0},${y + h} L${x1},${y + h}`} />
                            {pill < x1 - x0 && (
                                <>
                                    <rect className={styles.ruleClashPill} x={(x0 + x1) / 2 - pill / 2} y={y + h / 2 - rem(7)} width={pill} height={rem(14)} rx={rem(2)} />
                                    <text className={styles.ruleClashText} x={(x0 + x1) / 2} y={y + h / 2 + rem(4)} textAnchor="middle">{CLASH_LABEL}</text>
                                </>
                            )}
                        </g>
                    );
                });
            })}

            {/* One row per stop, Traffic's groups: a thin bar for the hours vehicles call there, in the
                running band's colour; a gap is a skip. A thin blue line under it marks a wait. */}
            {stopSchedule && rows.filter((r) => r.stop).map((r) => {
                const st = r.stop as StopStat;
                const p = rowPx(viewport, r);
                const h = rem(STOP_BAR_REM);
                const y = p.y + (p.h - h) / 2 - rem(1);
                const sx = (f: number) => x(framesToHours(f));
                const service = stopDraft && stopDraft.waypoint === st.waypoint ? stopDraft.spans : serviceSpans(stopSchedule, st.waypoint);
                const open = subtract(service, (closed ?? []).map((c) => [c.start, c.end] as Span));
                return (
                    <g key={`rule${st.waypoint}`}>
                        {open.map(([a, b]) => <rect key={`o${a}`} className={styles.stopLane} x={sx(a)} y={y} width={Math.max(1, sx(b) - sx(a))} height={h} />)}
                        {bands.flatMap((b, i) => overlap(open, [[b.start, b.end]]).map(([a, z]) => (
                            <rect key={`${i}-${a}`} className={modeClass[b.mode]} x={sx(a)} y={y} width={Math.max(1, sx(z) - sx(a))} height={h} />
                        )))}
                        {stopSelected?.waypoint === st.waypoint && !stopDraft && (
                            <rect className={styles.stopBarSelected} x={sx(stopSelected.start)} y={y} width={Math.max(1, sx(stopSelected.end) - sx(stopSelected.start))} height={h} />
                        )}
                        {waitSpans(stopSchedule, st.waypoint).map(([a, b]) => <rect key={`w${a}`} className={styles.barWait} x={sx(a)} y={y + h + rem(1)} width={Math.max(1, sx(b) - sx(a))} height={rem(2)} />)}
                        {clashSpans(stopSchedule, st.waypoint).map(([a, b]) => (
                            <path key={`clash${a}`} className={styles.stopClash} d={`M${sx(a)},${y} L${sx(b)},${y} L${sx(b)},${y + h + rem(3)} L${sx(a)},${y + h + rem(3)} L${sx(a)},${y}`} />
                        ))}
                    </g>
                );
            })}

            {/* The longest wait between departures, Traffic's "Longest red"; a steady timetable has none worth marking. */}
            {row("departures") && longestGap && longestGap.gap >= typicalGap * 1.25 && (() => {
                const p = rowPx(viewport, row("departures") as Row);
                const x0 = x(framesToHours(longestGap.from)), x1 = x(framesToHours(longestGap.to));
                const y = p.y + p.h / 2, t = rem(5);
                const fits = (t: string) => rem(t.length * PILL_REM_PER_CHAR + 8) < x1 - x0;
                const label = [`Longest gap · ${lengthText(longestGap.gap)}`, `Gap ${lengthText(longestGap.gap)}`, lengthText(longestGap.gap)].find(fits) ?? lengthText(longestGap.gap);
                const w = rem(label.length * PILL_REM_PER_CHAR + 8);
                return (
                    <g>
                        <path className={styles.gapLine} d={`M${x0},${y - t} L${x0},${y + t} M${x0},${y} L${x1},${y} M${x1},${y - t} L${x1},${y + t}`} />
                        {w < x1 - x0 && (
                            <>
                                <rect className={styles.gapPill} x={(x0 + x1) / 2 - w / 2} y={y - rem(8)} width={w} height={rem(16)} rx={rem(3)} />
                                <text className={styles.gapText} x={(x0 + x1) / 2} y={y + rem(4)} textAnchor="middle">{label}</text>
                            </>
                        )}
                    </g>
                );
            })()}

            {axisTicks(viewport).map((h) => (
                <text key={h} className={styles.axis} textAnchor={h <= 0 ? "start" : "middle"} x={x(h)} y={labelY}>
                    {formatTimeOfDay(hoursToFrames(h))}
                </text>
            ))}

            {bands.map((b, i) => {
                const s = framesToHours(b.start);
                const e = framesToHours(b.end);
                const r = bar(s, e);
                const isSel = i === selected;
                // A band in closed hours does nothing; its label would only clutter the header.
                const open = !isClosed(closed, (b.start + b.end) / 2);
                const info = describe ? describe(b) : { text: bandLabel(b) } as { text: string; warn?: string; short?: string; vehicles?: number };
                const warned = open && !!info.warn;
                const o = original[i];
                const dragged = drag?.band === i && o && (o.start !== b.start || o.end !== b.end);
                const span = `${rangeText(b)} · ${lengthText(b.end - b.start)}`;
                const status = live ? `Active · ${live.fleet}/${live.target}${live.short ? " · short" : ""}` : "Active";
                const change = dragged ? (o.end - o.start !== b.end - b.start ? `${lengthText(o.end - o.start)} → ${lengthText(b.end - b.start)}` : rangeText(b)) : null;
                return (
                    <g key={i}>
                        {/* The band's start and end through every row, Traffic's stage lines. */}
                        <path className={isSel ? styles.boundarySelected : styles.boundary} d={`M${r.x},${rem(2)} L${r.x},${plotBottom} M${r.x + r.width},${rem(2)} L${r.x + r.width},${plotBottom}`} />
                        {open && header(`h${i}`, s, e,
                            i === activeBand && !editing ? [`B${i + 1} · ${status}`, `B${i + 1} · Active`, `B${i + 1}`] : [`B${i + 1}`],
                            change ? [change] : [bandLabel(b), lengthText(b.end - b.start)],
                            i === activeBand && !editing ? (live?.short ? styles.headerWarn : styles.headerActiveTitle) : warned ? styles.headerWarn : styles.headerText, change ? styles.headerChange : styles.headerSub)}
                        {/* A Ramp tapers: the taller end runs more often. */}
                        {(() => {
                            const cls = classNames(styles.band, modeClass[b.mode], isSel && styles.bandSelected, warned && styles.bandWarned);
                            const from = b.headway, to = b.value ?? b.headway;
                            if (b.mode !== BandMode.Ramp || from <= 0 || to <= 0 || from === to) return <rect className={cls} {...r} rx={rem(1.5)} />;
                            const quick = Math.min(from, to);
                            const height = (hw: number) => r.height * Math.max(RAMP_MIN_HEIGHT, quick / hw);
                            const base = r.y + r.height;
                            return <path className={cls} d={`M${r.x},${base} L${r.x},${base - height(from)} L${r.x + r.width},${base - height(to)} L${r.x + r.width},${base} Z`} />;
                        })()}
                        {/* Promised vs delivered: an hour that typically runs a vehicle or more short
                            is filled only as far as it delivers, the rest a dashed empty box. */}
                        {open && live && !editing && !noBar && !!info.vehicles && (history ?? []).map((h, hr) => {
                            const planned = info.vehicles as number;
                            const a = Math.max(s, hr), z = Math.min(e, hr + 1);
                            if (z <= a || h.samples === 0 || (h.fleet ?? 0) > planned - 1) return null;
                            const x0 = x(a), x1 = x(z);
                            const gapH = r.height * (1 - (h.fleet ?? 0) / planned);
                            return (
                                <g key={`short${hr}`}>
                                    <rect className={styles.shortfall} x={x0} y={r.y} width={x1 - x0} height={gapH} />
                                    <path className={styles.shortfallEdge} d={`M${x0},${r.y} L${x1},${r.y} L${x1},${r.y + gapH} L${x0},${r.y + gapH} L${x0},${r.y}`} />
                                </g>
                            );
                        })}
                        {/* The problem on the band itself, Traffic's "needs X, has Y"; a narrow band stays amber and keeps the tooltip. */}
                        {warned && (() => {
                            const label = info.short ?? (info.warn as string);
                            return barRoom && rem(label.length * PILL_REM_PER_CHAR) <= r.width - rem(8) && (
                                <text className={styles.warnPillText} x={r.x + r.width / 2} y={r.y + r.height / 2 + rem(4)} textAnchor="middle">{label}</text>
                            );
                        })()}
                        {/* The target range, shaded, so hours outside it stand out. */}
                        {loadRow && rangeOf(b) && (() => {
                            const [lo, hi] = rangeOf(b) as [number, number];
                            const top = loadY(viewport, loadRow, hi);
                            return <rect className={styles.targetRange} x={r.x} width={r.width} y={top} height={loadY(viewport, loadRow, lo) - top} />;
                        })()}
                        {/* A range mode: min and max on the Load row, against the measured load. Each drags up/down. */}
                        {loadRow && rangeOf(b)?.map((v, k) => {
                            const ty = loadY(viewport, loadRow, v);
                            const active = rangeDrag?.band === i && rangeDrag.which === k;
                            return (
                                <g key={`t${k}`}>
                                    <line className={classNames(styles.targetLine, active && styles.targetLineActive)} x1={r.x} x2={r.x + r.width} y1={ty} y2={ty} />
                                    {(isSel || active) && r.width > rem(40) && (
                                        <>
                                            <rect className={styles.targetGrip} x={r.x + r.width / 2 - rem(8)} y={ty - rem(2)} width={rem(16)} height={rem(4)} />
                                            <text className={styles.targetText} x={r.x + r.width - rem(3)} y={ty - rem(3)} textAnchor="end">
                                                {`${k === 0 ? "min" : "max"} ${Math.round(v * 100)}%`}
                                            </text>
                                        </>
                                    )}
                                </g>
                            );
                        })}
                        {(["start", "end"] as const).map((edge) => {
                            const active = drag?.band === i && drag.edge === edge;
                            const ex = edge === "start" ? r.x : r.x + r.width;
                            const w = rem(active ? 5 : 3);
                            return (
                                <g key={edge}>
                                    {active && <line className={styles.handleLine} x1={ex} x2={ex} y1={rem(2)} y2={plotBottom} />}
                                    <rect className={classNames(styles.handle, active && styles.handleActive)} x={ex - w / 2} y={noBar ? rem(6) : r.y + rem(1)} width={w} height={noBar ? rem(28) : r.height - rem(2)} rx={w / 2} />
                                </g>
                            );
                        })}
                    </g>
                );
            })}

            {/* Stretches with no band, dashed; the longest says how long. */}
            {!editing && !noBar && uncovered.map((u) => {
                const r = bar(framesToHours(u.start), framesToHours(u.end));
                const len = lengthText(u.end - u.start);
                const label = u !== longestUncovered || !barRoom ? null : [`No band · ${len}`, len].find((t) => rem(t.length * PILL_REM_PER_CHAR + 6) < r.width);
                return (
                    <g key={`u${u.start}`}>
                        <rect className={styles.noBand} {...r} />
                        {label && <text className={styles.noBandText} x={r.x + r.width / 2} y={r.y + r.height / 2 + rem(4)} textAnchor="middle">{label}</text>}
                    </g>
                );
            })}

            {/* The running band, Traffic's active stage: an outline round its header and bar. */}
            {activeBand >= 0 && !editing && bands[activeBand] && (() => {
                const r = bar(framesToHours(bands[activeBand].start), framesToHours(bands[activeBand].end));
                const x0 = Math.max(r.x, plotL + rem(1)), x1 = Math.min(r.x + r.width, plotR - rem(1));
                return <rect className={live?.short ? styles.activeShort : styles.activeOutline} x={x0} y={rem(2)} width={x1 - x0} height={r.y + r.height + rem(2) - rem(2)} rx={rem(2)} />;
            })()}

            {/* Closed blocks share the Service row: the line does not run there. */}
            {(closed ?? []).map((c, i) => {
                const a = framesToHours(c.start);
                const b = framesToHours(c.end);
                if (b <= a) return null;
                const r = mark(a, b);
                const label = c.start === 0 ? "Start" : c.end >= TICKS_PER_DAY ? "End" : "Closed";
                const isSel = i === selectedClosed;
                const active = (k: Drag["edge"]) => closedDrag?.band === i && (closedDrag.edge === k || closedDrag.edge === "move");
                return (
                    <g key={`closed${i}`}>
                        <path className={styles.boundary} d={`M${r.x},${rem(2)} L${r.x},${plotBottom} M${r.x + r.width},${rem(2)} L${r.x + r.width},${plotBottom}`} />
                        {header(`hc${i}`, a, b, ["No service", label], [`${rangeText(c)} · ${lengthText(c.end - c.start)}`, lengthText(c.end - c.start)], styles.closedText, styles.headerSub)}
                        {!noBar && <rect className={styles.closed} {...r} />}
                        {!noBar && <path className={styles.closedHatch} d={hatch(r.x, r.y, r.width, r.height, rem(7))} />}
                        <rect className={classNames(styles.closedBorder, isSel && styles.closedSelected)} {...r} />
                        {closedEditable && (["start", "end"] as const).map((k) => (
                            <rect key={k} className={classNames(styles.serviceHandle, active(k) && styles.serviceHandleActive)}
                                x={(k === "start" ? r.x : r.x + r.width) - rem(2)} y={r.y} width={rem(4)} height={r.height} />
                        ))}
                    </g>
                );
            })}

            {now !== undefined && (() => {
                const nx = x(framesToHours(now));
                const sz = rem(5);
                return (
                    <g>
                        <line className={styles.now} x1={nx} x2={nx} y1={plotTop} y2={plotBottom} />
                        {sz < 0 && null}
                    </g>
                );
            })()}

            {/* Where the dragged band was, dashed. */}
            {drag && original[drag.band] && (original[drag.band].start !== bands[drag.band]?.start || original[drag.band].end !== bands[drag.band]?.end) && (() => {
                const r = mark(framesToHours(original[drag.band].start), framesToHours(original[drag.band].end));
                return <path className={styles.dragGhost} d={`M${r.x},${r.y} L${r.x + r.width},${r.y} L${r.x + r.width},${r.y + r.height} L${r.x},${r.y + r.height} L${r.x},${r.y}`} />;
            })()}

            {/* The band being drawn on empty track. */}
            {create && Math.abs(create.to - create.from) > 0 && (
                <rect className={styles.ghostBand} {...mark(Math.min(create.from, create.to), Math.max(create.from, create.to))} />
            )}
            </g>

            {/* Now and the next change, side by side on the axis, as Ghost shows them. */}
            {!editing && !pin && (() => {
                const nowText = now === undefined ? "" : `Now · ${formatTimeOfDay(now)}`;
                const nowX = now === undefined ? 0 : x(framesToHours(now));
                const nextX = nextChange ? x(framesToHours(nextChange.at)) : 0;
                const nextText = nextChange ? `Next · ${now !== undefined && nextChange.at < now ? "tomorrow " : ""}${formatTimeOfDay(nextChange.at)} · ${nextChange.what}` : "";
                const nowEnd = nowX + rem(nowText.length * PILL_REM_PER_CHAR + 16);
                return (
                    <>
                        {nextChange && nextX >= plotL && nextX <= plotR && <line className={styles.nextLine} x1={nextX} x2={nextX} y1={plotTop} y2={plotBottom} />}
                        {nextChange && nextX >= plotL && nextX <= plotR && <Pill viewport={viewport} x={nextX > nowX && nextX < nowEnd ? nowEnd : nextX} text={nextText} next />}
                        {now !== undefined && nowX >= plotL && nowX <= plotR && <Pill viewport={viewport} x={nowX} text={nowText} now />}
                    </>
                );
            })()}

            {/* On the Service row: the longest stretch no band covers, Traffic's "Longest red". */}
            {hoveredStop?.key === "service" && longestUncovered && (() => {
                const p = rowPx(viewport, hoveredStop);
                const x0 = Math.max(plotL, x(framesToHours(longestUncovered.start))), x1 = Math.min(plotR, x(framesToHours(longestUncovered.end)));
                const y = p.y + p.h / 2, t = rem(5);
                const label = `Longest gap · ${lengthText(longestUncovered.end - longestUncovered.start)}`;
                const w = rem(label.length * PILL_REM_PER_CHAR + 8);
                return x1 > x0 && (
                    <g>
                        <path className={styles.gapLine} d={`M${x0},${y - t} L${x0},${y + t} M${x0},${y} L${x1},${y} M${x1},${y - t} L${x1},${y + t}`} />
                        {w < x1 - x0 && (
                            <>
                                <rect className={styles.gapPillDark} x={(x0 + x1) / 2 - w / 2} y={y - rem(8)} width={w} height={rem(16)} rx={rem(3)} />
                                <text className={styles.gapTextRed} x={(x0 + x1) / 2} y={y + rem(4)} textAnchor="middle">{label}</text>
                            </>
                        )}
                    </g>
                );
            })()}

            {/* The hovered stop's longest stretch without service, Traffic's "Longest red". */}
            {hoveredStop?.stop && stopSchedule && (() => {
                const gap = longestOf(subtract(WHOLE_DAY, serviceSpans(stopSchedule, hoveredStop.stop.waypoint)));
                if (!gap) return null;
                const p = rowPx(viewport, hoveredStop);
                const x0 = Math.max(plotL, x(framesToHours(gap[0]))), x1 = Math.min(plotR, x(framesToHours(gap[1])));
                const y = p.y + p.h / 2, t = rem(5);
                const label = `Longest gap · ${lengthText(gap[1] - gap[0])}`;
                const w = rem(label.length * PILL_REM_PER_CHAR + 8);
                return x1 > x0 && (
                    <g>
                        <path className={styles.gapLine} d={`M${x0},${y - t} L${x0},${y + t} M${x0},${y} L${x1},${y} M${x1},${y - t} L${x1},${y + t}`} />
                        {w < x1 - x0 && (
                            <>
                                <rect className={styles.gapPillDark} x={(x0 + x1) / 2 - w / 2} y={y - rem(8)} width={w} height={rem(16)} rx={rem(3)} />
                                <text className={styles.gapTextRed} x={(x0 + x1) / 2} y={y + rem(4)} textAnchor="middle">{label}</text>
                            </>
                        )}
                    </g>
                );
            })()}

            {/* Hover guide; what it reads is in the tooltip that follows the pointer. */}
            {hover != null && !create && (() => {
                const hx = x(hover);
                // Traffic's WindowMarks: a bracket over the whole span under the pointer, with its length.
                const f = hoursToFrames(hover);
                const under = (closed ?? []).find((c) => f >= c.start && f < c.end) ?? bands.find((b) => f >= b.start && f < b.end);
                const bracket = under && barRoom && (() => {
                    const x0 = Math.max(plotL, x(framesToHours(under.start))) + rem(2);
                    const x1 = Math.min(plotR, x(framesToHours(under.end))) - rem(2);
                    const y = noBar ? rem(38) : service.y + service.h / 2;
                    const label = lengthText(under.end - under.start);
                    const w = rem(label.length * PILL_REM_PER_CHAR + 8);
                    const t = rem(5);
                    return x1 > x0 && (
                        <g>
                            <path className={styles.bracket} d={`M${x0},${y - t} L${x0},${y + t} M${x0},${y} L${x1},${y} M${x1},${y - t} L${x1},${y + t}`} />
                            {w < x1 - x0 && (
                                <>
                                    <rect className={styles.bracketPill} x={(x0 + x1) / 2 - w / 2} y={y - rem(8)} width={w} height={rem(16)} rx={rem(3)} />
                                    <text className={styles.bracketText} x={(x0 + x1) / 2} y={y + rem(4)} textAnchor="middle">{label}</text>
                                </>
                            )}
                        </g>
                    );
                })();
                return (
                    <g>
                        <line className={styles.hoverLine} x1={hx} x2={hx} y1={plotTop} y2={plotBottom} />
                        {bracket}
                    </g>
                );
            })()}

            {/* The pinned time, Traffic's PreviewFrame: stays until cleared; its readout gives way to a drag's pills. */}
            {pin && (() => {
                const px = x(pin.hour);
                if (px < plotL || px > plotR) return null;
                return (
                    <g>
                        <line className={styles.pinLine} x1={px} x2={px} y1={plotTop} y2={plotBottom} />
                        {!drag && !closedDrag && !create && <Pill viewport={viewport} x={px} text={pin.text} outlined />}
                    </g>
                );
            })()}

            {/* Drag pills, over the axis labels, Traffic's DragMarks. */}
            {pill && (() => {
                const px = x(framesToHours(pill.at));
                return (
                    <>
                        <Pill viewport={viewport} x={px} text={pill.text} />
                        {pill.alt && <Pill viewport={viewport} x={px} text={pill.alt} outlined row={1} />}
                    </>
                );
            })()}
            {ruleDragging && ruleSelected && ruleSelected.end > ruleSelected.start && (
                <Pill viewport={viewport} x={x(framesToHours(ruleSelected.start))} text={`${ruleSelected.kind === "skip" ? "Skip" : "Wait"} · ${rangeText(ruleSelected)} · ${lengthText(ruleSelected.end - ruleSelected.start)}`} />
            )}
            {closedNow && <Pill viewport={viewport} x={x(framesToHours(closedNow.start))} text={`Closed ${rangeText(closedNow)} · ${lengthText(closedNow.end - closedNow.start)}`} />}
            {create && Math.abs(create.to - create.from) > 0 && (() => {
                const a = Math.min(create.from, create.to), b = Math.max(create.from, create.to);
                return <Pill viewport={viewport} x={x(a)} text={`New band · ${rangeText({ start: hoursToFrames(a), end: hoursToFrames(b) })} · ${lengthText(hoursToFrames(b - a))}`} />;
            })()}
        </>
    );
};

/** The chart's gestures, for the dock's ? (and under the chart when it is not docked). */
export const TIMELINE_HINTS = [
    "On the Service row: drag an edge to resize a band, drag a band to move it, drag empty track for a new one",
    "Double-click a band to split it, right-click to remove it",
    "Click the time axis to pin a time",
    "Wheel over the chart to zoom",
];

export const Timeline = ({ bands, selected, onSelect, onChange, now, history, freight, departures, punctuality, closed, onClosedChange, selectedClosed = -1, onSelectClosed, onViewChange, describe, onCreate, onSplit, live, stopSchedule, stops, ruleSchedule, ruleStops }: TimelineProps) => {
    const SVGcomponent = vanilla.SVGcomponent;
    const SVGContext = vanilla.SVGContext;
    const FloatingMouseTooltip = vanilla.FloatingMouseTooltip;
    const svgRef = useRef<SVGSVGElement | null>(null);
    // Traffic's phase editor settings: wheel zooms the time axis, middle mouse pans.
    const [viewport, zoom, resetViewport, scrollTo, setZoomX] = useTimelineViewport(svgRef, {
        bounds: BOUNDS,
        padding: PADDING,
        inverted: false,
        zoomable: "x",
        panable: "x",
        zoomRange: ZOOM_RANGE,
    });

    // Rows under the timeline (the stop plan) follow its zoom and pan.
    const vMin = viewport?.bounds.min.x ?? 0, vMax = viewport?.bounds.max.x ?? HOURS;
    const padL = viewport?.padding.left ?? 0, padR = viewport?.padding.right ?? 0;
    // A time pinned on the axis (hours): held on the chart and the stop plan, and across lines, to compare them at one moment.
    const [pinHour, setPinHour] = useState<number | null>(null);
    useEffect(() => { onViewChange?.({ from: vMin, to: vMax, left: padL, right: padR, pin: pinHour }); }, [vMin, vMax, padL, padR, pinHour]);

    // The horizontal scrollbar under a zoomed timeline: thumb = the visible share of the day.
    const trackRef = useRef<HTMLDivElement | null>(null);
    const visibleShare = viewport ? (viewport.bounds.max.x - viewport.bounds.min.x) / HOURS : 1;
    const scrollRange = HOURS * (1 - visibleShare);
    const scrollFraction = viewport && scrollRange > 0 ? (viewport.bounds.min.x - BOUNDS.min.x) / scrollRange : 0;
    const onThumbDown = useCallback((e: React.MouseEvent) => {
        if (e.button !== 0 || !trackRef.current) return;
        e.preventDefault();
        const track = trackRef.current.getBoundingClientRect();
        const thumbW = track.width * visibleShare;
        const grab = e.clientX - (track.left + scrollFraction * (track.width - thumbW));
        const move = (ev: MouseEvent) => {
            const left = ev.clientX - grab - track.left;
            scrollTo(left / Math.max(1, track.width - thumbW));
        };
        const up = () => { document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); };
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", up);
    }, [visibleShare, scrollFraction, scrollTo]);

    // The rows this line has data for; the chart's height follows them.
    const measured = !!history?.some((h) => h.samples > 0);
    const hasLate = !!punctuality?.some((p) => p.samples > 0);
    const hasDepartures = !!departures && departures.length > 0;
    const hasRange = bands.some((b) => rangeOf(b));
    const nameOf = vanilla.useNameFormat();
    const stopLabels = useMemo(() => (stops ?? []).map((stop, i) => {
        const name = nameOf(stop.name);
        return { stop, label: `${i + 1} ${name.length > STOP_NAME_CHARS ? `${name.slice(0, STOP_NAME_CHARS - 1)}…` : name}` };
    }), [stops, nameOf]);
    // The Skip and Wait rows. A block with no stops yet lives only here, until the first is ticked.
    const [ruleSel, setRuleSel] = useState<{ kind: StopKind; start: number; end: number } | null>(null);
    const [ruleDrag, setRuleDrag] = useState<RuleDrag | null>(null);
    // A released block, drawn where it was dropped until the game sends the schedule back: without
    // it the block jumps home for a moment and a dashed copy flashes at the new hours.
    const [ruleHeld, setRuleHeld] = useState<RuleDrag | null>(null);
    useEffect(() => {
        if (!ruleHeld) return undefined;
        const t = setTimeout(() => setRuleHeld(null), RULE_HOLD_MS);
        return () => clearTimeout(t);
    }, [ruleHeld]);
    const ruleDragRef = useRef(ruleDrag);
    ruleDragRef.current = ruleDrag;
    const ruleLayout = (kind: StopKind) => {
        if (!ruleSchedule) return { blocks: [] as StopBlock[], lanes: 0 };
        const blocks = stopBlocks(ruleSchedule, ruleStops ?? [], kind);
        const has = (a: number, b: number) => blocks.some((q) => sameSpan(q, { start: a, end: b }));
        const held = ruleHeld?.kind === kind && ruleHeld.start === ruleSel?.start && ruleHeld.end === ruleSel?.end;
        if (ruleSel?.kind === kind && !held && !has(ruleSel.start, ruleSel.end)) blocks.push({ kind, start: ruleSel.start, end: ruleSel.end, waypoints: [], lane: 0 });
        if (ruleDrag?.kind === kind && !ruleDrag.orig && ruleDrag.end > ruleDrag.start) blocks.push({ kind, start: ruleDrag.start, end: ruleDrag.end, waypoints: [], lane: 0 });
        const lanes = assignLanes(blocks);
        return { blocks, lanes };
    };
    const skipLayout = ruleLayout("skip"), waitLayout = ruleLayout("wait");
    const ruleBlocks = [...skipLayout.blocks, ...waitLayout.blocks];
    const ruleBlocksRef = useRef(ruleBlocks);
    ruleBlocksRef.current = ruleBlocks;
    const ruleScheduleRef = useRef(ruleSchedule);
    ruleScheduleRef.current = ruleSchedule;
    const ruleMoved = ruleDrag ?? ruleHeld;
    const shownRuleBlocks = ruleMoved?.orig
        ? ruleBlocks.map((b) => (b.kind === ruleMoved.kind && b.start === ruleMoved.orig?.[0] && b.end === ruleMoved.orig?.[1] ? { ...b, start: ruleMoved.start, end: ruleMoved.end } : b))
        : ruleBlocks;
    const hasRules = !!ruleSchedule, skipLanes = skipLayout.lanes, waitLanes = waitLayout.lanes;
    const { rows, total } = useMemo(() => layoutRows({ measured, freight, range: hasRange, late: hasLate, departures: hasDepartures, stops: stopLabels, rules: hasRules ? { skip: skipLanes, wait: waitLanes } : undefined }),
        [measured, freight, hasRange, hasLate, hasDepartures, stopLabels, hasRules, skipLanes, waitLanes]);
    // A stop's hours being dragged. Nothing is written until release.
    const [stopDrag, setStopDrag] = useState<StopDrag | null>(null);
    // The service bar last clicked or dragged; its row of actions opens under the chart.
    const [stopSel, setStopSel] = useState<{ waypoint: number; start: number; end: number; at: number | null } | null>(null);
    const stopDragRef = useRef(stopDrag);
    stopDragRef.current = stopDrag;
    const stopScheduleRef = useRef(stopSchedule);
    stopScheduleRef.current = stopSchedule;
    const stopSpansOf = (d: StopDrag): Span[] => merge([...d.others, [Math.min(d.from, d.to), Math.max(d.from, d.to)] as Span]);
    const rowsRef = useRef(rows);
    rowsRef.current = rows;


    const [drag, setDrag] = useState<Drag | null>(null);
    const [draft, setDraft] = useState<Band[] | null>(null);
    // A range line (Target load etc.) dragged up/down; edits the same band draft, committed the same way.
    const [rDrag, setRDrag] = useState<RangeDrag | null>(null);
    const rDragRef = useRef(rDrag);
    rDragRef.current = rDrag;
    // Closed blocks drag like bands (edges or body, bounded by the neighbouring blocks); the bands
    // preview clipped to them, and the parent clips them for real on release (onClosedChange).
    const [cDrag, setCDrag] = useState<Drag | null>(null);
    const [cDraft, setCDraft] = useState<ClosedPeriod[] | null>(null);
    const shownClosed = cDraft ?? closed;
    const shown = cDraft ? clipToService(bands, cDraft) : draft ?? bands;

    // Refs so the interaction handlers (memoised once by the kit) always see current state.
    const bandsRef = useRef(bands);
    bandsRef.current = bands;
    const viewportRef = useRef(viewport);
    viewportRef.current = viewport;
    const dragRef = useRef(drag);
    dragRef.current = drag;
    const closedRef = useRef(closed);
    closedRef.current = closed;
    const cDragRef = useRef(cDrag);
    cDragRef.current = cDrag;
    const cDraftRef = useRef(cDraft);
    cDraftRef.current = cDraft;
    const onClosedChangeRef = useRef(onClosedChange);
    onClosedChangeRef.current = onClosedChange;
    const onSelectClosedRef = useRef(onSelectClosed);
    onSelectClosedRef.current = onSelectClosed;
    const onCreateRef = useRef(onCreate);
    onCreateRef.current = onCreate;
    const onSplitRef = useRef(onSplit);
    onSplitRef.current = onSplit;
    // Drawing a new band on empty track: the grabbed point and where the pointer is, in hours,
    // bounded by the neighbouring bands and closed blocks.
    const [create, setCreate] = useState<{ from: number; to: number; lo: number; hi: number } | null>(null);
    const createRef = useRef(create);
    createRef.current = create;
    // The pointer over the chart (hours), for the hover readout; null while dragging or outside.
    const [hover, setHover] = useState<number | null>(null);
    const [hoverY, setHoverY] = useState<number | null>(null);
    // Double-click = two presses on the same band within this many ms (the kit has no dblclick).
    const lastDown = useRef({ band: -1, at: 0 });

    const onSelectRef = useRef(onSelect);
    onSelectRef.current = onSelect;
    const commit = useCallback(() => {
        const rd = ruleDragRef.current;
        if (rd) {
            setRuleDrag(null);
            const sc = ruleScheduleRef.current;
            const span: Span = [rd.start, rd.end];
            if (rd.mode === "create") {
                setRuleSel(rd.end - rd.start >= hoursToFrames(MIN_WIDTH_H) ? { kind: rd.kind, start: rd.start, end: rd.end } : null);
                return;
            }
            setRuleSel({ kind: rd.kind, start: rd.start, end: rd.end });
            if (sc && rd.moved && rd.orig && rd.waypoints.length) {
                setRuleHeld(rd);
                writeBlock(sc, rd.kind, rd.waypoints, rd.orig, span);
            }
            return;
        }
        const sd = stopDragRef.current;
        if (sd) {
            setStopDrag(null);
            const sc = stopScheduleRef.current;
            const lo = Math.min(sd.from, sd.to), hi = Math.max(sd.from, sd.to);
            // A plain click on a bar selects it; a click on empty track selects nothing.
            const at = sd.moved || sd.mode === "create" ? null : lo + sd.grab;
            setStopSel(hi - lo >= hoursToFrames(MIN_WIDTH_H) ? { waypoint: sd.waypoint, start: lo, end: hi, at } : null);
            // Bands are the line's, and a stop's bar shows them: clicking a coloured part selects its band.
            if (at !== null) {
                const bandAt = bandsRef.current.findIndex((b) => at >= b.start && at < b.end);
                if (bandAt >= 0) onSelectRef.current(bandAt);
            }
            if (sc && sd.moved && Math.abs(sd.to - sd.from) >= hoursToFrames(MIN_WIDTH_H)) writeService(sc, sd.waypoint, stopSpansOf(sd));
            return;
        }
        const cr = createRef.current;
        if (cr) {
            setCreate(null);
            const a = Math.min(cr.from, cr.to), b = Math.max(cr.from, cr.to);
            // A press without a real sweep is just a click on empty track (deselects, below).
            if (b - a >= MIN_WIDTH_H) onCreateRef.current?.(hoursToFrames(a), hoursToFrames(b));
            return;
        }
        if (cDragRef.current) {
            const cd = cDraftRef.current;
            if (cd && onClosedChangeRef.current) onClosedChangeRef.current(cd);
            setCDrag(null);
            setCDraft(null);
            return;
        }
        setDrag(null);
        setRDrag(null);
        setDraft((d) => {
            if (d) onChange(d);
            return null;
        });
    }, [onChange]);

    const onMouseDown = useCallback((e: SVGMouseEvent) => {
        if (!viewportRef.current) return;
        // The time axis under the track pins a time: click to pin, click it again or right-click to clear.
        if (e.point.y > 1) {
            if (e.button === 2) setPinHour(null);
            else if (e.button === 0 && e.point.x >= 0 && e.point.x < HOURS) {
                const vp = viewportRef.current;
                const tol = vp.scaleToPoint(vp.rem(HANDLE_REM), 0).x;
                const x = e.point.x;
                setPinHour((p) => (p != null && Math.abs(p - x) <= tol ? null : Math.min(snapHours(x), HOURS - SNAP_MIN / 60)));
            }
            return;
        }
        // Only the header and the Service row act on bands; the rows under them are for reading,
        // apart from a range line on the Load row (below).
        const vpNow = viewportRef.current;
        const py = vpNow.posFromPoint(0, e.point.y).y;
        // Skip and Wait: draw on empty track, drag a block or its edges, right-click to remove, click for its stops.
        const ruleRow = rowsRef.current.find((r) => { if (r.key !== "skip" && r.key !== "wait") return false; const p = rowPx(vpNow, r); return py >= p.y && py < p.y + p.h; });
        if (ruleRow) {
            const sc = ruleScheduleRef.current;
            if (!sc || e.point.x < 0 || e.point.x >= HOURS) return;
            const kind = ruleRow.key as StopKind;
            const lane = Math.floor((py - rowPx(vpNow, ruleRow).y) / vpNow.rem(RULE_LANE_REM));
            const f = hoursToFrames(e.point.x);
            const tol = hoursToFrames(vpNow.scaleToPoint(vpNow.rem(HANDLE_REM), 0).x);
            const block = ruleBlocksRef.current.find((b) => b.kind === kind && b.lane === lane && f >= b.start - tol && f <= b.end + tol);
            const express = kind === "skip" && sc.enabled && (sc.bands ?? []).find((b) => b.mode === BandMode.Express);
            setStopSel(null);
            setHover(null);
            // Express bands decide when ticked stops are skipped: only the stops can be picked.
            if (express) {
                if (e.button === 0) setRuleSel({ kind, start: block?.start ?? express.start, end: block?.end ?? express.end });
                return;
            }
            if (e.button === 2) {
                setRuleSel(null);
                if (block?.waypoints.length) writeBlock(sc, kind, block.waypoints, [block.start, block.end], null);
                return;
            }
            if (e.button !== 0) return;
            if (!block) {
                setRuleSel(null);
                const at = hoursToFrames(snapHours(e.point.x));
                setRuleDrag({ kind, mode: "create", orig: null, waypoints: [], start: at, end: at, grab: at, moved: false });
                return;
            }
            const mode = Math.abs(f - block.start) <= tol ? "start" : Math.abs(f - block.end) <= tol ? "end" : "move";
            setRuleSel({ kind, start: block.start, end: block.end });
            setRuleDrag({ kind, mode, orig: [block.start, block.end], waypoints: block.waypoints, start: block.start, end: block.end, grab: f - block.start, moved: false });
            return;
        }
        const serviceRow = rowsRef.current.find((r) => r.key === "service");
        const inService = !serviceRow || py <= rowPx(vpNow, serviceRow).y + rowPx(vpNow, serviceRow).h;
        // A stop's row, its service bars: drag empty track for new hours, an edge to resize, a bar to
        // move, right-click to remove, the name to go there.
        const stopRow = rowsRef.current.find((r) => { if (!r.stop) return false; const p = rowPx(vpNow, r); return py >= p.y && py < p.y + p.h; });
        if (stopRow?.stop) {
            const sc = stopScheduleRef.current;
            const st = stopRow.stop;
            if (e.point.x < 0) { if (e.button === 0) goTo(st.stop); return; }
            const kind: StopKind = "skip";
            // Only plain stops can be skipped, so the others always run.
            if (!sc || !st.skippable || e.point.x >= HOURS) return;
            const express = sc.enabled && (sc.bands ?? []).some((b) => b.mode === BandMode.Express);
            // Express bands decide when ticked stops are skipped: a click only ticks the stop.
            if (express) {
                const ticked = (sc.skipStops ?? []).some((k) => k.waypoint === st.waypoint);
                if (e.button === 0 || ticked) writeStopSpans(sc, st.waypoint, "skip", ticked ? [] : WHOLE_DAY);
                return;
            }
            const spans = serviceSpans(sc, st.waypoint);
            const f = hoursToFrames(e.point.x);
            const tol = hoursToFrames(vpNow.scaleToPoint(vpNow.rem(HANDLE_REM), 0).x);
            const under = spans.findIndex(([a, b]) => f >= a - tol && f <= b + tol);
            if (e.button === 2) {
                setStopSel(null);
                if (under >= 0) writeService(sc, st.waypoint, spans.filter((_, i) => i !== under));
                return;
            }
            if (e.button !== 0) return;
            setHover(null);
            const others = spans.filter((_, i) => i !== under);
            if (under < 0) {
                const lo = Math.max(0, ...spans.filter(([, b]) => b <= f).map(([, b]) => b));
                const hi = Math.min(TICKS_PER_DAY, ...spans.filter(([a]) => a >= f).map(([a]) => a));
                const start = clamp(hoursToFrames(snapHours(e.point.x)), lo, hi);
                setStopDrag({ waypoint: st.waypoint, kind, mode: "create", others, from: start, to: start, lo, hi, grab: 0, moved: false });
                return;
            }
            const [a, b] = spans[under];
            const lo = Math.max(0, ...others.filter(([, z]) => z <= a).map(([, z]) => z));
            const hi = Math.min(TICKS_PER_DAY, ...others.filter(([y]) => y >= b).map(([y]) => y));
            const mode = Math.abs(f - a) <= tol ? "start" : Math.abs(f - b) <= tol ? "end" : "move";
            setStopDrag({ waypoint: st.waypoint, kind, mode, others, from: a, to: b, lo, hi, grab: f - a, moved: false });
            return;
        }
        setStopSel(null);
        setRuleSel(null);
        if (e.button === 2 && !inService) return;
        // Right-click removes what is under the pointer: a closed block first (drawn on top), else a band.
        if (e.button === 2) {
            const cl = closedRef.current;
            const hitC = cl && cl.length && onClosedChangeRef.current
                ? hitTest(cl.map((c) => ({ start: c.start, end: c.end } as Band)), viewportRef.current, e.point.x) : null;
            if (hitC && cl) {
                onSelectClosedRef.current?.(-1);
                onClosedChangeRef.current?.(cl.filter((_, i) => i !== hitC.band));
                return;
            }
            const hit = hitTest(bandsRef.current, viewportRef.current, e.point.x);
            if (hit) {
                onSelect(-1);
                onChange(bandsRef.current.filter((_, i) => i !== hit.band));
            }
            return;
        }
        if (e.button !== 0) return;
        // Closed blocks come first: they are drawn over the bands, and after a clip their edges
        // sit exactly on a band's edge, where the block is what the player is reaching for.
        const cl = closedRef.current;
        if (inService && cl && cl.length && onClosedChangeRef.current) {
            const asBands = cl.map((c) => ({ start: c.start, end: c.end } as Band));
            const hitC = hitTest(asBands, viewportRef.current, e.point.x);
            if (hitC) {
                onSelect(-1);
                onSelectClosedRef.current?.(hitC.band);
                setCDrag({ ...hitC, grabOffset: e.point.x - framesToHours(cl[hitC.band].start) });
                setCDraft(cl.map((c) => ({ ...c })));
                return;
            }
        }
        // A range line under the pointer (within the grab tolerance, inside its band) wins over the
        // band body: grabbing it drags the value, not the band.
        const vp = viewportRef.current;
        const loadRow = rowsRef.current.find((r) => r.key === "load");
        const all = bandsRef.current;
        for (let i = 0; i < all.length; i++) {
            const b = all[i], range = rangeOf(b);
            if (!loadRow || !range || e.point.x < framesToHours(b.start) || e.point.x >= framesToHours(b.end)) continue;
            // The nearer line wins where the two sit close together.
            const d0 = Math.abs(py - loadY(vp, loadRow, range[0]));
            const d1 = Math.abs(py - loadY(vp, loadRow, range[1]));
            const which: 0 | 1 = d1 <= d0 ? 1 : 0;
            if (Math.min(d0, d1) > vp.rem(5)) continue;
            onSelectClosedRef.current?.(-1);
            onSelect(i);
            setRDrag({ band: i, which });
            setDraft(all.map((x) => ({ ...x })));
            return;
        }
        if (!inService) return;
        const hit = hitTest(bandsRef.current, viewportRef.current, e.point.x);
        onSelectClosedRef.current?.(-1);
        setHover(null);
        if (!hit) {
            onSelect(-1);
            // Empty track: start drawing a band, bounded by the neighbours and closed hours.
            if (onCreateRef.current && e.point.x >= 0 && e.point.x < HOURS) {
                const x = snapHours(e.point.x);
                const open = rangeFor(openRanges(closedRef.current), e.point.x);
                const before = all.filter((b) => framesToHours(b.end) <= e.point.x).map((b) => framesToHours(b.end));
                const after = all.filter((b) => framesToHours(b.start) >= e.point.x).map((b) => framesToHours(b.start));
                const lo = Math.max(open[0], ...before), hi = Math.min(open[1], ...after);
                if (hi - lo >= MIN_WIDTH_H) setCreate({ from: clamp(x, lo, hi), to: clamp(x, lo, hi), lo, hi });
            }
            return;
        }
        // A second press on the same band body soon after the first splits it there.
        const t = Date.now();
        if (hit.edge === "move" && lastDown.current.band === hit.band && t - lastDown.current.at < 350 && onSplitRef.current) {
            lastDown.current = { band: -1, at: 0 };
            const b = all[hit.band];
            const at = snapHours(e.point.x);
            if (at - framesToHours(b.start) >= MIN_WIDTH_H && framesToHours(b.end) - at >= MIN_WIDTH_H) {
                onSplitRef.current(hit.band, hoursToFrames(at));
                return;
            }
        }
        lastDown.current = { band: hit.band, at: t };
        onSelect(hit.band);
        const start = framesToHours(bandsRef.current[hit.band].start);
        setDrag({ ...hit, grabOffset: e.point.x - start });
        setDraft(bandsRef.current.map((b) => ({ ...b })));
    }, [onSelect, onChange]);

    const onMouseMove = useCallback((e: SVGMouseEvent) => {
        const rule = ruleDragRef.current;
        if (rule) {
            const at = hoursToFrames(snapHours(clamp(e.point.x, 0, HOURS)));
            const min = hoursToFrames(MIN_WIDTH_H);
            if (rule.mode === "create") setRuleDrag({ ...rule, start: Math.min(rule.grab, at), end: Math.max(rule.grab, at), moved: true });
            else if (rule.mode === "start") setRuleDrag({ ...rule, start: Math.min(at, rule.end - min), moved: true });
            else if (rule.mode === "end") setRuleDrag({ ...rule, end: Math.max(at, rule.start + min), moved: true });
            else {
                const len = rule.end - rule.start;
                const start = clamp(hoursToFrames(snapHours(framesToHours(hoursToFrames(e.point.x) - rule.grab))), 0, TICKS_PER_DAY - len);
                setRuleDrag({ ...rule, start, end: start + len, moved: true });
            }
            return;
        }
        const sd = stopDragRef.current;
        if (sd) {
            const snapped = hoursToFrames(snapHours(clamp(e.point.x, 0, HOURS)));
            const min = hoursToFrames(MIN_WIDTH_H);
            if (sd.mode === "create") setStopDrag({ ...sd, to: clamp(snapped, sd.lo, sd.hi), moved: true });
            else if (sd.mode === "start") setStopDrag({ ...sd, from: clamp(snapped, sd.lo, sd.to - min), moved: true });
            else if (sd.mode === "end") setStopDrag({ ...sd, to: clamp(snapped, sd.from + min, sd.hi), moved: true });
            else {
                const len = sd.to - sd.from;
                const start = clamp(hoursToFrames(snapHours(framesToHours(hoursToFrames(e.point.x) - sd.grab))), sd.lo, sd.hi - len);
                setStopDrag({ ...sd, from: start, to: start + len, moved: true });
            }
            return;
        }
        const cr = createRef.current;
        if (cr) {
            setCreate({ ...cr, to: clamp(snapHours(e.point.x), cr.lo, cr.hi) });
            return;
        }
        if (!dragRef.current && !cDragRef.current && !rDragRef.current) {
            setHover(e.point.x >= 0 && e.point.x <= HOURS ? e.point.x : null);
            setHoverY(viewportRef.current ? viewportRef.current.posFromPoint(0, e.point.y).y : null);
            return;
        }
        const rd = rDragRef.current;
        if (rd) {
            // 5 % steps; min stays a step under max and max a step over min.
            const vp = viewportRef.current;
            const loadRow = rowsRef.current.find((r) => r.key === "load");
            if (!vp || !loadRow) return;
            const p = rowPx(vp, loadRow);
            const share = ((p.y + p.h - vp.posFromPoint(0, e.point.y).y) / p.h) * RANGE_TOP;
            const v = clamp(Math.round(share / RANGE_STEP) * RANGE_STEP, 0, RANGE_TOP);
            setDraft((prev) => {
                if (!prev) return prev;
                const next = prev.map((b) => ({ ...b }));
                const b = next[rd.band];
                const [lo, hi] = rangeOf(b) ?? [0, 1];
                if (rd.which === 0) b.loadMin = Math.min(v, hi - RANGE_STEP);
                else b.loadMax = Math.max(v, lo + RANGE_STEP);
                // Both stored explicitly once edited, so the defaults stop standing in for either.
                b.loadMin = Math.max(0, b.loadMin ?? lo);
                b.loadMax = b.loadMax ?? hi;
                return next;
            });
            return;
        }
        const cd = cDragRef.current;
        if (cd) {
            // The band drag, for a closed block: bounded by the neighbouring blocks and the day.
            const x = snapHours(clamp(e.point.x, 0, HOURS));
            setCDraft((prev) => {
                if (!prev) return prev;
                const next = prev.map((c) => ({ ...c }));
                const c = next[cd.band];
                const lo = cd.band > 0 ? framesToHours(next[cd.band - 1].end) : 0;
                const hi = cd.band < next.length - 1 ? framesToHours(next[cd.band + 1].start) : HOURS;
                const s0 = framesToHours(c.start);
                const e0 = framesToHours(c.end);
                if (cd.edge === "start") {
                    c.start = hoursToFrames(clamp(x, lo, e0 - MIN_WIDTH_H));
                } else if (cd.edge === "end") {
                    c.end = hoursToFrames(clamp(x, s0 + MIN_WIDTH_H, hi));
                } else {
                    const width = Math.min(e0 - s0, hi - lo);
                    const ns = clamp(snapHours(e.point.x - cd.grabOffset), lo, hi - width);
                    c.start = hoursToFrames(ns);
                    c.end = hoursToFrames(ns + width);
                }
                return next;
            });
            return;
        }
        const d = dragRef.current;
        if (!d) return;
        const x = snapHours(clamp(e.point.x, 0, HOURS));
        setDraft((prev) => {
            if (!prev) return prev;
            const next = prev.map((b) => ({ ...b }));
            const b = next[d.band];
            const before = next[d.band - 1];
            const after = next[d.band + 1];
            const s = framesToHours(b.start);
            const en = framesToHours(b.end);
            // Neighbours bound the drag, and so do service hours: bands cannot be dragged or
            // moved into closed hours (the line does not run there, so a band would do nothing).
            const open = rangeFor(openRanges(closedRef.current), d.edge === "move" ? (s + en) / 2 : d.edge === "start" ? en : s);
            const lo = Math.max(before ? framesToHours(before.end) : 0, open[0]);
            const hi = Math.min(after ? framesToHours(after.start) : HOURS, open[1]);
            if (d.edge === "start") {
                b.start = hoursToFrames(clamp(x, lo, en - MIN_WIDTH_H));
            } else if (d.edge === "end") {
                b.end = hoursToFrames(clamp(x, s + MIN_WIDTH_H, hi));
            } else {
                // A band wider than the open stretch shrinks to fill it rather than poking out.
                const width = Math.min(en - s, hi - lo);
                const ns = clamp(snapHours(e.point.x - d.grabOffset), lo, hi - width);
                b.start = hoursToFrames(ns);
                b.end = hoursToFrames(ns + width);
            }
            // Whatever the edge, the band ends up inside [lo, hi]: an edge that was already in
            // closed hours (an oversized band, or one from before service hours were set) is
            // pulled in with it.
            b.start = hoursToFrames(clamp(framesToHours(b.start), lo, hi - MIN_WIDTH_H));
            b.end = hoursToFrames(clamp(framesToHours(b.end), framesToHours(b.start) + MIN_WIDTH_H, hi));
            return next;
        });
    }, []);

    const busy = () => dragRef.current || cDragRef.current || rDragRef.current || createRef.current || stopDragRef.current || ruleDragRef.current;
    const onMouseUp = useCallback(() => { if (busy()) commit(); }, [commit]);
    const onMouseLeave = useCallback(() => { setHover(null); if (busy()) commit(); }, [commit]);

    const interaction = vanilla.useSVGInteraction({ onMouseDown, onMouseMove, onMouseUp, onMouseLeave });
    useEffect(() => { interaction.updateViewport(viewport); }, [interaction, viewport]);
    const context = useMemo(() => ({ viewport, events: interaction.events }), [viewport, interaction]);
    useRegisterSVGContext(context);

    // Nothing to read while something is being dragged: the pills say it then.
    const shownHover = drag || rDrag || cDrag || create || stopDrag || ruleDrag ? null : hover;
    const tipLines = useMemo(() => {
        if (shownHover == null) return null;
        const f = hoursToFrames(shownHover);
        const s = history?.[Math.min(23, Math.floor(shownHover))];
        const b = shown.find((x) => f >= x.start && f < x.end);
        const d = b && (describe ? describe(b) : { text: bandLabel(b) });
        const next = [...(departures ?? [])].sort((p, q) => p - q).filter((t) => t >= f).slice(0, 3);
        return {
            departs: next.length ? `Next departures: ${next.map(formatTimeOfDay).join(", ")}` : undefined,
            title: formatTimeOfDay(f),
            band: isClosed(shownClosed, f) ? "Closed: the line does not run" : b && d ? `${rangeText(b)} · ${d.text}` : "No band: the line's own slider",
            warn: !isClosed(shownClosed, f) ? d?.warn : undefined,
            delivered: live && s && s.samples > 0 && d?.vehicles && (s.fleet ?? 0) <= d.vehicles - 1 ? `Typically ${Math.round(s.fleet ?? 0)} of ${d.vehicles} vehicles` : undefined,
            measured: s && s.samples > 0
                ? `${Math.round(s.load * 100)}% full${freight ? "" : ` · ${Math.round(s.waiting)} waiting`}${s.load >= 1 ? " · overloaded" : ""}`
                : history ? "Not measured yet" : undefined,
        };
    }, [shownHover, history, shown, shownClosed, describe, freight, departures, live]);
    const pin = useMemo(() => {
        if (pinHour == null) return null;
        const f = hoursToFrames(pinHour);
        const s = history?.[Math.min(23, Math.floor(pinHour))];
        const b = shown.find((x) => f >= x.start && f < x.end);
        const what = isClosed(shownClosed, f) ? "closed" : b ? (describe ? describe(b).text : bandLabel(b)) : "own slider";
        const load = s && s.samples > 0 ? ` · ${Math.round(s.load * 100)}% full${freight ? "" : ` · ${Math.round(s.waiting)} waiting`}` : "";
        return { hour: pinHour, text: `${formatTimeOfDay(f)} · ${what}${load}` };
    }, [pinHour, history, shown, shownClosed, describe, freight]);
    const familyPresent = (c: string) => shown.some((b) => modeClass[b.mode] === c);
    const slots = useContext(DockSlots);

    const legendNode = (
                    <div className={styles.legend} style={slots.legend ? { flex: "0 0 auto" } : undefined}>
                        {familyPresent(styles.bandHeadway) && <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.swatchHeadway)} /> By headway</span>}
                        {familyPresent(styles.bandFleet) && <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.swatchFleetBand)} /> By fleet</span>}
                        {familyPresent(styles.bandTarget) && <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.swatchTargetBand)} /> Follows a target</span>}
                        {familyPresent(styles.bandDefault) && <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.swatchDefault)} /> Vanilla</span>}
                        {live && describe && (history ?? []).some((h, hr) => {
                            const b = shown.find((x) => hoursToFrames(hr + 0.5) >= x.start && hoursToFrames(hr + 0.5) < x.end);
                            const planned = b ? describe(b).vehicles : 0;
                            return !!planned && h.samples > 0 && (h.fleet ?? 0) <= planned - 1;
                        }) && <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.swatchShort)} /> Fewer vehicles than planned</span>}
                        {(shownClosed ?? []).length > 0 && <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.swatchClosed)} /> No service</span>}
                        {describe && shown.some((b) => describe(b).warn) && <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.swatchWarn)} /> Cannot deliver</span>}
                        {history?.some((h) => h.samples > 0 && h.load >= 1) && <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.swatchOver)} /> Over full</span>}
                    </div>
    );
    const zoomNode = (
                    <ZoomSlider value={zoom.x} min={ZOOM_RANGE.min} max={ZOOM_RANGE.max}
                        readout={zoom.x >= ZOOM_RANGE.max ? "24 h" : lengthText(zoom.x * TICKS_PER_DAY)}
                        onChange={setZoomX} onReset={resetViewport} resetTooltip="Reset zoom: the whole day" />
    );

    return (
        <div className={styles.timelineWrap} onContextMenu={(e) => e.preventDefault()}>
            <SVGContext.Provider value={context}>
                <div className={styles.chart} style={{ height: `${HEADER_REM + total + AXIS_REM}rem` }}>
                <SVGcomponent ref={svgRef} interaction={interaction} viewport={viewport} className={styles.svg}>
                    {viewport && <TimelineBody ruleSchedule={ruleSchedule} ruleBlocks={shownRuleBlocks} ruleDragging={!!ruleDrag} ruleSelected={ruleDrag ? { kind: ruleDrag.kind, start: ruleDrag.start, end: ruleDrag.end } : ruleSel} stopSelected={stopSel} stopSchedule={stopSchedule} stopDraft={stopDrag ? { waypoint: stopDrag.waypoint, kind: stopDrag.kind, spans: stopSpansOf(stopDrag) } : null} live={live} rows={rows} bands={shown} original={bands} selected={cDraft ? -1 : selected} now={now} drag={drag} rangeDrag={rDrag} history={history} departures={departures} punctuality={punctuality}
                        closed={shownClosed} closedEditable={!!onClosedChange} closedDrag={cDrag} selectedClosed={selectedClosed}
                        describe={describe} create={create} hover={shownHover} hoverY={stopDrag ? null : hoverY} pin={pin} />}
                </SVGcomponent>
                </div>
            </SVGContext.Provider>
            <FloatingMouseTooltip screenSpacePosition alwaysVisible disabled={!tipLines} tooltip={tipLines ? (
                <div className={styles.tip}>
                    <div className={styles.tipTitle}>{tipLines.title}</div>
                    <div>{tipLines.band}</div>
                    {tipLines.warn && <div className={styles.tipWarn}>{tipLines.warn}</div>}
                    {tipLines.delivered && <div className={styles.tipWarn}>{tipLines.delivered}</div>}
                    {tipLines.measured && <div>{tipLines.measured}</div>}
                    {tipLines.departs && <div>{tipLines.departs}</div>}
                </div>
            ) : null} />
            {ruleSel && ruleSchedule && (() => {
                const sel = ruleSel;
                const block = ruleBlocks.find((b) => b.kind === sel.kind && sameSpan(b, sel));
                const on = block?.waypoints ?? [];
                // The stored hours when there are any: taking the selection's off would leave a sliver behind.
                const span: Span = block ? [block.start, block.end] : [sel.start, sel.end];
                const express = sel.kind === "skip" && ruleSchedule.enabled && (ruleSchedule.bands ?? []).some((b) => b.mode === BandMode.Express);
                const toggle = (wp: number) => {
                    const has = on.includes(wp);
                    if (express) writeStopSpans(ruleSchedule, wp, "skip", has ? [] : WHOLE_DAY);
                    else writeBlock(ruleSchedule, sel.kind, [wp], has ? span : null, has ? null : span);
                };
                return (
                    <div className={styles.ruleActions}>
                        <span className={styles.stopBarTitle}>{`${sel.kind === "skip" ? "Skip" : "Wait at"} · ${rangeText(sel)}`}</span>
                        <PickDropdown label="Stops" summary={on.length === 0 ? "None yet" : `${on.length} of ${(ruleStops ?? []).length}`} onToggle={toggle}
                            items={(ruleStops ?? []).map((st, i) => {
                                const allowed = sel.kind === "wait" || !!st.skippable;
                                return { id: st.waypoint, name: `${i + 1} ${nameOf(st.name)}`, on: on.includes(st.waypoint), disabled: !allowed, tip: allowed ? `${st.waiting} waiting${st.averageWait > 0 ? ` · average ${formatDuration(st.averageWait)}` : ""}` : "Stations cannot be skipped this way" };
                            })} />
                        {on.some((wp) => overlap(clashSpans(ruleSchedule, wp), [span]).length > 0) && (
                            <span className={styles.tipWarn}>A skip overlaps these hours: the wait cannot happen at that stop then.</span>
                        )}
                        {sel.kind === "wait" && on.length > 0 && <div className={styles.ruleWaitSettings}><WaitSettings schedule={ruleSchedule} passengers /></div>}
                    </div>
                );
            })()}
            {stopSel && stopSchedule && (() => {
                const st = stops?.find((q) => q.waypoint === stopSel.waypoint);
                if (!st) return null;
                const hours: Span[] = [[stopSel.start, stopSel.end]];
                const waits = waitSpans(stopSchedule, st.waypoint);
                const waiting = overlap(waits, hours).length > 0;
                // A grey part of the bar: the free stretch of the day around the click, for a new band.
                const at = stopSel.at;
                const taken = [...bands, ...(closed ?? [])];
                const free = at !== null && !taken.some((b) => at >= b.start && at < b.end) ? {
                    start: Math.max(0, ...taken.filter((b) => b.end <= at).map((b) => b.end)),
                    end: Math.min(TICKS_PER_DAY, ...taken.filter((b) => b.start > at).map((b) => b.start)),
                } : null;
                return (
                    <div className={styles.stopBarActions}>
                        <span className={styles.stopBarTitle}>{`${nameOf(st.name)} · ${rangeText(stopSel)} · ${lengthText(stopSel.end - stopSel.start)}`}</span>
                        {free && onCreate && free.end - free.start >= hoursToFrames(MIN_WIDTH_H) && (
                            <FlatButton onClick={() => onCreate(free.start, free.end)}
                                tooltip={`Add a band for ${rangeText(free)}, then pick its mode below. Bands apply to the whole line`}>Add band here</FlatButton>
                        )}
                        <FlatButton onClick={() => writeStopSpans(stopSchedule, st.waypoint, "wait", waiting ? subtract(waits, hours) : union(waits, hours))}
                            selected={waiting} tooltip="Vehicles wait at this stop during these hours">Wait here</FlatButton>
                        <FlatButton onClick={() => { writeService(stopSchedule, st.waypoint, subtract(serviceSpans(stopSchedule, st.waypoint), hours)); setStopSel(null); }}
                            tooltip="Vehicles drive past this stop during these hours">Remove</FlatButton>
                    </div>
                );
            })()}
            {slots.legend ? createPortal(legendNode, slots.legend) : null}
            {slots.zoom ? createPortal(zoomNode, slots.zoom) : null}
            {!slots.legend && (
                <div className={styles.strip}>
                    <div className={styles.stripRow}>
                        {legendNode}
                        {zoomNode}
                        {/* The how-to, Traffic-style: behind a ? instead of a paragraph under the chart. */}
                        <Tooltip direction="up" tooltip={<div className={styles.tip}>{TIMELINE_HINTS.map((h) => <div key={h}>{h}</div>)}</div>}>
                            <div className={styles.hintsIcon}>?</div>
                        </Tooltip>
                    </div>
                </div>
            )}
            {visibleShare < 1 && (
                <div ref={trackRef} className={styles.scrollTrack}
                    onMouseDown={(e) => { if (e.target === trackRef.current) scrollTo((e.clientX - trackRef.current.getBoundingClientRect().left) / trackRef.current.getBoundingClientRect().width - visibleShare / 2); }}>
                    <div className={styles.scrollThumb}
                        style={{ width: `${visibleShare * 100}%`, left: `${scrollFraction * (1 - visibleShare) * 100}%` }}
                        onMouseDown={onThumbDown} />
                </div>
            )}
        </div>
    );
};

/** The largest empty gap in the day, or null if the day is full. */
/**
 * Bands cut to the service hours: each band is intersected with every open stretch, so a band
 * crossing closed hours is split into its open pieces, and pieces shorter than the minimum band
 * are dropped. With no service hours the bands come back unchanged. Frames of the day in and out.
 */
export const clipToService = <B extends { start: number; end: number }>(bands: B[], closed?: Closed): B[] => {
    if (!closed || closed.length === 0) return bands;
    const open = openRanges(closed).map(([a, b]) => [hoursToFrames(a), hoursToFrames(b)]);
    const out: B[] = [];
    for (const band of bands) {
        for (const [a, b] of open) {
            const start = Math.max(band.start, a);
            const end = Math.min(band.end, b);
            if (end - start >= minutesToFrames(MIN_WIDTH_MIN)) out.push({ ...band, start, end });
        }
    }
    return out.sort((x, y) => x.start - y.start);
};

/** Closed periods merged: overlapping or touching ones joined, sorted, empty ones dropped. */
export const mergeClosed = (list: ClosedPeriod[]): ClosedPeriod[] => {
    const sorted = list.filter((c) => c.end > c.start).sort((a, b) => a.start - b.start);
    const out: ClosedPeriod[] = [];
    for (const c of sorted) {
        const last = out[out.length - 1];
        if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
        else out.push({ start: c.start, end: c.end });
    }
    return out;
};

/**
 * "No service" bands retired: they are closed blocks now. Takes a band list (a line's, a
 * preset's, a rule's) and moves every Off band into `closed` — a band wrapping past midnight
 * becomes two periods — then clips the remaining bands to what is left open.
 */
export const offBandsToClosed = <B extends { start: number; end: number; mode: BandMode }>(bands: B[], closed: ClosedPeriod[]): { bands: B[]; closed: ClosedPeriod[] } => {
    const off = bands.filter((b) => b.mode === BandMode.Off);
    if (off.length === 0) return { bands, closed };
    const periods: ClosedPeriod[] = [...closed];
    for (const b of off) {
        if (b.start <= b.end) periods.push({ start: b.start, end: b.end });
        else { periods.push({ start: b.start, end: TICKS_PER_DAY }); periods.push({ start: 0, end: b.end }); }
    }
    const merged = mergeClosed(periods);
    return { bands: clipToService(bands.filter((b) => b.mode !== BandMode.Off), merged), closed: merged };
};

/** The widest free stretch for a new band, inside service hours when they are set. */
export const largestGap = (bands: Band[], closed?: Closed): { start: number; end: number } | null => {
    const sorted = [...bands].sort((a, b) => a.start - b.start);
    const open = openRanges(closed).map(([a, b]) => [hoursToFrames(a), hoursToFrames(b)]);
    let best: { start: number; end: number } | null = null;
    let cursor = 0;
    const consider = (gs: number, ge: number) => {
        for (const [a, b] of open) {
            const s = Math.max(gs, a);
            const e = Math.min(ge, b);
            if (e - s >= minutesToFrames(MIN_WIDTH_MIN) && (!best || e - s > best.end - best.start)) best = { start: s, end: e };
        }
    };
    for (const b of sorted) {
        consider(cursor, b.start);
        cursor = Math.max(cursor, b.end);
    }
    consider(cursor, TICKS_PER_DAY);
    return best;
};

export const sortBands = (bands: Band[]) => [...bands].sort((a, b) => a.start - b.start);
