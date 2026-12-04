import { useRef, useState } from "react";
import { useRem } from "cs2/utils";
import { setSchedule } from "../bindings";
import { Band, BandMode, formatTimeOfDay, HourSample, LineStats, minutesToSeconds, Schedule, secondsToMinutes, TICKS_PER_DAY } from "../types";
import { vanilla } from "../vanilla";
import s from "./live-view.module.scss";

// The Live view, our Ghost: for a line whose fleet follows a target, each hour's typical measured
// value against the band's target range, coloured by whether it landed inside, and under it the
// fleet that took. The target lines drag up and down; one write on release. One svg, hit-tested
// from the pointer: Gameface does not hit-test inside an SVG.

const HOURS = 24;
const HOUR = TICKS_PER_DAY / HOURS;
const PERCENT = 100;
const LABEL_REM = 90, SUMMARY_REM = 170, HEADER_REM = 34, MEASURE_REM = 130, FLEET_REM = 60, AXIS_REM = 22, GAP_REM = 8;
const TOTAL_REM = HEADER_REM + MEASURE_REM + GAP_REM + FLEET_REM + AXIS_REM;
const GRAB_REM = 6;
const LOAD_SCALE = 1.25;
const LOAD_STEP = 0.05;
const WAIT_STEP_MIN = 1;
const WAIT_HEADROOM = 1.5;
const MIN_WAIT_SCALE_S = 60;

/** The modes the view can judge: what is measured, on what scale, in which units. */
interface Target {
    name: string;
    lo: number; hi: number;
    /** Top of the scale, in the measure's units. */
    scale: number;
    step: number;
    measure: (h: HourSample) => number;
    show: (v: number) => string;
    /** Writes the two limits back. FollowDemand has one aim: both lines are that one value. */
    write: (lo: number, hi: number) => Partial<Band>;
}

const pct = (v: number) => `${Math.round(v * PERCENT)}%`;
const mins = (v: number) => `${Math.round(secondsToMinutes(v))} min`;

export const targetOf = (b: Band, history: readonly HourSample[]): Target | null => {
    const load = (name: string, lo: number, hi: number): Target => ({
        name, lo, hi, scale: LOAD_SCALE, step: LOAD_STEP, measure: (h) => h.load, show: pct,
        write: (a, z) => ({ loadMin: a, loadMax: z }),
    });
    switch (b.mode) {
        case BandMode.TargetLoad: return load("Load", b.loadMin ?? 0.5, b.loadMax ?? 0.85);
        case BandMode.CrowdingCap: return load("Load", b.loadMin ?? 0.5, b.loadMax ?? 0.9);
        case BandMode.FollowDemand: {
            const aim = b.value ?? 0.7;
            return { ...load("Load", aim, aim), write: (a) => ({ value: a }) };
        }
        case BandMode.TargetWait: {
            const lo = b.loadMin ?? 0, hi = b.loadMax ?? 0;
            const top = Math.max(MIN_WAIT_SCALE_S, hi * WAIT_HEADROOM, ...history.filter((h) => h.samples > 0).map((h) => h.wait));
            return {
                name: "Wait", lo, hi, scale: top, step: minutesToSeconds(WAIT_STEP_MIN), measure: (h) => h.wait, show: mins,
                write: (a, z) => ({ loadMin: a, loadMax: z }),
            };
        }
        default: return null;
    }
};

/** True if the line has a band this view can judge. */
export const hasLiveTargets = (sc: Schedule, history: readonly HourSample[]) => (sc.bands ?? []).some((b) => targetOf(b, history) !== null);

type Status = "in" | "over" | "under" | "none";
const statusOf = (t: Target, v: number): Status => (v > t.hi ? "over" : v < t.lo ? "under" : "in");

export const LiveView = ({ schedule, stats, now }: { readonly schedule: Schedule; readonly stats: LineStats; readonly now?: number }): JSX.Element => {
    const rem = useRem();
    const host = useRef<HTMLDivElement | null>(null);
    const rect = vanilla.useElementRect(host);
    const FloatingMouseTooltip = vanilla.FloatingMouseTooltip;
    const [hoverHour, setHoverHour] = useState<number | null>(null);
    const [draft, setDraft] = useState<{ band: number; lo: number; hi: number } | null>(null);

    const history = stats.history ?? [];
    const bands = schedule.bands ?? [];
    const width = rect?.width ?? 0;
    const left = rem * LABEL_REM, plotW = Math.max(1, width - left - rem * SUMMARY_REM);
    const x = (frames: number) => left + (frames / TICKS_PER_DAY) * plotW;
    const hx = (hr: number) => x(hr * HOUR);
    const measureTop = rem * HEADER_REM, measureH = rem * MEASURE_REM;
    const fleetTop = measureTop + measureH + rem * GAP_REM, fleetH = rem * FLEET_REM;
    const axisY = fleetTop + fleetH;

    const targetAt = (i: number): Target | null => {
        const t = targetOf(bands[i], history);
        return t && draft?.band === i ? { ...t, lo: draft.lo, hi: draft.hi } : t;
    };
    const vy = (t: Target, v: number) => measureTop + measureH - measureH * Math.min(1, v / t.scale);
    const bandOfHour = (hr: number) => bands.findIndex((b) => (hr + 0.5) * HOUR >= b.start && (hr + 0.5) * HOUR < b.end);

    const rows = history.map((h, hr) => {
        const i = bandOfHour(hr);
        const t = i >= 0 ? targetAt(i) : null;
        const value = t ? t.measure(h) : h.load;
        return { h, hr, i, t, value, status: (!t || h.samples === 0 ? "none" : statusOf(t, value)) as Status };
    });
    const judged = rows.filter((r) => r.status !== "none");
    const count = (st: Status) => judged.filter((r) => r.status === st).length;
    const fleets = history.filter((h) => h.samples > 0).map((h) => h.fleet ?? 0);
    const maxFleet = Math.max(1, stats.fleet, ...fleets);

    const startDrag = (e: React.MouseEvent) => {
        if (e.button !== 0) return;
        const box = (e.currentTarget as Element).getBoundingClientRect();
        const px = e.clientX - box.left, py = e.clientY - box.top;
        const frame = ((px - left) / plotW) * TICKS_PER_DAY;
        const i = bands.findIndex((b) => frame >= b.start && frame < b.end);
        const t = i >= 0 ? targetOf(bands[i], history) : null;
        if (!t) return;
        const dLo = Math.abs(py - vy(t, t.lo)), dHi = Math.abs(py - vy(t, t.hi));
        if (Math.min(dLo, dHi) > rem * GRAB_REM) return;
        e.preventDefault();
        const single = t.lo === t.hi;
        const grabHi = dHi <= dLo;
        let next = { band: i, lo: t.lo, hi: t.hi };
        const move = (ev: MouseEvent) => {
            const raw = ((measureTop + measureH - (ev.clientY - box.top)) / measureH) * t.scale;
            const v = Math.max(0, Math.min(t.scale, Math.round(raw / t.step) * t.step));
            if (single) next = { band: i, lo: v, hi: v };
            else if (grabHi) next = { band: i, lo: next.lo, hi: Math.max(v, next.lo + t.step) };
            else next = { band: i, lo: Math.min(v, next.hi - t.step), hi: next.hi };
            setDraft(next);
        };
        const up = () => {
            document.removeEventListener("mousemove", move);
            document.removeEventListener("mouseup", up);
            setDraft(null);
            if (next.lo !== t.lo || next.hi !== t.hi) {
                setSchedule({ ...schedule, bands: bands.map((b, k) => (k === i ? { ...b, ...t.write(next.lo, next.hi) } : b)) });
            }
        };
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", up);
    };

    const tipRow = hoverHour !== null ? rows[hoverHour] : null;
    const statusText: Record<Status, string> = { in: "In range", over: "Above the range", under: "Below the range", none: "No target" };
    const barClass: Record<Status, string> = { in: s.barIn, over: s.barOver, under: s.barUnder, none: s.barNone };

    return (
        <div className={s.host} ref={host} onContextMenu={(e) => e.preventDefault()}>
            {width > 0 && (
                <svg width={width} height={rem * TOTAL_REM} onMouseDown={startDrag}
                    onMouseMove={(e) => {
                        const px = e.clientX - (e.currentTarget as Element).getBoundingClientRect().left;
                        const hr = Math.floor(((px - left) / plotW) * HOURS);
                        setHoverHour(hr >= 0 && hr < HOURS ? hr : null);
                    }}
                    onMouseLeave={() => setHoverHour(null)}>
                    <rect className={s.well} x={left} y={measureTop} width={plotW} height={axisY - measureTop} />
                    <text className={s.rowLabel} x={rem * 4} y={measureTop + rem * 14}>Measured</text>
                    <text className={s.rowLabel} x={rem * 4} y={fleetTop + rem * 14}>Fleet</text>

                    {/* Bands: header, boundary, and the target as a shaded range with two drag lines. */}
                    {bands.map((b, i) => {
                        const x0 = x(b.start), x1 = x(b.end);
                        const t = targetAt(i);
                        return (
                            <g key={i}>
                                <line className={s.boundary} x1={x0} x2={x0} y1={rem * 2} y2={axisY} />
                                <line className={s.boundary} x1={x1} x2={x1} y1={rem * 2} y2={axisY} />
                                <text className={s.head} x={x0 + rem * 4} y={rem * 14}>{`B${i + 1}`}</text>
                                {t && x1 - x0 > rem * 90 && (
                                    <text className={s.headSub} x={x0 + rem * 4} y={rem * 28}>{t.lo === t.hi ? `${t.name} aim ${t.show(t.hi)}` : `${t.name} ${t.show(t.lo)}–${t.show(t.hi)}`}</text>
                                )}
                                {t && <rect className={s.range} x={x0} width={x1 - x0} y={vy(t, t.hi)} height={Math.max(1, vy(t, t.lo) - vy(t, t.hi))} />}
                            </g>
                        );
                    })}

                    {/* Each hour's measured value, and the fleet behind it. */}
                    {rows.map((r) => {
                        if (r.h.samples === 0) return null;
                        const x0 = hx(r.hr) + rem, w = Math.max(1, hx(r.hr + 1) - hx(r.hr) - rem * 2);
                        const y = r.t ? vy(r.t, r.value) : measureTop + measureH - measureH * Math.min(1, r.value / LOAD_SCALE);
                        const fleet = r.h.fleet ?? 0;
                        const fh = fleetH * (fleet / maxFleet);
                        return (
                            <g key={r.hr}>
                                <rect className={barClass[r.status]} x={x0} y={y} width={w} height={Math.max(1, measureTop + measureH - y)} />
                                <rect className={s.barFleet} x={x0} y={fleetTop + fleetH - fh} width={w} height={Math.max(1, fh)} />
                                {w > rem * 16 && <text className={s.fleetText} x={x0 + w / 2} y={fleetTop + fleetH - rem * 3} textAnchor="middle">{`${Math.round(fleet)}`}</text>}
                            </g>
                        );
                    })}

                    {/* The drag lines go on top of the bars. */}
                    {bands.map((b, i) => {
                        const t = targetAt(i);
                        if (!t) return null;
                        const lines = t.lo === t.hi ? [t.hi] : [t.lo, t.hi];
                        return lines.map((v, k) => (
                            <path key={`${i}-${k}`} className={draft?.band === i ? s.lineActive : s.line} d={`M${x(b.start)},${vy(t, v)} L${x(b.end)},${vy(t, v)}`} />
                        ));
                    })}

                    {now !== undefined && <line className={s.now} x1={x(now)} x2={x(now)} y1={measureTop} y2={axisY} />}
                    {[0, 3, 6, 9, 12, 15, 18, 21].map((hr) => (
                        <text key={hr} className={s.axis} x={hx(hr)} y={axisY + rem * 15}>{formatTimeOfDay(hr * HOUR)}</text>
                    ))}

                    {/* The day, Ghost's summary column. */}
                    <text className={s.summaryHead} x={width - rem * 2} y={measureTop + rem * 12} textAnchor="end">Typical day</text>
                    <text className={s.summaryIn} x={width - rem * 2} y={measureTop + rem * 32} textAnchor="end">{`In range ${count("in")}h`}</text>
                    <text className={s.summaryOver} x={width - rem * 2} y={measureTop + rem * 50} textAnchor="end">{`Above ${count("over")}h`}</text>
                    <text className={s.summaryUnder} x={width - rem * 2} y={measureTop + rem * 68} textAnchor="end">{`Below ${count("under")}h`}</text>
                    <text className={s.summaryText} x={width - rem * 2} y={fleetTop + rem * 14} textAnchor="end">{fleets.length ? `${Math.round(Math.min(...fleets))}–${Math.round(Math.max(...fleets))} veh` : "Not measured"}</text>
                    <text className={stats.notEnoughVehicles ? s.summaryUnder : s.summaryText} x={width - rem * 2} y={fleetTop + rem * 32} textAnchor="end">{`Now ${stats.fleet}/${stats.target}`}</text>
                </svg>
            )}
            {judged.length === 0 && <div className={s.empty}>No measurements for these hours yet: they build up as the line runs.</div>}
            <FloatingMouseTooltip screenSpacePosition alwaysVisible disabled={!tipRow || !!draft} tooltip={tipRow ? (
                <div className={s.tip}>
                    <div className={s.tipTitle}>{`${formatTimeOfDay(tipRow.hr * HOUR)}${tipRow.i >= 0 ? ` · B${tipRow.i + 1}` : ""}`}</div>
                    {tipRow.h.samples === 0 ? <div>Not measured yet</div> : <>
                        {tipRow.t && <div>{`${tipRow.t.name} ${tipRow.t.show(tipRow.value)}, target ${tipRow.t.lo === tipRow.t.hi ? tipRow.t.show(tipRow.t.hi) : `${tipRow.t.show(tipRow.t.lo)}–${tipRow.t.show(tipRow.t.hi)}`}`}</div>}
                        <div>{statusText[tipRow.status]}</div>
                        <div>{`Typically ${Math.round(tipRow.h.fleet ?? 0)} vehicles`}</div>
                    </>}
                    {tipRow.t && <div className={s.tipHint}>Drag a target line up or down</div>}
                </div>
            ) : null} />
        </div>
    );
};
