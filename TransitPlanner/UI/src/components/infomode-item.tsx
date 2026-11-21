import { useEffect, useState } from "react";
import { trigger, useValue } from "cs2/api";
import { infoview, transport } from "cs2/bindings";
import type { infoviewTypes, Color } from "cs2/bindings";

interface GradientStop { offset: number; color: string | Color }
interface Gradient { stops: GradientStop[] }
import { LocalizedEntityName, useLocalization } from "cs2/l10n";
import { getModule, ModuleRegistryExtend } from "cs2/modding";
import { Dropdown, DropdownToggle, FOCUS_DISABLED, Tooltip } from "cs2/ui";
import classNames from "classnames";
import { infoviewStats$, TypeSummary, LineOverlay, lineOverlay$, reachPicking$, setLineOverlay, toggleReachPicker } from "../bindings";
import { vanilla } from "../vanilla";
import styles from "./infomode-item.module.scss";

// The Transit Planner infoview's legend rows. The game renders every infomode with its own
// InfomodeItem; this extension swaps a row of ours in for the four heatmap infomodes (id prefix
// "TransitPlanner") and returns vanilla's component untouched for everything else — rcav8tr's
// recipe (CS2Mod-VehicleUse, MIT). The row is built from vanilla's own classes (the infomode
// item theme, the transparent button, the checkbox) so it sits in the panel like a native one,
// with the gradient legend and a line of live figures under the title.

const PREFIX = "TransitPlanner";

// Resolved lazily: the registry is only complete once the game UI has loaded.
const classes = {
    get item() { return getModule("game-ui/game/components/infoviews/active-infoview-panel/components/infomode-item/infomode-item.module.scss", "classes") as Record<string, string>; },
    get button() { return getModule("game-ui/game/themes/transparent-button.module.scss", "classes") as Record<string, string>; },
    get checkbox() { return getModule("game-ui/common/input/toggle/checkbox/checkbox.module.scss", "classes") as Record<string, string>; },
    get sound() { return getModule("game-ui/common/data-binding/audio-bindings.ts", "UISound") as Record<string, string>; },
};

const css = (c: Color) => `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${c.a})`;
const gradientCss = (g: Gradient) => `linear-gradient(to right, ${g.stops.map((s: GradientStop) => `${typeof s.color === "string" ? s.color : css(s.color)} ${Math.round(100 * s.offset)}%`).join(", ")})`;

const icons: Record<string, string> = {
    TransitPlannerCoverage: "Media/Game/Icons/Transportation.svg",
    TransitPlannerFrequency: "Media/Game/Icons/Bus.svg",
    TransitPlannerWaiting: "Media/Game/Icons/Citizen.svg",
    TransitPlannerReach: "Media/Game/Icons/Transportation.svg",
    TransitPlannerWait: "Media/Game/Icons/Citizen.svg",
    TransitPlannerUnserved: "Media/Game/Icons/ZoneResidentialLow.svg",
    TransitPlannerBuildingCoverage: "Media/Game/Icons/Transportation.svg",
    TransitPlannerBuildingReach: "Media/Game/Icons/Transportation.svg",
    TransitPlannerBuildingFrequency: "Media/Game/Icons/Bus.svg",
    TransitPlannerVehicleLoad: "Media/Game/Icons/Bus.svg",
    TransitPlannerVehicleState: "Media/Game/Icons/Bus.svg",
};

// The vehicle-state mode's values as fixed points on its gradient (TP_InfoviewSystem.kState*),
// so the legend can name them instead of showing Low → High.
const STATES: { label: string; value: number }[] = [
    { label: "Running", value: 0 },
    { label: "Boarding", value: 96 / 255 },
    { label: "Held", value: 160 / 255 },
    { label: "Bunched", value: 1 },
];
const sampleGradient = (g: Gradient, t: number): string => {
    const stops = g.stops.map((s) => ({ offset: s.offset, color: typeof s.color === "string" ? null : s.color }));
    let a = stops[0], b = stops[stops.length - 1];
    for (let i = 0; i + 1 < stops.length; i++) if (t >= stops[i].offset && t <= stops[i + 1].offset) { a = stops[i]; b = stops[i + 1]; break; }
    if (!a.color || !b.color) return "#888";
    const f = b.offset > a.offset ? (t - a.offset) / (b.offset - a.offset) : 0;
    const mix = (x: number, y: number) => x + (y - x) * f;
    return css({ r: mix(a.color.r, b.color.r), g: mix(a.color.g, b.color.g), b: mix(a.color.b, b.color.b), a: 1 });
};

// The rows fall into three groups, each under a heading the first row of the group draws (the
// panel renders rows one by one, so there is no list of ours to wrap). A collapsed group hides
// its inactive rows; active ones always show. Inactive rows are a single line; the gradient and
// the figures appear once a mode is on. The headings replace the per-row "Heatmap / Building
// color / Vehicle color" labels, and the "Buildings: " prefix of those titles.
interface Group { key: string; title: string; hint: string; ids: string[] }
const GROUPS: Group[] = [
    { key: "area", title: "Across the city", hint: "Heatmaps, up to four at once",
        ids: ["TransitPlannerCoverage", "TransitPlannerFrequency", "TransitPlannerWaiting", "TransitPlannerWait", "TransitPlannerReach", "TransitPlannerUnserved"] },
    { key: "buildings", title: "Buildings", hint: "Colours each building, one at a time",
        ids: ["TransitPlannerBuildingCoverage", "TransitPlannerBuildingFrequency", "TransitPlannerBuildingReach"] },
    { key: "vehicles", title: "Vehicles and roads", hint: "Colours vehicles, one at a time",
        ids: ["TransitPlannerVehicleLoad", "TransitPlannerVehicleState"] },
];
const groupOf = (id: string): Group | undefined => GROUPS.find((g) => g.ids.includes(id));

// Collapsed groups, shared by every row (module state; the panel remounts rows freely).
const collapsed = new Set<string>(["buildings", "vehicles"]);
const listeners = new Set<() => void>();
const toggleGroup = (key: string): void => {
    if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key);
    listeners.forEach((f) => f());
};
const useCollapsed = (): void => {
    const [, bump] = useState(0);
    useEffect(() => {
        const f = (): void => bump((n) => n + 1);
        listeners.add(f);
        return () => { listeners.delete(f); };
    }, []);
};

// The legend's first heading (the passenger summary) has no divider line above it; every other one does.
const FIRST_GROUP = "sumPassenger";

const GroupHeader = ({ group }: { group: Group }) => {
    const shut = collapsed.has(group.key);
    return (
        // The game's transparent-button class gives the heading the same hover as the rows under it.
        <div className={classNames(classes.button.button, styles.groupHeader, group.key !== FIRST_GROUP && styles.groupDivider)} onClick={() => toggleGroup(group.key)}>
            <div className={classNames(styles.chevron, shut && styles.chevronShut)} />
            <div className={styles.groupTitle}>{group.title}</div>
            <div className={styles.groupHint}>{group.hint}</div>
        </div>
    );
};

const Grouped = ({ infomode }: { infomode: infoviewTypes.Infomode }) => {
    useCollapsed();
    const group = groupOf(infomode.id);
    const header = group && group.ids[0] === infomode.id ? <GroupHeader group={group} /> : null;
    const hidden = !!group && collapsed.has(group.key) && !infomode.active;
    // The bold line overlay is not an infomode, so its group rides after the last row of ours.
    const lastGroup = GROUPS[GROUPS.length - 1];
    const last = infomode.id === lastGroup.ids[lastGroup.ids.length - 1];
    // The summary table rides with the very first row of ours and is moved above MAP LEGEND (see .summary).
    const first = infomode.id === GROUPS[0].ids[0];
    return (
        <>
            {first && <TransitSummary />}
            {header}
            {!hidden && <Row infomode={infomode} />}
            {last && <LineOverlayGroup />}
        </>
    );
};

// The bold line overlay (TP_LineOverlaySystem) in the legend: on/off and when, a filter by
// transport type (a dropdown of the types with lines in the city), what the colour shows, and the
// layers. Writes Setting through setLineOverlay; the options screen has the same settings.
const LINES_GROUP: Group = { key: "lines", title: "Transit lines", hint: "Bold lines over the city", ids: [] };
const TYPE_LABEL: Record<string, string> = { Bus: "Bus", Tram: "Tram", Train: "Train", Subway: "Subway", Ship: "Ship", Ferry: "Ferry", Airplane: "Air", Taxi: "Taxi" };
const COLOR_MODES: [string, number][] = [["Line colour", 0], ["Load", 1], ["Lateness", 2]];
const COLOR_TIPS = [
    "Each line in its own colour",
    "How full the vehicles on each stretch are: green, amber, red",
    "How late each stretch runs against its plan: green, amber (20% slower), red (50%)",
];
type Layer = "stops" | "vehicles" | "schedule" | "arrows";
const LAYERS: [string, Layer][] = [["Stops", "stops"], ["Vehicles", "vehicles"], ["Schedule", "schedule"], ["Arrows", "arrows"]];
const LAYER_TIPS = [
    "Stops as rings in the colours of the lines that call there",
    "Each vehicle as a capsule on its line",
    "Width by how often each line runs, dashed when not running, wait glow at stops, timetable marks, held vehicles amber",
    "Arrows along each line showing which way its vehicles run",
];

/** Ticked labels are named up to this many in a closed multi-select; beyond it "N of M". */
const NAMED_MAX = 2;

/**
 * The game's standard dropdown (cs2/ui Dropdown / DropdownToggle / DropdownItem on the
 * game-dropdown theme), with focus disabled on the dropdown and every item: inside the infoview
 * panel the focus tree has no room for them, and a vanilla Checkbox inside a DropdownItem logged
 * "Children are not allowed in this focus node". The ticks are drawn from vanilla's checkbox
 * classes instead. Single choice closes on pick; `multi` stays open while ticking.
 */
const LegendDropdown = <T,>({ options, isOn, onPick, tips, multi, emptyText = "None" }: {
    options: [string, T][]; isOn: (v: T) => boolean; onPick: (v: T) => void;
    tips?: string[]; multi?: boolean; emptyText?: string;
}) => {
    const checkbox = classes.checkbox;
    const on = options.filter(([, v]) => isOn(v));
    const named = on.length <= NAMED_MAX ? on.map(([label]) => label).join(", ") : `${on.length} of ${options.length}`;
    const summary = on.length === 0 ? emptyText : named;
    const content = options.map(([label, v], i) => {
        const ticked = isOn(v);
        return (
            <vanilla.DropdownItem key={i} value={i} focusKey={FOCUS_DISABLED} selected={ticked} closeOnSelect={!multi}
                // A click on an item that is already selected fires onToggleSelected, not onChange: without
                // it a ticked type could never be unticked (measured: no trigger sent). Single choice
                // ignores it, re-picking the current option is a no-op.
                onChange={() => onPick(v)} onToggleSelected={multi ? () => onPick(v) : undefined}>
                {/* The item's own tooltip prop wants a localisation object (a string showed
                    "<INVALID TYPE>"), so the row carries a plain Tooltip. */}
                <Tooltip direction="right" tooltip={tips?.[i] ?? ""} disabled={!tips?.[i]}>
                    <div className={styles.dropdownRow}>
                        {multi && (
                            <div className={classNames(checkbox.toggle, styles.inlineCheck, ticked ? "checked" : "unchecked")}>
                                <div className={classNames(checkbox.checkmark, ticked && "checked")} />
                            </div>
                        )}
                        <div>{label}</div>
                    </div>
                </Tooltip>
            </vanilla.DropdownItem>
        );
    });
    return (
        <div className={styles.dropdownHost}>
            <Dropdown focusKey={FOCUS_DISABLED} theme={vanilla.gameDropdown} content={content}>
                <DropdownToggle>{summary}</DropdownToggle>
            </Dropdown>
        </div>
    );
};

const WIDTH_MIN = 25, WIDTH_MAX = 300, WIDTH_STEP = 25;
/** How long the width rests before it is written (each write saves the settings file). */
const WIDTH_COMMIT_MS = 250;

/** The line width as the game's slider: follows the drag locally, writes once it rests. */
const WidthSlider = ({ value, onCommit }: { value: number; onCommit: (v: number) => void }) => {
    const [local, setLocal] = useState(value);
    useEffect(() => setLocal(value), [value]);
    useEffect(() => {
        if (local === value) return undefined;
        const t = setTimeout(() => onCommit(local), WIDTH_COMMIT_MS);
        return () => clearTimeout(t);
    }, [local]);
    const Slider = vanilla.Slider;
    const step = vanilla.useStepTransformer(WIDTH_STEP);
    return (
        <>
            <div className={styles.overlaySlider}>
                <Slider start={WIDTH_MIN} end={WIDTH_MAX} value={local} gamepadStep={WIDTH_STEP} valueTransformer={step} onChange={setLocal} />
            </div>
            <div className={styles.overlayValue}>{`${local}%`}</div>
        </>
    );
};

// What the overlay's colours mean, as the game's legend shows colour swatches: the keys follow
// the Colour choice (and the Schedule layer's marks when it is on). The rgb values are the ones
// TP_LineOverlaySystem draws (LoadColor, the lateness bands, WaitColor); keep them in step.
interface KeyItem { color?: string; label: string; dashed?: boolean; hollow?: boolean; ring?: boolean }
const GREEN = "rgb(120, 204, 140)", AMBER = "rgb(250, 194, 69)", RED = "rgb(240, 89, 74)", GREY = "rgb(140, 148, 158)";
const COLOUR_KEYS: Record<number, KeyItem[]> = {
    0: [],
    1: [{ color: GREEN, label: "Room to spare (under 60%)" }, { color: AMBER, label: "Filling up (60-90%)" },
        { color: RED, label: "Crowded (90% and over)" }, { color: GREY, label: "No vehicle on it now" }],
    2: [{ color: GREEN, label: "On plan" }, { color: AMBER, label: "20% slower than planned" }, { color: RED, label: "50% slower than planned" }],
};
const SCHEDULE_KEYS: KeyItem[] = [
    { color: GREY, label: "Not running now", dashed: true },
    { color: AMBER, label: "Long wait at the stop", ring: true },
    { color: AMBER, label: "Vehicle held at a stop" },
    { color: "rgb(255, 255, 255)", label: "Vehicle boarding", hollow: true },
];

const ColourKey = ({ color, schedule }: { color: number; schedule: boolean }) => {
    const items = [...(COLOUR_KEYS[color] ?? []), ...(schedule ? SCHEDULE_KEYS : [])];
    if (items.length === 0) return null;
    return (
        <div className={styles.key}>
            {items.map((k) => (
                <div key={k.label} className={styles.keyItem}>
                    <div className={classNames(styles.keySwatch, k.dashed && styles.keyDashed, k.hollow && styles.keyHollow, k.ring && styles.keyRing)}
                        style={k.hollow || k.ring ? { borderTopColor: k.color, borderBottomColor: k.color, borderLeftColor: k.color, borderRightColor: k.color } : { backgroundColor: k.color }} />
                    <div className={styles.keyLabel}>{k.label}</div>
                </div>
            ))}
        </div>
    );
};

const RADIO = "game-ui/common/input/toggle/radio-toggle/radio-toggle.tsx";

/** One option of a choice, drawn with the game's RadioToggle (the lines list's ring), focus disabled. */
const Radio = ({ on, label, tip, onPick }: { on: boolean; label: string; tip?: string; onPick: () => void }) => {
    const RadioToggle = getModule(RADIO, "RadioToggle") as React.FC<{ checked: boolean; focusKey?: unknown; onChange?: () => void; className?: string }>;
    const row = (
        <div className={styles.radio} onClick={() => !on && onPick()}>
            <RadioToggle checked={on} focusKey={FOCUS_DISABLED} onChange={() => !on && onPick()} />
            <div className={classNames(styles.radioLabel, on && styles.radioLabelOn)}>{label}</div>
        </div>
    );
    return tip ? <Tooltip direction="right" tooltip={tip}>{row}</Tooltip> : row;
};

const LineOverlayGroup = () => {
    useCollapsed();
    const o = useValue(lineOverlay$.binding);
    const item = classes.item, button = classes.button, checkbox = classes.checkbox;
    // Built field by field: no "__Type" from the binding's value, and no "types" (see setLineOverlay).
    const set = (p: Partial<LineOverlay>) => {
        const v = { ...o, ...p };
        setLineOverlay({
            mode: v.mode, width: v.width, schedule: v.schedule, color: v.color,
            vehicles: v.vehicles, stops: v.stops, arrows: v.arrows, hiddenTypes: v.hiddenTypes,
        });
    };
    const on = o.mode !== 0;
    const shut = collapsed.has(LINES_GROUP.key);
    const hidden = (t: number) => (o.hiddenTypes & (1 << t)) !== 0;
    return (
        <>
            <GroupHeader group={LINES_GROUP} />
            {/* The on/off row belongs to the group too: hidden with it. */}
            {!shut && <button className={classNames(button.button, item.infomodeItem, on && item.active, styles.row, !on && styles.rowCompact)}
                onClick={() => set({ mode: on ? 0 : 1 })}>
                <div className={item.header}>
                    <div className={classNames(item.title, item.activeOpacity)}>
                        <img className={styles.icon} src="Media/Game/Icons/Transportation.svg" />
                        <div className={item.titleText}>Bold transit lines</div>
                    </div>
                    <div className={item.type}>
                        <div className={classNames(checkbox.toggle, item.checkbox, on ? "checked" : "unchecked")}>
                            <div className={classNames(checkbox.checkmark, on && "checked")} />
                        </div>
                    </div>
                </div>
            </button>}
            {on && !shut && (
                <div className={styles.overlayBody}>
                    <div className={styles.overlayRow}>
                        <div className={styles.overlayLabel}>Show</div>
                        <Radio on={o.mode === 1} label="In transport views" onPick={() => set({ mode: 1 })} tip="While this view or the Transportation view is open" />
                        <Radio on={o.mode === 2} label="Always" onPick={() => set({ mode: 2 })} tip="All the time, with no view open" />
                    </div>
                    {o.types.length > 0 && (
                        <div className={styles.overlayRow}>
                            <div className={styles.overlayLabel}>Lines</div>
                            <LegendDropdown<number> multi emptyText="None"
                                options={o.types.map((t) => [`${TYPE_LABEL[t.name] ?? t.name} (${t.lines})`, t.type] as [string, number])}
                                tips={o.types.map((t) => `${t.lines} ${t.name.toLowerCase()} line${t.lines === 1 ? "" : "s"}`)}
                                isOn={(type) => !hidden(type)} onPick={(type) => set({ hiddenTypes: o.hiddenTypes ^ (1 << type) })} />
                        </div>
                    )}
                    <div className={styles.overlayRow}>
                        <div className={styles.overlayLabel}>Colour</div>
                        <LegendDropdown<number> options={COLOR_MODES} tips={COLOR_TIPS} isOn={(v) => o.color === v} onPick={(color) => set({ color })} />
                    </div>
                    <ColourKey color={o.color} schedule={o.schedule} />
                    <div className={styles.overlayRow}>
                        <div className={styles.overlayLabel}>Layers</div>
                        <LegendDropdown<Layer> multi options={LAYERS} tips={LAYER_TIPS} emptyText="Lines only"
                            isOn={(k) => o[k]} onPick={(k) => set({ [k]: !o[k] })} />
                    </div>
                    <div className={styles.overlayRow}>
                        <div className={styles.overlayLabel}>Width</div>
                        <WidthSlider value={o.width} onCommit={(width) => set({ width })} />
                    </div>
                </div>
            )}
        </>
    );
};

// The Transport infoview's summary table, rebuilt for this infoview from the game's own parts
// (InfoviewPanelSection + InfoviewPanelLabel + transport-infoview-panel classes, as
// PublicTransportSummary draws it): one row per passenger transport type with its lines,
// vehicles running and how full they are, and a total. The game picks those panels by infoview
// id and has none for ours, so it is drawn from the first legend row and lifted above the
// legend title by flex order.
const IV = "game-ui/game/components/infoviews/active-infoview-panel/";
const ivClasses = {
    get table() { return getModule(`${IV}panels/transport-infoview-panel/transport-infoview-panel.module.scss`, "classes") as Record<string, string>; },
};
const PCT = 100;

const DASH = "\u2014";

/** A table row: a type (icon) or the total; a type without lines shows dashes, as the game's table does. */
const SummaryRow = ({ s, icon, total }: { s: TypeSummary | null; icon?: string; total?: boolean }) => {
    const t = ivClasses.table, button = classes.button;
    const load = s && s.capacity > 0 ? `${Math.round((PCT * s.riders) / s.capacity)}%` : DASH;
    const cells = (
        <div className={classNames(button.button, t.row, t.disableStates)}>
            {total ? <div className={t.totalLabel}>Total</div> : <img src={icon} className={classNames(button.icon, t.icon)} />}
            <div className={t.secondaryRow}>
                <div className={classNames(t.value, t.thirtyPercent)}>{s && s.lines > 0 ? s.lines : DASH}</div>
                <div className={classNames(t.value, t.thirtyPercent, s && s.shortLines > 0 && styles.summaryShort)}>{s && s.lines > 0 ? s.vehicles : DASH}</div>
                <div className={classNames(t.value, t.thirtyPercent)}>{load}</div>
            </div>
        </div>
    );
    if (!s || s.lines === 0) return cells;
    const what = s.cargo ? "" : `${s.waiting} waiting`;
    const short = s.shortLines > 0 ? `${s.shortLines} line${s.shortLines === 1 ? "" : "s"} short of vehicles` : "";
    const tip = [what, short].filter((x) => x).join(", ");
    return tip ? <Tooltip direction="right" tooltip={tip}>{cells}</Tooltip> : cells;
};

const sumOf = (rows: TypeSummary[], cargo: boolean): TypeSummary => rows.reduce((a, r) => ({
    ...a, lines: a.lines + r.lines, vehicles: a.vehicles + r.vehicles, riders: a.riders + r.riders,
    capacity: a.capacity + r.capacity, waiting: a.waiting + r.waiting, shortLines: a.shortLines + r.shortLines,
}), { id: "Total", cargo, lines: 0, vehicles: 0, riders: 0, capacity: 0, waiting: 0, shortLines: 0 });

/** One table: every type the game lists for passenger (or cargo) transport, in its order, then the total. */
const SummaryTable = ({ title, cargo, types, rows }: { title: string; cargo: boolean; types: readonly { id: string; icon: string }[]; rows: TypeSummary[] }) => {
    useCollapsed();
    const Section = getModule(`${IV}components/sections/infoview-panel-section.tsx`, "InfoviewPanelSection") as React.FC<{ disableFocus?: boolean; children?: React.ReactNode }>;
    const t = ivClasses.table;
    const mine = rows.filter((r) => !!r.cargo === cargo);
    // Headed and folded exactly like the legend groups below it (GroupHeader, same collapsed set);
    // the game's section box only holds the open table.
    const group: Group = cargo
        ? { key: "sumCargo", title, hint: "Routes, vehicles and how full", ids: [] }
        : { key: "sumPassenger", title, hint: "Lines, vehicles and how full", ids: [] };
    return (
        <>
            <GroupHeader group={group} />
            {!collapsed.has(group.key) && (
                <Section disableFocus>
                    <div className={classNames(t.row, t.disableStates, t.header)}>
                        <div className={t.icon} />
                        <div className={t.secondaryRow}>
                            <div className={classNames(t.value, t.thirtyPercent)}>{cargo ? "Routes" : "Lines"}</div>
                            <div className={classNames(t.value, t.thirtyPercent)}>Vehicles</div>
                            <div className={classNames(t.value, t.thirtyPercent)}>Full</div>
                        </div>
                    </div>
                    {types.map((ty) => <SummaryRow key={ty.id} s={mine.find((r) => r.id === ty.id) ?? null} icon={ty.icon} />)}
                    <SummaryRow s={sumOf(mine, cargo)} total />
                </Section>
            )}
        </>
    );
};

const TransitSummary = () => {
    const stats = useValue(infoviewStats$.binding);
    const passenger = useValue(transport.passengerTypes$);
    const cargo = useValue(transport.cargoTypes$);
    const rows = stats.types ?? [];
    if (rows.length === 0) return null;
    return (
        <div className={styles.summary}>
            <SummaryTable title="Public transport" cargo={false} types={passenger} rows={rows} />
            <SummaryTable title="Cargo" cargo types={cargo} rows={rows} />
        </div>
    );
};

const REACH_IDS = ["TransitPlannerReach", "TransitPlannerBuildingReach"];

/**
 * The Reach rows' origin picker: a button that turns on TP_ReachPickerToolSystem (hover rings the
 * stop a click would pick, each click re-picks, right-click / Esc or this button again ends it).
 * It sits inside the row's <button>, so its clicks stop there instead of toggling the mode.
 */
const PickOrigin = () => {
    const picking = useValue(reachPicking$.binding);
    return (
        <div className={classNames(styles.pick, picking && styles.pickOn)}
            onClick={(e) => { e.stopPropagation(); toggleReachPicker(); }}>
            {picking ? "Picking: click stops in the city, right-click to finish" : "Pick a stop"}
        </div>
    );
};

const Row = ({ infomode }: { infomode: infoviewTypes.Infomode }) => {
    const { translate } = useLocalization();
    const stats = useValue(infoviewStats$.binding);
    const item = classes.item, button = classes.button, checkbox = classes.checkbox;
    const title = (translate(`Infoviews.INFOMODE[${infomode.id}]`, infomode.id) ?? infomode.id).replace(/^Buildings: /, "");
    const tooltip = translate(`Infoviews.INFOMODE_TOOLTIP[${infomode.id}]`, "") ?? "";
    const toggle = () => {
        trigger("audio", "playSound", classes.sound.toggleInfoMode, 1);
        trigger("infoviews", "setInfomodeActive", infomode.entity, !infomode.active, infomode.priority);
    };

    // The figures under each row: what the heatmap is summarising, city-wide.
    let figures: React.ReactNode;
    switch (infomode.id) {
        case "TransitPlannerCoverage": {
            const pct = stats.buildings > 0 ? Math.round((100 * stats.buildingsCovered) / stats.buildings) : 0;
            figures = <span>{`${stats.stops} stops · ${stats.lines} lines · ${pct}% of buildings within 400 m`}</span>;
            break;
        }
        case "TransitPlannerFrequency":
            figures = <span>{`${stats.avgFrequency.toFixed(1)} departures/h per stop on average · best ${stats.bestFrequency.toFixed(0)}/h`}</span>;
            break;
        case "TransitPlannerWaiting":
            figures = (
                <span>
                    {`${stats.waiting} waiting · worst ${stats.worstWaiting} at `}
                    {stats.worstStopName ? <LocalizedEntityName value={stats.worstStopName} /> : "—"}
                </span>
            );
            break;
        case "TransitPlannerWait":
            figures = <span>{`${stats.stops} stops · long waits show red`}</span>;
            break;
        case "TransitPlannerUnserved": {
            const pct = stats.buildings > 0 ? Math.round((100 * (stats.buildings - stats.buildingsCovered)) / stats.buildings) : 0;
            figures = <span>{`${stats.buildings - stats.buildingsCovered} buildings (${pct}%) beyond 400 m of any stop`}</span>;
            break;
        }
        case "TransitPlannerBuildingCoverage":
        case "TransitPlannerBuildingFrequency":
            figures = <span>{`${stats.buildings} buildings coloured · ${stats.stops} stops`}</span>;
            break;
        case "TransitPlannerVehicleLoad":
            figures = <span>{stats.vehicles > 0 ? `${stats.vehicles} vehicles · ${Math.round(stats.avgLoad * 100)}% full on average` : "No transit vehicles out"}</span>;
            break;
        case "TransitPlannerVehicleState":
            figures = <span>{stats.vehicles > 0 ? `${stats.vehicles} vehicles · ${stats.boarding} boarding · ${stats.held} held · ${stats.bunched} bunched` : "No transit vehicles out"}</span>;
            break;
        case "TransitPlannerBuildingReach":
        case "TransitPlannerReach":
            figures = stats.reachMax > 0 && stats.reachOriginName ? (
                <span>
                    {`${stats.reachStops} stops within ${Math.round(stats.reachMax)} min of `}
                    <LocalizedEntityName value={stats.reachOriginName} />
                </span>
            ) : (
                <span>No origin yet: pick a stop below</span>
            );
            break;
    }

    return (
        <Tooltip direction="right" tooltip={tooltip}>
            <button className={classNames(button.button, item.infomodeItem, infomode.active && item.active, styles.row, !infomode.active && styles.rowCompact)} onClick={toggle}>
                <div className={item.header}>
                    <div className={classNames(item.title, item.activeOpacity)}>
                        <img className={styles.icon} src={icons[infomode.id] ?? "Media/Game/Icons/Transportation.svg"} />
                        <div className={item.titleText}>{title}</div>
                    </div>
                    <div className={item.type}>
                        <div className={classNames(checkbox.toggle, item.checkbox, infomode.active ? "checked" : "unchecked")}>
                            <div className={classNames(checkbox.checkmark, infomode.active && "checked")} />
                        </div>
                    </div>
                </div>
                {!infomode.active ? null : infomode.gradientLegend && infomode.id === "TransitPlannerVehicleState" ? (
                    <div className={classNames(styles.states, item.activeOpacity)}>
                        {STATES.map((st) => (
                            <div key={st.label} className={styles.state}>
                                <div className={styles.swatch} style={{ backgroundColor: sampleGradient(infomode.gradientLegend!.gradient, st.value) }} />
                                <span>{st.label}</span>
                            </div>
                        ))}
                    </div>
                ) : infomode.gradientLegend && (
                    <div className={classNames(item.legend, item.activeOpacity)}>
                        <div className={item.label}>{translate("Infoviews.LABEL[Low]", "Low")}</div>
                        <div className={item.gradient} style={{ backgroundImage: gradientCss(infomode.gradientLegend.gradient) }} />
                        <div className={item.label}>{translate("Infoviews.LABEL[High]", "High")}</div>
                    </div>
                )}
                {infomode.active && <div className={classNames(styles.figures, item.activeOpacity)}>{figures}</div>}
                {infomode.active && REACH_IDS.includes(infomode.id) && <PickOrigin />}
            </button>
        </Tooltip>
    );
};

/**
 * The game's "Transportation Lines" row (the one vanilla mode our infoview carries) sits after the
 * Transit lines group, so it is filed under it: hidden while that group is closed. Only in our
 * infoview; the game's own Transport infoview gets its row untouched.
 */
const VanillaInLines = ({ Component, props }: { Component: React.ComponentType<any>; props: { infomode: infoviewTypes.Infomode } }) => {
    useCollapsed();
    const active = useValue(infoview.activeInfoview$);
    if (active?.id === PREFIX && collapsed.has(LINES_GROUP.key)) return null;
    return <Component {...props} />;
};

export const InfomodeItemExtend: ModuleRegistryExtend = (Component: React.ComponentType<any>) => (props: { infomode: infoviewTypes.Infomode; focusKey?: unknown }) =>
    props.infomode?.id?.startsWith(PREFIX) ? <Grouped infomode={props.infomode} /> : <VanillaInLines Component={Component} props={props} />;
