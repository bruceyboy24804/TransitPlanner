import { useValue } from "cs2/api";
import { LocalizedEntityName } from "cs2/l10n";
import { Panel, Portal, Scrollable, Tooltip } from "cs2/ui";
import classNames from "classnames";
import { createPortal } from "react-dom";
import { DockSlots, useToolbarHost } from "./toolbar-dock";
import { TIMELINE_HINTS } from "./timeline";
import { useRem } from "cs2/utils";
import { dayScale$, goTo, lines$, schedule$, selected$, stats$, timeOfDay$, visible$ } from "../bindings";
import { ScheduleEditor } from "./schedule-editor";
import { FreightDetail } from "./freight-detail";
import { TimetablePanel } from "./timetable-panel";
import { LineMap } from "./line-map";
import { RulesPanel } from "./rules-panel";
import { HelpButton, HelpTitle } from "./encyclopedia";
import { DepotPicker } from "./depot-picker";
import { Segmented } from "./segmented";
import { hasLiveTargets, LiveView } from "./live-view";
import { DepotsPanel } from "./depots-panel";
import type { Entity } from "cs2/bindings";

import { NetworkPanel } from "./network-panel";

const LIST_CLOSE_MS = 250;
const EDGE_REACH_REM = 50;
const LIST_EXIT_MS = 180;
type TabId = "planner" | "timetable" | "depots" | "network" | "rules";

/** The encyclopedia article the header's ? opens on each tab. */
const helpFor: Record<TabId, string> = {
    planner: "planner.timeline", timetable: "timetable.basics",
    depots: "depots.tab", network: "network.map", rules: "rules.basics",
};
import { DEFAULT_TYPE, GroupTabs, TypeSelection, TypeSidebar, useFirstTypeOf } from "./type-sidebar";
import { useEffect, useMemo, useRef, useState } from "react";
import { vanilla } from "../vanilla";
import { transport } from "cs2/bindings";
import { byLine, formatDuration, LineRow, sameEntity, setDayScale, TransportType } from "../types";
import styles from "./planner.module.scss";

export const typeLabel: Record<number, string> = {
    [TransportType.Bus]: "Bus",
    [TransportType.Train]: "Train",
    [TransportType.Taxi]: "Taxi",
    [TransportType.Tram]: "Tram",
    [TransportType.Ship]: "Ship",
    [TransportType.Post]: "Post",
    [TransportType.Helicopter]: "Helicopter",
    [TransportType.Airplane]: "Airplane",
    [TransportType.Subway]: "Subway",
    [TransportType.Rocket]: "Rocket",
    [TransportType.Ferry]: "Ferry",
};

const cssColor = (c: LineRow["color"]) =>
    `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${c.a})`;

const LineListRow = ({ line, selected, onPick }: { line: LineRow; selected: boolean; onPick: () => void }) => {
    const load = line.capacity > 0 ? Math.min(1, line.riders / line.capacity) : 0;
    return (
        <div
            className={classNames(styles.lineRow, selected && styles.selected)}
            onClick={() => { selected$.set(line.entity); onPick(); }}
        >
            <div className={styles.swatch} style={{ backgroundColor: cssColor(line.color) }} />
            <div className={styles.lineMain}>
                <div className={styles.lineName}>
                    <LocalizedEntityName value={line.name} />
                </div>
                <div className={styles.lineMeta}>
                    <span>{typeLabel[line.type] ?? "?"}</span>
                    <span className={line.notEnoughVehicles ? styles.warn : undefined}>
                        {line.fleet}/{line.target} vehicles
                    </span>
                    <span>every {formatDuration(line.headway)}</span>
                    {line.scheduled && <span className={styles.badge}>scheduled</span>}
                </div>
                <div className={styles.loadBar}>
                    <div className={styles.loadFill} style={{ width: `${load * 100}%` }} />
                </div>
            </div>
        </div>
    );
};

const Stat = ({ label, value, warn }: { label: string; value: string; warn?: boolean }) => (
    <div className={styles.stat}>
        <div className={styles.statLabel}>{label}</div>
        <div className={classNames(styles.statValue, warn && styles.warn)}>{value}</div>
    </div>
);

// Our own version of Traffic's Groups / Stages / Windows / Matrix switch.
type LinePage = "timeline" | "live" | "map" | "settings";
const pageTabs: [LinePage, string, string][] = [
    ["timeline", "Timeline", "The day as rows: bands to drag, with what was measured"],
    ["live", "Live", "Each hour against its target, and the fleet that took"],
    ["map", "Map", "The line with its vehicles"],
    ["settings", "Settings", "Real minutes, unbunching, fares, depot"],
];
/** Remembered across lines and openings of the panel. */
let lastPage: LinePage = "timeline";

const DOCK_MIN_REM = 110;
const DOCK_DEFAULT_REM = 420;
/** The toolbar and the bar, in rem, kept clear when working out the tallest the dock may go. */
const DOCK_RESERVED_REM = 140;
const DOCK_MAX_SHARE = 0.7;
const heightKey = (p: LinePage) => `TransitPlanner.dockHeight.${p}`;
const savedHeight = (p: LinePage): number => {
    try { const v = Number(localStorage.getItem(heightKey(p))); return v > 0 ? v : DOCK_DEFAULT_REM; } catch { return DOCK_DEFAULT_REM; }
};
const saveHeight = (p: LinePage, h: number) => { try { localStorage.setItem(heightKey(p), `${h}`); } catch { /* A convenience only. */ } };

const LineDetail = ({ line, onOpenTimetable, onDocked }: { line: LineRow; onOpenTimetable: () => void; onDocked: (docked: boolean) => void }) => {
    const [wantedPage, setPageState] = useState<LinePage>(lastPage);
    const setPage = (p: LinePage) => { lastPage = p; setPageState(p); };
    const stats = useValue(stats$.binding);
    const schedule = useValue(schedule$.binding);
    // Live only shows on a line with a target to judge, as Traffic's Recorder only on a running plan.
    const showLive = sameEntity(schedule.entity, line.entity) && hasLiveTargets(schedule, stats.history ?? []);
    const page: LinePage = wantedPage === "live" && !showLive ? "timeline" : wantedPage;
    // The Schedule page docks above the game's toolbar, as Traffic's windows view does; it stays
    // in the panel if the toolbar cannot be found.
    // Off: the views live in the main window. The dock works if it is ever wanted again.
    const dockHost = useToolbarHost(false);
    const rem = useRem();
    const [dockHeight, setDockHeight] = useState(() => savedHeight(lastPage));
    useEffect(() => { setDockHeight(savedHeight(page)); }, [page]);
    const [legendSlot, setLegendSlot] = useState<HTMLElement | null>(null);
    const [zoomSlot, setZoomSlot] = useState<HTMLElement | null>(null);
    const slots = useMemo(() => ({ legend: legendSlot, zoom: zoomSlot, height: dockHeight }), [legendSlot, zoomSlot, dockHeight]);
    const [gripActive, setGripActive] = useState(false);
    const startResize = (e: React.MouseEvent) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const y0 = e.clientY, h0 = dockHeight;
        const most = Math.max(DOCK_MIN_REM, (window.innerHeight / rem - DOCK_RESERVED_REM) * DOCK_MAX_SHARE);
        const at = (cy: number) => Math.max(DOCK_MIN_REM, Math.min(most, Math.round(h0 + (y0 - cy) / rem)));
        setGripActive(true);
        const move = (ev: MouseEvent) => setDockHeight(at(ev.clientY));
        const up = (ev: MouseEvent) => {
            document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up);
            setGripActive(false); saveHeight(page, at(ev.clientY));
        };
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", up);
    };
    const isDocked = !!dockHost;
    useEffect(() => { onDocked(isDocked); return () => onDocked(false); }, [isDocked]);
    const now = useValue(timeOfDay$.binding);
    if (!stats.valid || !sameEntity(stats.entity, line.entity)) {
        return <div className={styles.empty}>Reading line…</div>;
    }

    const load = stats.capacity > 0 ? Math.round((100 * stats.riders) / stats.capacity) : 0;
    const pageBody = (
        <>
            {/* One page: the line, its schedule, how it is doing, and its settings. */}
            {(
                <>
                    <HelpTitle className={styles.sectionTitle} title="Line map" section="planner.linemap" />
                    <LineMap />
                </>
            )}
            {sameEntity(schedule.entity, line.entity) && (
                <ScheduleEditor schedule={schedule} now={now} line={line} stats={stats} onOpenTimetable={onOpenTimetable} part="schedule"
                    settings={<div className={styles.settingsCard}>
                    {sameEntity(schedule.entity, line.entity) && <ScheduleEditor schedule={schedule} now={now} line={line} stats={stats} onOpenTimetable={onOpenTimetable} part="settings" />}
                    <DepotPicker line={line} compact />
                    </div>} />
            )}
            {showLive && (
                <>
                    <div className={styles.sectionTitle}>Live</div>
                    <LiveView schedule={schedule} stats={stats} now={now} />
                </>
            )}
        </>
    );
    const shownTabs = pageTabs.filter(([id]) => id !== "live" || showLive);
    const pageSwitch = (
        <Segmented<LinePage> value={page} options={shownTabs.map(([id, label]) => [label, id] as [string, LinePage])} onChange={setPage} tips={shownTabs.map(([, , tip]) => tip)} />
    );

    // One scroll for the whole column: the band editor grows when a band is selected, and it is
    // this column that should move, never the panel.
    return (
        <Scrollable vertical trackVisibility="reserve" className={styles.detail}>
            <div className={classNames(styles.detailTitle, styles.row)}>
                <vanilla.ColorField value={line.color} className={styles.detailColor} onChange={(c) => transport.setLineColor(line.entity, c)} />
                <LocalizedEntityName value={line.name} />
            </div>

            <div className={styles.statGrid}>
                <Stat label="Headway" value={formatDuration(stats.headway)} />
                <Stat label="Default" value={formatDuration(stats.defaultHeadway)} />
                <Stat label="Loop" value={formatDuration(stats.stableDuration)} />
                <Stat label="Vehicles" value={`${stats.fleet} / ${stats.target}`} warn={stats.notEnoughVehicles} />
                <Stat label="Load" value={`${load}% (${stats.riders}/${stats.capacity})`} />
                <Stat label="Unbunching" value={stats.unbunching.toFixed(2)} />
                <Stat label="Fare" value={stats.paidTicket ? `${stats.ticketPrice}` : "free"} />
                <Stat label="Stops" value={`${stats.stops.length}`} />
            </div>

            {!dockHost && pageBody}
            {dockHost && createPortal(
                // Traffic's strip: the body hangs centred above a full-width bar on the toolbar.
                <div className={styles.dockRow}>
                    <div className={styles.dockBox} style={{ height: `${dockHeight}rem` }}>
                        <div className={styles.dockTabs}>
                            <div ref={setLegendSlot} className={styles.dockTab} />
                            <div ref={setZoomSlot} className={styles.dockTab} />
                        </div>
                        <div className={gripActive ? styles.dockGripActive : styles.dockGrip} onMouseDown={startResize}><div className={styles.dockGripPill} /></div>
                        <DockSlots.Provider value={slots}>
                            <Scrollable vertical className={styles.dockScroll}>{pageBody}</Scrollable>
                        </DockSlots.Provider>
                    </div>
                    <div className={styles.dockBar}>
                        <div className={styles.dockBarSide}>
                            <div className={styles.swatch} style={{ backgroundColor: cssColor(line.color) }} />
                            <span className={styles.dockBarName}><LocalizedEntityName value={line.name} /></span>
                            <span className={stats.notEnoughVehicles ? styles.warn : styles.dockBarStatus}>{`${stats.fleet}/${stats.target} veh`}</span>
                        </div>
                        {pageSwitch}
                        <div className={styles.dockBarSideEnd}>
                            {page === "timeline" && (
                                <Tooltip direction="up" tooltip={<div className={styles.dockHints}>{TIMELINE_HINTS.map((h) => <div key={h}>{h}</div>)}</div>}>
                                    <div className={styles.dockIcon}>?</div>
                                </Tooltip>
                            )}
                            <div className={styles.dockIcon} onClick={() => visible$.set(false)}>×</div>
                        </div>
                    </div>
                </div>, dockHost)}
        </Scrollable>
    );
};

/** The floating planner window. Rendered through a Portal so it floats over the game UI. */
export const PlannerPanel = () => {
    const visible = useValue(visible$.binding);
    // Before anything below converts simulation seconds to clock minutes (it changes rarely: once
    // measured, and only under a slower-time mod).
    setDayScale(useValue(dayScale$.binding));
    const unsorted = useValue(lines$.binding);
    const lines = useMemo(() => [...unsorted].sort(byLine), [unsorted]);
    const selected = useValue(selected$.binding);
    const [tab, setTab] = useState<TabId>("planner");
    // While the schedule is docked the window shrinks to fit above it.
    const [scheduleDocked, setScheduleDocked] = useState(false);
    const [typeSel, setTypeSel] = useState<TypeSelection>(DEFAULT_TYPE);
    // The line list stays hidden until a type is pointed at, as RoadBuilder's categories open on a
    // click; picking a line or leaving closes it. A short delay lets the pointer cross to the list.
    const [listOpen, setListOpen] = useState(false);
    const pickType = (sel: TypeSelection) => {
        const same = sel.type === typeSel.type && sel.cargo === typeSel.cargo;
        setListOpen(same ? !listOpen : true);
        setTypeSel(sel);
    };
    const closeTimer = useRef(0);
    const keepList = () => { clearTimeout(closeTimer.current); };
    const hoverType = (sel: TypeSelection) => {
        keepList();
        setListOpen(true);
        setTypeSel(sel);
    };
    const leaveList = () => {
        keepList();
        closeTimer.current = window.setTimeout(() => setListOpen(false), LIST_CLOSE_MS);
    };
    useEffect(() => keepList, []);
    // Still drawn while it slides away; the timer is a little under the animation's length.
    const [listDrawn, setListDrawn] = useState(false);
    useEffect(() => {
        if (listOpen) { setListDrawn(true); return undefined; }
        const t = setTimeout(() => setListDrawn(false), LIST_EXIT_MS);
        return () => clearTimeout(t);
    }, [listOpen]);
    // The thin edges that open the type column and the group strip show only with the pointer near.
    const rem = useRem();
    const bodyRef = useRef<HTMLDivElement | null>(null);
    const groupsRef = useRef<HTMLDivElement | null>(null);
    const [nearLeft, setNearLeft] = useState(false);
    const [nearTop, setNearTop] = useState(false);
    useEffect(() => {
        const move = (e: MouseEvent) => {
            const body = bodyRef.current?.getBoundingClientRect();
            const groups = groupsRef.current?.getBoundingClientRect();
            const reach = rem * EDGE_REACH_REM;
            if (body) setNearLeft(e.clientX >= body.left - reach && e.clientX <= body.left + reach && e.clientY >= body.top - reach && e.clientY <= body.bottom + reach);
            if (groups) setNearTop(e.clientY >= groups.top - reach && e.clientY <= groups.top + reach && e.clientX >= groups.left - reach && e.clientX <= groups.right + reach);
        };
        document.addEventListener("mousemove", move);
        return () => document.removeEventListener("mousemove", move);
    }, [rem]);
    const firstTypeOf = useFirstTypeOf();
    const current = lines.find((l) => sameEntity(l.entity, selected));
    // A selection made outside the list (world follow, an interchange dot) may be of another
    // type: move the sidebar to it so the line is visible in the list. Hooks come before the
    // visibility early-return, or React counts a different number of them per render.
    useEffect(() => {
        if (current && (current.type !== typeSel.type || (current.cargo ?? false) !== typeSel.cargo)) {
            setTypeSel({ type: current.type, cargo: current.cargo ?? false });
        }
    }, [current?.entity.index]);
    // The vanilla Panel wraps its children in its own Scrollable, whose wrapper is block-level
    // and sized to content, so nothing below ever filled the panel. Its class is the game's
    // hashed one, so it is reached from the body up rather than named: content → scrollable.
    // No dependency list: the Panel builds its Scrollable wrapper after our first effect ran, so
    // the styles are (re)applied after every render — two string compares when already set.
    useEffect(() => {
        const content = bodyRef.current?.parentElement;
        const scrollable = content?.parentElement;
        for (const el of [content, scrollable]) {
            if (!el || el.style.height === "100%") continue;
            el.style.height = "100%";
            el.style.flex = "1 1 auto";
            el.style.minHeight = "0";
        }
    });
    if (!visible) return null;

    const shownLines = lines.filter((l) => l.type === typeSel.type && (l.cargo ?? false) === typeSel.cargo);
    // The transportation overview's header, verbatim: a PanelTitleBar over a TabBar of Tabs.
    // (PanelTitleBar would add a second close button from the panel context, and the draggable
    // header lays its children out in a row, so: the theme's title class in a column wrapper.)
    const { TabBar, Tab } = vanilla;
    const select = (id: string | number) => setTab(id as TabId);
    const openInPlanner = (r: { entity: Entity; type: TransportType; cargo?: boolean }) => {
        selected$.set(r.entity);
        setTypeSel({ type: r.type, cargo: r.cargo ?? false });
        setTab("planner");
    };
    const header = (
        <div className={styles.header}>
            <div className={vanilla.iceflakePanel.title}>Transit Planner</div>
            <div className={styles.headerHelp}><HelpButton section={helpFor[tab]} tooltip="Encyclopedia" /></div>
            {/* Seven tabs at the theme's 200rem minimum overflow the panel (Rules ran under the
                close button): headerTabs lets them share the width. */}
            <div className={styles.headerTabs}>
            <TabBar>
                <Tab id="planner" selectedId={tab} onSelect={select}>Planner</Tab>
                <Tab id="timetable" selectedId={tab} onSelect={select}>Timetable</Tab>
                <Tab id="depots" selectedId={tab} onSelect={select}>Depots</Tab>
                <Tab id="network" selectedId={tab} onSelect={select}>Network</Tab>
                <Tab id="rules" selectedId={tab} onSelect={select}>Rules</Tab>
            </TabBar>
            </div>
        </div>
    );

    return (
        <Portal>
            <Panel
                draggable
                header={header}
                theme={vanilla.iceflakePanel}
                contentClassName={styles.content}
                className={scheduleDocked ? styles.panelCompact : styles.panel}
                initialPosition={{ x: 0.5, y: 0.5 }}
                onClose={() => visible$.set(false)}
            >
                <div ref={groupsRef} className={styles.groupsSpace}>
                    <div className={classNames(styles.groupsSlide, nearTop && styles.edgeNear)}>
                        <GroupTabs cargo={typeSel.cargo} onSelect={(cargo) => pickType(firstTypeOf(cargo))} />
                    </div>
                </div>
                <div ref={bodyRef} className={classNames(styles.body, nearLeft && styles.nearLeft, tab === "planner" && listOpen && styles.railHeld)}>
                <TypeSidebar selected={typeSel} onSelect={tab === "planner" ? hoverType : pickType} onHover={tab === "planner" ? hoverType : undefined} onLeave={tab === "planner" ? leaveList : undefined} />
                {tab === "rules" ? <RulesPanel typeSel={typeSel} />  : tab === "timetable" ? (
                    <TimetablePanel typeSel={typeSel} />
                ) : tab === "network" ? (
                    <NetworkPanel typeSel={typeSel} onOpenInPlanner={(entity, type, cargo) => openInPlanner({ entity, type, cargo })} />
                ) : tab === "depots" ? (
                    <DepotsPanel typeSel={typeSel} onOpenInPlanner={openInPlanner} />
                ) : (
                <>
                    {(listOpen || listDrawn) && <div className={classNames(styles.lineList, listOpen ? styles.lineListEnter : styles.lineListExit, styles.lineListFloat)} onMouseEnter={keepList} onMouseLeave={leaveList}>
                        <Scrollable vertical className={styles.lineListScroll}>
                            {shownLines.length === 0 && <div className={styles.empty}>No lines of this type.</div>}
                            {shownLines.map((line) => (
                                <LineListRow
                                    key={line.entity.index}
                                    line={line}
                                    selected={sameEntity(line.entity, selected)}
                                    onPick={() => setListOpen(false)}
                                />
                            ))}
                        </Scrollable>
                    </div>}
                    {!current ? <div className={styles.empty}>Point at the left edge and pick a type to choose a line.</div>
                        : current.cargo ? <FreightDetail line={current} onOpenTimetable={() => setTab("timetable")} />
                        : <LineDetail line={current} onOpenTimetable={() => setTab("timetable")} onDocked={setScheduleDocked} />}
                </>
                )}
                </div>
            </Panel>
        </Portal>
    );
};
