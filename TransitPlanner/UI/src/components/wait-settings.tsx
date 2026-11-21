import { useEffect, useState } from "react";
import { useValue } from "cs2/api";
import { recorder$, setSchedule, watchRecorder } from "../bindings";
import { realMinutes } from "../timetable";
import { DepartureReason, framesToMinutes, minutesToFrames, RecorderBoard, sameEntity, Schedule } from "../types";
import { vanilla } from "../vanilla";
import { Segmented } from "./segmented";
import { SliderField } from "./slider-field";
import styles from "./planner.module.scss";

// Wait for load (TP_LoadWait / TP_LoadWaitSystem), shared by the freight and passenger pages: a
// vehicle loading at a chosen stop leaves once it has waited the shortest time AND it is full
// enough or the longest time is up — or, with "Leave on time" on a timetabled line, when its time
// at the stop comes, however full. Every waiting stop on a line shares one set of settings.
//
// Players read the three sliders as a timetable feature (a late bus catching up), so the panel
// starts from a goal, says what the settings add up to, and shows what the last departures did.

type Wait = Schedule["loadWaits"][number];
type Goal = "fill" | "connect" | "time" | "custom";

const PERCENT = 100;
/** Fill targets at or above this are rarely reached: most vehicles then wait the longest time. */
const NEARLY_FULL = 0.95;
/** How many of the stops' latest departures the summary covers. */
const RECENT = 10;

const minutes = (m: number) => Math.round(minutesToFrames(m));
const GOALS: Record<Exclude<Goal, "custom">, Omit<Wait, "waypoint">> = {
    fill:    { minLoad: 0.8, minWait: 0,          maxWait: minutes(10), keepTime: false },
    connect: { minLoad: 0,   minWait: minutes(3), maxWait: minutes(3),  keepTime: false },
    time:    { minLoad: 0.8, minWait: 0,          maxWait: minutes(20), keepTime: true },
};
const GOAL_TIPS = [
    "Hold vehicles until they are 80% full, 10 minutes at most",
    "Every vehicle waits 3 minutes, so riders from other lines can make the change",
    "Load while there is time, but leave at the timetabled time however full; a late vehicle does not wait",
    "Set the sliders yourself",
];
const DEFAULTS = GOALS.fill;

/** Fill shares closer than this count as the same (they round-trip through a float). */
const SAME_LOAD = 0.01;
const goalOf = (w: Wait): Goal =>
    (Object.entries(GOALS) as [Exclude<Goal, "custom">, Omit<Wait, "waypoint">][]).find(([, v]) =>
        Math.abs(w.minLoad - v.minLoad) < SAME_LOAD && (w.minWait ?? 0) === v.minWait && w.maxWait === v.maxWait && !!w.keepTime === v.keepTime)?.[0] ?? "custom";

export const waitAt = (schedule: Schedule, waypoint: number): Wait | undefined =>
    (schedule.loadWaits ?? []).find((w) => w.waypoint === waypoint);

/** Adds or removes a waiting stop; a new one takes the settings the line's others already use. */
export const toggleWait = (schedule: Schedule, waypoint: number) => {
    const waits = schedule.loadWaits ?? [];
    const base = waits[0] ?? (schedule.timetable ? GOALS.time : DEFAULTS);
    setSchedule({
        ...schedule,
        loadWaits: waitAt(schedule, waypoint)
            ? waits.filter((w) => w.waypoint !== waypoint)
            : [...waits, { waypoint, minLoad: base.minLoad, minWait: base.minWait ?? 0, maxWait: base.maxWait, keepTime: !!base.keepTime && schedule.timetable }],
    });
};

/** What the latest departures from the waiting stops did, from the departure log. */
const summarise = (log: RecorderBoard, waypoints: Set<number>) => {
    const recent = log.entries.filter((e) => waypoints.has(e.waypoint) && e.depart >= e.arrive).slice(-RECENT);
    if (recent.length === 0) return null;
    const count = (...r: DepartureReason[]) => recent.filter((e) => r.includes(e.reason)).length;
    const loads = recent.filter((e) => e.load >= 0);
    return {
        n: recent.length,
        held: recent.reduce((a, e) => a + framesToMinutes(e.depart - e.arrive), 0) / recent.length,
        filled: count(DepartureReason.Filled, DepartureReason.MinHold),
        expired: count(DepartureReason.WaitExpired),
        onTime: count(DepartureReason.LeftForTime),
        load: loads.length ? loads.reduce((a, e) => a + e.load, 0) / loads.length : -1,
    };
};

/** The line's shared settings, shown once any stop waits. */
export const WaitSettings = ({ schedule, passengers }: { schedule: Schedule; passengers?: boolean }) => {
    const formatName = vanilla.useNameFormat();
    useEffect(() => { watchRecorder(true); return () => watchRecorder(false); }, []);
    const recorder = useValue(recorder$.binding);
    const waits = schedule.loadWaits ?? [];
    const [advanced, setAdvanced] = useState(false);
    if (waits.length === 0) return null;
    const first = waits[0];
    const goal = goalOf(first);
    const timetabled = schedule.timetable;
    const keepTime = !!first.keepTime && timetabled;
    const set = (p: Partial<Wait>) => setSchedule({ ...schedule, loadWaits: waits.map((w) => ({ ...w, ...p })) });
    const minMin = Math.round(framesToMinutes(first.minWait ?? 0));
    const maxMin = Math.max(1, Math.round(framesToMinutes(first.maxWait)));
    const fill = Math.round(first.minLoad * PERCENT);
    const unit = realMinutes(schedule) ? "real min" : "min";
    const what = passengers ? " of passengers" : "";

    const log = recorder.valid && sameEntity(recorder.entity, schedule.entity) ? recorder : null;
    const stats = log ? summarise(log, new Set(waits.map((w) => w.waypoint))) : null;

    // Waiting stops that are neither the first stop nor the timetable's departure stop: a held
    // vehicle blocks the stop, so in the middle of a line the vehicles behind it bunch up.
    const middle = log
        ? log.stops.filter((s, k) => k > 0 && !s.anchor && waits.some((w) => w.waypoint === s.waypoint)).map((s) => formatName(s.name))
        : [];

    const summary = first.minLoad <= 0
        ? `Every vehicle waits ${maxMin} min at the waiting stops, then leaves.`
        : `A vehicle at a waiting stop stays at least ${minMin} min, then leaves as soon as it is ${fill}% full${what}, or after ${maxMin} min however full.`;
    const clockText: Record<"keep" | "ignore" | "none", string> = {
        keep: " It also leaves when its timetabled time at the stop comes, however full: an early vehicle loads while it has time, a late one leaves at once and catches up.",
        ignore: " The wait counts from when the vehicle arrives and ignores the timetable: a late vehicle waits just as long and stays late. Tick Leave on time to change that.",
        none: " The wait counts from when the vehicle arrives, whatever the clock says.",
    };
    const clock = clockText[keepTime ? "keep" : timetabled ? "ignore" : "none"];

    return (
        <>
            <Segmented<Goal> value={goal}
                options={[["Fill up", "fill"], ["Wait for connections", "connect"], ["Keep to the timetable", "time"], ["Custom", "custom"]]}
                tips={GOAL_TIPS}
                disabled={(g) => g === "time" && !timetabled}
                onChange={(g) => g === "custom" ? setAdvanced(true) : set(GOALS[g])} />
            {!timetabled && <div className={styles.inlineHint}>Keep to the timetable needs a timetable on this line (Timetable tab).</div>}
            {timetabled && (
                <Segmented<string> multi value={null} options={[["Leave on time", "keep"]]} on={() => keepTime}
                    tips={["Leave at the timetabled time however full; a late vehicle does not wait"]}
                    onChange={() => set({ keepTime: !keepTime })} />
            )}
            <Segmented<string> multi value={null} options={[[advanced || goal === "custom" ? "Hide sliders" : "Adjust…", "adv"]]} on={() => advanced || goal === "custom"}
                onChange={() => setAdvanced(!(advanced || goal === "custom"))} />
            {(advanced || goal === "custom") && (
                <>
                    <SliderField label="At least" unit={unit} value={minMin} min={0} max={60}
                        onChange={(v) => set({ minWait: minutes(v), maxWait: Math.max(first.maxWait, minutes(v)) })} />
                    <SliderField label="Wait until" unit="% full" value={fill} min={0} max={PERCENT}
                        onChange={(v) => set({ minLoad: v / PERCENT })} />
                    <SliderField label="Or at most" unit={unit} value={maxMin} min={1} max={120}
                        onChange={(v) => set({ maxWait: minutes(v), minWait: Math.min(first.minWait ?? 0, minutes(v)) })} />
                </>
            )}
            <div className={styles.hint}>{summary + clock}</div>
            {first.minLoad >= NEARLY_FULL && (
                <div className={styles.hint}>
                    {`Vehicles rarely get ${fill}% full, so expect most to wait the full ${maxMin} min.${stats && stats.load >= 0 ? ` Here they have been leaving about ${Math.round(stats.load * PERCENT)}% full.` : ""} 80% is a better target.`}
                </div>
            )}
            {stats && (
                <div className={styles.hint}>
                    {`Last ${stats.n} departures: waited ${stats.held.toFixed(1)} min on average; ${stats.filled} left full enough, ${stats.expired} hit the ${maxMin}-min limit${keepTime || stats.onTime > 0 ? `, ${stats.onTime} left on time` : ""}${stats.load >= 0 ? `; ${Math.round(stats.load * PERCENT)}% full on leaving` : ""}.`}
                </div>
            )}
            {middle.length > 0 && (
                <div className={styles.hint}>
                    {`Vehicles behind a held one wait at the stop too. ${middle.join(", ")} ${middle.length === 1 ? "is" : "are"} not the first stop: if ${middle.length === 1 ? "it is" : "they are"} in the middle of the line, the vehicles behind will bunch. Waiting works best at the ends of the line.`}
                </div>
            )}
        </>
    );
};
