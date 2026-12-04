import { useRef, useState } from "react";
import { useRem } from "cs2/utils";
import { BandMode, formatTimeOfDay, framesToMinutes, minutesToFrames, Schedule, StopStat, TICKS_PER_DAY } from "../types";
import { vanilla } from "../vanilla";
import type { TimelineView } from "./timeline";
import s from "./stop-plan.module.scss";

// The line's stops under the schedule timeline, on the same clock and zoom: one row per stop with
// two lanes — skip (TP_SkipStop: vehicles drive past) and wait (TP_LoadWait: vehicles are held
// until full enough). Each is a block of the day (start == end = all day, start > end over
// midnight), edited like the bands above: click an empty lane to add a two-hour block there, drag
// a block's edges or body, double-click it for all day (and back), right-click to remove, click
// to select it (its settings open under the timeline). While the line has Express bands those
// decide when stops are skipped: the skip lane then shows the bands and a click ticks the stop.
// Recipe as the other drag editors: plain <svg>, hit tests from the pointer, one write on release.

const DAY = TICKS_PER_DAY;
const HOUR = DAY / 24;
const SNAP = minutesToFrames(5);
const snap = (f: number) => Math.max(0, Math.min(DAY, Math.round(f / SNAP) * SNAP));

type Wait = Schedule["loadWaits"][number];
export type StopKind = "skip" | "wait";
/** Where in a row the pointer is: a lane, or the selected wait's hold / fill track. */
type Lane = StopKind | "hold" | "fill";
export interface StopSelection { kind: StopKind; waypoint: number; /** Index into skipStops / loadWaits: a stop may have several windows. */ index: number }
interface Block { start: number; end: number }

const WAIT_DEFAULTS = { minLoad: 0.8, minWait: 0, maxWait: Math.round(minutesToFrames(20)) };

/** A window as the spans it covers within the day (two when it runs over midnight). */
const spans = (b: Block): [number, number][] =>
    b.start === b.end ? [[0, DAY]] : b.start < b.end ? [[b.start, b.end]] : [[b.start, DAY], [0, b.end]];

export const StopPlan = ({ schedule, stops, view, selected, onSelect, onChange, unit = "min" }: {
    schedule: Schedule; stops: StopStat[]; view: TimelineView; unit?: string;
    selected: StopSelection | null; onSelect: (sel: StopSelection | null) => void;
    onChange: (p: Partial<Schedule>) => void;
}) => {
    const rem = useRem();
    const host = useRef<HTMLDivElement | null>(null);
    const rect = vanilla.useElementRect(host);
    const nameOf = vanilla.useNameFormat();
    // While dragging, the block being edited: kind, stop and its window.
    const [draft, setDraft] = useState<{ kind: StopKind; index: number; block: Block } | null>(null);
    const [hover, setHover] = useState<{ row: number; lane: Lane } | null>(null);
    // While dragging the hold or fill of the selected wait: its values.
    const [holdDraft, setHoldDraft] = useState<{ index: number; minWait: number; maxWait: number; minLoad: number } | null>(null);

    const skips = schedule.skipStops ?? [];
    const waits = schedule.loadWaits ?? [];
    const express = schedule.enabled ? (schedule.bands ?? []).filter((b) => b.mode === BandMode.Express) : [];
    const byBands = express.length > 0;
    /** Every window of a stop on a lane (a stop may have several, e.g. one per band from the matrix), with its index in the list. */
    const skipsOf = (wp: number): { i: number; b: Block }[] =>
        skips.map((x, i) => ({ i, wp: x.waypoint, b: draft?.kind === "skip" && draft.index === i ? draft.block : { start: x.start, end: x.end } }))
            .filter((e) => e.wp === wp);
    const waitsOf = (wp: number): { i: number; b: Wait & Block }[] =>
        waits.map((w, i) => ({
            i, wp: w.waypoint,
            b: { ...w, ...(draft?.kind === "wait" && draft.index === i ? draft.block : { start: w.start ?? 0, end: w.end ?? 0 }), ...(holdDraft && holdDraft.index === i ? holdDraft : {}) } as Wait & Block,
        })).filter((e) => e.wp === wp);

    // Geometry: the timeline's own padding and visible hours, so a block sits under the band hours it shares.
    const width = Math.max(0, rect?.width ?? 0);
    const left = view.left, plotW = Math.max(1, width - view.left - view.right);
    const x = (f: number) => left + ((f / HOUR - view.from) / Math.max(0.01, view.to - view.from)) * plotW;
    const frameAt = (px: number) => (view.from + ((px - left) / plotW) * (view.to - view.from)) * HOUR;
    const rowH = rem * 30, laneH = rem * 7, top = rem * 4;
    // The selected wait's row opens up: its hold and fill as two tracks under its lanes.
    const expanded = selected?.kind === "wait" && waits[selected.index]?.waypoint === selected.waypoint ? selected.waypoint : -1;
    const extraH = rem * 62;
    const rowTops: number[] = [];
    let acc = top;
    for (const st of stops) { rowTops.push(acc); acc += rowH + (st.waypoint === expanded ? extraH : 0); }
    const height = acc + rem * 2;
    const laneY = (i: number, lane: StopKind) => rowTops[i] + rem * 12 + (lane === "skip" ? 0 : laneH + rem * 2);
    const hit = (py: number): { row: number; lane: Lane } | null => {
        let row = -1;
        for (let i = 0; i < rowTops.length; i++) if (py >= rowTops[i]) row = i;
        if (row < 0 || py >= height - rem * 2) return null;
        const within = py - rowTops[row];
        if (within >= rowH) return stops[row].waypoint === expanded ? { row, lane: within - rowH < rem * 30 ? "hold" : "fill" } : null;
        return { row, lane: within < rem * 12 + laneH + rem * 1 ? "skip" : "wait" };
    };

    // The hold and fill tracks of the expanded row: a label column at the left, values at the right.
    const trackX0 = left + rem * 70, trackX1 = width - view.right - rem * 130;
    const trackW = Math.max(1, trackX1 - trackX0);
    const committedMax = framesToMinutes(expanded >= 0 && selected ? waits[selected.index].maxWait : 0);
    // Fixed for the drag (from the committed value), so the scale does not move under the pointer.
    const holdAxis = committedMax > 50 ? 120 : 60;
    const hx = (minutes: number) => trackX0 + (Math.min(holdAxis, minutes) / holdAxis) * trackW;
    const fx = (share: number) => trackX0 + share * trackW;
    const holdY = (i: number) => rowTops[i] + rowH + rem * 9;
    const fillY = (i: number) => rowTops[i] + rowH + rem * 39;
    const trackH = rem * 6;

    /** Replaces (index >= 0) or adds (-1) a window, or removes it (null). The written window goes last. */
    const writeSkip = (wp: number, index: number, b: Block | null) => {
        const rest = skips.filter((_, i) => i !== index);
        onChange({ skipStops: b ? [...rest, { waypoint: wp, ...b }] : rest });
    };
    const writeWait = (wp: number, index: number, b: Block | null) => {
        const rest = waits.filter((_, i) => i !== index);
        const base = waits[index] ?? waits.find((q) => q.waypoint === wp) ?? waits[0] ?? WAIT_DEFAULTS;
        onChange({ loadWaits: b ? [...rest, { waypoint: wp, minLoad: base.minLoad, minWait: base.minWait ?? 0, maxWait: base.maxWait, ...b }] : rest });
    };
    const write = (kind: StopKind, wp: number, index: number, b: Block | null) => (kind === "skip" ? writeSkip(wp, index, b) : writeWait(wp, index, b));
    /** The index the written window lands at (last): one fewer when it replaced one. */
    const landed = (kind: StopKind, replaced: boolean) => (kind === "skip" ? skips.length : waits.length) - (replaced ? 1 : 0);

    /**
     * Drags the selected wait's hold (the nearer of its shortest / longest grip, 1-minute steps;
     * shortest ≤ 60, longest 1..120, neither passes the other) or its fill (5 % steps, 5..100).
     * A press jumps the grip to the pointer, like the sliders these replace.
     */
    const dragHold = (e: React.MouseEvent, index: number, track: "hold" | "fill", box: DOMRect) => {
        const w = waits[index];
        if (!w) return;
        e.preventDefault();
        const lo0 = framesToMinutes(w.minWait ?? 0), hi0 = framesToMinutes(w.maxWait);
        const px0 = e.clientX - box.left;
        const part = track === "fill" ? "load" : Math.abs(px0 - hx(lo0)) < Math.abs(px0 - hx(hi0)) ? "min" : "max";
        let next = { index, minWait: w.minWait ?? 0, maxWait: w.maxWait, minLoad: w.minLoad };
        const apply = (clientX: number) => {
            const px = clientX - box.left;
            const c = { ...next };
            if (part === "load") {
                c.minLoad = Math.min(1, Math.max(0.05, Math.round(((px - trackX0) / trackW) / 0.05) * 0.05));
            } else {
                const m = Math.max(0, Math.round(((px - trackX0) / trackW) * holdAxis));
                if (part === "min") {
                    c.minWait = Math.round(minutesToFrames(Math.min(60, m)));
                    c.maxWait = Math.max(c.maxWait, c.minWait);
                } else {
                    c.maxWait = Math.round(minutesToFrames(Math.min(120, Math.max(1, m))));
                    c.minWait = Math.min(c.minWait, c.maxWait);
                }
            }
            next = c;
            setHoldDraft(c);
        };
        apply(e.clientX);
        const move = (ev: MouseEvent) => apply(ev.clientX);
        const up = () => {
            window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up);
            setHoldDraft(null);
            onChange({ loadWaits: waits.map((q, i) => (i === index ? { ...q, minWait: next.minWait, maxWait: next.maxWait, minLoad: next.minLoad } : q)) });
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
    };

    const lastDown = useRef({ t: 0, key: "" });
    const down = (e: React.MouseEvent) => {
        const box = (e.currentTarget as Element).getBoundingClientRect();
        const px = e.clientX - box.left, py = e.clientY - box.top;
        const h = hit(py);
        if (!h || px < left || px > width - view.right) return;
        const stop = stops[h.row];
        if ((h.lane === "hold" || h.lane === "fill") && e.button === 0 && selected) { dragHold(e, selected.index, h.lane, box); return; }
        if (h.lane === "hold" || h.lane === "fill") return;
        const wp = stop.waypoint, kind = h.lane;
        if (kind === "skip" && !stop.skippable) return;
        const f = frameAt(px);
        const grab = rem * 6;
        const all: { i: number; b: Block }[] = kind === "skip" ? skipsOf(wp) : waitsOf(wp);
        // The window under the pointer (inside it, or on one of its edges); a lone window is always "it".
        const inside = (bl: Block) => spans(bl).some(([a, z]) => (f > a && f < z) || Math.abs(px - x(a)) <= grab || Math.abs(px - x(z)) <= grab);
        const hitEntry = all.find((q) => inside(q.b)) ?? (all.length === 1 ? all[0] : undefined);
        const b = hitEntry?.b;
        const idx = hitEntry?.i ?? -1;

        if (e.button === 2) { if (b) { write(kind, wp, idx, null); if (selected?.kind === kind && selected.index === idx) onSelect(null); } return; }
        if (e.button !== 0) return;
        // Express bands decide when: a click ticks or unticks the stop.
        if (kind === "skip" && byBands) { if (all.length) onChange({ skipStops: skips.filter((q) => q.waypoint !== wp) }); else writeSkip(wp, -1, { start: 0, end: 0 }); return; }

        const key = `${kind}${wp}`;
        const t = Date.now();
        const double = t - lastDown.current.t < 400 && lastDown.current.key === key;
        lastDown.current = { t: double ? 0 : t, key };
        const twoHours = (): Block => { const st = snap(Math.min(DAY - 2 * HOUR, Math.max(0, f - HOUR))); return { start: st, end: st + 2 * HOUR }; };
        // A press on an empty part of a lane that already has windows adds another (shift: always add).
        if (!b || (e.shiftKey && !inside(b))) { write(kind, wp, -1, twoHours()); onSelect({ kind, waypoint: wp, index: landed(kind, false) }); return; }
        onSelect({ kind, waypoint: wp, index: idx });
        if (double) { write(kind, wp, idx, b.start === b.end ? twoHours() : { start: 0, end: 0 }); onSelect({ kind, waypoint: wp, index: landed(kind, true) }); return; }
        // All-day and overnight blocks are not dragged (double-click turns one into a plain window).
        if (b.start >= b.end) return;
        const part = Math.abs(px - x(b.start)) <= grab ? "start" : Math.abs(px - x(b.end)) <= grab ? "end" : "body";
        if (part === "body" && !(f > b.start && f < b.end)) {
            // Pressed beside the only block on its lane: move it there.
            const len = b.end - b.start;
            const st = snap(Math.min(DAY - len, Math.max(0, f - len / 2)));
            write(kind, wp, idx, { start: st, end: st + len });
            onSelect({ kind, waypoint: wp, index: landed(kind, true) });
            return;
        }
        e.preventDefault();
        const g = { start: b.start, end: b.end };
        let next: Block | null = null;
        const move = (ev: MouseEvent) => {
            const df = ((ev.clientX - e.clientX) / plotW) * (view.to - view.from) * HOUR;
            let st = g.start, en = g.end;
            if (part === "start") st = Math.min(snap(g.start + df), g.end - SNAP);
            else if (part === "end") en = Math.max(snap(g.end + df), g.start + SNAP);
            else { const len = g.end - g.start; st = Math.min(DAY - len, Math.max(0, snap(g.start + df))); en = st + len; }
            next = { start: st, end: en };
            setDraft({ kind, index: idx, block: next });
        };
        const up = () => {
            window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up);
            setDraft(null);
            if (next) { write(kind, wp, idx, next); onSelect({ kind, waypoint: wp, index: landed(kind, true) }); }
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
    };

    const blockRects = (b: Block, y: number, cls: string, sel: boolean, label?: string) => spans(b).map(([a, z], j) => {
        const x0 = Math.max(left, x(a)), x1 = Math.min(width - view.right, x(z));
        if (x1 <= x0) return null;
        return (
            <g key={j}>
                <rect x={x0} y={y} width={x1 - x0} height={laneH} className={cls} />
                {sel && <rect x={x0} y={y} width={x1 - x0} height={laneH} className={s.selected} />}
                {b.start < b.end && <rect x={x(a) - rem * 1.5} y={y} width={rem * 3} height={laneH} className={s.grip} />}
                {b.start < b.end && <rect x={x(z) - rem * 1.5} y={y} width={rem * 3} height={laneH} className={s.grip} />}
                {/* Selected: its exact times (inside when it fits, else just after it) — what the old settings panel showed. */}
                {sel && j === 0 ? (
                    (() => {
                        const t = `${b.start === b.end ? "all day" : `${formatTimeOfDay(b.start)}–${b.end >= DAY ? "24:00" : formatTimeOfDay(b.end)}`}${label ? `  ·  ${label}` : ""}`;
                        const inside = x1 - x0 > rem * (t.length * 5.5 + 10);
                        return <text x={inside ? x0 + rem * 5 : x1 + rem * 4} y={y + laneH - rem * 1.2} className={inside ? s.blockText : s.blockTextOut}>{t}</text>;
                    })()
                ) : label && x1 - x0 > rem * 90 && <text x={x0 + rem * 5} y={y + laneH - rem * 1.2} className={s.blockText}>{label}</text>}
            </g>
        );
    });

    return (
        <div className={s.host} ref={host} onContextMenu={(e) => e.preventDefault()}>
            {width > 0 && stops.length > 0 && (
                <svg width={width} height={height} onMouseDown={down}
                    onMouseMove={(e) => setHover(hit(e.clientY - (e.currentTarget as Element).getBoundingClientRect().top))}
                    onMouseLeave={() => setHover(null)}>
                    {/* Closed hours and Express bands, behind every row. */}
                    {(schedule.closed ?? []).map((c, k) => {
                        const x0 = Math.max(left, x(c.start)), x1 = Math.min(width - view.right, x(c.end));
                        return x1 > x0 ? <rect key={`c${k}`} x={x0} y={0} width={x1 - x0} height={height} className={s.closed} /> : null;
                    })}
                    {express.flatMap((b, k) => spans(b).map(([a, z], j) => {
                        const x0 = Math.max(left, x(a)), x1 = Math.min(width - view.right, x(z));
                        return x1 > x0 ? <rect key={`e${k}-${j}`} x={x0} y={0} width={x1 - x0} height={height} className={s.express} /> : null;
                    }))}
                    {view.pin != null && view.pin >= view.from && view.pin <= view.to && (
                        <line x1={x(view.pin * HOUR)} x2={x(view.pin * HOUR)} y1={0} y2={height} className={s.pinLine} />
                    )}
                    {Array.from({ length: 25 }, (_, hr) => hr).filter((hr) => hr >= view.from && hr <= view.to).map((hr) => (
                        <line key={hr} x1={x(hr * HOUR)} x2={x(hr * HOUR)} y1={0} y2={height} className={hr % 6 === 0 ? s.hourMajor : s.hourMinor} />
                    ))}

                    {stops.map((st, i) => {
                        const wp = st.waypoint;
                        const sks = skipsOf(wp), wts = waitsOf(wp);
                        const sk = sks[0]?.b;
                        const wt = wts.find((q) => selected?.kind === "wait" && q.i === selected.index)?.b ?? wts[0]?.b;
                        const rowTop = rowTops[i];
                        const hov = hover?.row === i;
                        const laneHint = !hov ? "" : hover!.lane === "skip" ? (st.skippable ? "  — skip lane" : "  — cannot be skipped")
                            : hover!.lane === "wait" ? "  — wait lane" : hover!.lane === "hold" ? "  — drag the hold" : "  — drag the fill";
                        const selSkip = (k: number) => selected?.kind === "skip" && selected.index === k;
                        const selWait = (k: number) => selected?.kind === "wait" && selected.index === k;
                        const waitLabel = wt ? `${Math.round(framesToMinutes(wt.minWait ?? 0))}–${Math.round(framesToMinutes(wt.maxWait))} min · ${Math.round(wt.minLoad * 100)}%` : undefined;
                        return (
                            <g key={wp}>
                                {hov && <rect x={left} y={rowTop} width={plotW} height={rowH} className={s.hoverRow} />}
                                <line x1={left} x2={width - view.right} y1={rowTop + rowH} y2={rowTop + rowH} className={s.rowLine} />
                                <text x={left + rem * 3} y={rowTop + rem * 10} className={sk || wt ? s.stopOn : s.stop}>
                                    {`${clip(nameOf(st.name), 34)}${st.skippedNow ? "  · skipped now" : ""}${laneHint}`}
                                </text>
                                {/* The skip lane: its own window, or the Express bands when they decide. */}
                                {!st.skippable
                                    ? <rect x={left} y={laneY(i, "skip")} width={plotW} height={laneH} className={s.laneOff} />
                                    : <rect x={left} y={laneY(i, "skip")} width={plotW} height={laneH} className={s.lane} />}
                                {sk && (byBands
                                    ? express.flatMap((b) => blockRects({ start: b.start, end: b.end }, laneY(i, "skip"), s.skip, false))
                                    : sks.flatMap((q) => blockRects(q.b, laneY(i, "skip"), s.skip, selSkip(q.i))))}
                                <rect x={left} y={laneY(i, "wait")} width={plotW} height={laneH} className={s.lane} />
                                {wts.flatMap((q) => blockRects(q.b, laneY(i, "wait"), s.wait, selWait(q.i), q.b === wt ? waitLabel : undefined))}
                                {sk && wt && <circle cx={left - rem * 5} cy={rowTop + rowH / 2} r={rem * 2.5} className={s.clash} />}

                                {/* The selected wait, opened up: the hold on a minutes track (solid =
                                    always waits, light = waits until full enough) and the fill needed
                                    to leave early on a % track. Both drag. */}
                                {wp === expanded && wt && (() => {
                                    const lo = framesToMinutes(wt.minWait ?? 0), hi = framesToMinutes(wt.maxWait);
                                    const hy = holdY(i), fy = fillY(i), mid = trackH / 2;
                                    const holdTicks = Array.from({ length: holdAxis / 10 + 1 }, (_, k) => k * 10);
                                    return (
                                        <g>
                                            <rect x={left} y={rowTop + rowH} width={plotW} height={extraH} className={s.panel} />
                                            <text x={left + rem * 6} y={hy + mid + rem * 4} className={s.trackLabel}>Hold</text>
                                            <rect x={trackX0} y={hy} width={trackW} height={trackH} className={s.track} />
                                            {holdTicks.map((m) => (
                                                <g key={m}>
                                                    <line x1={hx(m)} x2={hx(m)} y1={hy + trackH} y2={hy + trackH + rem * 3} className={s.tick} />
                                                    <text x={hx(m)} y={hy + trackH + rem * 14} textAnchor="middle" className={s.tickLabel}>{`${m}`}</text>
                                                </g>
                                            ))}
                                            {lo > 0 && <rect x={hx(0)} y={hy} width={Math.max(0, hx(lo) - hx(0))} height={trackH} className={s.holdFixed} />}
                                            <rect x={hx(lo)} y={hy} width={Math.max(0, hx(hi) - hx(lo))} height={trackH} className={s.holdLoad} />
                                            <circle cx={hx(lo)} cy={hy + mid} r={rem * 5.5} className={s.knob} />
                                            <circle cx={hx(hi)} cy={hy + mid} r={rem * 5.5} className={s.knob} />
                                            <text x={width - view.right - rem * 4} y={hy + mid + rem * 4} textAnchor="end" className={s.trackValue}>
                                                {`hold ${Math.round(lo)}–${Math.round(hi)} ${unit}`}
                                            </text>

                                            <text x={left + rem * 6} y={fy + mid + rem * 4} className={s.trackLabel}>Fill</text>
                                            <rect x={trackX0} y={fy} width={trackW} height={trackH} className={s.track} />
                                            <rect x={fx(0)} y={fy} width={Math.max(0, fx(wt.minLoad) - fx(0))} height={trackH} className={s.fill} />
                                            {[0, 0.25, 0.5, 0.75, 1].map((v) => (
                                                <g key={v}>
                                                    <line x1={fx(v)} x2={fx(v)} y1={fy + trackH} y2={fy + trackH + rem * 3} className={s.tick} />
                                                    <text x={fx(v)} y={fy + trackH + rem * 14} textAnchor="middle" className={s.tickLabel}>{`${v * 100}%`}</text>
                                                </g>
                                            ))}
                                            <circle cx={fx(wt.minLoad)} cy={fy + mid} r={rem * 5.5} className={s.knob} />
                                            <text x={width - view.right - rem * 4} y={fy + mid + rem * 4} textAnchor="end" className={s.trackValue}>{`leave at ${Math.round(wt.minLoad * 100)}% full`}</text>
                                        </g>
                                    );
                                })()}
                            </g>
                        );
                    })}
                </svg>
            )}
        </div>
    );
};

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
