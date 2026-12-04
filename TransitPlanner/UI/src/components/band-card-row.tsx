import { useContext, useState } from "react";
import { createPortal } from "react-dom";
import { Scrollable, Tooltip } from "cs2/ui";
import classNames from "classnames";
import { Band, BandMode, formatTimeOfDay, minutesToSeconds, secondsToMinutes, TICKS_PER_DAY } from "../types";
import { SelectDropdown } from "./select-dropdown";
import { DockSlots } from "./toolbar-dock";
import s from "./band-card-row.module.scss";

// The Bands view, Traffic's Stages: one card per band in time order. A card holds what a band is
// (a mode chip), its numbers (edited on the card) and how it is doing (a live footer); a round +
// sits wherever the day has room for another. Click a card for the rest in the band editor below.

const MINUTES_PER_DAY = 1440;
const MINUTES_PER_HOUR = 60;
const MIN_BAND_MINUTES = 15;
const TWO_DIGITS = 10;
const PERCENT = 100;
const PERCENT_STEP = 5;
/** Under this strip height full cards no longer fit, as in Traffic. */
const FORCE_COMPACT_REM = 150;
const MIN_GAP = (MIN_BAND_MINUTES / MINUTES_PER_DAY) * TICKS_PER_DAY;
/** Remembered while the game runs, across lines. */
let compactChosen = false;

const clockEnd = (f: number) => (f >= TICKS_PER_DAY ? "24:00" : formatTimeOfDay(f));
const length = (frames: number) => {
    const m = Math.round((frames / TICKS_PER_DAY) * MINUTES_PER_DAY);
    const h = Math.floor(m / MINUTES_PER_HOUR), r = m % MINUTES_PER_HOUR;
    if (h === 0) return `${r} min`;
    return r === 0 ? `${h}h` : `${h}h ${r < TWO_DIGITS ? "0" : ""}${r}`;
};

type Closed = readonly { start: number; end: number }[];

/** The free stretch from `from` to the next band or closed block, or null if there is no room. */
const gapAfter = (from: number, bands: readonly Band[], closed: Closed): { start: number; end: number } | null => {
    const shut = closed.find((c) => from >= c.start && from < c.end);
    const start = shut ? shut.end : from;
    const end = Math.min(TICKS_PER_DAY, ...[...bands, ...closed].filter((b) => b.start >= start).map((b) => b.start));
    return end - start >= MIN_GAP ? { start, end } : null;
};

interface FieldDef { label: string; unit: string; value: number; min: number; max: number; step: number; write: (v: number) => Partial<Band>; shown?: string; tip?: string }

const headwayField = (label: string, seconds: number, write: (v: number) => Partial<Band>): FieldDef => ({
    label, unit: "min", value: Math.round(secondsToMinutes(seconds)), min: 1, max: 120, step: 1, write: (v) => write(minutesToSeconds(v)),
});
const shareField = (label: string, share: number, write: (v: number) => Partial<Band>): FieldDef => ({
    label, unit: "%", value: Math.round(share * PERCENT), min: 0, max: 125, step: PERCENT_STEP, write: (v) => write(v / PERCENT),
});

/** The numbers each mode has, in the band editor's limits. */
const fieldsOf = (b: Band): FieldDef[] => {
    const every = headwayField("Every", b.headway, (v) => ({ headway: v }));
    const vehicles = (label: string): FieldDef => ({ label, unit: "veh", value: b.fleet || 1, min: 1, max: 200, step: 1, write: (v) => ({ fleet: v }) });
    const range = (d: [number, number]) => [
        shareField("From", b.loadMin ?? d[0], (v) => ({ loadMin: v })),
        shareField("To", b.loadMax ?? d[1], (v) => ({ loadMax: v })),
    ];
    switch (b.mode) {
        case BandMode.Headway: case BandMode.Express: return [every];
        case BandMode.Convoy: return [every, shareField("Wait until", b.loadMin ?? 0.8, (v) => ({ loadMin: v })), headwayField("Or at most", b.loadMax ?? 0, (v) => ({ loadMax: v }))];
        case BandMode.Capped: return [every, vehicles("At most")];
        case BandMode.Fleet: return [vehicles("Vehicles")];
        case BandMode.Ramp: return [headwayField("From", b.headway, (v) => ({ headway: v })), headwayField("To", b.value ?? b.headway, (v) => ({ value: v }))];
        case BandMode.Frequency: return [{ label: "Per hour", unit: "", value: b.value ?? 6, min: 1, max: 60, step: 1, write: (v) => ({ value: v }) }];
        case BandMode.FollowDemand: return [shareField("Aim for", b.value ?? 0.7, (v) => ({ value: v }))];
        case BandMode.TargetLoad: return range([0.5, 0.85]);
        case BandMode.CrowdingCap: return range([0.5, 0.9]);
        case BandMode.StationStock: return range([0.2, 0.6]);
        case BandMode.DemandFirst: return range([0.3, 1]);
        case BandMode.TargetWait: return [headwayField("From", b.loadMin ?? 0, (v) => ({ loadMin: v })), headwayField("To", b.loadMax ?? 0, (v) => ({ loadMax: v }))];
        default: return [];
    }
};

const Stepper = ({ f, onChange }: { readonly f: FieldDef; readonly onChange: (p: Partial<Band>) => void }): JSX.Element => {
    const go = (e: React.MouseEvent, v: number) => {
        e.stopPropagation();
        const next = Math.max(f.min, Math.min(f.max, v));
        if (next !== f.value) onChange(f.write(next));
    };
    return (
        <div className={s.field} onClick={(e) => e.stopPropagation()}>
            {f.tip ? <Tooltip tooltip={f.tip}><span className={s.fieldLabel}>{f.label}</span></Tooltip> : <span className={s.fieldLabel}>{f.label}</span>}
            <div className={s.stepper}>
                <div className={s.step} onClick={(e) => go(e, f.value - f.step)}>−</div>
                <span className={s.stepValue}>{f.shown ?? `${f.value}${f.unit ? ` ${f.unit}` : ""}`}</span>
                <div className={s.step} onClick={(e) => go(e, f.value + f.step)}>+</div>
            </div>
        </div>
    );
};

/** The modes whose settings all fit on a card; the others still open the band editor. */
export const fitsOnCard = (b: Band): boolean => b.mode === BandMode.Default || fieldsOf(b).length > 0;

/** The band's fare: below 0 is the line's own (vanilla), shown by name. */
const fareField = (b: Band): FieldDef => ({
    label: "Fare", unit: "", value: Math.round(b.fare), min: -1, max: PERCENT, step: 1,
    write: (v) => ({ fare: v }), shown: b.fare < 0 ? "Line's" : `${Math.round(b.fare)}`,
    tip: "Line's = the line's own fare. Any other fare switches on the line's Paid ticket policy, from the next tick.",
});

export const BandCardRow = ({ fares, extras, bands, selected, onSelect, describe, now, enabled, closed, fleet, target, short, modes, onMode, onPatch, onSplit, onAdd, onRemove }: {
    readonly fares: boolean;
    /** What else a full card holds: the vehicle pickers. */
    readonly extras?: (b: Band, i: number) => React.ReactNode;
    readonly bands: readonly Band[];
    readonly selected: number;
    readonly onSelect: (i: number) => void;
    readonly describe: (b: Band) => { text: string; warn?: string };
    readonly now?: number;
    readonly enabled: boolean;
    readonly closed: Closed;
    readonly fleet: number;
    readonly target: number;
    readonly short: boolean;
    readonly modes: (b: Band) => { options: [string, BandMode][]; tips: (string | undefined)[] };
    readonly onMode: (i: number, m: BandMode) => void;
    readonly onPatch: (i: number, p: Partial<Band>) => void;
    readonly onSplit: (i: number, at: number) => void;
    readonly onAdd: (start: number, end: number) => void;
    readonly onRemove: (i: number) => void;
}): JSX.Element => {
    const slots = useContext(DockSlots);
    const [chosen, setChosen] = useState(compactChosen);
    const forced = slots.height > 0 && slots.height < FORCE_COMPACT_REM;
    const compact = forced || chosen;
    const toggle = () => { if (!forced) { compactChosen = !chosen; setChosen(!chosen); } };
    const density = (
        <Tooltip tooltip={forced ? `Compact: the strip is under ${FORCE_COMPACT_REM} rem` : chosen ? "Show full cards" : "Show compact cards"}>
            <div className={classNames(s.density, compact && s.densityOn)} onClick={toggle}>{compact ? "Compact" : "Full"}</div>
        </Tooltip>
    );

    const inserter = (from: number, key: string, trailing: boolean) => {
        const gap = gapAfter(from, bands, closed);
        if (!gap) return null;
        return (
            <Tooltip key={key} tooltip={`Add a band for ${formatTimeOfDay(gap.start)}–${clockEnd(gap.end)} (${length(gap.end - gap.start)})`}>
                <div className={trailing ? s.addTrailing : s.add} onClick={() => onAdd(gap.start, gap.end)}>+</div>
            </Tooltip>
        );
    };
    const upcoming = now === undefined ? -1 : bands.findIndex((b) => b.start > now);

    /** The live line, Traffic's footer: progress through the running band, else when this one runs. */
    const footer = (b: Band, i: number) => {
        const active = enabled && now !== undefined && now >= b.start && now < b.end;
        if (!enabled) return { active: false, width: 0, text: `${formatTimeOfDay(b.start)}–${clockEnd(b.end)}` };
        if (active && now !== undefined) {
            return {
                active: true,
                width: Math.round(((now - b.start) / Math.max(1, b.end - b.start)) * PERCENT),
                text: `${fleet}/${target} veh${short ? " · short" : ""} · until ${clockEnd(b.end)}`,
            };
        }
        return { active: false, width: 0, text: `${i === upcoming ? "Next · " : ""}${formatTimeOfDay(b.start)}–${clockEnd(b.end)}` };
    };

    return (
        <>
            {slots.zoom ? createPortal(density, slots.zoom) : <div className={s.densityRow}>{density}</div>}
            <Scrollable horizontal vertical={false} className={s.scroll}>
                <div className={s.row}>
                    {inserter(0, "first", false)}
                    {bands.flatMap((b, i) => {
                        const info = describe(b);
                        const foot = footer(b, i);
                        const { options, tips } = modes(b);
                        const fields = [...fieldsOf(b), ...(fares && b.mode !== BandMode.Default ? [fareField(b)] : [])];
                        const canSplit = b.end - b.start >= MIN_GAP * 2;
                        return [
                            <div key={`b${i}`} onClick={() => onSelect(i)}
                                className={classNames(s.card, compact && s.compact, i === selected && s.selected, foot.active && s.active, !!info.warn && s.warned)}>
                                <div className={s.head}>
                                    <span className={s.title}>{`B${i + 1}`}</span>
                                    <div className={s.chip} onClick={(e) => e.stopPropagation()}>
                                        <SelectDropdown<BandMode> chip options={options} tips={tips} value={b.mode} onChange={(m) => onMode(i, m)} />
                                    </div>
                                    <span className={s.spacer} />
                                    {canSplit && (
                                        <Tooltip tooltip="Split in two here, half each">
                                            <span className={s.action} onClick={(e) => { e.stopPropagation(); onSplit(i, Math.round((b.start + b.end) / 2)); }}>Split</span>
                                        </Tooltip>
                                    )}
                                    <Tooltip tooltip="Delete: the line's own slider takes these hours">
                                        <span className={s.actionDanger} onClick={(e) => { e.stopPropagation(); onRemove(i); }}>×</span>
                                    </Tooltip>
                                </div>
                                {fields.length > 0
                                    ? <div className={compact ? s.fieldsLine : s.fields}>{fields.map((f) => <Stepper key={f.label} f={f} onChange={(p) => onPatch(i, p)} />)}</div>
                                    : !compact && <div className={s.text}>Click the card for this mode's settings.</div>}
                                {!compact && b.mode !== BandMode.Default && extras && <div className={s.extras} onClick={(e) => e.stopPropagation()}>{extras(b, i)}</div>}
                                {!compact && <div className={s.text}>{info.text}</div>}
                                {info.warn && <div className={s.warnText}>{info.warn}</div>}
                                <div className={classNames(s.foot, foot.active && s.footActive, foot.active && short && s.footShort)}>
                                    {foot.active && <div className={s.track}><div className={s.bar} style={{ width: `${foot.width}%` }} /></div>}
                                    <span className={s.footText}>{foot.text}</span>
                                </div>
                            </div>,
                            inserter(b.end, `a${i}`, i === bands.length - 1),
                        ];
                    })}
                </div>
            </Scrollable>
        </>
    );
};
