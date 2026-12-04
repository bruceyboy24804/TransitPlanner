import { useState } from "react";
import classNames from "classnames";
import { useValue } from "cs2/api";
import { depots$, setSchedule } from "../bindings";
import { realScale } from "../timetable";
import { Band, BandMode, formatTimeOfDay, framesToMinutes, LineStats, minutesToSeconds, Schedule, SECONDS_PER_DAY, secondsToMinutes, TICKS_PER_DAY, TimetableFlags } from "../types";
import { vanilla } from "../vanilla";
import { SliderField } from "./slider-field";
import w from "./workspace.module.scss";

// Band cards and checks: the schedule as a row of cards — each band's settings with its live
// state (the running band: progress through it, vehicles now against the target, the wait at the
// stops; the others: what history measured in their hours) — and under them what the plan
// assumes and where it will fail, every line with a way to change it. Traffic's "stage cards"
// and "what the generator assumed", for a line.

const DAY = TICKS_PER_DAY;
const HOUR = DAY / 24;

export const modeName: Record<number, string> = {
    [BandMode.Default]: "Vanilla", [BandMode.Headway]: "Headway", [BandMode.Fleet]: "Fleet", [BandMode.Off]: "No service",
    [BandMode.TargetLoad]: "Target load", [BandMode.TargetWait]: "Target wait", [BandMode.FollowDemand]: "Follow demand",
    [BandMode.Ramp]: "Ramp", [BandMode.Frequency]: "Frequency", [BandMode.MatchLine]: "Match line", [BandMode.StationStock]: "Station stock",
    [BandMode.CrowdingCap]: "Crowding cap", [BandMode.DemandFirst]: "Cargo waiting", [BandMode.Convoy]: "Convoy", [BandMode.Capped]: "Budget",
    [BandMode.Express]: "Express",
};

/** The headway a band sets, simulation seconds (as written in the band; ×realScale in game), or 0 when the fleet decides. */
export const bandHeadway = (b: Band, stable: number): number => {
    switch (b.mode) {
        case BandMode.Headway: case BandMode.Capped: case BandMode.Express: case BandMode.Convoy: return b.headway;
        case BandMode.Frequency: return (b.value ?? 0) > 0 ? SECONDS_PER_DAY / 24 / (b.value as number) : 0;
        case BandMode.Ramp: return (b.headway + (b.value ?? b.headway)) / 2;
        case BandMode.Fleet: return b.fleet > 0 ? stable / b.fleet : 0;
        default: return 0;
    }
};
/** Vehicles a headway needs on a loop, as vanilla sizes it. */
export const fleetFor = (headway: number, stable: number) => (headway > 0 ? Math.max(1, Math.round(stable / Math.max(1, headway))) : 0);

const spanText = (b: { start: number; end: number }) => `${formatTimeOfDay(b.start)}–${b.end === 0 || b.end >= DAY ? "24:00" : formatTimeOfDay(b.end)}`;
const contains = (b: { start: number; end: number }, f: number) => (b.start <= b.end ? f >= b.start && f < b.end : f >= b.start || f < b.end);
const hoursOf = (b: { start: number; end: number }) => Array.from({ length: 24 }, (_, h) => h).filter((h) => contains(b, h * HOUR + HOUR / 2));
const mins = (sec: number) => Math.round(secondsToMinutes(sec));

const valueText = (b: Band, scale: number) => {
    switch (b.mode) {
        case BandMode.Headway: case BandMode.Express: return `every ${mins(b.headway * scale)} min`;
        case BandMode.Capped: return `every ${mins(b.headway * scale)} · ≤ ${b.fleet}`;
        case BandMode.Convoy: return `slot ${mins(b.headway * scale)} min`;
        case BandMode.Fleet: return `${b.fleet} vehicles`;
        case BandMode.Frequency: return `${b.value ?? 0} per hour`;
        case BandMode.Ramp: return `${mins(b.headway * scale)} → ${mins((b.value ?? b.headway) * scale)} min`;
        case BandMode.TargetLoad: case BandMode.CrowdingCap: case BandMode.StationStock: case BandMode.DemandFirst:
            return `${Math.round((b.loadMin ?? 0) * 100)}–${Math.round((b.loadMax ?? 0) * 100)}%`;
        case BandMode.TargetWait: return `wait ${mins(b.loadMin ?? 0)}–${mins(b.loadMax ?? 0)} min`;
        case BandMode.FollowDemand: return `aim ${Math.round((b.value ?? 0.7) * 100)}% full`;
        case BandMode.MatchLine: return `${Math.round((b.value ?? 1) * 100)}% of theirs`;
        default: return "line's slider";
    }
};

/** The depots of the line's type: vehicles they own in total (the most the line can ever get). */
export const useDepotCapacity = () => {
    const depots = useValue(depots$.binding);
    // What the depots can hold (with garages), or what they own when the game sends no capacity.
    return depots.reduce((a, d) => a + Math.max(d.owned, d.capacity ?? 0), 0);
};

export const BandCards = ({ schedule, stats, now, selected, onSelect }: {
    schedule: Schedule; stats: LineStats; now: number; selected: number; onSelect: (i: number) => void;
}) => {
    const scale = realScale(schedule);
    const owned = useDepotCapacity();
    const stable = stats.stableDuration;
    const waitNow = (() => {
        const n = stats.stops.reduce((a, s) => a + s.waiting, 0);
        return n > 0 ? stats.stops.reduce((a, s) => a + s.averageWait * s.waiting, 0) / n : 0;
    })();
    if (schedule.bands.length === 0) return null;
    return (
        <div className={w.cards}>
            {schedule.bands.map((b, i) => {
                const live = schedule.enabled && contains(b, now);
                const hw = bandHeadway(b, stable) * scale;
                const need = fleetFor(hw, stable);
                const len = ((b.end - b.start) % DAY + DAY) % DAY || DAY;
                const into = ((now - b.start) % DAY + DAY) % DAY;
                const hist = hoursOf(b).map((h) => stats.history[h]).filter((s) => s && s.samples > 0);
                const load = hist.length ? hist.reduce((a, s) => a + s.load, 0) / hist.length : -1;
                const wait = hist.length ? hist.reduce((a, s) => a + s.wait, 0) / hist.length : -1;
                const target = live ? stats.target : need;
                // What the band does, as chips (Traffic's movement chips): its stop rules in these hours,
                // models, fare. A dot = it changes something at stops.
                const inBand = (x: { start?: number; end?: number }) => { const s0 = x.start ?? 0, e0 = x.end ?? 0; return s0 === e0 || contains({ start: s0, end: e0 }, (b.start + (len / 2)) % DAY); };
                const nSkip = new Set((schedule.skipStops ?? []).filter((x) => b.mode === BandMode.Express || (!schedule.bands.some((q) => q.mode === BandMode.Express) && inBand(x))).map((x) => x.waypoint)).size;
                const nWait = new Set((schedule.loadWaits ?? []).filter(inBand).map((x) => x.waypoint)).size;
                const nTime = schedule.timetable ? new Set((schedule.timingPoints ?? []).filter(inBand).map((x) => x.waypoint)).size : 0;
                const chips: [string, boolean][] = [[valueText(b, scale), false]];
                if (nSkip) chips.push([`skips ${nSkip} stop${nSkip === 1 ? "" : "s"}`, true]);
                if (nWait) chips.push([`waits at ${nWait}`, true]);
                if (nTime) chips.push([`${nTime} timing pt${nTime === 1 ? "" : "s"}`, true]);
                if ((b.primary?.length ?? 0) + (b.secondary?.length ?? 0) > 0) chips.push([`${(b.primary?.length ?? 0) + (b.secondary?.length ?? 0)} models`, false]);
                const nums: [string, string, boolean?][] = [
                    ["EVERY", hw > 0 ? `${mins(hw)}` : "–"],
                    ["VEH", need > 0 ? `${need}` : b.mode === BandMode.Fleet ? `${b.fleet}` : "–", owned > 0 && need > owned],
                    ["FARE", b.fare >= 0 ? `${Math.round(b.fare)}` : "–"],
                ];
                return (
                    <div key={i} className={classNames(w.stage, i === selected && w.stageSel, live && w.stageLive)} onClick={() => onSelect(i === selected ? -1 : i)}>
                        <div className={w.stageHead}>
                            <span className={w.stageId}>{`B${i + 1}`}</span>
                            <span className={w.stageMode}>{(modeName[b.mode] ?? "?").toUpperCase()}</span>
                            <span className={w.spacer} />
                            <span className={w.stageTime}>{spanText(b)}</span>
                        </div>
                        <div className={w.stageChips}>
                            {chips.map(([t, dot], k) => (
                                <div key={k} className={k === 0 ? w.chipMain : w.chip}>{t}{dot && <div className={w.chipDot} />}</div>
                            ))}
                        </div>
                        <div className={w.stageNums}>
                            {nums.map(([h, v, bad]) => (
                                <div key={h} className={w.stageNum}>
                                    <div className={w.stageNumHead}>{h}</div>
                                    <div className={bad ? w.stageNumBad : w.stageNumVal}>{v}</div>
                                </div>
                            ))}
                        </div>
                        <div className={w.stageFoot}>
                            {live ? (
                                <>
                                    <div className={w.stageLiveText}>{`${stats.fleet}/${target} veh · wait ${mins(waitNow)} min`}</div>
                                    <div className={w.progTrack}><div className={w.progFill} style={{ width: `${(100 * into) / len}%` }} /></div>
                                </>
                            ) : (
                                <div className={w.stageCalled}>{load >= 0 ? `measured ${Math.round(load * 100)}% · wait ${mins(wait)} min` : "not measured yet"}</div>
                            )}
                        </div>
                    </div>
                );
            })}
        </div>    );
};

// =================================================================================================
// Checks: what the plan assumes, and where it fails — each with a way to change it
// =================================================================================================

interface Check { kind: "info" | "warn" | "ok"; text: string; fix?: { label: string; apply: () => void }; band?: number; edit?: JSX.Element }

export const ScheduleChecks = ({ schedule, stats, onSelectBand }: { schedule: Schedule; stats: LineStats; onSelectBand: (i: number) => void }) => {
    const owned = useDepotCapacity();
    const nameOf = vanilla.useNameFormat();
    const [open, setOpen] = useState<number | null>(null);
    const scale = realScale(schedule);
    const stable = stats.stableDuration;
    const loop = mins(stable);
    const write = (p: Partial<Schedule>) => setSchedule({ ...schedule, ...p });
    const patchBand = (i: number, p: Partial<Band>) => write({ bands: schedule.bands.map((b, k) => (k === i ? { ...b, ...p } : b)) });
    const busiest = [...stats.stops].sort((a, b) => b.waiting - a.waiting)[0];
    const checks: Check[] = [];

    if (stable > 0) checks.push({ kind: "info", text: `Loop is ${loop} min (planned travel plus a dwell per stop)${scale !== 1 ? `; band headways are real minutes, ×${scale.toFixed(1)} in game` : ""}.` });
    if (owned > 0) checks.push({ kind: "info", text: `The depots of this type hold ${owned} vehicles between them (garages included): the most this line could ever run.` });

    let peak = 0, peakBand = -1;
    schedule.bands.forEach((b, i) => {
        const hwSet = bandHeadway(b, stable);
        if (hwSet <= 0) return;
        const hw = hwSet * scale;
        const need = fleetFor(hw, stable);
        if (need > peak) { peak = need; peakBand = i; }
        const range = spanText(b);
        if (b.mode !== BandMode.Fleet) {
            checks.push({
                kind: owned > 0 && need > owned ? "warn" : "info", band: i,
                text: `${range}: every ${mins(hw)} min on a ${loop}-min loop needs ${need} vehicle${need === 1 ? "" : "s"}${owned > 0 && need > owned ? `; the depots have ${owned}` : ""}.`,
                fix: owned > 0 && need > owned ? { label: `Every ${Math.ceil(secondsToMinutes(stable / owned))} min fits`, apply: () => patchBand(i, { headway: Math.ceil(stable / owned / scale) }) } : undefined,
                edit: b.mode === BandMode.Headway || b.mode === BandMode.Capped || b.mode === BandMode.Express ? (
                    <SliderField compact label="" unit="min" value={mins(b.headway)} min={1} max={120} onChange={(v) => patchBand(i, { headway: minutesToSeconds(v) })} />
                ) : undefined,
            });
        }
        // The game clamps the interval to ten times the line's (modified) default.
        if (stats.defaultHeadway > 0 && hw > stats.defaultHeadway * 10) {
            checks.push({
                kind: "warn", band: i,
                text: `${range}: the game caps a headway at 10× the line's default, ${mins(stats.defaultHeadway * 10)} min — this band runs every ${mins(stats.defaultHeadway * 10)} min, not ${mins(hw)}.`,
                fix: { label: `Set ${mins(stats.defaultHeadway * 10)} min`, apply: () => patchBand(i, { headway: (stats.defaultHeadway * 10) / scale }) },
            });
        }
        if (mins(hw) >= 30 && busiest && busiest.waiting > 0) {
            checks.push({
                kind: "warn", band: i,
                text: `${range}: every ${mins(hw)} min leaves ${nameOf(busiest.name)} (${busiest.waiting} waiting now) with up to a ${mins(hw)}-min wait.`,
                fix: { label: "Use 20 min", apply: () => patchBand(i, b.mode === BandMode.Frequency ? { value: 3 } : { headway: minutesToSeconds(20) / scale }) },
            });
        }
        if (b.mode === BandMode.Fleet && owned > 0 && b.fleet > owned) {
            checks.push({ kind: "warn", band: i, text: `${range}: ${b.fleet} vehicles asked for, the depots own ${owned}.`, fix: { label: `Run ${owned}`, apply: () => patchBand(i, { fleet: owned }) } });
        }
    });
    if (peakBand >= 0) checks.push({ kind: owned > 0 && peak > owned ? "warn" : "ok", band: peakBand, text: `Busiest band (${spanText(schedule.bands[peakBand])}) needs ${peak} vehicles${owned > 0 ? ` of ${owned}` : ""}.` });

    // Hours no band and no closed block covers run on vanilla's slider.
    if (schedule.enabled && schedule.bands.length) {
        const closed = schedule.closed ?? [];
        const open = Array.from({ length: 24 }, (_, h) => h).filter((h) => {
            const f = h * HOUR + HOUR / 2;
            return !schedule.bands.some((b) => contains(b, f)) && !closed.some((c) => f >= c.start && f < c.end);
        });
        if (open.length) checks.push({ kind: "info", text: `No band covers ${open.length} hour${open.length === 1 ? "" : "s"} (${open.slice(0, 4).map((h) => `${h}:00`).join(", ")}${open.length > 4 ? "…" : ""}): the line runs on its own slider there.` });
    }
    if (!schedule.enabled && schedule.bands.length) checks.push({ kind: "warn", text: "The schedule is off: none of these bands is running.", fix: { label: "Switch on", apply: () => write({ enabled: true }) } });

    // A clock timetable at another pace than the bands: vehicles bunch or wait at the anchor.
    if (schedule.timetable && !(schedule.timetableFlags & (TimetableFlags.FollowBands | TimetableFlags.List)) && schedule.enabled) {
        const iv = Math.round(framesToMinutes(schedule.timetableInterval * scale));
        const differs = schedule.bands.some((b) => { const hw = bandHeadway(b, stable); return hw > 0 && Math.abs(mins(hw) - iv) >= 2; });
        if (differs) checks.push({
            kind: "warn", text: `The timetable departs every ${iv} min but some bands run at another headway: vehicles queue at the anchor or the slots go unused.`,
            fix: { label: "Follow the bands", apply: () => write({ timetableFlags: (schedule.timetableFlags ?? 0) | TimetableFlags.FollowBands }) },
        });
    }
    if (checks.length === 0) return null;

    return (
        <div className={w.checks}>
            <div className={w.checkHead}>What this plan assumes · where it fails</div>
            {checks.map((c, k) => (
                <div key={k}>
                    <div className={w.check}>
                        <span className={c.kind === "warn" ? w.checkWarn : c.kind === "ok" ? w.checkOk : w.checkText}>{`${c.kind === "warn" ? "⚠ " : c.kind === "ok" ? "✓ " : "· "}${c.text}`}</span>
                        {c.band !== undefined && <span className={w.link} onClick={() => onSelectBand(c.band!)}>band</span>}
                        {c.edit && <span className={w.link} onClick={() => setOpen(open === k ? null : k)}>{open === k ? "done" : "change"}</span>}
                        {c.fix && <span className={w.link} onClick={c.fix.apply}>{c.fix.label}</span>}
                    </div>
                    {open === k && c.edit && <div className={w.editLine}>{c.edit}</div>}
                </div>
            ))}
        </div>
    );
};
