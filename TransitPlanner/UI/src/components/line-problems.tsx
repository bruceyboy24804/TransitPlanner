import { useEffect, useMemo, useRef, useState } from "react";
import classNames from "classnames";
import { useValue } from "cs2/api";
import { useRem } from "cs2/utils";
import { Tooltip } from "cs2/ui";
import { dispatchClear, dispatchHold, goTo, recorder$, timeOfDay$, watchRecorder } from "../bindings";
import { sameEntity, DepartureBoard, DepartureStatus, formatDuration, formatTimeOfDay, framesToMinutes, minutesToFrames, simSecondsToFrames, TICKS_PER_DAY } from "../types";
import { vanilla } from "../vanilla";
import s from "./line-problems.module.scss";

// The Dispatch view's Spacing: one bar of the loop with the gaps between buses coloured (Traffic's
// RowBar style), the spacing grade / Excess Wait Time / on-time share, recent headways at the
// departure stop and the contour grid. The problem cards were removed at the user's request.
// From the departures board (TP_PlannerUISystem.Departures.cs).

const MINUTE = minutesToFrames(1);
/**
 * The industry's classification (Swiftly / Capital Metro; the FTA's headway ratio): a headway under
 * half the scheduled one is BUNCHED, over one and a half times it is GAPPED, in between on time.
 */
let BUNCHED = 0.5, GAPPED = 1.5;
/** The two threshold sets the player can pick (Capital Metro's pilot; Swiftly's default). Remembered while the game runs. */
const LIMITS: { id: string; label: string; tip: string; bunched: number; gapped: number }[] = [
    { id: "wide", label: "50% / 150%", tip: "Bunched under half the target, gapped over one and a half times it (Capital Metro's pilot)", bunched: 0.5, gapped: 1.5 },
    { id: "tight", label: "75% / 125%", tip: "Bunched under three quarters of the target, gapped over a quarter more (Swiftly's default)", bunched: 0.75, gapped: 1.25 },
];
let limitId = "wide";
const DAY = TICKS_PER_DAY;
/** Statuses that mean the bus is standing longer than it has to. */
const HELD = new Set([DepartureStatus.HeldTimetable, DepartureStatus.HeldTimingPoint, DepartureStatus.WaitingForLoad, DepartureStatus.Held, DepartureStatus.HeldByDispatcher]);
/** TCQSM headway-adherence grades by coefficient of variation (A ≤ 0.21 … F > 0.74). */
const gradeOf = (cv: number) => (cv <= 0.21 ? "A" : cv <= 0.30 ? "B" : cv <= 0.39 ? "C" : cv <= 0.52 ? "D" : cv <= 0.74 ? "E" : "F");
/**
 * Excess Wait Time (TfL) and the regularity grade of a set of gaps against the target: riders
 * turning up at random wait Σh² / (2·Σh); evenly spaced they would wait half the target.
 */
const spacingOf = (hs: number[], target: number) => {
    if (hs.length < 2 || target <= 0) return null;
    const sum = hs.reduce((a, h) => a + h, 0), sq = hs.reduce((a, h) => a + h * h, 0);
    const cv = Math.sqrt(hs.reduce((a, h) => a + (h - target) * (h - target), 0) / hs.length) / target;
    return { excess: Math.max(0, framesToMinutes(sq / (2 * sum) - target / 2)), grade: gradeOf(cv) };
};

export const LineProblems = ({ board }: { board: DepartureBoard }) => {
    const rem = useRem();
    const nameOf = vanilla.useNameFormat() as (n: any) => string;
    const liveNow = useValue(timeOfDay$.binding);
    const host = useRef<HTMLDivElement | null>(null);
    const rect = vanilla.useElementRect(host);
    const target = simSecondsToFrames(board.headway);
    const tMin = Math.round(framesToMinutes(target));
    const busName = (i: number) => `${nameOf(board.vehicles[i]?.name)} ${i + 1}`;
    const stopName = (si: number) => (si >= 0 && si < board.stops.length ? nameOf(board.stops[si].name) : "");

    // Each running bus and the time gap to the one ahead, at the leader's next stop.
    const callAt = (si: number, vi: number) => board.stops[si]?.calls.find((k) => k.vehicle === vi);
    const gaps = useMemo(() => {
        const list = board.vehicles.map((v, i) => ({ v, i })).filter(({ v }) => v.status !== DepartureStatus.Returning && v.stop >= 0)
            .sort((a, b) => a.v.progress - b.v.progress);
        return list.map((a, k) => {
            const lead = list[(k + 1) % list.length];
            if (!lead || lead.i === a.i) return null;
            const ca = callAt(lead.v.stop, a.i), cb = callAt(lead.v.stop, lead.i);
            return { follower: a.i, leader: lead.i, gap: ca && cb ? ca.expected - cb.expected : NaN };
        }).filter((g): g is { follower: number; leader: number; gap: number } => !!g);
    }, [board]);



    // --- The cycle rows: Traffic's GhostChart for the loop. One loop is one cycle (wrapping at the
    // first stop), buses are the runs, the gaps between them the reds; one row now and one per
    // forecast step, the longest gap measured on each, a min/max table on the right. ---
    const w = Math.max(0, (rect?.width ?? 0) - rem * 24);
    const n = Math.max(1, board.stops.length);
    const labelW = rem * 52, tableW = rem * 130;
    // Stops spaced by planned time, not count: each leg's length is the median of the buses'
    // expected time between its two stops (equal legs where nothing is known).
    const cum = useMemo(() => {
        const legs = board.stops.map((_, k) => {
            const next = (k + 1) % n;
            const ts = board.vehicles.map((_, vi) => {
                const a = callAt(k, vi), b = callAt(next, vi);
                return a && b && b.expected > a.expected ? b.expected - a.expected : NaN;
            }).filter((x) => isFinite(x)).sort((a, b) => a - b);
            return ts.length ? ts[Math.floor(ts.length / 2)] : NaN;
        });
        const known = legs.filter((x) => isFinite(x));
        const fill = known.length ? known.reduce((a, x) => a + x, 0) / known.length : 1;
        const out = [0];
        legs.forEach((l) => out.push(out[out.length - 1] + (isFinite(l) ? Math.max(l, fill * 0.15) : fill)));
        return out;
    }, [board]);
    /** Stop units (k + fraction of leg k) → share of the loop's time. */
    const share01 = (p: number) => {
        const k = Math.max(0, Math.min(n - 1, Math.floor(p)));
        const at = cum[k] + (p - k) * ((cum[k + 1] ?? cum[k]) - cum[k]);
        return at / (cum[n] || 1);
    };
    const bx = (p: number) => labelW + rem * 6 + (p >= n ? 1 : share01(p)) * Math.max(1, w - labelW - tableW - rem * 18);
    const topY = rem * 26, rowH = rem * 34, trackH = rem * 12, nowH = rem * 52;
    /** Row centres: the now row is taller, so its bus tags, holds and waiting bars fit under it. */
    const rowY = (r: number) => (r === 0 ? topY + rem * 17 : topY + nowH + (r - 1) * rowH + rowH / 2);
    const rowTop = (r: number) => (r === 0 ? topY : topY + nowH + (r - 1) * rowH);
    const rowHeight = (r: number) => (r === 0 ? nowH : rowH);
    const barHost = useRef<HTMLDivElement | null>(null);
    const [hoverBus, setHoverBus] = useState(-1);
    const [hoverRow, setHoverRow] = useState(-1);
    const [limit, setLimitState] = useState(limitId);
    const setLimit = (id: string) => {
        const l = LIMITS.find((x) => x.id === id) ?? LIMITS[0];
        limitId = l.id; BUNCHED = l.bunched; GAPPED = l.gapped; setLimitState(l.id);
    };
    /** The suggested hold for a long gap: the bus ahead of it, by half the excess, at its next stop. */
    const holdFor = (leader: number, gap: number) => {
        const v = board.vehicles[leader];
        if (!v || v.stop < 0 || target <= 0 || gap <= target) return null;
        const c = callAt(v.stop, leader);
        if (!c || c.passes) return null;
        const minutes = Math.round(framesToMinutes((gap - target) / 2));
        if (minutes < 1) return null;
        return { vehicle: leader, waypoint: board.stops[v.stop].waypoint, until: c.expected + minutes * MINUTE, minutes };
    };
    /** The clickable "hold" pill on the now row, recorded while drawing for the click hit-test. */
    const holdBox = useRef<{ x: number; y: number; w: number; h: number; hold: NonNullable<ReturnType<typeof holdFor>> } | null>(null);
    const tone = (gap: number) => (!isFinite(gap) ? s.segUnknown : gap < target * BUNCHED ? s.segBad : gap > target * GAPPED ? s.segWarn : s.segOk);
    const since = ((liveNow - board.now) % DAY + DAY) % DAY;

    // Where each bus would be if they were evenly spaced: from the first bus round the loop, one
    // equal share apart, matched to the buses in order (a ghost, joined to its bus by a line).
    const running = board.vehicles.map((v, i) => ({ v, i })).filter(({ v }) => v.status !== DepartureStatus.Returning && v.stop >= 0)
        .sort((a, b) => a.v.progress - b.v.progress);
    // The even pattern is placed where it fits the buses best (the mean offset), so a bus that is
    // fine sits on its ghost and only the ones out of place get a long line.
    const share = n / Math.max(1, running.length);
    const offset = running.length ? running.reduce((a, { v }, k) => a + (v.progress - k * share), 0) / running.length : 0;
    const ghosts = running.map(({ v, i }, k) => ({ i, at: v.progress, ghost: (((offset + k * share) % n) + n) % n }));

    /**
     * Where bus `vi` will be `t` frames from now, in stop units: its expected departures from the
     * board's forward walk (one loop per bus), unwrapped so they only increase, interpolated.
     * Null past the end of its forecast.
     */
    const posAt = (vi: number, t: number): number | null => {
        const v = board.vehicles[vi];
        if (t <= 0) return v.progress;
        const calls = board.stops.map((st, k) => ({ k, c: st.calls.find((c) => c.vehicle === vi && !c.passes) }))
            .filter((x): x is { k: number; c: NonNullable<typeof x.c> } => !!x.c && x.c.expected > 0)
            .sort((a, b) => a.c.expected - b.c.expected);
        let prevT = 0, prevP = v.progress;
        for (const { k, c } of calls) {
            let p = k;
            while (p <= prevP) p += n;
            if (t <= c.expected) return (prevP + ((t - prevT) / Math.max(1, c.expected - prevT)) * (p - prevP)) % n;
            prevT = c.expected; prevP = p;
        }
        return null;
    };
    /** A row: bus positions at `t` and the gaps between them (in frames, from the share of the loop). */
    const rowAt = (t: number) => {
        const buses = running.map(({ i }) => ({ i, p: posAt(i, t) }))
            .filter((b): b is { i: number; p: number } => b.p !== null).sort((a, b) => a.p - b.p);
        const loop = target * Math.max(1, buses.length);
        const rowGaps = buses.map((b, k) => {
            const lead = buses[(k + 1) % buses.length];
            const d = ((lead.p - b.p) % n + n) % n || (buses.length === 1 ? n : 0);
            // The real gap (expected calls at the leader's next stop) where we have it, now.
            const real = t === 0 ? gaps.find((g) => g.follower === b.i && g.leader === lead.i) : undefined;
            return { follower: b.i, leader: lead.i, from: b.p, to: lead.p, gap: real && isFinite(real.gap) ? real.gap : (d / n) * loop };
        });
        return { buses, gaps: buses.length > 1 ? rowGaps : [] };
    };
    const STEPS = [0, 15, 30];
    const rows = useMemo(() => STEPS.map((m) => ({ m, ...rowAt(m * MINUTE) })), [board, gaps]);
    /** Dot fill by how full the bus is: dim when empty, bright, then red at 90 % and over. */
    const loadFill = (v: typeof board.vehicles[number]) => {
        const l = v.capacity > 0 ? Math.min(1, v.riders / v.capacity) : 0;
        return l >= 0.9 ? "rgb(240, 95, 80)" : `rgba(235, 240, 248, ${(0.25 + 0.75 * l).toFixed(2)})`;
    };

    // Recent headways at the departure stop (else the stop with the most logged departures).
    // The departure log is only read while something watches it (this view, now the findings are gone).
    useEffect(() => { watchRecorder(true); return () => watchRecorder(false); }, []);
    const recorder = useValue(recorder$.binding);
    const logged = recorder.valid && sameEntity(recorder.entity, board.entity) ? recorder : null;
    const recentStop = (() => {
        if (!logged) return -1;
        const anchor = logged.stops.findIndex((st) => st.anchor);
        if (anchor >= 0) return anchor;
        const counts = logged.stops.map((_, k) => logged.entries.filter((e) => e.stop === k).length);
        return counts.indexOf(Math.max(0, ...counts));
    })();

    // Excess Wait Time (TfL's measure for frequent services): riders turning up at random wait on
    // average Σh² / (2·Σh) for headways h; with even spacing they would wait half the target. The
    // difference is how much longer they wait because the buses are uneven — a gap costs far more
    // than bunching saves, because more riders arrive during a long gap.
    const ewt = (() => {
        if (!logged || recentStop < 0 || target <= 0) return null;
        const deps = logged.entries.filter((e) => e.stop === recentStop).map((e) => e.depart).sort((a, b) => a - b);
        const hs = deps.slice(1).map((d, k) => d - deps[k]).filter((h) => h > 0).slice(-24);
        if (hs.length < 3) return null;
        const sum = hs.reduce((a, h) => a + h, 0), sq = hs.reduce((a, h) => a + h * h, 0);
        const actual = framesToMinutes(sq / (2 * sum)), scheduled = framesToMinutes(target / 2);
        // Headway regularity as the TCQSM grades it: the spread of headway deviations from the
        // target ÷ the target (coefficient of variation), A "like clockwork" … F "most bunched".
        const cv = Math.sqrt(hs.reduce((a, h) => a + (h - target) * (h - target), 0) / hs.length) / target;
        const grade = cv <= 0.21 ? "A" : cv <= 0.30 ? "B" : cv <= 0.39 ? "C" : cv <= 0.52 ? "D" : cv <= 0.74 ? "E" : "F";
        return { actual, scheduled, excess: Math.max(0, actual - scheduled), stop: nameOf(logged.stops[recentStop].name), cv, grade };
    })();
    const gradeText: Record<string, string> = { A: "like clockwork", B: "a little uneven", C: "uneven", D: "irregular", E: "very irregular", F: "most buses bunched" };

    // Infrequent lines (fewer than 5 buses an hour) are judged on punctuality instead, as TfL does:
    // the share of timed departures no more than 1 min early and 5 min late — the most common US
    // definition. Riders on such lines time their arrival to the timetable, so spacing matters less.
    const frequent = tMin > 0 && tMin <= 12;
    const onTime = (() => {
        if (!logged) return null;
        const timed = logged.entries.filter((e) => e.hasScheduled).slice(-40);
        if (timed.length < 3) return null;
        const ok = timed.filter((e) => { const m = framesToMinutes(e.depart - e.scheduled); return m >= -1 && m <= 5; }).length;
        return { share: ok / timed.length, n: timed.length };
    })();

    return (
        <div className={s.host} ref={host}>
            <div className={s.head}>
                <div className={s.title}>Spacing</div>
                <div className={s.clock}>{formatTimeOfDay(board.now + (since < DAY / 2 ? since : 0))}</div>
                <div className={s.summary}>{`every ${formatDuration(board.headway)} · ${board.vehicles.length} buses`}</div>
                <div className={s.grow} />
            </div>
            {/* The grade on every line: on-time can read 100 % while buses run a minute apart. */}
            {ewt && (
                <div className={s.grade}>
                    <div className={classNames(s.gradeLetter, s[`grade_${ewt.grade}`])}>{ewt.grade}</div>
                    <div className={s.gradeText}>
                        <div>{`Spacing ${gradeText[ewt.grade]}`}</div>
                        <div className={s.ewtSub}>{`grade from how much the gaps vary (${ewt.cv.toFixed(2)} of the target; A ≤ 0.21 … F ≥ 0.75)`}</div>
                    </div>
                </div>
            )}
            {frequent && ewt && (
                <div className={s.ewt}>
                    <div className={ewt.excess >= 1 ? s.ewtBad : s.ewtOk}>
                        {ewt.excess >= 1 ? `Riders wait about ${Math.round(ewt.excess)} min longer than they should` : "Riders wait about as long as the timetable promises"}
                    </div>
                    <div className={s.ewtSub}>{`at ${ewt.stop}: average wait ${Math.round(ewt.actual)} min, ${Math.round(ewt.scheduled)} min if evenly spaced (Excess Wait Time, from the recent departures)`}</div>
                </div>
            )}
            {onTime && (
                <div className={s.ewt}>
                    <div className={onTime.share >= 0.8 ? s.ewtOk : s.ewtBad}>{`${Math.round(onTime.share * 100)}% of timed departures on time`}</div>
                    <div className={s.ewtSub}>{`at timed stops: no more than 1 min early or 5 min late, over the last ${onTime.n}${frequent ? " — on a frequent line riders go by the spacing above more than by this" : ""}`}</div>
                </div>
            )}

            {w > 0 && (() => {
                const bottom = rowTop(rows.length);
                const H = bottom + rem * 20;
                const mins = (f: number) => Math.round(framesToMinutes(f));
                const tableX = w - tableW;
                const col = { wait: tableX + rem * 78, grade: w - rem * 14 };
                const maxWaiting = Math.max(1, ...board.stops.map((st) => st.waiting));
                /** A gap's pieces on the bar: split where it wraps past the first stop. */
                const pieces = (a: number, b: number): [number, number][] => (b > a ? [[a, b]] : [[a, n], [0, b]]);
                const longestOf = (gs: typeof rows[number]["gaps"]) => gs.reduce<typeof gs[number] | null>((m, g) => (!m || g.gap > m.gap ? g : m), null);
                return (
                    // Gameface does not hit-test inside an SVG: hover and click hit-test from x / y here.
                    <div ref={barHost} className={s.barHost} style={{ width: `${w}px`, height: `${H}px` }}
                        onMouseMove={(e) => {
                            const r = barHost.current?.getBoundingClientRect();
                            const px = e.clientX - (r?.left ?? 0), py = e.clientY - (r?.top ?? 0);
                            const row = rows.findIndex((_, k) => py >= rowTop(k) && py < rowTop(k) + rowHeight(k));
                            setHoverRow(row);
                            const near = (rows[row]?.buses ?? []).reduce<{ i: number; d: number }>((best, b) => {
                                const d = Math.abs(bx(b.p) - px);
                                return d < best.d ? { i: b.i, d } : best;
                            }, { i: -1, d: rem * 8 });
                            setHoverBus(row === 0 ? near.i : -1);
                        }}
                        onMouseLeave={() => { setHoverBus(-1); setHoverRow(-1); }}
                        onClick={(e) => {
                            const r = barHost.current?.getBoundingClientRect();
                            const px = e.clientX - (r?.left ?? 0), py = e.clientY - (r?.top ?? 0);
                            const hb = holdBox.current;
                            // The longest gap's pill: hold the bus ahead of the gap so the one behind catches up.
                            if (hb && px >= hb.x && px <= hb.x + hb.w && py >= hb.y && py <= hb.y + hb.h) {
                                dispatchHold(board.vehicles[hb.hold.vehicle].entity, hb.hold.waypoint, Math.round(hb.hold.until));
                                return;
                            }
                            if (hoverBus >= 0) goTo(board.vehicles[hoverBus].entity);
                        }}
                        onMouseDown={(e) => {
                            // Right-click a bus you hold: drop your instruction for it.
                            if (e.button === 2 && hoverBus >= 0 && board.vehicles[hoverBus].dispatchWaypoint >= 0) dispatchClear(board.vehicles[hoverBus].entity);
                        }}
                        onContextMenu={(e) => e.preventDefault()}>
                        <svg width={w} height={H}>
                            {/* Table head (Traffic's GhostTableHeader): a rule, a title over an underline, column labels. */}
                            <line x1={tableX} x2={tableX} y1={rem * 6} y2={bottom} className={s.rule} />
                            <text x={tableX + tableW / 2} y={rem * 10} textAnchor="middle" className={s.colHead}>For riders</text>
                            <line x1={tableX + rem * 10} x2={w - rem * 4} y1={rem * 14} y2={rem * 14} className={s.underline} />
                            {([["Extra wait", col.wait], ["Grade", col.grade + rem * 8]] as const).map(([t, x]) => (
                                <text key={t} x={x} y={rem * 23} textAnchor="end" className={s.colLabel}>{t}</text>
                            ))}

                            {rows.map((row, r) => {
                                const y = rowY(r);
                                const long = longestOf(row.gaps);
                                const spacing = spacingOf(row.gaps.map((g) => g.gap), target);
                                const busById = new Map(row.buses.map((b) => [b.i, b.p]));
                                return (
                                    <g key={row.m} opacity={r === 0 || hoverRow === r ? 1 : 0.85}>
                                        {hoverRow === r && <rect x={0} y={rowTop(r)} width={w} height={rowHeight(r)} className={s.rowHover} />}
                                        <text x={rem * 4} y={y + rem * 4} className={r === 0 ? s.rowLabelNow : s.rowLabel}>{row.m === 0 ? "now" : `+${row.m} min`}</text>

                                        {/* Traffic's RowBar: a rounded well, the gaps between buses coloured inside it. */}
                                        <rect x={bx(0) - rem * 4} y={y - trackH / 2} width={bx(n) - bx(0) + rem * 8} height={trackH} rx={rem * 3} className={s.well} />
                                        {row.gaps.map((g) => {
                                            const ps = pieces(g.from, g.to);
                                            const big = ps.reduce((m, p) => (p[1] - p[0] > m[1] - m[0] ? p : m), ps[0]);
                                            return (
                                                <g key={`g${g.follower}`}>
                                                    {ps.map(([p, q], k) => <rect key={k} x={bx(p)} y={y - trackH / 2} width={Math.max(0, bx(q) - bx(p))} height={trackH} className={tone(g.gap)} />)}
                                                    {bx(big[1]) - bx(big[0]) >= rem * 26 && (
                                                        <text x={(bx(big[0]) + bx(big[1])) / 2} y={y + rem * 3.5} textAnchor="middle" className={s.gapText}>{`${mins(g.gap)} min`}</text>
                                                    )}
                                                </g>
                                            );
                                        })}

                                        {/* The longest gap, measured as Traffic measures its longest red: a bracket over it and a red pill. */}
                                        {long && (() => {
                                            const ps = pieces(long.from, long.to);
                                            const big = ps.reduce((m, p) => (p[1] - p[0] > m[1] - m[0] ? p : m), ps[0]);
                                            const my = y - trackH / 2 - rem * 5;
                                            const hold = r === 0 ? holdFor(long.leader, long.gap) : null;
                                            const text = hold ? `Longest gap · ${mins(long.gap)} min · click: hold #${hold.vehicle + 1} ${hold.minutes} min` : `Longest gap · ${mins(long.gap)} min`;
                                            const pw = text.length * rem * 5.4 + rem * 10, ph = rem * 13;
                                            const cx = Math.max(bx(0) + pw / 2, Math.min(bx(n) - pw / 2, (bx(big[0]) + bx(big[1])) / 2));
                                            const hot = long.gap > target * GAPPED;
                                            if (r === 0) holdBox.current = hold ? { x: cx - pw / 2, y: my - ph - rem * 2, w: pw, h: ph, hold } : null;
                                            return (
                                                <g>
                                                    {ps.map(([p, q], k) => {
                                                        const a = bx(p) + rem * 2, b = bx(q) - rem * 2;
                                                        return b > a ? (
                                                            <g key={k} className={hot ? s.measureHot : s.measure}>
                                                                <line x1={a} x2={b} y1={my} y2={my} />
                                                                <line x1={a} x2={a} y1={my - rem * 3} y2={my + rem * 3} />
                                                                <line x1={b} x2={b} y1={my - rem * 3} y2={my + rem * 3} />
                                                            </g>
                                                        ) : null;
                                                    })}
                                                    {(r === 0 || hoverRow === r) && (
                                                        <g>
                                                            <rect x={cx - pw / 2} y={my - ph - rem * 2} width={pw} height={ph} rx={ph / 2} className={hold ? s.pillAction : s.pill} />
                                                            <text x={cx} y={my - rem * 5} textAnchor="middle" className={hot ? s.pillTextHot : s.pillText}>{text}</text>
                                                        </g>
                                                    )}
                                                </g>
                                            );
                                        })()}

                                        {/* Stop ticks under the bar (anchor amber). */}
                                        {[...board.stops, board.stops[0]].map((st, k) => st && <line key={k} x1={bx(k)} x2={bx(k)} y1={y + trackH / 2 + rem} y2={y + trackH / 2 + rem * (st.anchor ? 5 : 2.5)} className={st.anchor ? s.tickAnchor : s.tick} />)}
                                        {/* Now only: who is waiting at each stop, so a long gap shows in front of its crowd. */}
                                        {r === 0 && board.stops.map((st, k) => {
                                            if (st.waiting <= 0) return null;
                                            const h = Math.max(rem * 1.5, Math.sqrt(st.waiting / maxWaiting) * rem * 14);
                                            const top = y + trackH / 2 + rem * 17;
                                            return (
                                                <g key={`w${k}`}>
                                                    <rect x={bx(k) - rem * 2} y={top} width={rem * 4} height={h} className={st.waiting >= 20 ? s.waitHot : s.wait} />
                                                    {(st.waiting === maxWaiting || st.waiting >= 20) && <text x={bx(k) + rem * 4} y={top + rem * 8} className={s.waitText}>{`${st.waiting}`}</text>}
                                                </g>
                                            );
                                        })}

                                        {/* Now only: where each bus would sit evenly spaced, as a hollow ring on the bar. */}
                                        {r === 0 && ghosts.map((gh) => (
                                            <circle key={`gh${gh.i}`} cx={bx(gh.ghost)} cy={y} r={rem * 3.5} className={Math.abs(bx(gh.at) - bx(gh.ghost)) >= rem * 4 ? s.ghostOff : s.ghost} />
                                        ))}

                                        {/* Buses: a dot with Traffic's dark halo, filled by load; their number above on the now row. */}
                                        {row.buses.map((b) => {
                                            const v = board.vehicles[b.i];
                                            const p = busById.get(b.i) ?? 0;
                                            const held = r === 0 && (v.dispatchWaypoint >= 0 || HELD.has(v.status));
                                            const holdStop = r === 0 && v.dispatchWaypoint >= 0 ? board.stops.findIndex((st) => st.waypoint === v.dispatchWaypoint) : -1;
                                            return (
                                                <g key={v.entity.index}>
                                                    {held && <circle cx={bx(p)} cy={y} r={rem * 8} className={v.dispatchWaypoint >= 0 ? s.heldMine : s.heldOther} />}
                                                    {holdStop >= 0 && <path d={`M ${bx(holdStop) - rem * 4} ${y - trackH / 2 - rem * 6} h ${rem * 8} l ${-rem * 4} ${rem * 5} z`} className={s.holdMark} />}
                                                    <circle cx={bx(p)} cy={y} r={rem * 5.5} className={s.halo} />
                                                    <circle cx={bx(p)} cy={y} r={rem * 4.5} className={b.i === hoverBus ? s.dotHover : s.dot} fill={loadFill(v)} />
                                                    {(r === 0 || hoverRow === r) && <text x={bx(p)} y={y + trackH / 2 + rem * 12} textAnchor="middle" className={b.i === hoverBus ? s.busTagOn : held ? s.busTagHeld : s.busTag}>{held ? `#${b.i + 1} held` : `#${b.i + 1}`}</text>}
                                                </g>
                                            );
                                        })}
                                        {row.buses.length === 0 && <text x={(bx(0) + bx(n)) / 2} y={y + rem * 4} textAnchor="middle" className={s.barLabel}>no forecast this far ahead</text>}

                                        {/* The row's figures (Traffic's GhostTable): red past the bunched / gapped limits. */}
                                        <text x={col.wait} y={y + rem * 4} textAnchor="end" className={!spacing ? s.cellFaint : spacing.excess >= 2 ? s.cellRed : s.cell}>{spacing ? `+${spacing.excess.toFixed(spacing.excess < 10 ? 1 : 0)} min` : "—"}</text>
                                        {spacing && (
                                            <g>
                                                <rect x={col.grade - rem * 8} y={y - rem * 8} width={rem * 16} height={rem * 16} rx={rem * 3} className={s[`gradeFill_${spacing.grade}`]} />
                                                <text x={col.grade} y={y + rem * 4.5} textAnchor="middle" className={s.gradeCell}>{spacing.grade}</text>
                                            </g>
                                        )}
                                    </g>
                                );
                            })}

                            <text x={bx(0)} y={H - rem * 4} className={s.barLabel}>{stopName(0)}</text>
                            <text x={bx(n)} y={H - rem * 4} textAnchor="end" className={s.barLabel}>{`${stopName(0)} again · target every ${tMin} min · stops spaced by travel time`}</text>

                            {/* Hovered bus (now row): Traffic's dark pill with its gaps and load. */}
                            {hoverBus >= 0 && (() => {
                                const v = board.vehicles[hoverBus];
                                const ahead = gaps.find((g) => g.follower === hoverBus), behind = gaps.find((g) => g.leader === hoverBus);
                                const m = (g?: { gap: number }) => (g && isFinite(g.gap) ? `${mins(g.gap)} min` : "?");
                                const why = v.dispatchWaypoint >= 0 ? " · held by you (right-click to release)" : HELD.has(v.status) ? " · held by its schedule" : "";
                                const text = `${busName(hoverBus)} · ${m(ahead)} behind the one ahead · ${m(behind)} ahead of the next · ${v.capacity ? Math.round((v.riders / v.capacity) * 100) : 0}% full${why} · click to follow`;
                                const pw = text.length * rem * 5.6 + rem * 12, ph = rem * 16;
                                const px = Math.max(0, Math.min(w - pw, bx(v.progress) - pw / 2));
                                return (
                                    <g>
                                        <rect x={px} y={rowTop(1) - rem * 2} width={pw} height={ph} rx={ph / 2} className={s.pill} />
                                        <text x={px + pw / 2} y={rowTop(1) + rem * 9.5} textAnchor="middle" className={s.pillText}>{text}</text>
                                    </g>
                                );
                            })()}
                        </svg>
                    </div>
                );
            })()}
            {w > 0 && (
                <div className={s.legend}>
                    <div className={s.legendItem}><div className={classNames(s.sw, s.swOk)} />Normal gap</div>
                    <div className={s.legendItem}><div className={classNames(s.sw, s.swWarn)} />{`Gapped (over ${Math.round(GAPPED * 100)}% of the target)`}</div>
                    <div className={s.legendItem}><div className={classNames(s.sw, s.swBad)} />{`Bunched (under ${Math.round(BUNCHED * 100)}%)`}</div>
                    <div className={s.legendItem}><div className={classNames(s.sw, s.swHeld)} />Held (violet = by you)</div>
                    <div className={s.legendItem}><div className={classNames(s.sw, s.swWait)} />Waiting at the stop</div>
                    <div className={s.legendItem}><div className={classNames(s.sw, s.swBus)} />Bus, brighter = fuller, red = full</div>
                    <div className={s.legendItem}><div className={classNames(s.sw, s.swGhost)} />Where it would be if evenly spaced (now)</div>
                    <div className={s.legendItem}><div className={classNames(s.sw, s.swMeasure)} />Longest gap</div>
                    <div className={s.limits}>
                        {LIMITS.map((l) => (
                            <Tooltip key={l.id} tooltip={l.tip}>
                                <div className={l.id === limit ? s.limitOn : s.limit} onClick={() => setLimit(l.id)}>{l.label}</div>
                            </Tooltip>
                        ))}
                    </div>
                </div>
            )}

            {logged && recentStop >= 0 && (
                <RecentHeadways entries={logged.entries.filter((e) => e.stop === recentStop)} stopName={nameOf(logged.stops[recentStop].name)} target={target} width={w} />
            )}
            {logged && <ContourGrid entries={logged.entries} stops={logged.stops} now={logged.now} target={target} width={w} nameOf={nameOf} />}
        </div>
    );
};

/**
 * The last departures from one stop, a bar each: how long since the one before, against the target
 * (the band). Shows whether the spacing is getting better or worse — a snapshot cannot.
 */
const RecentHeadways = ({ entries, stopName, target, width }: { entries: { depart: number }[]; stopName: string; target: number; width: number }) => {
    const rem = useRem();
    const deps = [...entries].sort((a, b) => a.depart - b.depart).map((e) => e.depart);
    const gaps = deps.slice(1).map((t, k) => t - deps[k]).slice(-24);
    if (gaps.length < 2 || target <= 0 || width <= 0) return null;
    const H = rem * 70, top = rem * 16, base = H - rem * 14;
    const max = Math.max(target * 2, ...gaps);
    const y = (g: number) => base - (g / max) * (base - top);
    const bw = Math.min(rem * 22, (width - rem * 40) / gaps.length);
    const tone = (g: number) => (g < target * BUNCHED ? s.hBad : g > target * GAPPED ? s.hWarn : s.hOk);
    return (
        <div className={s.recent}>
            <div className={s.recentTitle}>{`Recent departures from ${stopName}: minutes since the one before`}</div>
            <svg width={width} height={H}>
                <rect x={rem * 30} y={y(target * GAPPED)} width={width - rem * 34} height={y(target * BUNCHED) - y(target * GAPPED)} className={s.hBand} />
                <line x1={rem * 30} x2={width - rem * 4} y1={y(target)} y2={y(target)} className={s.hTarget} />
                <text x={rem * 26} y={y(target) + rem * 4} textAnchor="end" className={s.dLabel}>{`${Math.round(framesToMinutes(target))}`}</text>
                {gaps.map((g, k) => {
                    const bx = rem * 34 + k * bw;
                    return (
                        <g key={k}>
                            <rect x={bx} y={y(g)} width={Math.max(1, bw - rem * 3)} height={base - y(g)} className={tone(g)} />
                            {bw >= rem * 16 && <text x={bx + (bw - rem * 3) / 2} y={y(g) - rem * 3} textAnchor="middle" className={s.dName}>{`${Math.round(framesToMinutes(g))}`}</text>}
                        </g>
                    );
                })}
                <line x1={rem * 30} x2={width - rem * 4} y1={base} y2={base} className={s.dAxis} />
                <text x={rem * 34} y={H - rem * 2} className={s.dLabel}>older</text>
                <text x={width - rem * 4} y={H - rem * 2} textAnchor="end" className={s.dLabel}>latest</text>
            </svg>
        </div>
    );
};

/**
 * Where and when it goes wrong (TriMet's colour contour diagram): stops down the side, the hours
 * the departure log covers across, each cell the mean headway ratio there (time since the bus
 * before ÷ the target) — green on time, red bunched (under half), amber gapped (over 1.5×), grey
 * no departures. Drawing only.
 */
const ContourGrid = ({ entries, stops, now, target, width, nameOf }: {
    entries: { stop: number; depart: number }[]; stops: { name: any }[]; now: number; target: number; width: number; nameOf: (n: any) => string;
}) => {
    const rem = useRem();
    if (target <= 0 || width <= 0 || entries.length < 4) return null;
    const hourOf = (rel: number) => Math.floor(((((now + rel) % DAY) + DAY) % DAY) / (DAY / 24));
    // Per stop, each headway lands in the hour of the departure that ends it.
    const cells = new Map<string, { sum: number; n: number }>();
    const firstSeen = new Map<number, number>(); // hour → earliest relative time, to order the columns
    stops.forEach((_, si) => {
        const deps = entries.filter((e) => e.stop === si).map((e) => e.depart).sort((a, b) => a - b);
        for (let k = 1; k < deps.length; k++) {
            const h = deps[k] - deps[k - 1];
            if (h <= 0) continue;
            const hr = hourOf(deps[k]);
            const key = `${si}:${hr}`;
            const c = cells.get(key) ?? { sum: 0, n: 0 };
            c.sum += h / target; c.n++;
            cells.set(key, c);
            firstSeen.set(hr, Math.min(firstSeen.get(hr) ?? Infinity, deps[k]));
        }
    });
    const hours = [...firstSeen.entries()].sort((a, b) => a[1] - b[1]).map(([h]) => h).slice(-12);
    if (hours.length === 0) return null;
    const labelW = rem * 170, cellH = rem * 14, headH = rem * 16;
    const cellW = Math.min(rem * 160, (width - labelW - rem * 8) / hours.length);
    const fill = (r: number) => (r < 0.5 ? "rgba(240, 95, 80, 0.85)" : r < 0.8 ? "rgba(240, 140, 110, 0.55)" : r <= 1.2 ? "rgba(120, 210, 120, 0.7)" : r <= 1.5 ? "rgba(240, 200, 90, 0.55)" : "rgba(240, 160, 50, 0.9)");
    const H = headH + stops.length * cellH + rem * 4;
    return (
        <div className={s.recent}>
            <div className={s.recentTitle}>Where and when: time between buses ÷ target, by stop and hour (red bunched · green on time · amber gapped)</div>
            <svg width={width} height={H}>
                {hours.map((h, j) => (
                    <text key={h} x={labelW + j * cellW + cellW / 2} y={headH - rem * 4} textAnchor="middle" className={s.dLabel}>{`${h.toString().padStart(2, "0")}:00`}</text>
                ))}
                {stops.map((st, si) => (
                    <g key={si}>
                        <text x={labelW - rem * 6} y={headH + si * cellH + cellH * 0.72} textAnchor="end" className={s.dName}>
                            {(() => { const t = nameOf(st.name); return t.length > 26 ? `${t.slice(0, 25)}…` : t; })()}
                        </text>
                        {hours.map((h, j) => {
                            const c = cells.get(`${si}:${h}`);
                            return <rect key={h} x={labelW + j * cellW + rem} y={headH + si * cellH + rem} width={cellW - rem * 2} height={cellH - rem * 2}
                                fill={c ? fill(c.sum / c.n) : "rgba(255, 255, 255, 0.04)"} />;
                        })}
                    </g>
                ))}
            </svg>
        </div>
    );
};
