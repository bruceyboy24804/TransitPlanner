import { useMemo, useState } from "react";
import { useValue } from "cs2/api";
import { LocalizedEntityName } from "cs2/l10n";
import { Scrollable, Tooltip } from "cs2/ui";
import classNames from "classnames";
import { fleet$, lines$, schedule$, selected$, setSchedule, stats$, timeOfDay$ } from "../bindings";
import { byLine, FleetRow, formatDuration, formatTimeOfDay, framesToMinutes, LineRow, LineStats, sameEntity, Schedule, TimetableFlags } from "../types";
import { vanilla } from "../vanilla";
import { TimetableEditor } from "./timetable-editor";
import { DeparturesBoard } from "./departures-panel";
import { realMinutes } from "../timetable";
import { FlatButton } from "./flat-button";
import { TypeSelection } from "./type-sidebar";
import { typeLabel } from "./planner-panel";
import styles from "./planner.module.scss";

// The Timetable tab, built like Fleet and Depots from the transportation overview's own parts: a
// sortable table, one row per line of the sidebar's type, with its timetable at a glance (on/off,
// anchor stop, first departure, interval or set times, timing points, punctuality). Selecting a
// row selects the line everywhere and opens its timetable editor under the table.

const cssColor = (c: LineRow["color"]) => `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${c.a})`;

type SortKey = "name" | "on" | "first" | "every" | "points" | "ontime" | "late" | "usage" | "peak" | "quiet" | "wait";
/** An on-time share or quiet-hour load for unmeasured lines: above any real one, so they sort last. */
const UNMEASURED = 2;
const PERCENT = 100;
/** Below this on-time share the On time cell is drawn as a warning. */
const ON_TIME_WARN_BELOW = 0.8;

// The load report columns (moved from the removed Fleet tab): usage now, the busiest and the
// quietest sampled hour, the longest stop wait — read from the fleet binding, joined by line.
type Report = Pick<FleetRow, "riders" | "capacity" | "peakLoad" | "peakHour" | "lowLoad" | "sampledHours" | "maxWait">;
const usageOf = (f?: Report): number => (f && f.capacity ? f.riders / f.capacity : 0);
const sorters: Record<SortKey, (r: LineRow, f?: Report) => number> = {
    name: (r) => r.entity.index,
    on: (r) => (r.timetable ? 1 : 0),
    first: (r) => (r.timetable ? r.ttFirst : Number.MAX_SAFE_INTEGER),
    every: (r) => (r.timetable ? ((r.ttFlags & TimetableFlags.List) ? -r.ttDepartures : r.ttInterval) : Number.MAX_SAFE_INTEGER),
    points: (r) => r.ttTimingPoints,
    // Unmeasured lines sort after every measured one.
    ontime: (r) => (r.ttOnTime >= 0 ? r.ttOnTime : UNMEASURED),
    late: (r) => (r.ttOnTime >= 0 ? r.ttLate : -1),
    usage: (_, f) => usageOf(f),
    peak: (_, f) => f?.peakLoad ?? 0,
    quiet: (_, f) => (f && f.sampledHours ? f.lowLoad : UNMEASURED),
    wait: (_, f) => f?.maxWait ?? 0,
};
const HOUR_DIGITS = 2;
const hh = (h: number): string => `${h.toString().padStart(HOUR_DIGITS, "0")}:00`;
const pct = (v: number): string => `${Math.round(v * PERCENT)}%`;

const every = (r: LineRow) =>
    (r.ttFlags & TimetableFlags.List) ? `${r.ttDepartures} set` : `${Math.max(1, Math.round(framesToMinutes(r.ttInterval)))} min`;

type DetailView = "timetable" | "live";

/** The tab's pages, stepped through with the header arrows: the table, then the selected line's views. */
type Page = "list" | DetailView;

/** One line's timetable work: the editor or the dispatch board, a page of its own. */
const Detail = ({ line, view }: { line: LineRow; view: DetailView }) => {
    const stats = useValue(stats$.binding);
    const schedule = useValue(schedule$.binding);
    const now = useValue(timeOfDay$.binding);
    const ready = stats.valid && sameEntity(stats.entity, line.entity) && sameEntity(schedule.entity, line.entity);
    return (
        <div className={classNames(styles.bulk, styles.ttDetail)} style={{ flex: "1 1 auto" }}>
            <div className={styles.row}>
                <div className={styles.swatch} style={{ backgroundColor: cssColor(line.color) }} />
                <span className={styles.sectionTitle}><LocalizedEntityName value={line.name} /></span>
                <span className={styles.spacer} />
                {ready && <span className={styles.inlineHint}>{`every ${formatDuration(stats.headway)} · loop ${formatDuration(stats.stableDuration)} · ${stats.fleet}/${stats.target} vehicles`}</span>}
            </div>
            {view === "live" ? <DeparturesBoard line={line} /> : (
                <Scrollable vertical className={styles.ttDetailScroll}>
                    {!ready ? <div className={styles.empty}>Reading line…</div>
                        : <TimetableEditor schedule={schedule} stats={stats} now={now} />}
                </Scrollable>
            )}
        </div>
    );
};

export const TimetablePanel = ({ typeSel }: { typeSel: TypeSelection }) => {
    const page = vanilla.overviewPage;
    const item = vanilla.lineItem;
    const { PanelSection } = vanilla;
    const all = useValue(lines$.binding);
    const selected = useValue(selected$.binding);
    const [sortKey, setSortKey] = useState<SortKey>("name");
    const [ascending, setAscending] = useState(true);
    const sortBy = (k: SortKey) => { if (k === sortKey) setAscending(!ascending); else { setSortKey(k); setAscending(k === "name"); } };

    const fleet = useValue(fleet$.binding);
    const report = useMemo(() => new Map<number, Report>(fleet.map((f) => [f.entity.index, f])), [fleet]);
    const shown = useMemo(() => {
        const f = sorters[sortKey];
        const v = (l: LineRow): number => f(l, report.get(l.entity.index));
        return all.filter((l) => l.type === typeSel.type && (l.cargo ?? false) === typeSel.cargo)
            .sort(byLine)
            .sort((a, b) => (ascending ? v(a) - v(b) : v(b) - v(a)));
    }, [all, typeSel, sortKey, ascending, report]);
    const current = shown.find((l) => sameEntity(l.entity, selected));
    // The arrows cycle table → Timetable → Dispatch → table; Dispatch only once the line has a
    // timetable, and the line pages only while a line of this type is selected.
    const [pageId, setPage] = useState<Page>("list");
    const pages: Page[] = current ? ["list", "timetable", ...(current.timetable ? ["live" as Page] : [])] : ["list"];
    const at = Math.max(0, pages.indexOf(pageId));
    const showing = pages[at];
    const pageName: Record<Page, string> = { list: `${typeLabel[typeSel.type] ?? "?"} timetables`, timetable: "Timetable", live: "Dispatch" };
    const go = (d: number) => setPage(pages[(at + d + pages.length) % pages.length]);
    const Arrow = ({ d }: { d: number }) => (
        <FlatButton disabled={pages.length < 2} tooltip={pages.length < 2 ? "Select a line first" : pageName[pages[(at + d + pages.length) % pages.length]]} onClick={() => go(d)}>
            {/* The game's thick arrow glyph, masked so it takes the text colour; the font's ‹ › sit low and thin. */}
            <div className={styles.pageArrow} style={{ maskImage: `url(Media/Glyphs/ThickStrokeArrow${d < 0 ? "Left" : "Right"}.svg)` }} />
        </FlatButton>
    );

    const Head = ({ k, children, className }: { k: SortKey; children: React.ReactNode; className?: string }) => (
        <div className={classNames(page.cellDouble, className)}>
            <button className={page.button} onClick={() => sortBy(k)}>
                <div className={page.buttonLabel}>{children}</div>
                {sortKey === k && <img className={page.sortIndicator} src={`Media/Glyphs/ThickStrokeArrow${ascending ? "Down" : "Up"}.svg`} />}
            </button>
        </div>
    );

    return (
        <div className={classNames(page.transportationOverviewPage, styles.fleetPage)}>
            <PanelSection theme={vanilla.panelSection} className={classNames(page.lines, styles.fleetLines)} header={
                <div className={page.header}>
                    <div className={classNames(styles.row, styles.ttHeadRow)} style={{ alignItems: "center", paddingLeft: "10rem", paddingRight: "10rem", paddingTop: "6rem", paddingBottom: "6rem" }}>
                        <Arrow d={-1} />
                        <div className={page.title} style={{ flex: "1 1 auto" }}>{pageName[showing].toUpperCase()}</div>
                        <Arrow d={1} />
                    </div>
                    {showing === "list" && <div className={classNames(page.legends, styles.ttLegends)}>
                        <div className={page.cellSingle} />
                        <div className={classNames(page.cellWide, page.alignLeft)}>
                            <button className={page.button} onClick={() => sortBy("name")}><div className={page.buttonLabel}>Name</div></button>
                        </div>
                        <Head k="on">Timetable</Head>
                        <div className={classNames(page.cellWide, page.alignLeft)}><div className={page.buttonLabel}>From</div></div>
                        <Head k="first">First</Head>
                        <Head k="every">Every</Head>
                        <Head k="points">Timing pts</Head>
                        <Head k="ontime">On time</Head>
                        <Head k="late">Late</Head>
                        <Head k="usage" className={page.alignRight}>Usage</Head>
                        <Head k="peak" className={page.alignRight}>Peak</Head>
                        <Head k="quiet" className={page.alignRight}>Quiet</Head>
                        {!typeSel.cargo && <Head k="wait" className={styles.padLeft}>Max wait</Head>}
                    </div>}
                </div>}>
                {showing !== "list" && current ? <Detail line={current} view={showing} /> : (
                <Scrollable vertical className={classNames(page.scrollable, styles.fleetScroll, showing === "list" && styles.ttRows)}>
                    {shown.length === 0 && <div className={page.noLines}>No lines</div>}
                    {shown.map((l) => {
                        const on = sameEntity(l.entity, selected);
                        const measured = l.timetable && l.ttOnTime >= 0;
                        const f = report.get(l.entity.index);
                        const sampled = !!f && !!f.sampledHours;
                        return (
                            <div key={l.entity.index} className={item.transportationLineItem}>
                                <div className={classNames(item.container, on && styles.pickedRow)} onClick={() => { selected$.set(l.entity); setPage("timetable"); }}>
                                    <div className={page.cellSingle}><div className={styles.swatch} style={{ backgroundColor: cssColor(l.color) }} /></div>
                                    <div className={classNames(page.cellWide, page.alignLeft)}><LocalizedEntityName value={l.name} /></div>
                                    <div className={page.cellDouble}>{l.timetable ? "On" : <span className={styles.dim}>Off</span>}</div>
                                    <div className={classNames(page.cellWide, page.alignLeft)}>{l.timetable && l.ttAnchor ? <LocalizedEntityName value={l.ttAnchor} /> : "—"}</div>
                                    <div className={page.cellDouble}>{l.timetable && !(l.ttFlags & TimetableFlags.List) ? formatTimeOfDay(l.ttFirst) : "—"}</div>
                                    <div className={page.cellDouble}>{l.timetable ? every(l) : "—"}</div>
                                    <div className={page.cellDouble}>{l.timetable ? (l.ttTimingPoints || "anchor") : "—"}</div>
                                    <div className={classNames(page.cellDouble, measured && l.ttOnTime < ON_TIME_WARN_BELOW && styles.warn)}>
                                        {measured ? pct(l.ttOnTime) : "—"}
                                    </div>
                                    <div className={page.cellDouble}>
                                        {measured ? (
                                            <Tooltip tooltip="Average departure lateness at the anchor and timing points">
                                                <span>{formatDuration(l.ttLate)}</span>
                                            </Tooltip>
                                        ) : "—"}
                                    </div>
                                    <div className={classNames(page.cellDouble, page.alignRight)}>{f ? pct(usageOf(f)) : "—"}</div>
                                    <div className={classNames(page.cellDouble, page.alignRight, sampled && f.peakLoad >= 1 && styles.warn)}>
                                        {sampled ? <Tooltip tooltip={`Busiest at ${hh(f.peakHour)}`}><span>{pct(f.peakLoad)}</span></Tooltip> : "—"}
                                    </div>
                                    <div className={classNames(page.cellDouble, page.alignRight)}>{sampled ? pct(f.lowLoad) : "—"}</div>
                                    {!typeSel.cargo && <div className={classNames(page.cellDouble, styles.padLeft)}>{sampled ? formatDuration(f.maxWait) : "—"}</div>}
                                </div>
                            </div>
                        );
                    })}
                </Scrollable>
                )}
            </PanelSection>
        </div>
    );
};

