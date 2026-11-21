import { useEffect, useMemo, useRef, useState } from "react";
import classNames from "classnames";
import { useValue } from "cs2/api";
import { LocalizedEntityName } from "cs2/l10n";
import { Scrollable } from "cs2/ui";
import { lineMap$, pulseTimetable, setSchedule } from "../bindings";
import { departuresOfDay, offsetsFromAnchor, realMinutes } from "../timetable";
import { secondsToMinutes, BandMode, formatDuration, formatTimeOfDay, framesToMinutes, LineStats, minutesToFrames, sameEntity, Schedule, TimetableFlags, TimingPoint, TICKS_PER_DAY } from "../types";
import { vanilla } from "../vanilla";
import { FlatButton } from "./flat-button";
import { SelectDropdown } from "./select-dropdown";
import { SliderField } from "./slider-field";
import { HelpButton } from "./encyclopedia";
import styles from "./planner.module.scss";
import anchorIcon from "../images/anchor.svg";
import timingIcon from "../images/timing-point.svg";

// Line-level: clock-time departures from one anchor stop. Vehicles boarding there are held until
// the next slot (TP_TimetableSystem raises the vehicle's m_DepartureFrame, the field vanilla's
// headway hold uses); timing points hold them again at slot + offset; other stops keep the
// headway hold.

const Field = ({ label, children, help }: { label: string; children: React.ReactNode; help?: string }) => (
    <div className={styles.row}>
        <span className={styles.fieldLabel}>{label}</span>
        {children}
        {help && <HelpButton section={help} inline />}
    </div>
);

export const withTimetableDefaults = (s: Schedule): Schedule => ({
    ...s,
    timetableFlags: s.timetableFlags ?? 0,
    timetableLateTolerance: s.timetableLateTolerance ?? 0,
    timetableResync: s.timetableResync || 2,
    timetableSlack: s.timetableSlack ?? 0,
    timetableDepartures: s.timetableDepartures ?? [],
    timingPoints: s.timingPoints ?? [],
});

/** A game glyph tinted with the text colour: a mask on a div (an <img> would paint over it); the url must be inline. */
const Glyph = ({ src, className }: { src: string; className?: string }) => (
    <div className={classNames(styles.glyph, className)} style={{ maskImage: `url(${src})`, WebkitMaskImage: `url(${src})` } as React.CSSProperties} />
);

const has = (flags: number, f: number) => (flags & f) !== 0;
const withFlag = (flags: number, f: number, on: boolean) => (on ? flags | f : flags & ~f);
const COLUMNS = 6;
/**
 * Extra running time on timed stops by default (12 %): schedulers set running times well above the
 * average — the median makes half the buses late — and allow 10–15 % recovery (TCRP scheduling
 * manual; "Transit Scheduling 101").
 */
const DEFAULT_SLACK = 0.12;

/**
 * A box that scrolls on its own: a wheel over it must not also reach the page's scroll area
 * behind it. A native listener on the box (its own Scrollable sits inside and still gets the
 * event first) stops it there; React's synthetic stopPropagation would not reach native ones.
 * `remount` re-attaches when the box comes and goes.
 */
const useWheelIsolation = (remount?: unknown): React.MutableRefObject<HTMLDivElement | null> => {
    const ref = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const stop = (e: WheelEvent): void => e.stopPropagation();
        el.addEventListener("wheel", stop);
        return () => el.removeEventListener("wheel", stop);
    }, [remount]);
    return ref;
};

export const TimetableEditor = ({ schedule: raw, stats, now = 0 }: { schedule: Schedule; stats: LineStats; now?: number }) => {
    // A DLL older than this UI sends none of the v2 fields; default them rather than crash.
    const schedule = withTimetableDefaults(raw);
    const leftRef = useWheelIsolation(schedule.timetable);
    const stops = stats.stops;
    const set = (p: Partial<Schedule>) => setSchedule({ ...schedule, ...p });
    const flags = schedule.timetableFlags;
    const setFlag = (f: number, on: boolean) => set({ timetableFlags: withFlag(flags, f, on) });

    // The anchor, by waypoint index (corners are not in `stops`).
    const anchor = stops.find((s) => s.waypoint === schedule.timetableStop);

    // Other lines at the anchor, from the line map's transfer list (same stop or same station).
    const map = useValue(lineMap$.binding);
    const transfers = anchor ? map.stops.find((s) => sameEntity(s.entity, anchor.stop))?.transfers ?? [] : [];

    const derived = useMemo(() => offsetsFromAnchor(stats.legs, schedule.timetableStop, schedule.timetableSlack), [stats.legs, schedule.timetableStop, schedule.timetableSlack]);
    const pointAt = (wp: number) => schedule.timingPoints.find((p) => p.waypoint === wp);
    const allPoints = (): TimingPoint[] => stops.filter((s) => s.waypoint !== schedule.timetableStop).map((s) => ({ waypoint: s.waypoint, offset: derived[s.waypoint] ?? 0 }));
    const togglePoint = (wp: number) => set({
        timingPoints: pointAt(wp) ? schedule.timingPoints.filter((p) => p.waypoint !== wp) : [...schedule.timingPoints, { waypoint: wp, offset: derived[wp] ?? 0 }],
    });
    // Offsets follow the slack: re-derive every existing point when it moves.
    const setSlack = (slack: number) => {
        const d = offsetsFromAnchor(stats.legs, schedule.timetableStop, slack);
        set({ timetableSlack: slack, timingPoints: schedule.timingPoints.map((p) => ({ ...p, offset: d[p.waypoint] ?? p.offset })) });
    };

    const listMode = has(flags, TimetableFlags.List);
    const departures = useMemo(() => departuresOfDay(schedule), [schedule]);

    const punct = (stats.punctuality ?? []).filter((p) => p.samples > 0);
    const onTime = punct.length ? punct.reduce((a, p) => a + p.onTime, 0) / punct.length : -1;
    const late = punct.length ? punct.reduce((a, p) => a + p.late, 0) / punct.length : 0;

    const formatName = vanilla.useNameFormat();
    const turnOn = () => set({
        timetable: !schedule.timetable,
        timetableInterval: schedule.timetableInterval || Math.round(minutesToFrames(10)),
        timetableStop: anchor?.waypoint ?? stops[0]?.waypoint ?? 0,
        timetableResync: schedule.timetableResync || 2,
        // 12 % extra on the timed stops' running times: schedulers pad running times well past the
        // average (the median makes half the buses late) and add 10–15 % recovery.
        timetableSlack: schedule.timetableSlack || DEFAULT_SLACK,
    });

    // --- Advice from scheduling practice (all informative) ---
    // The tightest departure gap: the interval, or the smallest gap in a list of set times.
    const gapMin = (() => {
        if (!listMode) return Math.max(1, Math.round(framesToMinutes(schedule.timetableInterval)));
        const d = [...departures].sort((a, b) => a - b);
        const gs = d.slice(1).map((t, k) => t - d[k]).filter((g) => g > 0);
        return gs.length ? Math.max(1, Math.round(framesToMinutes(Math.min(...gs)))) : 0;
    })();
    // Vehicles needed = cycle time ÷ headway, the cycle being the loop plus its recovery time.
    const loopMin = secondsToMinutes(stats.stableDuration);
    const recovery = schedule.timetableSlack || 0;
    const needed = gapMin > 0 && loopMin > 0 ? Math.ceil((loopMin * (1 + recovery)) / gapMin) : 0;

    const unit = realMinutes(schedule) ? "real min" : "min";
    const stopName = anchor ? formatName(anchor.name) : "the first stop";
    const pointMode: "anchor" | "some" | "all" = schedule.timingPoints.length === 0 ? "anchor" : stops.length > 1 && schedule.timingPoints.length === stops.length - 1 ? "all" : "some";
    // Two columns so nothing scrolls: the settings one step at a time on the left, the result
    // (summary, poster, trip matrix) always in view on the right. The steps used to stack in one
    // column with the timetable at the bottom, so every change meant scrolling down to see it.
    const STEPS = ["leave", "late", "stops"] as const;
    const STEP_NAMES: Readonly<Record<(typeof STEPS)[number], string>> = { leave: "1 · Leave", late: "2 · Late", stops: "3 · Stops" };
    const [step, setStep] = useState<(typeof STEPS)[number]>("leave");
    const stepAt = STEPS.indexOf(step);
    const goStep = (d: number): void => setStep(STEPS[(stepAt + d + STEPS.length) % STEPS.length]);

    const onOff = (
        <div className={styles.settingsCard}>
                <Field label="Timetable">
                    <SelectDropdown<boolean> pill className={styles.selectNarrow} options={[["Off", false], ["On", true]]} value={schedule.timetable} onChange={(on) => on !== schedule.timetable && turnOn()} />
                </Field>
                {/* Its own row: beside the switch it ran out of the narrow settings column. */}
                {schedule.timetable && stops.length > 0 && (
                    <Field label="Timed at">
                        {/* The anchor, by waypoint index; moving it drops the timing points (their offsets were from the old anchor). */}
                        <SelectDropdown<number> pill className={styles.ttFill} options={stops.map((s) => [formatName(s.name), s.waypoint] as [string, number])} value={schedule.timetableStop}
                            onChange={(wp) => set({ timetableStop: wp, timingPoints: [] })} />
                    </Field>
                )}
        </div>
    );
    if (!schedule.timetable) return <>{onOff}</>;

    return (
        <div className={styles.ttColumns}>
            <div ref={leftRef} className={styles.ttLeft}>
                {onOff}
                {/* The steps on the trip table's pager: ‹ 1 · Leave › cycles round the three. */}
                <div className={classNames(styles.pager, styles.ttStepPager)}>
                    <FlatButton className={styles.pagerArrow} onClick={() => goStep(-1)} tooltip={STEP_NAMES[STEPS[(stepAt + STEPS.length - 1) % STEPS.length]]}><Glyph src="Media/Glyphs/ThickStrokeArrowLeft.svg" /></FlatButton>
                    <div className={classNames(styles.pagerLabel, styles.ttStepLabel)}>{STEP_NAMES[step]}</div>
                    <FlatButton className={styles.pagerArrow} onClick={() => goStep(1)} tooltip={STEP_NAMES[STEPS[(stepAt + 1) % STEPS.length]]}><Glyph src="Media/Glyphs/ThickStrokeArrowRight.svg" /></FlatButton>
                </div>
                {/* Kept on every tab: it is the warning that decides whether the timetable can work at all. */}
                {step !== "leave" && needed > stats.fleet && stats.fleet > 0 && (
                    <div className={styles.ttStepWarn}>{`Needs about ${needed} vehicles, the line runs ${stats.fleet}: departures will be missed.`}</div>
                )}
                <Scrollable vertical className={styles.ttLeftScroll}>
                    {/* --- Step 1: when vehicles leave --- */}
                    {step === "leave" && <div className={classNames(styles.settingsCard, styles.ttStep)}>
                        <div className={styles.ttStepTitle}>{`1 · When do vehicles leave ${stopName}?`}</div>
                        <Field label="Departures">
                            {/* Set times start from the current grid, so switching never leaves the list empty. */}
                            <SelectDropdown<boolean> pill options={[["Regularly", false], ["At set times", true]]} value={listMode}
                                onChange={(list) => set(list
                                    ? { timetableFlags: withFlag(flags, TimetableFlags.List, true), timetableDepartures: schedule.timetableDepartures.length ? schedule.timetableDepartures : departures }
                                    : { timetableFlags: withFlag(flags, TimetableFlags.List, false) })} />
                        </Field>
                        {!listMode && (
                            <Field label="">
                                <FlatButton selected={has(flags, TimetableFlags.FollowBands)} onClick={() => setFlag(TimetableFlags.FollowBands, !has(flags, TimetableFlags.FollowBands))}
                                    tooltip="Use the schedule's headways: inside each Headway band the timetable leaves at that band's headway, counted from the band's start, and runs nothing where the line is closed. The number of vehicles then matches the timetable.">
                                    Match my schedule
                                </FlatButton>
                            </Field>
                        )}
                        {!listMode ? (
                            <>
                                <SliderField label={`First at ${formatTimeOfDay(schedule.timetableFirst)}`} value={Math.round(framesToMinutes(schedule.timetableFirst) / 5)} min={0} max={287}
                                    onChange={(v) => set({ timetableFirst: Math.round(minutesToFrames(v * 5)) })} />
                                <SliderField label="Then every" unit={unit} value={Math.max(1, Math.round(framesToMinutes(schedule.timetableInterval)))} min={1} max={120}
                                    onChange={(v) => set({ timetableInterval: Math.round(minutesToFrames(v)) })} />
                                {has(flags, TimetableFlags.FollowBands) && !schedule.enabled && (
                                    <div className={styles.ttStepNote}>Match my schedule needs the schedule switched on (Planner tab); until then First and Every apply all day.</div>
                                )}
                                {has(flags, TimetableFlags.FollowBands) && schedule.enabled && schedule.bands.some((b) => b.mode === BandMode.Headway) && (
                                    // TimetableMath.WaitRaw: a Headway band's own grid replaces First/Every inside it.
                                    <div className={styles.ttStepNote}>Inside Headway bands the band's headway is used; First and Every only apply outside them.</div>
                                )}
                            </>
                        ) : (
                            <DepartureList departures={schedule.timetableDepartures} unit={unit}
                                onChange={(list) => set({ timetableDepartures: list })} />
                        )}
                        {/* Clock-face (Swiss Takt): an interval that divides the hour gives the same minutes every hour. */}
                        {!listMode && gapMin < 60 && 60 % gapMin !== 0 && (
                            <div className={styles.ttStepNote}>
                                {`Every ${gapMin} min means different minutes past each hour. ${[10, 12, 15, 20, 30].filter((m) => Math.abs(m - gapMin) <= 5).map((m) => `${m}`).join(" or ") || "An interval that divides 60"} min would keep them the same every hour, which riders remember and other lines can meet.`}
                            </div>
                        )}
                        {needed > 0 && (
                            <div className={needed > stats.fleet && stats.fleet > 0 ? styles.ttStepWarn : styles.ttStepNote}>
                                {`At its busiest this needs about ${needed} vehicle${needed === 1 ? "" : "s"} (a ${Math.round(loopMin)} min loop${recovery > 0 ? ` + ${Math.round(recovery * 100)}% recovery` : ", with no recovery time (10–15 % is usual: Extra time per stop, step 3)"}, one leaving every ${gapMin} min); the line runs ${stats.fleet}.`
                                    + (needed > stats.fleet && stats.fleet > 0 ? " Too few: departures will be missed — give the line more vehicles or space the times out." : "")}
                            </div>
                        )}
                        {/* Timetable or spacing? Around a 12–13 min headway riders stop reading timetables. */}
                        {gapMin > 0 && (
                            <div className={styles.ttStepNote}>
                                {gapMin <= 12
                                    ? `Every ${gapMin} min is frequent: most riders turn up without checking the time, so even spacing matters more than the clock. Smart spacing (step 3) often serves such a line better than timed stops.`
                                    : `Every ${gapMin} min: riders time their arrival to the timetable, so a bus leaving early strands them. Timed stops (step 3) hold early buses back.`}
                            </div>
                        )}
                        {/* Was the More tab: the one thing in it is about when vehicles leave. */}
                        {transfers.length > 0 && (
                            <Field label="Other lines here" help="timetable.pulse">
                                <FlatButton onClick={() => pulseTimetable(schedule.entity)}
                                    tooltip="Give the other lines at this stop (and its station) the same departure times, so passengers can change between them without a long wait. Replaces their timetables.">
                                    {`Give ${transfers.length} line${transfers.length === 1 ? "" : "s"} the same times`}
                                </FlatButton>
                            </Field>
                        )}
                    </div>}

                    {/* --- Step 2: late vehicles --- */}
                    {step === "late" && <div className={classNames(styles.settingsCard, styles.ttStep)}>
                        <div className={styles.ttStepTitle}>2 · What if a vehicle is late?</div>
                        <Field label="A late vehicle">
                            <SelectDropdown<boolean> pill options={[["Waits for the next departure", false], ["Leaves straight away", true]]} value={has(flags, TimetableFlags.LeaveIfLate)}
                                onChange={(leave) => set(leave
                                    ? { timetableFlags: withFlag(flags, TimetableFlags.LeaveIfLate, true), timetableLateTolerance: schedule.timetableLateTolerance || Math.round(minutesToFrames(5)) }
                                    : { timetableFlags: withFlag(flags, TimetableFlags.LeaveIfLate, false) })} />
                        </Field>
                        {has(flags, TimetableFlags.LeaveIfLate) && (
                            <SliderField label="If no more than" unit={`${unit} late`} value={Math.round(framesToMinutes(schedule.timetableLateTolerance))} min={1} max={60}
                                onChange={(v) => set({ timetableLateTolerance: Math.round(minutesToFrames(v)) })} />
                        )}
                        <SliderField label="Reset after (missed)" unit="" value={schedule.timetableResync || 2} min={1} max={10}
                            onChange={(v) => set({ timetableResync: v })} />
                        <div className={styles.ttStepNote}>If the line stalls and nothing leaves for this many departures, the next vehicle takes the next departure from now instead of working through the missed ones.</div>
                    </div>}

                    {/* --- Step 3: timing along the route --- */}
                    {step === "stops" && <div className={classNames(styles.settingsCard, styles.ttStep)}>
                        <div className={styles.ttStepTitle}>3 · What happens at each stop?</div>
                        <StopModes schedule={schedule} stops={stops} legs={stats.legs} derived={derived} set={set} unit={unit} />
                        <Field label="Quick set" help="timetable.points">
                            {/* "Some stops" is what clicking stops in the printed timetable makes; picking it keeps them. */}
                            <SelectDropdown<"anchor" | "some" | "all"> pill
                                options={[["No timed stops", "anchor"], ["Some stops timed", "some"], ["Every stop timed", "all"]]}
                                value={pointMode}
                                onChange={(v) => {
                                    if (v === "anchor") set({ timingPoints: [] });
                                    else if (v === "all") {
                                        // Every stop timed, with the default 12 % extra when none was set yet.
                                        const slack = schedule.timetableSlack || DEFAULT_SLACK;
                                        const d = offsetsFromAnchor(stats.legs, schedule.timetableStop, slack);
                                        set({ timetableSlack: slack, timingPoints: stops.filter((s) => s.waypoint !== schedule.timetableStop).map((s) => ({ waypoint: s.waypoint, offset: d[s.waypoint] ?? 0 })) });
                                    }
                                }} />
                        </Field>
                        {/* Own row: beside the dropdown it was cut off by the narrow column. */}
                        {schedule.timingPoints.length > 0 && (
                            <Field label="">
                                <FlatButton onClick={() => setSlack(schedule.timetableSlack)} tooltip="Work out the stop times again from how long the legs take now">Recalculate stop times</FlatButton>
                            </Field>
                        )}
                        {schedule.timingPoints.length > 0 && (
                            <SliderField label="Extra time per stop" unit="%" value={Math.round(schedule.timetableSlack * 100)} min={0} max={50} onChange={(v) => setSlack(v / 100)} />
                        )}
                        <div className={styles.ttStepNote}>
                            Timed: an early vehicle waits for its time. Space out: wait until the vehicle before left at least this long ago. Wait: stay at least this long. Wait for load: until this full (or 10 min). Skip: drive past. Extra time per stop makes timed stops easier to keep.
                        </div>
                    </div>}

                </Scrollable>
            </div>

            {/* --- The result, always in view --- */}
            <div className={styles.ttRight}>
                <TimetableSummary schedule={schedule} stopName={stopName} departures={departures} pointMode={pointMode} unit={unit} />
                <div className={styles.hint}>
                    {onTime < 0
                        ? `${departures.length} departures a day. No punctuality measured yet.`
                        : `${departures.length} departures a day · ${Math.round(onTime * 100)}% on time · ${formatDuration(late)} late on average.`}
                </div>
                <TimetableGrid schedule={schedule} stats={stats} departures={departures} derived={derived} now={now} onTogglePoint={togglePoint} />
            </div>
        </div>
    );
};

/** The timetable in a sentence or two, rebuilt from the settings, so the player can check what they set. */
const TimetableSummary = ({ schedule, stopName, departures, pointMode, unit }: {
    schedule: Schedule; stopName: string; departures: number[]; pointMode: "anchor" | "some" | "all"; unit: string;
}) => {
    const flags = schedule.timetableFlags;
    if (!schedule.timetable) {
        return <div className={styles.ttSummary}>No timetable: vehicles leave whenever the schedule spaces them. Switch it on to make them leave at set clock times.</div>;
    }
    const every = Math.max(1, Math.round(framesToMinutes(schedule.timetableInterval)));
    const when = has(flags, TimetableFlags.List)
        ? departures.length === 0
            ? `No departure times set yet at ${stopName}.`
            : `Vehicles leave ${stopName} at ${departures.length} set time${departures.length === 1 ? "" : "s"} a day, first ${formatTimeOfDay(departures[0])}, last ${formatTimeOfDay(departures[departures.length - 1])}.`
        : has(flags, TimetableFlags.FollowBands) && schedule.enabled
            ? `Vehicles leave ${stopName} at the schedule's headway in each band, otherwise every ${every} ${unit} from ${formatTimeOfDay(schedule.timetableFirst)}.`
            : `Vehicles leave ${stopName} every ${every} ${unit}, from ${formatTimeOfDay(schedule.timetableFirst)}.`;
    const late = has(flags, TimetableFlags.LeaveIfLate)
        ? `A vehicle up to ${Math.round(framesToMinutes(schedule.timetableLateTolerance))} ${unit} late leaves straight away; a later one waits for the next departure.`
        : "A late vehicle waits for the next departure.";
    const along = pointMode === "anchor" ? "Along the route they run as traffic allows."
        : pointMode === "all" ? "They keep to time at every stop."
        : `They also keep to time at ${schedule.timingPoints.length} other stop${schedule.timingPoints.length === 1 ? "" : "s"}.`;
    const warn = has(flags, TimetableFlags.List) && departures.length === 0 ? "" : null;
    return (
        <div className={styles.ttSummary}>
            <div>{`${when} ${late} ${along}`}</div>
            {warn !== null && <div className={styles.ttSummaryWarn}>Add departure times in step 1, or vehicles will not leave on a timetable.</div>}
        </div>
    );
};

type StopMode = "normal" | "timed" | "space" | "smart" | "wait" | "load" | "skip" | "custom";
const MODE_OPTIONS: [string, StopMode][] = [
    ["Normal", "normal"], ["Timed", "timed"], ["Space out", "space"], ["Smart spacing", "smart"], ["Wait", "wait"], ["Wait for load", "load"], ["Skip", "skip"],
];
const MODE_TIPS = [
    "Stops as usual",
    "An early vehicle waits here for its time (the anchor's departure plus the time to get here)",
    "Leaves only once the vehicle before it left at least this long ago — keeps vehicles apart",
    "Holds each bus by how close it runs behind the one in front (Daganzo's headway-based holding): a close follower waits longer, a late one behind a gap hardly waits. Best on lines without a timetable",
    "Stays at least this long",
    "Waits until this full, or 10 minutes at most",
    "Drives past",
];
const allDay = (e: { start?: number; end?: number }) => (e.start ?? 0) === (e.end ?? 0);

/**
 * One mode per stop, TPF's Timetables recipe: every stop of the line in a list, each set to
 * Normal / Timed / Space out / Wait / Wait for load / Skip. The modes are the existing per-stop
 * data (timing points, wait stops — "Space out" is a wait stop with a minimum gap — and skips);
 * a stop with time-of-day entries (from the Planner's stop plan) shows "Part of the day" and is
 * only replaced when its mode is changed here.
 */
/** One clock minute in frames (drag snap for timed stops). */
const MIN_F = TICKS_PER_DAY / 1440;
/** With no timed stop after it, a timed stop's slider reaches this many minutes past its current time. */
const TIMED_HEADROOM_MIN = 60;
const StopModes = ({ schedule, stops, legs, derived, set, unit }: {
    schedule: Schedule; stops: LineStats["stops"]; legs: LineStats["legs"]; derived: number[]; set: (p: Partial<Schedule>) => void; unit: string;
}) => {
    const formatName = vanilla.useNameFormat();
    const skips = schedule.skipStops ?? [];
    const modeOf = (wp: number): StopMode => {
        const tp = schedule.timingPoints.filter((p) => p.waypoint === wp);
        const lw = schedule.loadWaits.filter((w) => w.waypoint === wp);
        const sk = skips.filter((k) => k.waypoint === wp);
        if ([...tp, ...lw, ...sk].some((e) => !allDay(e))) return "custom";
        if (sk.length) return "skip";
        if (tp.length) return "timed";
        const w = lw[0];
        if (!w) return "normal";
        if ((w.alpha ?? 0) > 0) return "smart";
        if ((w.minGap ?? 0) > 0) return "space";
        if (w.minLoad > 0) return "load";
        return "wait";
    };
    const setMode = (wp: number, mode: StopMode, value?: number) => {
        const timingPoints = schedule.timingPoints.filter((p) => p.waypoint !== wp);
        const loadWaits = schedule.loadWaits.filter((w) => w.waypoint !== wp);
        const skipStops = skips.filter((k) => k.waypoint !== wp);
        const min = (m: number) => Math.round(minutesToFrames(m));
        // A first timed stop brings the default 12 % extra time with it (padded running times).
        const slack = mode === "timed" && !schedule.timetableSlack ? DEFAULT_SLACK : schedule.timetableSlack;
        if (mode === "timed") timingPoints.push({ waypoint: wp, offset: offsetsFromAnchor(legs, schedule.timetableStop, slack)[wp] ?? derived[wp] ?? 0 });
        if (slack !== schedule.timetableSlack) {
            set({ timingPoints: timingPoints.map((p) => ({ ...p, offset: offsetsFromAnchor(legs, schedule.timetableStop, slack)[p.waypoint] ?? p.offset })), loadWaits, skipStops, timetableSlack: slack });
            return;
        }
        // Smart spacing: α = 0.6 (a common control strength in the headway-holding literature), slack d̄ in minutes.
        if (mode === "smart") loadWaits.push({ waypoint: wp, minLoad: 0, minWait: 0, maxWait: 60, alpha: 0.6, slack: min(value ?? 1) });
        if (mode === "space") loadWaits.push({ waypoint: wp, minLoad: 0, minWait: 0, maxWait: 60, minGap: min(value ?? 5) });
        if (mode === "wait") loadWaits.push({ waypoint: wp, minLoad: 0, minWait: min(value ?? 2), maxWait: min(value ?? 2) });
        if (mode === "load") loadWaits.push({ waypoint: wp, minLoad: (value ?? 80) / 100, minWait: 0, maxWait: min(10) });
        if (mode === "skip") skipStops.push({ waypoint: wp, start: 0, end: 0 });
        set({ timingPoints, loadWaits, skipStops });
    };
    // The editable number for a mode, in the units its slider shows.
    const valueOf = (wp: number, mode: StopMode) => {
        const w = schedule.loadWaits.find((x) => x.waypoint === wp);
        if (!w) return 0;
        return mode === "smart" ? Math.round(framesToMinutes(w.slack ?? 0)) : mode === "space" ? Math.round(framesToMinutes(w.minGap ?? 0)) : mode === "wait" ? Math.round(framesToMinutes(w.minWait ?? 0)) : Math.round(w.minLoad * 100);
    };
    // TPF's Timetables line editor: the stops as a numbered strip on a track, each with its journey
    // time and its rule beside it; the selected stop is edited in the panel on the right.
    const [sel, setSel] = useState(-1);
    const n = stops.length;
    const selected = stops.find((x) => x.waypoint === sel) ?? stops.find((x) => x.waypoint !== schedule.timetableStop) ?? stops[0];
    const journey = (wp: number) => {
        const leg = legs[(wp - 1 + legs.length) % Math.max(1, legs.length)];
        const secs = leg ? (leg.achieved > 0 ? leg.achieved : leg.planned) : 0;
        return secs > 0 ? `${Math.max(1, Math.round(secondsToMinutes(secs)))} min` : "—";
    };
    const rule = (wp: number): string => {
        if (wp === schedule.timetableStop) return "Departs on the timetable";
        const mode = modeOf(wp);
        const tp = schedule.timingPoints.find((p) => p.waypoint === wp);
        switch (mode) {
            case "timed": return `Timed · ${Math.round(framesToMinutes(tp?.offset ?? 0))} min after departure`;
            case "space": return `Space out · ${valueOf(wp, mode)} ${unit}`;
            case "smart": return `Smart spacing · slack ${valueOf(wp, mode)} ${unit}`;
            case "wait": return `Wait · ${valueOf(wp, mode)} ${unit}`;
            case "load": return `Wait for load · ${valueOf(wp, mode)}% full`;
            case "skip": return "Skip";
            case "custom": return "Part of the day (stop plan)";
            default: return "";
        }
    };
    const mode = selected ? modeOf(selected.waypoint) : "normal";
    const isAnchor = selected?.waypoint === schedule.timetableStop;

    // The trip plan, folded into the strip (it was a separate time–stop chart listing the same
    // stops again, too wide for the settings column): per row the leg into the stop as a bar
    // (solid = measured, faint = planned) and the minutes after departure. A timed stop's time is
    // set in the editor above (slider, ±1, planned / drive). Rows run from the departure stop.
    const anchorWp = schedule.timetableStop;
    const at = Math.max(0, stops.findIndex((x) => x.waypoint === anchorWp));
    const ordered = stops.slice(at).concat(stops.slice(0, at));
    const natural = offsetsFromAnchor(legs, anchorWp, 0);
    const pointAt = (wp: number) => schedule.timingPoints.find((p) => p.waypoint === wp);
    const timeAt = (wp: number) => (wp === anchorWp ? 0 : pointAt(wp)?.offset ?? derived[wp] ?? natural[wp] ?? 0);
    const legOf = (wp: number) => legs[(wp - 1 + legs.length) % Math.max(1, legs.length)];
    const maxLeg = Math.max(1, ...ordered.map((st) => { const l = legOf(st.waypoint); return l ? Math.max(l.planned, l.achieved) : 0; }));
    // A timed stop cannot pass the timed stop (or departure) before or after it: [lo, hi] frames.
    const boundsAt = (i: number): readonly [number, number] => {
        const before = ordered.slice(0, i).reverse().find((s) => s.waypoint === anchorWp || pointAt(s.waypoint));
        const after = ordered.slice(i + 1).find((s) => pointAt(s.waypoint));
        return [before ? timeAt(before.waypoint) + MIN_F : MIN_F, after ? (pointAt(after.waypoint)?.offset ?? Infinity) - MIN_F : Infinity];
    };
    // The selected timed stop's time, set exactly: the slider / number box and the drive-time reset.
    const setTimeAt = (wp: number, frames: number): void => set({ timingPoints: schedule.timingPoints.map((q) => (q.waypoint === wp ? { ...q, offset: frames } : q)) });

    const strip = (
            <div className={styles.lsStrip}>
                {ordered.map((st, k) => {
                    const on = st.waypoint === selected?.waypoint;
                    const r = rule(st.waypoint);
                    const isDep = st.waypoint === anchorWp;
                    const l = legOf(st.waypoint);
                    const t = timeAt(st.waypoint);
                    const prev = k > 0 ? ordered[k - 1].waypoint : st.waypoint;
                    // Scheduled faster than vehicles drive it: they will reach this stop late.
                    const tight = !isDep && t - timeAt(prev) + MIN_F < (natural[st.waypoint] ?? 0) - (natural[prev] ?? 0);
                    return (
                        <div key={st.waypoint} className={on ? styles.lsRowOn : styles.lsRow} onClick={() => setSel(st.waypoint)}>
                            <div className={styles.lsTrack}>
                                <div className={k === 0 ? styles.lsRailHidden : styles.lsRail} />
                                <div className={isDep ? styles.lsDotAnchor : r ? styles.lsDotRule : styles.lsDot}>{`${k + 1}`}</div>
                                <div className={k === n - 1 ? styles.lsRailHidden : styles.lsRail} />
                            </div>
                            <div className={styles.lsText}>
                                <div className={styles.lsName}>{formatName(st.name)}</div>
                                <div className={styles.lsSub}>{isDep ? "Departure" : `Leg ${journey(st.waypoint)}`}</div>
                                {r && <div className={styles.lsRule}>{r}</div>}
                            </div>
                            <div className={styles.lsTiming}>
                                {!isDep && l && (
                                    <div className={styles.lsBar}>
                                        <div className={styles.lsBarPlan} style={{ width: `${(100 * l.planned) / maxLeg}%` }} />
                                        {l.achieved > 0 && <div className={l.achieved > l.planned * 1.2 ? styles.lsBarSlow : styles.lsBarReal} style={{ width: `${(100 * l.achieved) / maxLeg}%` }} />}
                                    </div>
                                )}
                                <div className={tight ? styles.lsMinTight : styles.lsMin} title={tight ? "Scheduled faster than vehicles drive it: they will arrive late" : undefined}>
                                    {isDep ? "0" : `+${Math.round(framesToMinutes(t))}`}
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>
        );
    return (
        <div className={styles.lsWrap}>
            {selected && (
                <div className={styles.lsPanel}>
                    <div className={styles.lsPanelTitle}>{formatName(selected.name)}</div>
                    {isAnchor ? (
                        <div className={styles.ttStepNote}>The departure stop: vehicles leave here on the timetable (step 1). Pick another stop below to give it a rule.</div>
                    ) : (
                        <>
                            <div className={styles.row}>
                                <span className={styles.lsLabel}>Mode</span>
                                <SelectDropdown<StopMode> pill tips={mode === "custom" ? undefined : MODE_TIPS}
                                    options={mode === "custom" ? [["Part of the day", "custom"], ...MODE_OPTIONS] : MODE_OPTIONS}
                                    value={mode} onChange={(m) => m !== mode && setMode(selected.waypoint, m)} />
                            </div>
                            {mode === "timed" && (() => {
                                const i = ordered.findIndex((s) => s.waypoint === selected.waypoint);
                                const [lo, hi] = boundsAt(i);
                                const toMin = (f: number): number => Math.round(framesToMinutes(f));
                                const now = toMin(timeAt(selected.waypoint));
                                const drive = toMin(natural[selected.waypoint] ?? 0);
                                const planned = toMin(derived[selected.waypoint] ?? natural[selected.waypoint] ?? 0);
                                const min = toMin(lo);
                                const max = Number.isFinite(hi) ? toMin(hi) : Math.max(now, planned) + TIMED_HEADROOM_MIN;
                                const put = (m: number): void => setTimeAt(selected.waypoint, Math.round(minutesToFrames(Math.min(max, Math.max(min, m)))));
                                return (
                                    <>
                                        <SliderField label={`Leaves at (+${unit})`} unit="" value={now} min={min} max={max} onChange={put} />
                                        <div className={styles.row}>
                                            <span className={styles.lsLabel} />
                                            <FlatButton onClick={() => put(now - 1)} disabled={now <= min} tooltip="One minute earlier">−1</FlatButton>
                                            <FlatButton onClick={() => put(now + 1)} disabled={now >= max} tooltip="One minute later">+1</FlatButton>
                                            <FlatButton onClick={() => put(planned)} selected={now === planned} tooltip="Drive time plus the extra time per stop">{`Planned +${planned}`}</FlatButton>
                                            <FlatButton onClick={() => put(drive)} selected={now === drive} tooltip="Drive time only, no margin">{`Drive +${drive}`}</FlatButton>
                                        </div>
                                        <div className={now < drive ? styles.ttStepWarn : styles.ttStepNote}>
                                            {now < drive
                                                ? `Vehicles need about ${drive} min to get here, so they will arrive ${drive - now} min late.`
                                                : `Vehicles need about ${drive} min to get here: ${now - drive} min to spare. Between +${min} and +${max} (the timed stops either side).`}
                                        </div>
                                    </>
                                );
                            })()}
                            {mode === "smart" && (
                                <SliderField label="Planned slack" unit={unit} value={valueOf(selected.waypoint, mode)} min={0} max={10}
                                    onChange={(v) => setMode(selected.waypoint, mode, v)} />
                            )}
                            {(mode === "space" || mode === "wait") && (
                                <SliderField label={mode === "space" ? "At least apart" : "Stay at least"} unit={unit} value={valueOf(selected.waypoint, mode)} min={1} max={30}
                                    onChange={(v) => setMode(selected.waypoint, mode, v)} />
                            )}
                            {mode === "load" && (
                                <SliderField label="Until full" unit="%" value={valueOf(selected.waypoint, mode)} min={10} max={100}
                                    onChange={(v) => setMode(selected.waypoint, mode, v)} />
                            )}
                            <div className={styles.ttStepNote}>{MODE_TIPS[MODE_OPTIONS.findIndex(([, m]) => m === mode)] ?? "Set for part of the day from the Planner's stop plan; choosing a mode here replaces that."}</div>
                        </>
                    )}
                </div>
            )}
            {strip}
        </div>
    );
};
const STEP5 = minutesToFrames(5);
const at5 = (steps: number) => Math.round(steps * STEP5) % TICKS_PER_DAY;
const withTimes = (list: number[], add: number[]) => [...new Set([...list, ...add])].sort((a, b) => a - b);

/**
 * The set departure times as a printed timetable: one row per hour with its minutes. Click a
 * minute to remove it; add one time, or fill a range at a fixed interval.
 */
const DepartureList = ({ departures, unit, onChange }: { departures: number[]; unit: string; onChange: (list: number[]) => void }) => {
    const [addAt, setAddAt] = useState(6 * 12);   // 5-minute steps
    const [from, setFrom] = useState(6 * 12);
    const [to, setTo] = useState(22 * 12);
    const [every, setEvery] = useState(15);
    const hours = new Map<number, number[]>();
    for (const d of departures) {
        const m = Math.round(framesToMinutes(d));
        const h = Math.floor(m / 60) % 24;
        hours.set(h, [...(hours.get(h) ?? []), d]);
    }
    // "The same minutes every hour": the clock-face pattern most real timetables are.
    const [pattern, setPattern] = useState<number[]>([0, 30]);
    const repeatHourly = () => {
        const a = Math.floor(from / 12), b = Math.floor(to / 12);
        const add: number[] = [];
        for (let h = a; h <= (b >= a ? b : b + 24); h++) for (const m of pattern) add.push(Math.round(minutesToFrames((h % 24) * 60 + m)) % TICKS_PER_DAY);
        onChange(withTimes(departures, add));
    };
    const fill = () => {
        const add: number[] = [];
        const a = at5(from), b = at5(to), step = Math.max(1, Math.round(minutesToFrames(every)));
        for (let t = a; t <= (b >= a ? b : b + TICKS_PER_DAY); t += step) add.push(t % TICKS_PER_DAY);
        onChange(withTimes(departures, add));
    };
    return (
        <>
            <div className={styles.row}>
                <SliderField compact label={`Add ${formatTimeOfDay(at5(addAt))}`} value={addAt} min={0} max={287} onChange={setAddAt} />
                <FlatButton onClick={() => onChange(withTimes(departures, [at5(addAt)]))}>Add</FlatButton>
            </div>
            <div className={styles.row}>
                <SliderField compact label={`From ${formatTimeOfDay(at5(from))}`} value={from} min={0} max={287} onChange={setFrom} />
                <SliderField compact label={`to ${formatTimeOfDay(at5(to))}`} value={to} min={0} max={287} onChange={setTo} />
                <SliderField compact label="every" unit={unit} value={every} min={1} max={120} onChange={setEvery} />
                <FlatButton onClick={fill} tooltip="Add departures at this interval between the two times (times already in the list stay)">Fill</FlatButton>
            </div>
            <div className={styles.ttHour}>
                <div className={styles.inlineHint}>Every hour at :</div>
                {Array.from({ length: 12 }, (_, k) => k * 5).map((m) => (
                    <div key={m} className={pattern.includes(m) ? styles.ttMinuteOn : styles.ttMinute}
                        onClick={() => setPattern(pattern.includes(m) ? pattern.filter((x) => x !== m) : [...pattern, m].sort((x, y) => x - y))}>
                        {m.toString().padStart(2, "0")}
                    </div>
                ))}
                <FlatButton onClick={repeatHourly} disabled={pattern.length === 0}
                    tooltip="Add these minutes in every hour between From and to above: a clock-face timetable">Repeat hourly</FlatButton>
            </div>
            <div className={styles.ttTimes}>
                {departures.length === 0 && <div className={styles.ttStepNote}>No times yet. Add one, or fill a range above.</div>}
                {[...hours.keys()].sort((a, b) => a - b).map((h) => (
                    <div key={h} className={styles.ttHour}>
                        <div className={styles.ttHourLabel}>{`${h.toString().padStart(2, "0")}`}</div>
                        {hours.get(h)!.map((d) => (
                            <div key={d} className={styles.ttMinute} onClick={() => onChange(departures.filter((x) => x !== d))}>
                                {formatTimeOfDay(d).slice(-2)}
                            </div>
                        ))}
                    </div>
                ))}
            </div>
            {departures.length > 0 && (
                <div className={styles.row}>
                    <span className={styles.inlineHint}>{`${departures.length} departures · click a minute to remove it`}</span>
                    <span className={styles.spacer} />
                    <FlatButton onClick={() => onChange([])}>Clear all</FlatButton>
                </div>
            )}
        </>
    );
};

/** The printed timetable: stops down, departures across, from now; a click on a stop toggles its timing point. */
const TimetableGrid = ({ schedule, stats, departures, derived, now, onTogglePoint }: {
    schedule: Schedule; stats: LineStats; departures: number[]; derived: number[]; now: number; onTogglePoint: (wp: number) => void;
}) => {
    const [page, setPage] = useState(0);
    const nameOf = vanilla.useNameFormat() as (n: any) => string; // before the early return (hooks run every render)
    if (departures.length === 0) return <div className={styles.hint}>No departures.</div>;
    const firstNext = Math.max(0, departures.findIndex((d) => d >= now));
    const start = (((firstNext + page * COLUMNS) % departures.length) + departures.length) % departures.length;
    const cols = Array.from({ length: Math.min(COLUMNS, departures.length) }, (_, i) => departures[(start + i) % departures.length]);
    // Order the rows from the anchor round the loop.
    const anchorAt = Math.max(0, stats.stops.findIndex((s) => s.waypoint === schedule.timetableStop));
    const rows = stats.stops.slice(anchorAt).concat(stats.stops.slice(0, anchorAt));
    const point = (wp: number) => schedule.timingPoints.find((p) => p.waypoint === wp);
    // Arrival at a timed stop: the drive time without the extra time per stop. Where it is a
    // minute or more before the departure, the cell shows both (arr / dep), as station timetables do.
    const driving = offsetsFromAnchor(stats.legs, schedule.timetableStop, 0);

    // The overview table's own parts (the Fleet / Depots tabs): its header with a column per
    // trip, then one line-item row per stop, stop name in the wide cell, one cell per departure.
    const pageCls = vanilla.overviewPage;
    const item = vanilla.lineItem;

    // "Minutes past the hour" (the most readable form in timetable user studies): when every full
    // hour between the first and last departure repeats the same minutes, say so in one line.
    const pastHour = (() => {
        const mins = departures.map((d) => Math.round(framesToMinutes(d)));
        if (mins.length < 4) return null;
        const byHour = new Map<number, number[]>();
        for (const m of mins) byHour.set(Math.floor(m / 60) % 24, [...(byHour.get(Math.floor(m / 60) % 24) ?? []), m % 60]);
        const hours = [...byHour.keys()].sort((a, b) => a - b);
        const inner = hours.slice(1, -1);
        if (inner.length < 2) return null;
        const key = (h: number) => [...byHour.get(h)!].sort((a, b) => a - b).join(",");
        const pattern = key(inner[0]);
        if (!inner.every((h) => key(h) === pattern)) return null;
        // Round the clock (first in the first hour, last in the last) reads "all day", not "00:00–00:00".
        const allDay = hours[0] === 0 && hours[hours.length - 1] === 23;
        return { minutes: pattern.split(",").map((m) => `:${m.padStart(2, "0")}`).join(" "), span: allDay ? "all day" : `${formatTimeOfDay(departures[0])}–${formatTimeOfDay(departures[departures.length - 1])}` };
    })();
    return (
        <div className={classNames(styles.ttGrid, styles.ttCard)}>
            <div className={styles.row}>
                <span className={styles.sectionTitle}>Timetable</span>
                <span className={styles.spacer} />
                {/* One joined pager: ‹ window › and, once paged away, a jump back to now. */}
                {page !== 0 && <FlatButton className={styles.pagerNow} onClick={() => setPage(0)} tooltip="Back to the next departures">Now</FlatButton>}
                <div className={styles.pager}>
                    <FlatButton className={styles.pagerArrow} onClick={() => setPage(page - 1)} tooltip="Earlier departures"><Glyph src="Media/Glyphs/ThickStrokeArrowLeft.svg" /></FlatButton>
                    <div className={styles.pagerLabel}>{`${formatTimeOfDay(cols[0])} – ${formatTimeOfDay(cols[cols.length - 1])}`}</div>
                    <FlatButton className={styles.pagerArrow} onClick={() => setPage(page + 1)} tooltip="Later departures"><Glyph src="Media/Glyphs/ThickStrokeArrowRight.svg" /></FlatButton>
                </div>
            </div>
            {pastHour && (
                <div className={styles.ttPastHour}>
                    {`From ${rows[0] ? nameOf(rows[0].name) : "the departure stop"}: at ${pastHour.minutes} past each hour, ${pastHour.span}`}
                </div>
            )}
            <div className={styles.ttSplit}>
            {/* The departure stop's poster: hours down, each departure's minutes across, as printed at stops. */}
            <StopPoster departures={departures} title={rows[0] ? nameOf(rows[0].name) : "Departure stop"} now={now} />
            <div className={styles.ttMatrix}>
            <div className={pageCls.header}>
                <div className={pageCls.legends}>
                    <div className={pageCls.cellSingle} />
                    <div className={classNames(pageCls.cellWide, pageCls.alignLeft)}><div className={pageCls.buttonLabel}>Stop</div></div>
                    {cols.map((_, i) => (
                        <div key={i} className={pageCls.cellDouble}><div className={pageCls.buttonLabel}>{`Trip ${i + 1}`}</div></div>
                    ))}
                </div>
            </div>
            {rows.map((s) => {
                const isAnchor = s.waypoint === schedule.timetableStop;
                const p = point(s.waypoint);
                const offset = isAnchor ? 0 : p ? p.offset : derived[s.waypoint] ?? 0;
                return (
                    <div key={s.waypoint} className={classNames(item.transportationLineItem, rows.indexOf(s) % 2 === 1 && styles.ttZebra)}>
                        <div className={classNames(item.container, (isAnchor || p) && styles.ttHold)}
                            onClick={() => !isAnchor && onTogglePoint(s.waypoint)}>
                            <div className={pageCls.cellSingle}>
                                {isAnchor ? <Glyph src={anchorIcon} className={styles.glyphAnchor} /> : p ? <Glyph src={timingIcon} className={styles.glyphTiming} /> : <span className={styles.dim}>·</span>}
                            </div>
                            <div className={classNames(pageCls.cellWide, pageCls.alignLeft)}><LocalizedEntityName value={s.name} /></div>
                            {cols.map((d, i) => (
                                <div key={i} className={classNames(pageCls.cellDouble, !(isAnchor || p) && styles.dim)}>
                                    {p && offset - (driving[s.waypoint] ?? offset) >= minutesToFrames(1)
                                        ? `${formatTimeOfDay(d + (driving[s.waypoint] ?? offset))} / ${formatTimeOfDay(d + offset)}`
                                        : formatTimeOfDay(d + offset)}
                                </div>
                            ))}
                        </div>
                    </div>
                );
            })}
            </div>
            </div>
            <div className={classNames(styles.row, styles.ttLegend)}>
                <Glyph src={anchorIcon} className={styles.glyphAnchor} /><span>anchor</span>
                <Glyph src={timingIcon} className={styles.glyphTiming} /><span>timing point, held to the minute (arrives / leaves when they differ)</span>
                <span className={styles.dim}>· others are estimates from the leg times. Click a stop to make it a timing point.</span>
            </div>
        </div>
    );
};

/**
 * A stop timetable as printed at bus stops (the most readable form in timetable user studies):
 * hours down the side, the minutes of every departure in that hour beside them, the current hour
 * marked. Drawing only.
 */
const StopPoster = ({ departures, title, now }: { departures: number[]; title: string; now: number }) => {
    const byHour = new Map<number, number[]>();
    for (const d of departures) {
        const m = Math.round(framesToMinutes(d)) % 1440;
        byHour.set(Math.floor(m / 60), [...(byHour.get(Math.floor(m / 60)) ?? []), m % 60]);
    }
    const hours = [...byHour.keys()].sort((a, b) => a - b);
    const nowHour = Math.floor((Math.round(framesToMinutes(now)) % 1440) / 60);
    // The hour list is pinned from below the header to the card's bottom: measured live, Gameface
    // never grew a flex-grow child into the stretched card's height (it stayed at its min-height).
    const headRef = useRef<HTMLDivElement>(null);
    const bodyRef = useWheelIsolation(hours.length > 0);
    const [top, setTop] = useState(0);
    useEffect(() => {
        const el = headRef.current;
        if (el && el.offsetTop + el.offsetHeight !== top) setTop(el.offsetTop + el.offsetHeight);
    });
    if (hours.length === 0) return null;
    return (
        <div className={styles.poster}>
            <div ref={headRef} className={styles.posterHead}>
                <div className={styles.posterTitle}>{title}</div>
                <div className={styles.posterSub}>departures</div>
            </div>
            {/* As tall as the trip matrix beside it, scrolling the rest: 24 hour rows ran far past it. */}
            <div ref={bodyRef} className={styles.posterBody} style={{ top: `${top}px` }}><Scrollable vertical className={styles.posterScroll}>
            {hours.map((h) => (
                <div key={h} className={h === nowHour ? styles.posterRowNow : styles.posterRow}>
                    <div className={styles.posterHour}>{h.toString().padStart(2, "0")}</div>
                    {/* Unique minutes: the day's last departure can round onto 00:00 and repeat the first. */}
                    <div className={styles.posterMins}>{[...new Set(byHour.get(h)!)].sort((a, b) => a - b).map((m) => m.toString().padStart(2, "0")).join("  ")}</div>
                </div>
            ))}
            </Scrollable></div>
        </div>
    );
};