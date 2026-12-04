import { FC, useEffect, useState } from "react";
import { trigger } from "cs2/api";
import { getModule } from "cs2/modding";
import type { Entity } from "cs2/bindings";
import { LocalizedEntityName, useLocalization } from "cs2/l10n";
import { addTimetableMargin, dispatchClear, dispatchHold, dispatchRelease, goTo, selectFromPanel, setStationMode, visible$ } from "../bindings";
import { formatTimeOfDay, minutesToFrames } from "../types";
import { vanilla } from "../vanilla";
import { FlatButton } from "./flat-button";
import { SelectDropdown } from "./select-dropdown";
import styles from "./planner.module.scss";

// The game's own line sections (Line, Ticket price, Assigned vehicles, Schedule, Color) are folded
// into ours: InfoSectionsExtend swaps each for a stand-in that hands its props to `captured` and
// renders nothing while our line section is mounted (and the original otherwise, e.g. for a work
// route, which has no section of ours). Ours then draws the same data and controls, compacted,
// firing the sections' own triggers (`<Section>.<method>`, as their bindings do).
// The stop sections (Comfort, Passengers waiting + Lines) fold in the same way under a stop's section.
type VanillaKey = "Line" | "TicketPrice" | "VehicleCount" | "Schedule" | "Color" | "Comfort" | "Lines" | "PublicTransportVehicle" | "Passengers";
type Host = "line" | "stop" | "vehicle";
const VANILLA: Readonly<Record<VanillaKey, { readonly type: string; readonly host: Host }>> = {
    Line: { type: "Game.UI.InGame.LineSection", host: "line" },
    TicketPrice: { type: "Game.UI.InGame.TicketPriceSection", host: "line" },
    VehicleCount: { type: "Game.UI.InGame.VehicleCountSection", host: "line" },
    Schedule: { type: "Game.UI.InGame.ScheduleSection", host: "line" },
    Color: { type: "Game.UI.InGame.ColorSection", host: "line" },
    Comfort: { type: "Game.UI.InGame.ComfortSection", host: "stop" },
    Lines: { type: "Game.UI.InGame.LinesSection", host: "stop" },
    PublicTransportVehicle: { type: "Game.UI.InGame.PublicTransportVehicleSection", host: "vehicle" },
    Passengers: { type: "Game.UI.InGame.PassengersSection", host: "vehicle" },
};
/** The vanilla sections' props, as their components destructure them in the bundle. */
interface CapturedProps {
    Line: { length: number; stops: number; cargo: number; usage: number };
    TicketPrice: { sliderData: { value: number; step: number; range: { min: number; max: number } } };
    VehicleCount: { vehicleCount: number; activeVehicles: number; vehicleCountMin: number; vehicleCountMax: number };
    Schedule: { schedule: number };
    Color: { color: Rgba };
    Comfort: { comfort: number };
    Lines: { hasLines: boolean; lines: unknown[]; hasPassengers: boolean; passengers: number };
    PublicTransportVehicle: {
        owner: { entity: Entity | null; name: unknown }; fromOutside: boolean; line: unknown; lineEntity: Entity | null;
        nextStop: { entity: Entity | null; name: unknown }; stateKey: string; showDestination: boolean;
    };
    Passengers: { passengers: number; maxPassengers: number; pets: number };
}
const captured: Partial<CapturedProps> = {};
/** How many sections of ours are up per host kind; a vanilla section hides while its host's is. */
const mounted: Record<Host, number> = { line: 0, stop: 0, vehicle: 0 };
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((f) => f());
const useCaptured = (): void => {
    const [, bump] = useState(0);
    useEffect(() => {
        const f = (): void => bump((n) => n + 1);
        listeners.add(f);
        return () => { listeners.delete(f); };
    }, []);
};
const standIn = (key: VanillaKey, Original: FC<Record<string, unknown>>): FC<Record<string, unknown>> => (props) => {
    useCaptured();
    useEffect(() => { (captured as Record<string, unknown>)[key] = props; notify(); }, [props]);
    useEffect(() => () => { delete captured[key]; notify(); }, []);
    return mounted[VANILLA[key].host] > 0 ? null : <Original {...props} />;
};

const ROUTE_SLIDER = "game-ui/game/components/selected-info-panel/selected-info-sections/route-sections/route-slider.module.scss";
const KM = 1000;
const INFO_LINK = "game-ui/game/components/selected-info-panel/shared-components/info-link/info-link.tsx";
const selectEntity = (e: Entity): void => trigger("selectedInfo", "selectEntity", e);

/**
 * The vanilla vehicle sections' content with ours: status, line and owner as links, passengers
 * (+ pets) as one row, and the next stop as a link with our arrival estimate.
 */
const VanillaVehicle = ({ riders, capacity, nextStop, etaMinutes }: { riders: number; capacity: number; nextStop: unknown; etaMinutes: number }): JSX.Element => {
    useCaptured();
    const { translate } = useLocalization();
    const InfoRow = getModule(ROW, "InfoRow");
    const InfoLink = getModule(INFO_LINK, "InfoLink") as FC<{ onSelect: () => void; children: React.ReactNode }>;
    const { PublicTransportVehicle: V, Passengers: P } = captured;
    const aboard = P ? P.passengers : riders;
    const seats = P ? P.maxPassengers : capacity;
    const link = (e: Entity, name: unknown): JSX.Element => <InfoLink onSelect={() => selectEntity(e)}><LocalizedEntityName value={name as never} /></InfoLink>;
    const eta = etaMinutes >= 0 ? `, about ${mins(etaMinutes)}` : "";
    return (
        <>
            {V && <InfoRow subRow disableFocus left="Status" right={translate(`SelectedInfoPanel.VEHICLE_STATES[${V.stateKey}]`, V.stateKey) ?? V.stateKey} />}
            {V?.lineEntity && V.line != null && <InfoRow subRow disableFocus left="Line" link={link(V.lineEntity, V.line)} />}
            {V?.owner.entity && <InfoRow subRow disableFocus left={V.fromOutside ? "From" : "Depot"} link={link(V.owner.entity, V.owner.name)} />}
            {seats > 0 && (
                <InfoRow subRow disableFocus left="Passengers"
                    right={`${aboard} / ${seats}, ${pct(aboard / seats)}${aboard / seats > CROWDED ? ", crowded" : ""}${P && P.pets > 0 ? `, ${P.pets} pet${P.pets === 1 ? "" : "s"}` : ""}`} />
            )}
            {V?.showDestination && V.nextStop.entity
                ? <InfoRow subRow disableFocus left="Next stop" link={<>{link(V.nextStop.entity, V.nextStop.name)}{eta}</>} />
                : nextStop != null && <InfoRow subRow disableFocus left="Next stop" right={<><LocalizedEntityName value={nextStop as never} />{eta}</>} />}
        </>
    );
};

const LINES = "game-ui/game/components/selected-info-panel/selected-info-sections/lines-section/lines-section.tsx";

/** The vanilla stop sections' content: comfort, everyone waiting (when not just this line's), the lines here. */
const VanillaStop = ({ lineWaiting }: { lineWaiting: number }): JSX.Element | null => {
    useCaptured();
    const InfoRow = getModule(ROW, "InfoRow");
    const LineItem = getModule(LINES, "LineItem") as FC<{ line: unknown; lineCount: number }>;
    const { Comfort: K, Lines: N } = captured;
    if (!K && !N) return null;
    return (
        <>
            {K && <InfoRow subRow disableFocus left="Comfort" right={`${K.comfort}`} />}
            {N?.hasPassengers && N.passengers !== lineWaiting && <InfoRow subRow disableFocus left="Waiting, all lines" right={`${N.passengers}`} />}
            {N?.hasLines && N.lines.length > 0 && (
                <>
                    <InfoRow subRow disableFocus left="Lines here" right={`${N.lines.length}`} />
                    {N.lines.map((l, k) => <LineItem key={k} line={l} lineCount={N.lines.length} />)}
                </>
            )}
        </>
    );
};

/** The vanilla line sections' content, compacted: route, riders, ticket, vehicles, colour. */
const VanillaLine = ({ cargo }: { cargo: boolean }): JSX.Element | null => {
    useCaptured();
    const InfoRow = getModule(ROW, "InfoRow");
    const slider = getModule(ROUTE_SLIDER, "classes") as Record<string, string>;
    const Slider = vanilla.Slider;
    const ColorField = vanilla.ColorField;
    const { Line: L, TicketPrice: T, VehicleCount: V, Color: C } = captured;
    const ticketStep = vanilla.useStepTransformer(T?.sliderData?.step ?? 1);
    const vehicleStep = vanilla.useStepTransformer(1);
    const [price, setPrice] = useState<number | null>(null);
    useEffect(() => setPrice(null), [T?.sliderData?.value]);
    if (!L && !T && !V && !C) return null;
    const ticket = price ?? T?.sliderData?.value ?? 0;
    return (
        <>
            {L && <InfoRow subRow disableFocus left="Route" right={`${(L.length / KM).toFixed(1)} km, ${L.stops} stops`} />}
            {L && <InfoRow subRow disableFocus left={cargo ? "Cargo" : "Passengers"} right={`${cargo ? `${(L.cargo / KM).toFixed(1)} t` : `${L.cargo} aboard`}; ${Math.round(L.usage * PERCENT)}% full`} />}
            {T && (
                <>
                    <InfoRow subRow disableFocus left="Ticket" right={ticket === 0 ? "Free" : `¢${ticket}`} />
                    <div className={slider.routeSlider}>
                        {/* Commits on release, as the vanilla section does: every price change is a policy write. */}
                        <Slider {...({ onDragEnd: () => trigger("TicketPriceSection", "setTicketPrice", ticket) } as object)}
                            valueTransformer={ticketStep} value={ticket} start={0} end={T.sliderData.range.max} gamepadStep={T.sliderData.step}
                            onChange={(v) => setPrice(v)} />
                    </div>
                </>
            )}
            {V && (
                <>
                    <InfoRow subRow disableFocus left="Vehicles" right={`${V.vehicleCount} / ${V.vehicleCountMax}; ${V.activeVehicles} active`} />
                    <div className={slider.routeSlider}>
                        <Slider valueTransformer={vehicleStep} value={V.vehicleCount} start={V.vehicleCountMin} end={V.vehicleCountMax} gamepadStep={1}
                            onChange={(v) => trigger("VehicleCountSection", "setVehicleCount", v)} />
                    </div>
                </>
            )}
            {/* The vanilla day / night / both buttons are left out on purpose (the schedule's bands
                and service hours say when a line runs); the Schedule section stays hidden. */}
            {C && (
                <InfoRow subRow disableFocus left="Line colour" right={
                    <ColorField value={C.color} className={styles.infoColor}
                        onChange={(c) => trigger("ColorSection", "setColor", { ...c, __Type: "Game.UI.Common.UIColor" })} />
                } />
            )}
        </>
    );
};

// Our section in the game's own selected-info panel for a line, a stop or a vehicle (TPF's
// Timetables recipe). The C# side is Systems/TP_TimetableInfoSection.cs; the panel renders it
// through selectedInfoSectionComponents, keyed on that type's full name, with the properties it
// writes. Buttons fire the planner system's triggers, which work with the planner closed.

const SECTION = "game-ui/game/components/selected-info-panel/shared-components/info-section/info-section.tsx";
const ROW = "game-ui/game/components/selected-info-panel/shared-components/info-row/info-row.tsx";

/** Hold lengths offered in the vehicle's dropdown, clock minutes from now. */
const HOLD_MINUTES = [2, 5, 10, 15];
const PERCENT = 100;
const CROWDED = 0.9;
const BUNCHED = 0.5;

interface Rgba { r: number; g: number; b: number; a: number }

interface Props {
    line: Entity;
    kind: "line" | "stop" | "vehicle";
    timetabled: boolean;
    scheduled: boolean;
    /** Frame of day of the next departure from the departure stop, −1 none. */
    nextDeparture: number;
    /** Clock minutes a standing vehicle is held for, −1 when not held. */
    heldMinutes: number;
    /** The line's target gap between vehicles, clock minutes (−1 unknown). */
    gapMinutes: number;
    /** Why a held vehicle waits: "your hold", "spacing / wait at this stop", "timetable", "the game's unbunching". */
    holdReason: string;

    // Line
    fleetNow: number;
    fleetTarget: number;
    short: boolean;
    /** The band in force ("Every 6 min until 09:30"), "" when none. */
    band: string;
    nextBand: string;
    /** This hour's on-time share 0..1 and average lateness (clock minutes), −1 unsampled. */
    onTime: number;
    lateMinutes: number;
    /** Riders / seats now, and the hour's measured average; −1 unknown. */
    loadNow: number;
    loadUsual: number;
    lastRule: string;
    problem: string;
    /** "margin" = offer Add 10% margin. */
    fix: string;

    // Stop (waypoint is also the vehicle's next waypoint)
    waypoint: number;
    waiting: number;
    avgWaitMinutes: number;
    mode: string;
    cargo: boolean;
    times: number[];
    others: { entity: Entity; color: Rgba }[];

    // Vehicle
    vehicle: Entity;
    riders: number;
    capacity: number;
    nextStop: unknown;
    etaMinutes: number;
    aheadMinutes: number;
    boarding: boolean;
    dispatchHeld: boolean;
}

const MODES: { id: string; label: string; tip: string }[] = [
    { id: "", label: "Normal", tip: "Vehicles stop as usual" },
    { id: "departure", label: "Departure", tip: "The timetable's departure stop: vehicles leave here at set times" },
    { id: "timed", label: "Timed", tip: "Early vehicles wait here for their time" },
    { id: "wait", label: "Wait", tip: "Every vehicle waits here a set time" },
    { id: "load", label: "Wait for load", tip: "Vehicles wait here until full enough, or a limit runs out" },
    { id: "skip", label: "Skip", tip: "Vehicles drive past" },
];

const pct = (x: number): string => `${Math.round(x * PERCENT)}%`;
const mins = (x: number): string => `${Math.max(1, Math.round(x))} min`;
const BYTE = 255;
const css = (c: Rgba): string => `rgba(${Math.round(c.r * BYTE)}, ${Math.round(c.g * BYTE)}, ${Math.round(c.b * BYTE)}, ${c.a})`;
const stateOf = (p: Props): string => {
    if (p.timetabled) return "Timetabled";
    return p.scheduled ? "Scheduled" : "Not planned";
};

const TimetableInfoSection = (p: Props): JSX.Element => {
    const InfoSection = getModule(SECTION, "InfoSection");
    const InfoRow = getModule(ROW, "InfoRow");
    const open = (): void => { visible$.set(true); selectFromPanel(); };
    const state = stateOf(p);
    const line = p.kind === "line";
    const stop = p.kind === "stop" && p.waypoint >= 0;
    const vehicle = p.kind === "vehicle";
    // While a line's (stop's) section of ours is up, the vanilla line (stop) sections hide and we draw them.
    const host: Host | null = (["line", "stop", "vehicle"] as Host[]).find((h) => ({ line, stop, vehicle })[h]) ?? null;
    useEffect(() => {
        if (!host) return undefined;
        mounted[host]++;
        notify();
        return () => { mounted[host]--; notify(); };
    }, [host]);
    return (
        <InfoSection disableFocus>
            <InfoRow left="Transit Planner" right={state} uppercase disableFocus />
            {line && <VanillaLine cargo={p.cargo} />}

            {/* The game's own line section already shows the vehicles running and the line usage
                (load now), so those rows appear here only when they add something: a shortfall,
                and the usual load at this hour. */}
            {line && p.fleetTarget > 0 && (p.short || p.fleetNow < p.fleetTarget) && <InfoRow subRow disableFocus left="Short of vehicles" right={`${p.fleetNow} of ${p.fleetTarget} running`} />}
            {line && p.band && <InfoRow subRow disableFocus left="Now" right={p.band} />}
            {line && p.nextBand && <InfoRow subRow disableFocus left="Next" right={p.nextBand} />}
            {p.timetabled && p.nextDeparture >= 0 && <InfoRow subRow disableFocus left="Next departure" right={formatTimeOfDay(p.nextDeparture)} />}
            {p.gapMinutes > 0 && <InfoRow subRow disableFocus left="Target gap" right={mins(p.gapMinutes)} />}
            {line && p.onTime >= 0 && <InfoRow subRow disableFocus left="On time this hour" right={`${pct(p.onTime)}, avg ${p.lateMinutes.toFixed(1)} min late`} />}
            {line && p.loadUsual >= 0 && <InfoRow subRow disableFocus left="Usual load this hour" right={pct(p.loadUsual)} />}
            {line && p.lastRule && <InfoRow subRow disableFocus left="Last rule" right={p.lastRule} />}
            {line && p.problem && (
                <div className={styles.infoProblem}>
                    <div className={styles.infoProblemText}>{p.problem}</div>
                    {p.fix === "margin" && <FlatButton onClick={() => addTimetableMargin(p.line)} tooltip="Give the timetable 10% more extra time between timed stops">Add 10% margin</FlatButton>}
                </div>
            )}

            {stop && !p.cargo && <InfoRow subRow disableFocus left="Waiting" right={p.avgWaitMinutes >= 0 ? `${p.waiting}, avg ${mins(p.avgWaitMinutes)}` : `${p.waiting}`} />}
            {stop && p.times.length > 0 && <InfoRow subRow disableFocus left="Next times here" right={p.times.map((t) => formatTimeOfDay(t)).join("  ")} />}
            {stop && (() => {
                // Modes that cannot apply here are left out of the list (Timed needs a timetable, freight cannot skip).
                const modes = MODES.filter((m) => !(m.id === "timed" && !p.timetabled) && !(m.id === "skip" && p.cargo));
                return (
                    <InfoRow subRow disableFocus left="At this stop" right={
                        <SelectDropdown<string> pill value={p.mode} options={modes.map((m) => [m.label, m.id] as [string, string])}
                            tips={modes.map((m) => m.tip)}
                            onChange={(id) => id !== p.mode && setStationMode(p.line, p.waypoint, id)} />
                    } />
                );
            })()}
            {/* The vanilla stop sections' content (comfort, everyone waiting, the lines list with its
                own rows) replaces the "Also here" dots, which repeated the list. */}
            {stop && <VanillaStop lineWaiting={p.cargo ? -1 : p.waiting} />}

            {vehicle && p.heldMinutes > 0 && <InfoRow subRow disableFocus left="Held for" right={`${Math.ceil(p.heldMinutes)} min`} />}
            {vehicle && p.heldMinutes > 0 && p.holdReason && <InfoRow subRow disableFocus left="Because of" right={p.holdReason} />}
            {vehicle && <VanillaVehicle riders={p.riders} capacity={p.capacity} nextStop={p.nextStop} etaMinutes={p.etaMinutes} />}
            {vehicle && p.aheadMinutes >= 0 && (
                <InfoRow subRow disableFocus left="Gap ahead" right={`${mins(p.aheadMinutes)}${p.gapMinutes > 0 ? `, target ${mins(p.gapMinutes)}` : ""}${p.gapMinutes > 0 && p.aheadMinutes < BUNCHED * p.gapMinutes ? ", bunched" : ""}`} />
            )}
            {vehicle && p.waypoint >= 0 && (() => {
                // One dropdown for the dispatcher's hold at the stop it stands at (or reaches next):
                // a length from now, "Leave now" while it boards, or no hold of ours.
                const options: [string, string][] = [
                    ["No hold", "none"],
                    ...HOLD_MINUTES.map((m) => [`${m} min`, `${m}`] as [string, string]),
                    ...(p.boarding ? [["Leave now", "now"] as [string, string]] : []),
                ];
                const held = p.dispatchHeld && p.heldMinutes > 0
                    ? `${HOLD_MINUTES.reduce((a, m) => (Math.abs(m - p.heldMinutes) < Math.abs(a - p.heldMinutes) ? m : a), HOLD_MINUTES[0])}`
                    : "none";
                const pick = (v: string): void => {
                    if (v === held) return;
                    if (v === "none") dispatchClear(p.vehicle);
                    else if (v === "now") dispatchRelease(p.vehicle, p.waypoint);
                    else dispatchHold(p.vehicle, p.waypoint, Math.round(minutesToFrames(Number(v))));
                };
                return (
                    <InfoRow subRow disableFocus left={p.boarding ? "Hold at this stop" : "Hold at next stop"} right={
                        <SelectDropdown<string> pill value={held} options={options} onChange={pick} />
                    } />
                );
            })()}

            <div className={styles.infoModes}>
                <FlatButton onClick={open}>Open in Transit Planner</FlatButton>
            </div>
        </InfoSection>
    );
};

/** For moduleRegistry.extend: adds our section to the panel's map of section components. */
export const InfoSectionsExtend = (components: Record<string, unknown>): Record<string, unknown> => ({
    ...components,
    ...Object.fromEntries((Object.keys(VANILLA) as VanillaKey[])
        .filter((k) => components[VANILLA[k].type])
        .map((k) => [VANILLA[k].type, standIn(k, components[VANILLA[k].type] as FC<Record<string, unknown>>)])),
    "TransitPlanner.Systems.TP_TimetableInfoSection": TimetableInfoSection,
});
