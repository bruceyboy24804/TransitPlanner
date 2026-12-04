import { useEffect, useState } from "react";
import classNames from "classnames";
import { Band, BandMode, formatTimeOfDay, framesToMinutes, minutesToFrames, minutesToSeconds, ModelCatalog, Rule, RuleOptions, RuleSet, RuleTimetable, RuleTrigger, secondsToMinutes, TICKS_PER_DAY } from "../types";
import { FlatButton } from "./flat-button";
import { TextField } from "./text-field";
import { HelpButton } from "./encyclopedia";
import { SelectDropdown } from "./select-dropdown";
import { SliderField } from "./slider-field";
import { ModelDropdown } from "./model-dropdown";
import { presetsFor, samePresetBands, usePresets } from "../presets";
import { TypeSelection } from "./type-sidebar";
import { RulesGraph } from "./rules-graph";
import styles from "./planner.module.scss";

// Rules / auto-assign: "new bus lines get the peak preset and the articulated bus", "bus lines
// whose peak load passes 80% switch to the double-decker". Edited as a node graph (rules-graph.tsx),
// handed back to C# as JSON (a player preference in the settings file); TP_RulesSystem applies them.
// Every action is optional: null / empty means "leave the line's own setting alone". This file keeps
// the editing sections the graph's inspector uses.

export const triggerLabel: Record<RuleTrigger, string> = {
    [RuleTrigger.NewLine]: "New line",
    [RuleTrigger.Always]: "Always",
    [RuleTrigger.PeakLoadAbove]: "Peak load above",
    [RuleTrigger.LowLoadBelow]: "Quietest hour below",
    [RuleTrigger.LoadAtHourAbove]: "Load at hour above",
    [RuleTrigger.MaxWaitAbove]: "Max wait above",
    [RuleTrigger.LateAbove]: "Late above",
    [RuleTrigger.OnTimeBelow]: "On time below",
    [RuleTrigger.NotEnoughVehicles]: "Short of vehicles",
    [RuleTrigger.FleetAbove]: "Fleet above",
    [RuleTrigger.FleetBelow]: "Fleet below",
};
const triggerOrder = [
    RuleTrigger.NewLine, RuleTrigger.Always, RuleTrigger.PeakLoadAbove, RuleTrigger.LowLoadBelow, RuleTrigger.LoadAtHourAbove,
    RuleTrigger.MaxWaitAbove, RuleTrigger.LateAbove, RuleTrigger.OnTimeBelow, RuleTrigger.NotEnoughVehicles, RuleTrigger.FleetAbove, RuleTrigger.FleetBelow,
];
export const defaultThreshold = (t: RuleTrigger) => {
    switch (t) {
        case RuleTrigger.MaxWaitAbove: return minutesToSeconds(20);
        case RuleTrigger.LateAbove: return minutesToSeconds(3);
        case RuleTrigger.LowLoadBelow: return 0.2;
        case RuleTrigger.OnTimeBelow: return 0.8;
        case RuleTrigger.FleetAbove: return 10;
        case RuleTrigger.FleetBelow: return 2;
        default: return 0.8;
    }
};

const hh = (h: number) => `${h.toString().padStart(2, "0")}:00`;

/** A condition's threshold in words: "80%", "20 min", "80% at 08:00". */
export const thresholdText = (r: { trigger: RuleTrigger; threshold: number; hour?: number }) => {
    switch (r.trigger) {
        case RuleTrigger.PeakLoadAbove:
        case RuleTrigger.LowLoadBelow:
        case RuleTrigger.OnTimeBelow:
            return `${Math.round(r.threshold * 100)}%`;
        case RuleTrigger.LoadAtHourAbove:
            return `${Math.round(r.threshold * 100)}% at ${hh(r.hour ?? 8)}`;
        case RuleTrigger.MaxWaitAbove:
        case RuleTrigger.LateAbove:
            return `${Math.round(secondsToMinutes(r.threshold))} min`;
        case RuleTrigger.FleetAbove:
        case RuleTrigger.FleetBelow:
            return `${Math.round(r.threshold)}`;
        default:
            return "";
    }
};

export const parseRules = (json: string): RuleSet => {
    try {
        const v = json ? (JSON.parse(json) as RuleSet) : null;
        return v && Array.isArray(v.rules) ? v : { version: 1, rules: [] };
    } catch {
        return { version: 1, rules: [] };
    }
};

export const newRule = (sel: TypeSelection): Rule => ({
    id: Math.random().toString(36).slice(2),
    name: "",
    enabled: true,
    auto: true,
    type: sel.type,
    cargo: sel.cargo,
    trigger: RuleTrigger.NewLine,
    threshold: 0.8,
    primary: [],
    secondary: [],
    bands: [],
    hour: 8,
    nameContains: "",
    serviceHours: null,
    timetable: null,
    options: null,
});

export const defaultTimetable = (): RuleTimetable => ({
    on: true, followBands: true, first: Math.round(minutesToFrames(5 * 60)), interval: Math.round(minutesToFrames(10)),
    leaveIfLate: false, lateTolerance: Math.round(minutesToFrames(5)), allStops: false, slack: 0.1,
});
export const noOptions: RuleOptions = { unbunching: null, paidTicket: null, routeSchedule: null, fareMode: null, fareBase: 5, farePerKm: 1 };

const Row = ({ label, children, help }: { label: string; children: React.ReactNode; help?: string }) => (
    <div className={classNames(styles.row, styles.wrap)}>
        <span className={styles.fieldLabel}>{label}</span>
        {children}
        {help && <HelpButton section={help} inline />}
    </div>
);

/** One choice among several, as the game's dropdown. */
const Choice = SelectDropdown;

/** A 5-minute time-of-day slider over frames of the day. */
const TimeSlider = ({ label, value, onChange }: { label: string; value: number; onChange: (frames: number) => void }) => (
    <SliderField label={`${label} (${formatTimeOfDay(value)})`} value={Math.round(framesToMinutes(value) / 5)} min={0} max={287}
        onChange={(v) => onChange(Math.round(minutesToFrames(v * 5)) % TICKS_PER_DAY)} />
);

/** The name filter: the game's text input, committed on blur or Enter (typing does not reach the game's hotkeys). */
export const NameFilter = ({ value, onCommit }: { value: string; onCommit: (v: string) => void }) => {
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);
    const commit = () => { if (draft.trim() !== value) onCommit(draft.trim()); };
    return (
        <TextField value={draft} placeholder="Any line (part of a name)" onChange={setDraft} onBlur={commit}
            onKeyDown={(e) => { if (e.key === "Enter") commit(); else if (e.key === "Escape") setDraft(value); }} />
    );
};

// ---------------------------------------------------------------------------------------------------
// The editing sections of the graph's inspector. Each takes a rule
// (for a graph node: a rule-shaped object holding that node's fields) and a patch function.
// ---------------------------------------------------------------------------------------------------

type Edit = { rule: Rule; patch: (p: Partial<Rule>) => void };

/** A condition: the trigger and its threshold (and hour), with a line on how it is judged. */
export const ConditionFields = ({ rule, patch }: Edit) => (
    <>
        <Row label="When" help="rules.triggers">
            <Choice<RuleTrigger> options={triggerOrder.map((t) => [triggerLabel[t], t] as [string, RuleTrigger])} value={rule.trigger}
                onChange={(t) => patch({ trigger: t, threshold: defaultThreshold(t) })} />
        </Row>
        {(rule.trigger === RuleTrigger.PeakLoadAbove || rule.trigger === RuleTrigger.LowLoadBelow || rule.trigger === RuleTrigger.LoadAtHourAbove) && (
            <Row label="Load">
                <SliderField compact label="" unit="%" value={Math.round(rule.threshold * 100)} min={0} max={150} onChange={(v) => patch({ threshold: v / 100 })} />
            </Row>
        )}
        {rule.trigger === RuleTrigger.LoadAtHourAbove && (
            <Row label="Hour">
                <SliderField compact label={hh(rule.hour ?? 8)} value={rule.hour ?? 8} min={0} max={23} onChange={(v) => patch({ hour: v })} />
            </Row>
        )}
        {rule.trigger === RuleTrigger.OnTimeBelow && (
            <Row label="On time">
                <SliderField compact label="" unit="%" value={Math.round(rule.threshold * 100)} min={0} max={100} onChange={(v) => patch({ threshold: v / 100 })} />
            </Row>
        )}
        {rule.trigger === RuleTrigger.LateAbove && (
            <Row label="Late by">
                <SliderField compact label="" unit="min" value={Math.round(secondsToMinutes(rule.threshold))} min={1} max={60} onChange={(v) => patch({ threshold: minutesToSeconds(v) })} />
            </Row>
        )}
        {rule.trigger === RuleTrigger.MaxWaitAbove && (
            <Row label="Wait">
                <SliderField compact label="" unit="min" value={Math.round(secondsToMinutes(rule.threshold))} min={1} max={180} onChange={(v) => patch({ threshold: minutesToSeconds(v) })} />
            </Row>
        )}
        {(rule.trigger === RuleTrigger.FleetAbove || rule.trigger === RuleTrigger.FleetBelow) && (
            <Row label="Vehicles">
                <SliderField compact label="" value={Math.round(rule.threshold)} min={0} max={60} onChange={(v) => patch({ threshold: v })} />
            </Row>
        )}
        <div className={styles.hint}>
            {rule.trigger === RuleTrigger.NewLine
                ? "Fires once per line the planner has not seen — including every existing line the first time this mod runs in a city. Needs \"Apply default schedule to new lines\" on in the options."
                : rule.trigger === RuleTrigger.Always
                    ? "Keeps the actions in force on every matching line: whatever the line is changed to, the rule puts it back on its next tick (about every 5 clock minutes)."
                    : rule.trigger === RuleTrigger.NotEnoughVehicles || rule.trigger === RuleTrigger.FleetAbove || rule.trigger === RuleTrigger.FleetBelow
                        ? "Judged on the line right now, every tick while the rule is auto."
                        : "Judged on the line's measured hourly history, once at least six hours have data (punctuality: six timetabled hours). The action only writes when it would change something, so it does not flap."}
        </div>
    </>
);

/** Vehicle models: engines (or vehicles) and carriages, by prefab name. */
export const ModelsFields = ({ rule, patch, catalog }: Edit & { catalog: ModelCatalog[] }) => {
    const cat = catalog.find((c) => c.type === rule.type && c.cargo === rule.cargo);
    const byName = (names: string[]) => (cat ? cat.primary.concat(cat.secondary).filter((m) => names.includes(m.id)).map((m) => m.entity) : []);
    const toggleName = (slot: "primary" | "secondary", id: string) => {
        const list = rule[slot];
        patch({ [slot]: list.includes(id) ? list.filter((x) => x !== id) : [...list, id] } as Partial<Rule>);
    };
    if (!cat) return <div className={styles.hint}>No model catalogue for this type in this city yet (needs a depot of the type).</div>;
    return (
        <>
            <Row label={cat.secondary.length ? "Engines" : "Vehicles"}>
                <ModelDropdown label="" models={cat.primary} cargo={cat.cargo} selected={byName(rule.primary)} emptyText="Leave models alone" onToggle={(m) => toggleName("primary", m.id)} />
            </Row>
            {cat.secondary.length > 0 && (
                <Row label="Carriages">
                    <ModelDropdown label="" models={cat.secondary} cargo={cat.cargo} selected={byName(rule.secondary)} emptyText="Leave carriages alone" onToggle={(m) => toggleName("secondary", m.id)} />
                </Row>
            )}
        </>
    );
};

/** The schedule: a preset's bands, or leave the line's own. */
export const ScheduleFields = ({ rule, patch }: Edit) => {
    const presets = presetsFor(usePresets().all, rule.cargo);
    return (
        <Row label="Schedule" help="rules.actions">
            <Choice<string>
                options={[["Leave alone", ""] as [string, string]]
                    .concat(presets.filter((p) => p.bands.length > 0).map((p) => [p.custom ? `${p.name} ★` : p.name, p.name] as [string, string]))
                    .concat(rule.bands.length > 0 && !presets.some((p) => p.bands.length > 0 && samePresetBands(rule.bands, p.bands)) ? [["Custom bands", "custom"] as [string, string]] : [])}
                value={rule.bands.length === 0 ? "" : presets.find((p) => p.bands.length > 0 && samePresetBands(rule.bands, p.bands))?.name ?? "custom"}
                onChange={(name) => { if (name !== "custom") patch({ bands: (presets.find((p) => p.name === name)?.bands ?? []).map((b) => ({ ...b })) }); }} />
        </Row>
    );
};

/** Service hours: all day, a window, or leave alone. */
export const HoursFields = ({ rule, patch }: Edit) => (
    <>
        <Row label="Hours">
            <Choice<"leave" | "all" | "set">
                options={[["Leave alone", "leave"], ["All day", "all"], ["Set hours", "set"]]}
                value={!rule.serviceHours ? "leave" : rule.serviceHours.on ? "set" : "all"}
                onChange={(v) => patch({ serviceHours: v === "leave" ? null : { on: v === "set", start: rule.serviceHours?.start || Math.round(minutesToFrames(5 * 60)), end: rule.serviceHours?.end || Math.round(minutesToFrames(23 * 60)) } })} />
        </Row>
        {rule.serviceHours?.on && (
            <>
                <TimeSlider label="Start" value={rule.serviceHours.start} onChange={(f) => patch({ serviceHours: { ...rule.serviceHours!, start: f } })} />
                <TimeSlider label="End" value={rule.serviceHours.end} onChange={(f) => patch({ serviceHours: { ...rule.serviceHours!, end: f } })} />
            </>
        )}
    </>
);

/** A timetable anchored at the line's first stop, or remove / leave alone. */
export const TimetableFields = ({ rule, patch }: Edit) => {
    const tt = rule.timetable;
    const patchTt = (p: Partial<RuleTimetable>) => tt && patch({ timetable: { ...tt, ...p } });
    return (
        <>
            <Row label="Timetable" help="timetable.basics">
                <Choice<"leave" | "off" | "on">
                    options={[["Leave alone", "leave"], ["Remove", "off"], ["Set", "on"]]}
                    value={!tt ? "leave" : tt.on ? "on" : "off"}
                    onChange={(v) => patch({ timetable: v === "leave" ? null : { ...(tt ?? defaultTimetable()), on: v === "on" } })} />
            </Row>
            {tt?.on && (
                <>
                    <TimeSlider label="First" value={tt.first} onChange={(f) => patchTt({ first: f })} />
                    <SliderField label="Every" unit="min" value={Math.max(1, Math.round(framesToMinutes(tt.interval)))} min={1} max={120} onChange={(v) => patchTt({ interval: Math.round(minutesToFrames(v)) })} />
                    <Row label="Grid">
                        <FlatButton selected={tt.followBands} onClick={() => patchTt({ followBands: !tt.followBands })} tooltip="Inside Headway bands, depart at the band's headway">Follow bands</FlatButton>
                        <FlatButton selected={tt.allStops} onClick={() => patchTt({ allStops: !tt.allStops })} tooltip="Hold at every stop until its scheduled time">All-stop timing points</FlatButton>
                    </Row>
                    {tt.allStops && (
                        <SliderField label="Margin" unit="%" value={Math.round(tt.slack * 100)} min={0} max={50} onChange={(v) => patchTt({ slack: v / 100 })} />
                    )}
                    <Row label="When late">
                        <Choice<boolean> options={[["Wait for next slot", false], ["Leave now", true]]} value={tt.leaveIfLate} onChange={(v) => patchTt({ leaveIfLate: v })} />
                        {tt.leaveIfLate && (
                            <SliderField compact label="" unit="min" value={Math.round(framesToMinutes(tt.lateTolerance))} min={1} max={60} onChange={(v) => patchTt({ lateTolerance: Math.round(minutesToFrames(v)) })} />
                        )}
                    </Row>
                    <div className={styles.hint}>Anchored at the line's first stop. Replaces a hand-made departure list on the line.</div>
                </>
            )}
        </>
    );
};

/** Line options: unbunching, paid ticket, day/night, fare rule. */
export const OptionsFields = ({ rule, patch }: Edit) => {
    const opts = rule.options ?? noOptions;
    const patchOpts = (p: Partial<RuleOptions>) => patch({ options: { ...opts, ...p } });
    return (
        <>
            <Row label="Unbunching" help="planner.unbunching">
                <Choice<"leave" | "vanilla" | "custom">
                    options={[["Leave alone", "leave"], ["Vanilla", "vanilla"], ["Custom", "custom"]]}
                    value={opts.unbunching == null ? "leave" : opts.unbunching < 0 ? "vanilla" : "custom"}
                    onChange={(v) => patchOpts({ unbunching: v === "leave" ? null : v === "vanilla" ? -1 : 1 })} />
                {opts.unbunching != null && opts.unbunching >= 0 && (
                    <SliderField compact label="" unit="%" value={Math.round(opts.unbunching * 100)} min={0} max={300} onChange={(v) => patchOpts({ unbunching: v / 100 })} />
                )}
            </Row>
            <Row label="Paid ticket">
                <Choice<boolean | null> options={[["Leave alone", null], ["On", true], ["Off", false]]} value={opts.paidTicket ?? null} onChange={(v) => patchOpts({ paidTicket: v })} />
            </Row>
            <Row label="Runs">
                <Choice<number | null> options={[["Leave alone", null], ["Day and night", 2], ["Day only", 0], ["Night only", 1]]} value={opts.routeSchedule ?? null} onChange={(v) => patchOpts({ routeSchedule: v })} />
            </Row>
            <Row label="Fare rule" help="planner.fares">
                <Choice<number | null> options={[["Leave alone", null], ["Flat", 0], ["By distance", 1]]} value={opts.fareMode ?? null} onChange={(v) => patchOpts({ fareMode: v })} />
            </Row>
            {opts.fareMode === 1 && (
                <>
                    <SliderField label="Base" value={opts.fareBase} min={0} max={50} onChange={(v) => patchOpts({ fareBase: v })} />
                    <SliderField label="Per km" unit="/10" value={Math.round(opts.farePerKm * 10)} min={0} max={100} onChange={(v) => patchOpts({ farePerKm: v / 10 })} />
                </>
            )}
        </>
    );
};

// ---------------------------------------------------------------------------------------------------

/** The Rules tab: the rules node graph (rules-graph.tsx). */
export const RulesPanel = ({ typeSel }: { typeSel: TypeSelection }) => (
    <div className={styles.rulesHost}>
        <RulesGraph typeSel={typeSel} />
    </div>
);
// Keeps the unused imports honest for the type-only exports.
export type { Band, BandMode };
