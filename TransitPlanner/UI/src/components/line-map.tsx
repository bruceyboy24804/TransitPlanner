import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useValue } from "cs2/api";
import { LocalizedEntityName } from "cs2/l10n";
import classNames from "classnames";
import { goTo, lineMap$, lines$, schedule$, selected$, stats$ } from "../bindings";
import { formatDuration, LineStats, MapLeg, MapStop, MapTransfer, MapVehicle, sameEntity, Schedule } from "../types";
import { SVGBounds, SVGMouseEvent, vanilla } from "../vanilla";
import { useRegisterSVGContext, useTimelineViewport } from "./svg-viewport";
import styles from "./line-map.module.scss";

// The line map: our version of vanilla's Line Visualizer, drawn as a transit diagram the way
// XTM's line viewer draws one (a thick line in the line's OWN colour, white station bullets on a
// coloured ring, names along the line, vehicles as load rings) rather than as a chart. The loop is
// unrolled left to right (0..1 of its length) on the same SVG composition as the timeline.
// Lateness (RouteInfo vs PathInformation) is a thin stripe under the casing, so the line keeps its
// identity and the measurement is still there. Vehicle placement is a projection onto the loop's
// curves, good for a diagram (see TP_PlannerUISystem.LineMap.cs).
//
// Stop names are ON the diagram (vertical labels), so there is no chip list under it: the list
// repeated every name, and its second wrapped line overflowed its container and painted over the
// schedule editor's buttons. Transfers are in the stop's hover tooltip; jumping between lines is
// the Network tab's job.

const BOUNDS: SVGBounds = { min: { x: 0, y: 0 }, max: { x: 1, y: 1 } };
const cssColor = (c: MapTransfer["color"]) => `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${c.a})`;

const sameHover = (a: Hover | null, b: Hover | null) => {
    if (a === b) return true;
    if (!a || !b || a.kind !== b.kind) return false;
    if (a.kind === "stop" && b.kind === "stop") return a.stop.entity.index === b.stop.entity.index;
    if (a.kind === "vehicle" && b.kind === "vehicle") return a.vehicle.entity.index === b.vehicle.entity.index;
    if ((a.kind === "leg" || a.kind === "gap" || a.kind === "lateness" || a.kind === "load") && a.kind === b.kind) return a.index === (b as { index: number }).index;
    return false;
};
// Stop labels run straight down from their bullet (rotate(90), anchored at the start, so the name
// begins at the stop and any ellipsis trails away from it). Vertical is what a strip map does and
// it is the only angle with NO horizontal reach: two neighbouring labels can never collide
// sideways, however tightly the stops sit. The cost is vertical room - the padding below the data
// area has to cover the longest label - which is what LABEL_MAX bounds. The SVG is sized to that
// reach plus the distance marks on its bottom edge; anything more is dead space under the map.
const PADDING = { top: 34, right: 28, bottom: 112, left: 28 };
const TRACK_Y = 0.2;
const LABEL_MAX = 22;
/** From this many times the planned time a leg is described as "N× planned", not a percentage. */
const TIMES_FROM = 2;
const PERCENT = 100;
/** Load to the ring colour XTM uses for crowdedness: green, amber, red. */
const loadColor = (r: number) => (r >= 0.9 ? "rgb(240, 90, 75)" : r >= 0.6 ? "rgb(250, 195, 70)" : "rgb(120, 205, 140)");

/** Achieved / planned: 1 = on plan, 1.5 = half again as slow. */
const lateness = (l: MapLeg) => (l.planned > 0 && l.achieved > 0 ? l.achieved / l.planned : 1);
/** "On plan", "35% behind plan", or "8.4× the planned time" (a percentage in the hundreds reads as noise). */
const behindText = (r: number): string => {
    if (r <= 1) return "On plan";
    if (r >= TIMES_FROM) return `${r.toFixed(1)}× the planned time`;
    return `${Math.round((r - 1) * PERCENT)}% behind plan`;
};

type Hover =
    | { kind: "stop"; stop: MapStop }
    | { kind: "vehicle"; vehicle: MapVehicle }
    | { kind: "leg"; leg: MapLeg; index: number }
    // The thin strips: spacing over the line (index into vehicleGaps), lateness and load under it (leg index).
    | { kind: "gap"; index: number }
    | { kind: "lateness"; index: number }
    | { kind: "load"; index: number };

/** Which strip a hover lifts, so Body can draw it raised and thicker. */
type StripHover = { readonly kind: "gap" | "lateness" | "load"; readonly index: number } | null;
const stripOf = (h: Hover | null): StripHover => (h && (h.kind === "gap" || h.kind === "lateness" || h.kind === "load") ? h : null);

const KM = 1000;
/** What each strip means, in words, under its hover title. */
const GAP_TEXT: Readonly<Record<"bunched" | "even" | "hole", string>> = {
    bunched: "Bunched: these two vehicles run close together. The one behind picks up few riders, and a long gap opens somewhere else.",
    even: "About even: the vehicles are spread round the loop as they should be.",
    hole: "A gap: riders on this stretch wait longer than the schedule promises, and the vehicle in front fills up.",
};
const gapKind = (g: Gap): keyof typeof GAP_TEXT => (g.ratio < BUNCHED_BELOW ? "bunched" : g.ratio > HOLE_ABOVE ? "hole" : "even");

const HoverTip = ({ hover, length, rules, vehicles, legs }: { hover: Hover; length: number; rules: ReadonlyMap<number, readonly StopRule[]>; vehicles: readonly MapVehicle[]; legs: readonly MapLeg[] }) => {
    switch (hover.kind) {
        case "gap": {
            const g = vehicleGaps(vehicles)[hover.index];
            if (!g) return null;
            const share = (g.to - g.from + 1) % 1;
            return (
                <div className={styles.tip}>
                    <div className={styles.tipTitle}>Spacing to the vehicle ahead</div>
                    <div>{`${(share * length / KM).toFixed(2)} km, ${Math.round(g.ratio * PERCENT)}% of an even spread`}</div>
                    <div className={gapKind(g) === "even" ? undefined : styles.tipWarn}>{GAP_TEXT[gapKind(g)]}</div>
                    <div className={styles.tipHint}>The strip over the line: one piece per vehicle, from it to the next one ahead</div>
                </div>
            );
        }
        case "lateness": {
            const l = legs[hover.index];
            if (!l) return null;
            const r = lateness(l);
            return (
                <div className={styles.tip}>
                    <div className={styles.tipTitle}>{`Leg ${hover.index + 1}: travel time`}</div>
                    <div>{`Planned ${formatDuration(l.planned)}, taking ${l.achieved > 0 ? formatDuration(l.achieved) : "not measured yet"}`}</div>
                    <div className={r >= SLOW_FROM ? styles.tipWarn : undefined}>{behindText(r)}</div>
                    <div className={styles.tipHint}>{r >= SLOW_FROM ? "Traffic or a slow road here; timed stops after it need more margin" : "The strip under the line: how long vehicles take on this leg against the plan"}</div>
                </div>
            );
        }
        case "load": {
            const l = legs[hover.index];
            const load = l ? legLoads([l], vehicles)[0] : -1;
            const on = l ? vehicles.filter((v) => !v.returning && v.capacity > 0 && v.at >= l.from && v.at < l.to).length : 0;
            return (
                <div className={styles.tip}>
                    <div className={styles.tipTitle}>{`Leg ${hover.index + 1}: how full`}</div>
                    <div>{load >= 0 ? `${on} vehicle${on === 1 ? "" : "s"} on it now, ${Math.round(load * PERCENT)}% full on average` : "No vehicle on it now"}</div>
                    <div className={styles.tipHint}>Green has room, amber is filling (60%), red is crowded (90%)</div>
                </div>
            );
        }
        case "stop":
            return (
                <div className={styles.tip}>
                    <div className={styles.tipTitle}><LocalizedEntityName value={hover.stop.name} /></div>
                    <div>{`${hover.stop.waiting} waiting`}</div>
                    <div>{`Average wait ${formatDuration(hover.stop.averageWait)}`}</div>
                    {(rules.get(hover.stop.entity.index) ?? []).map((k) => <div key={k} className={styles.tipRule}>{RULE_TEXT[k]}</div>)}
                    {(hover.stop.transfers ?? []).map((t) => (
                        <div key={t.entity.index} className={styles.tipTransfer}>
                            <span className={styles.tipSwatch} style={{ backgroundColor: cssColor(t.color) }} />
                            <LocalizedEntityName value={t.name} />
                        </div>
                    ))}
                    <div className={styles.tipHint}>Click to go there</div>
                </div>
            );
        case "vehicle":
            return (
                <div className={styles.tip}>
                    <div className={styles.tipTitle}><LocalizedEntityName value={hover.vehicle.name} /></div>
                    <div>{`${hover.vehicle.riders} / ${hover.vehicle.capacity} on board`}</div>
                    <div>{hover.vehicle.boarding ? "Boarding" : hover.vehicle.returning ? "Returning to depot" : "En route"}</div>
                    <div className={styles.tipHint}>Click to follow</div>
                </div>
            );
        default: {
            const r = lateness(hover.leg);
            return (
                <div className={styles.tip}>
                    <div className={styles.tipTitle}>{`Leg ${hover.index + 1} · ${((hover.leg.to - hover.leg.from) * length / 1000).toFixed(2)} km`}</div>
                    <div>{`Planned ${formatDuration(hover.leg.planned)}`}</div>
                    <div>{`Achieved ${formatDuration(hover.leg.achieved)}`}</div>
                    <div className={r >= SLOW_FROM ? styles.tipWarn : undefined}>{behindText(r)}</div>
                    {(() => {
                        const load = legLoads([hover.leg], vehicles)[0];
                        return load >= 0 ? <div>{`Vehicles on it now: ${Math.round(load * PERCENT)}% full`}</div> : <div>No vehicle on it now</div>;
                    })()}
                    {hover.leg.inactiveDay && <div>Inactive by day</div>}
                    {hover.leg.inactiveNight && <div>Inactive by night</div>}
                </div>
            );
        }
    }
};

/** What the schedule does at a stop, drawn as a mark beside its bullet. */
type StopRule = "departure" | "timed" | "wait" | "skip";
const RULE_TEXT: Readonly<Record<StopRule, string>> = {
    departure: "Timetable departure stop",
    timed: "Timed stop: early vehicles wait for their time",
    wait: "Vehicles wait here",
    skip: "Skipped: vehicles drive past",
};

/** Per stop entity index, the rules the line's schedule sets there (keyed via the stats' waypoints). */
const stopRules = (schedule: Schedule, stats: LineStats): ReadonlyMap<number, readonly StopRule[]> => {
    const byWp = (wp: number): StopRule[] => [
        ...(schedule.timetable && schedule.timetableStop === wp ? ["departure" as const] : []),
        ...(schedule.timingPoints.some((p) => p.waypoint === wp) ? ["timed" as const] : []),
        ...(schedule.loadWaits.some((w) => w.waypoint === wp) ? ["wait" as const] : []),
        ...((schedule.skipStops ?? []).some((k) => k.waypoint === wp) ? ["skip" as const] : []),
    ];
    return new Map(stats.stops.map((s) => [s.stop.index, byWp(s.waypoint)] as const).filter(([, r]) => r.length));
};

/** Spacing between neighbouring vehicles: share of the even spacing (1/fleet) below which a gap is bunched, above which it is a hole. */
const BUNCHED_BELOW = 0.5;
const HOLE_ABOVE = 1.6;
const MIN_FLEET_FOR_GAPS = 2;
type Gap = { readonly from: number; readonly to: number; readonly ratio: number };
/** Gaps behind each running vehicle round the loop (0..1, wrapping), as share of the even spacing. */
const vehicleGaps = (vehicles: readonly MapVehicle[]): readonly Gap[] => {
    const run = vehicles.filter((v) => !v.returning).map((v) => v.at).sort((a, b) => a - b);
    if (run.length < MIN_FLEET_FOR_GAPS) return [];
    const even = 1 / run.length;
    return run.map((at, i) => {
        const next = run[(i + 1) % run.length];
        const len = (next - at + 1) % 1;
        return { from: at, to: next, ratio: len / even };
    });
};
const gapClass = (g: Gap): string => {
    if (g.ratio < BUNCHED_BELOW) return styles.gapBunched;
    if (g.ratio > HOLE_ABOVE) return styles.gapHole;
    return styles.gapEven;
};

/** Mean load of the vehicles currently on each leg; -1 where none is. */
const legLoads = (legs: readonly MapLeg[], vehicles: readonly MapVehicle[]): readonly number[] =>
    legs.map((l) => {
        const on = vehicles.filter((v) => !v.returning && v.capacity > 0 && v.at >= l.from && v.at < l.to);
        return on.length ? on.reduce((a, v) => a + Math.min(1, v.riders / v.capacity), 0) / on.length : -1;
    });

/** Lateness bands, worst first: from this ratio of achieved to planned, the stripe / text class. */
const SLOW_FROM = 1.2;
const BAD_FROM = 1.5;
const LATENESS_BANDS: readonly { readonly from: number; readonly stripe: string; readonly text?: string }[] = [
    { from: BAD_FROM, stripe: styles.legBad, text: styles.legTimeBad },
    { from: SLOW_FROM, stripe: styles.legSlow, text: styles.legTimeSlow },
    { from: 0, stripe: styles.legOk },
];
const bandOf = (l: MapLeg): (typeof LATENESS_BANDS)[number] => LATENESS_BANDS.find((b) => lateness(l) >= b.from) ?? LATENESS_BANDS[LATENESS_BANDS.length - 1];
const legClass = (l: MapLeg): string => bandOf(l).stripe;
const legTextClass = (l: MapLeg): string | undefined => bandOf(l).text;
/** Leg stripes stop this far (rem) short of each stop, so neighbouring legs read apart. */
const LEG_GAP_REM = 1.5;
/** A leg narrower than this (rem) gets no time label. */
const LEG_LABEL_MIN_REM = 40;
const LEG_LABEL_LIFT_REM = 8;
const HALF = 2;

/** The gap band and the load band sit this far (rem) above / below the track's casing. */
const GAP_BAND_REM = 2.5;
const LOAD_BAND_REM = 7;
const RULE_MARK_REM = 4;
/** Marks sit side by side, MARK_STEP mark-radii apart, each drawn at MARK_SCALE of the slot. */
const MARK_STEP = 2;
const MARK_SCALE = 0.8;
/** Clock hands and pause bars as shares of the mark's radius. */
const HAND_LONG = 0.7;
const HAND_SHORT = 0.6;
const BAR_WIDTH = 0.7;
const BAR_GAP = 0.3;
type MarkedRule = Exclude<StopRule, "skip">;

/** A rule's mark by a stop bullet, centred on (cx, cy) with radius m; plain shapes, no font glyphs. */
const RuleMark = ({ kind, cx, cy, m }: { readonly kind: MarkedRule; readonly cx: number; readonly cy: number; readonly m: number }): JSX.Element => {
    const side = m * MARK_STEP;
    const marks: Readonly<Record<MarkedRule, JSX.Element>> = {
        departure: <rect className={styles.ruleMark} x={cx - m} y={cy - m} width={side} height={side} />,
        timed: (
            <g>
                <circle className={styles.ruleMarkHollow} cx={cx} cy={cy} r={m} />
                <line className={styles.ruleHand} x1={cx} y1={cy} x2={cx} y2={cy - m * HAND_LONG} />
                <line className={styles.ruleHand} x1={cx} y1={cy} x2={cx + m * HAND_SHORT} y2={cy} />
            </g>
        ),
        wait: (
            <g>
                <rect className={styles.ruleMark} x={cx - m} y={cy - m} width={m * BAR_WIDTH} height={side} />
                <rect className={styles.ruleMark} x={cx + m * BAR_GAP} y={cy - m} width={m * BAR_WIDTH} height={side} />
            </g>
        ),
    };
    return <g>{marks[kind]}</g>;
};

/** A hovered strip rises this far (rem) away from the line and is drawn thicker. */
const STRIP_LIFT_REM = 1.5;
/** How close (rem) the pointer must be to a strip to hover it. */
const STRIP_HIT_REM = 2.5;

const Body = ({ stops, legs, vehicles, length, color, rules, strip }: {
    stops: MapStop[]; legs: MapLeg[]; vehicles: MapVehicle[]; length: number; color: string; rules: ReadonlyMap<number, readonly StopRule[]>; strip: StripHover;
}) => {
    const { viewport } = vanilla.useSVG();
    const nameStr = vanilla.useNameFormat();
    if (!viewport) return null;
    const x = (at: number) => viewport.posFromPoint(at, 0).x;
    const y = viewport.posFromPoint(0, TRACK_Y).y;
    const rem = viewport.rem;
    const casing = rem(11);

    // Vertical labels occupy a column one line-height wide, so neighbours only collide when the
    // bullets themselves are closer than that; the greedy skip keeps the rest readable.
    const minStep = rem(12);
    let lastLabelX = -1e9;

    return (
        <>
            {/* An opaque well, as the timeline has: the city showed through the diagram. */}
            <rect className={styles.well} x={0} y={0} width={viewport.size.width} height={viewport.size.height} />
            {/* The line: a light casing (a black or dark line colour still reads on the dark well)
                with the line's own colour inside it, end to end. */}
            <line className={styles.trackCasing} x1={x(0)} x2={x(1)} y1={y} y2={y} strokeWidth={casing + rem(4)} />
            <line className={styles.track} x1={x(0)} x2={x(1)} y1={y} y2={y} strokeWidth={casing} style={{ stroke: color }} />
            {/* Lateness as a stripe under the line, a small gap from it per leg so the legs read
                apart, and the measured leg time over the stripe where the leg is wide enough. */}
            {legs.map((l, i) => {
                const x0 = x(l.from) + rem(LEG_GAP_REM), x1 = x(l.to) - rem(LEG_GAP_REM);
                const on = strip?.kind === "lateness" && strip.index === i;
                const sy = y + casing + rem(1) + (on ? rem(STRIP_LIFT_REM) : 0);
                return <line key={`leg${i}`} className={classNames(styles.lateness, legClass(l), on && styles.stripHover)} x1={x0} x2={Math.max(x0, x1)} y1={sy} y2={sy} />;
            })}
            {/* Load along the line: how full the vehicles on each leg are right now, under the
                lateness stripe, in the same green / amber / red as the vehicle rings. */}
            {legLoads(legs, vehicles).map((load, i) => {
                if (load < 0) return null;
                const l = legs[i];
                const x0 = x(l.from) + rem(LEG_GAP_REM), x1 = x(l.to) - rem(LEG_GAP_REM);
                const on = strip?.kind === "load" && strip.index === i;
                const ly = y + casing + rem(LOAD_BAND_REM) + (on ? rem(STRIP_LIFT_REM) : 0);
                return <line key={`load${i}`} className={classNames(styles.loadBand, on && styles.stripHover)} x1={x0} x2={Math.max(x0, x1)} y1={ly} y2={ly} style={{ stroke: loadColor(load) }} />;
            })}
            {/* Spacing: the stretch behind each vehicle to the one ahead, over the track,
                green when about even, red when bunched, amber when a hole has opened. */}
            {vehicleGaps(vehicles).map((g, i) => {
                const on = strip?.kind === "gap" && strip.index === i;
                const gy = y - casing - rem(GAP_BAND_REM) - (on ? rem(STRIP_LIFT_REM) : 0);
                const parts = g.to >= g.from ? [[g.from, g.to]] : [[g.from, 1], [0, g.to]];
                return parts.map(([a, b], k) => (
                    <line key={`gap${i}-${k}`} className={classNames(styles.gapBand, gapClass(g), on && styles.stripHover)} x1={x(a)} x2={x(b)} y1={gy} y2={gy} />
                ));
            })}
            {legs.map((l, i) => {
                const w = x(l.to) - x(l.from);
                if (w < rem(LEG_LABEL_MIN_REM) || l.achieved <= 0) return null;
                return (
                    <text key={`lt${i}`} className={classNames(styles.legTime, legTextClass(l))} x={(x(l.from) + x(l.to)) / HALF} y={y - casing - rem(LEG_LABEL_LIFT_REM)} textAnchor="middle">
                        {formatDuration(l.achieved)}
                    </text>
                );
            })}
            {stops.map((s, i) => {
                const cx = x(s.at);
                const dots = s.transfers ?? [];
                const terminus = i === 0;
                const r = terminus ? rem(9) : dots.length > 0 ? rem(8) : rem(6.5);
                const full = nameStr(s.name) ?? "";
                const label = full.length > LABEL_MAX ? `${full.slice(0, LABEL_MAX - 1)}…` : full;
                const sr = rules.get(s.entity.index) ?? [];
                const showLabel = cx - lastLabelX >= minStep;
                if (showLabel) lastLabelX = cx;
                return (
                    <g key={s.entity.index}>
                        {/* Waiting: a pill above the bullet, warm when the queue is piling up. */}
                        {s.waiting > 0 && (
                            <g>
                                <rect className={classNames(styles.waitPill, s.waiting > 20 && styles.waitPillBusy)}
                                      x={cx - rem(11)} y={y - casing - rem(17)} width={rem(22)} height={rem(13)} rx={rem(6.5)} />
                                <text className={styles.waitText} x={cx} y={y - casing - rem(7)} textAnchor="middle">{`${s.waiting}`}</text>
                            </g>
                        )}
                        {/* Station bullet: white, ringed in the line's colour; bigger at a terminus or interchange. */}
                        <circle className={styles.stopRing} cx={cx} cy={y} r={r + rem(2.5)} style={{ fill: color }} />
                        <circle className={classNames(styles.stop, sr.includes("skip") && styles.stopSkipped)} cx={cx} cy={y} r={r} />
                        {/* The schedule's rules here: a square = timetable departure, a ring with a
                            hand = timed, two bars = wait, a stroke through the bullet = skipped. */}
                        {sr.includes("skip") && <line className={styles.skipStroke} x1={cx - r} y1={y + r} x2={cx + r} y2={y - r} />}
                        {sr.filter((k): k is MarkedRule => k !== "skip").map((k, n) => (
                            <RuleMark key={k} kind={k} cx={cx + r + rem(RULE_MARK_REM) * (1 + n * MARK_STEP)} cy={y - r - rem(RULE_MARK_REM)} m={rem(RULE_MARK_REM) * MARK_SCALE} />
                        ))}
                        {/* Interchanges: a short bar per other line, stacked below the bullet. */}
                        {dots.map((t, k) => (
                            <rect key={t.entity.index} className={styles.transfer}
                                  x={cx - rem(5)} y={y + casing / 2 + rem(4) + k * rem(5)} width={rem(10)} height={rem(3)} rx={rem(1.5)}
                                  style={{ fill: cssColor(t.color) }} />
                        ))}
                        {showLabel && (
                            <g transform={`rotate(90 ${cx} ${y + casing + rem(10)})`}>
                                <text className={classNames(styles.stopLabel, terminus && styles.stopLabelTerminus)}
                                      x={cx} y={y + casing + rem(10)} textAnchor="start">{label}</text>
                            </g>
                        )}
                    </g>
                );
            })}
            {vehicles.map((v) => {
                const cx = x(v.at);
                const load = v.capacity > 0 ? Math.min(1, v.riders / v.capacity) : 0;
                const ring = rem(10);
                return (
                    <g key={v.entity.index} className={classNames(styles.vehicle, v.returning && styles.vehicleReturning)}>
                        <circle className={styles.vehicleRing} cx={cx} cy={y} r={ring} style={{ stroke: loadColor(load) }} />
                        {!v.boarding && load > 0 && (
                            <circle className={styles.vehicleFill} cx={cx} cy={y} r={ring * Math.sqrt(load) * 0.82} style={{ fill: loadColor(load) }} />
                        )}
                    </g>
                );
            })}
            {/* The distance marks sit on the SVG's bottom edge, not under the track: the stop
                labels hang down into that space and the two collided. */}
            <text className={styles.axisLabel} x={x(0)} y={viewport.size.height - rem(3)}>0 km</text>
            <text className={styles.axisLabel} x={x(1)} y={viewport.size.height - rem(3)} textAnchor="end">{`${(length / 1000).toFixed(1)} km`}</text>
        </>
    );
};

export const LineMap = () => {
    const map = useValue(lineMap$.binding);
    // The line's own colour is what the diagram is drawn in (XTM's rule); it lives on the row.
    const rows = useValue(lines$.binding);
    const selected = useValue(selected$.binding);
    const color = useMemo(() => {
        const row = rows.find((r) => sameEntity(r.entity, selected));
        return row ? cssColor(row.color) : "rgb(150, 160, 175)";
    }, [rows, selected]);
    const { SVGcomponent, SVGContext } = vanilla;
    const svgRef = useRef<SVGSVGElement | null>(null);
    const [viewport] = useTimelineViewport(svgRef, { bounds: BOUNDS, padding: PADDING, inverted: false });
    // The schedule's per-stop rules, only when the schedule and stats are this map's line.
    const schedule = useValue(schedule$.binding);
    const stats = useValue(stats$.binding);
    const rules = useMemo(
        () => (sameEntity(schedule.entity, map.entity) && sameEntity(stats.entity, map.entity) ? stopRules(schedule, stats) : new Map<number, readonly StopRule[]>()),
        [schedule, stats, map.entity],
    );
    const [hover, setHover] = useState<Hover | null>(null);
    const mapRef = useRef(map);
    mapRef.current = map;
    const viewportRef = useRef(viewport);
    viewportRef.current = viewport;

    // What is under the cursor: a vehicle or stop within a few rem of it, else the leg it is over.
    const onMouseMove = useCallback((e: SVGMouseEvent) => {
        const vp = viewportRef.current;
        const m = mapRef.current;
        if (!vp || !m.valid) return;
        const tolX = vp.scaleToPoint(vp.rem(10), 0).x;
        const nearTrack = Math.abs(e.point.y - TRACK_Y) < 0.35;
        let next: Hover | null = null;
        // The thin strips first, by pixel distance from where Body draws them (Gameface does not
        // hit-test inside an svg, so every target is found from the pointer's position).
        const py = vp.posFromPoint(0, e.point.y).y;
        const ty = vp.posFromPoint(0, TRACK_Y).y;
        const casing = vp.rem(11);
        const tol = vp.rem(STRIP_HIT_REM);
        const legAt = m.legs.findIndex((l) => e.point.x >= l.from && e.point.x < l.to);
        const gaps = vehicleGaps(m.vehicles);
        const gapAt = gaps.findIndex((g) => (g.to >= g.from ? e.point.x >= g.from && e.point.x < g.to : e.point.x >= g.from || e.point.x < g.to));
        const loads = legLoads(m.legs, m.vehicles);
        if (gapAt >= 0 && Math.abs(py - (ty - casing - vp.rem(GAP_BAND_REM))) <= tol) next = { kind: "gap", index: gapAt };
        else if (legAt >= 0 && Math.abs(py - (ty + casing + vp.rem(1))) <= tol) next = { kind: "lateness", index: legAt };
        else if (legAt >= 0 && loads[legAt] >= 0 && Math.abs(py - (ty + casing + vp.rem(LOAD_BAND_REM))) <= tol) next = { kind: "load", index: legAt };
        if (!next && nearTrack) {
            const v = m.vehicles.find((x) => Math.abs(x.at - e.point.x) <= tolX);
            const s = !v ? m.stops.find((x) => Math.abs(x.at - e.point.x) <= tolX) : undefined;
            const li = !v && !s ? m.legs.findIndex((l) => e.point.x >= l.from && e.point.x < l.to) : -1;
            next = v ? { kind: "vehicle", vehicle: v } : s ? { kind: "stop", stop: s } : li >= 0 ? { kind: "leg", leg: m.legs[li], index: li } : null;
        }
        setHover((prev) => (sameHover(prev, next) ? prev : next));
    }, []);
    const onMouseLeave = useCallback(() => setHover(null), []);
    // Click = go there: select the stop or vehicle in the world and put the camera on it.
    const hoverRef = useRef(hover);
    hoverRef.current = hover;
    const onMouseDown = useCallback(() => {
        const h = hoverRef.current;
        if (h?.kind === "stop") goTo(h.stop.entity);
        else if (h?.kind === "vehicle") goTo(h.vehicle.entity);
    }, []);
    const interaction = vanilla.useSVGInteraction({ onMouseMove, onMouseLeave, onMouseDown });
    // The kit converts mouse events through the viewport it was last given; without this the
    // handlers never fire (it returns early on a missing viewport).
    useEffect(() => { interaction.updateViewport(viewport); }, [interaction, viewport]);
    const context = useMemo(() => ({ viewport, events: interaction.events }), [viewport, interaction]);
    useRegisterSVGContext(context);
    const FloatingMouseTooltip = vanilla.FloatingMouseTooltip;

    if (!map.valid) return null;
    const worstAt = map.legs.reduce((m, l, i) => (lateness(l) > (m >= 0 ? lateness(map.legs[m]) : 1) ? i : m), -1);
    const worst = worstAt >= 0 ? lateness(map.legs[worstAt]) : 1;

    return (
        <div className={styles.wrap}>
            <FloatingMouseTooltip screenSpacePosition alwaysVisible disabled={!hover} tooltip={hover ? <HoverTip hover={hover} length={map.length} rules={rules} vehicles={map.vehicles} legs={map.legs} /> : null} />
            <SVGContext.Provider value={context}>
                <SVGcomponent ref={svgRef} interaction={interaction} viewport={viewport} className={styles.svg}>
                    {viewport && <Body stops={map.stops} legs={map.legs} vehicles={map.vehicles} length={map.length} color={color} rules={rules} strip={stripOf(hover)} />}
                </SVGcomponent>
            </SVGContext.Provider>
            <div className={styles.legend}>
                {/* Grouped by which line on the diagram each colour belongs to. */}
                <span className={styles.legendGroup}>Over the line, spacing:</span>
                <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.gapEvenBg)} /> even</span>
                <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.gapBunchedBg)} /> bunched</span>
                <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.gapHoleBg)} /> gap</span>
                <span className={styles.legendGroup}>Under it, lateness:</span>
                <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.legOkBg)} /> on plan</span>
                <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.legSlowBg)} /> 20% slower</span>
                <span className={styles.legendItem}><span className={classNames(styles.swatch, styles.legBadBg)} /> 50% slower</span>
                <span className={styles.legendGroup}>Below that, load</span>
                <span className={styles.legendItem}>(same colours as the vehicle rings) · pill: people waiting · hover a strip for details</span>
                <span className={styles.spacer} />
                {worst >= SLOW_FROM && <span className={styles.legendWarn}>{`Slowest: leg ${worstAt + 1}, ${behindText(worst).toLowerCase()}`}</span>}
            </div>
        </div>
    );
};
