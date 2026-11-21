import { useState } from "react";
import classNames from "classnames";
import { useValue } from "cs2/api";
import { Scrollable } from "cs2/ui";
import { dispatchRelease, goTo, schedule$, timeOfDay$ } from "../bindings";
import { departuresOfDay } from "../timetable";
import { DepartureBoard, DepartureCall, DepartureStop, formatTimeOfDay, framesToMinutes, LineRow, sameEntity, simSecondsToFrames, TICKS_PER_DAY } from "../types";
import { vanilla } from "../vanilla";
import s from "./station-board.module.scss";

// The Dispatch view's departure board, after TPF's Timetables boards: the line's stops listed on
// the left, the board on the right with the clock under it. Three boards, each a FIXED-SIZE
// physical board — empty slots are drawn, as on the real thing:
//  - SBB:  navy split-flap tiles, 11 rows: line · HH.MM · via · destination · number.
//  - UK:   five dot-matrix panels of amber strips: time + number, destination, calling at, line.
//  - DB:   six blue slabs of two departures, a white line badge over each pair; Zeit / Über / Ziel.
// CS2 stops have no platform numbers; the last column is the vehicle's number on the line.
// Built from the board the canvas draws (TP_PlannerUISystem.Departures.cs).

const ON_TIME_MIN = 2;
const DAY = TICKS_PER_DAY;
const SBB_ROWS = 11, DB_SLABS = 6, UK_PANELS = 5, UK_STRIPS = 14;

/** The stop shown, remembered per line while the game runs. */
const lastStop = new Map<number, number>();

type BoardStyle = "sbb" | "uk" | "db";
const STYLES: [BoardStyle, string][] = [["sbb", "Swiss SBB"], ["uk", "UK National Rail"], ["db", "German DB"]];
const STYLE_KEY = "TransitPlanner.boardStyle";
const readStyle = (): BoardStyle => {
    try { const v = localStorage.getItem(STYLE_KEY); return v === "uk" || v === "db" ? v : "sbb"; } catch { return "sbb"; }
};

/** One departure, laid out by whichever board draws it. */
interface Entry {
    key: string;
    time: string;
    dest: string;
    vias: string[];
    number: string;
    /** Shown only when something is off (delayed, due, held, cancelled, not stopping). */
    status: string;
    tone: "ok" | "late" | "due" | "dim" | "";
    follow?: () => void;
}

const statusOf = (k: DepartureCall, left: number): Pick<Entry, "status" | "tone"> => {
    const late = k.hasScheduled ? Math.round(framesToMinutes(k.expected - k.scheduled)) : 0;
    if (k.passes) return { status: "Not stopping", tone: "dim" };
    if (k.dispatched) return { status: "Held", tone: "late" };
    if (k.here && framesToMinutes(left) < 1) return { status: "Boarding", tone: "due" };
    if (framesToMinutes(left) < 1) return { status: "Due", tone: "due" };
    if (k.hasScheduled && late > ON_TIME_MIN) return { status: `+${late}`, tone: "late" };
    return { status: "", tone: k.hasScheduled ? "ok" : "" };
};

/**
 * Where a vehicle at stop `idx` is heading. A line that turns back on itself (the stops either
 * side of a stop share a name) is out-and-back: the destination is the next turning stop ahead.
 * A line that never turns is a loop: the stop half way round.
 */
const destinationOf = (stops: DepartureStop[], nameOf: (n: any) => string, idx: number) => {
    const n = stops.length;
    const names = stops.map((st) => nameOf(st.name));
    const turns = names.map((_, k) => n > 2 && names[(k - 1 + n) % n] === names[(k + 1) % n]);
    if (!turns.some(Boolean)) return names[(idx + Math.floor(n / 2)) % n];
    for (let j = 1; j <= n; j++) { const k = (idx + j) % n; if (turns[k]) return names[k]; }
    return names[idx];
};

const toneCls = (tone: Entry["tone"]) => (tone === "late" ? s.late : tone === "due" ? s.due : tone === "dim" ? s.dim : undefined);

export const StationBoard = ({ board, line }: { board: DepartureBoard; line: LineRow }) => {
    const nameOf = vanilla.useNameFormat() as (n: any) => string;
    const liveNow = useValue(timeOfDay$.binding);
    const schedule = useValue(schedule$.binding);
    const count = board.stops.length;
    const fallback = Math.max(0, board.stops.findIndex((st) => st.anchor));
    const [stop, setStopState] = useState(() => Math.min(count - 1, lastStop.get(board.entity.index) ?? fallback));
    const setStop = (k: number) => { const n = ((k % count) + count) % count; lastStop.set(board.entity.index, n); setStopState(n); };
    const [look, setLookState] = useState<BoardStyle>(readStyle);
    const setLook = (v: BoardStyle) => { setLookState(v); try { localStorage.setItem(STYLE_KEY, v); } catch { /* the choice just is not remembered */ } };
    const st = board.stops[Math.min(stop, count - 1)];
    if (!st) return null;

    const since = ((liveNow - board.now) % DAY + DAY) % DAY;
    const live = since < DAY / 2 ? since : 0;
    const idx = board.stops.indexOf(st);
    const calls = [...st.calls].sort((a, b) => a.expected - b.expected).filter((k) => k.expected >= live - 60 * 30);
    const lineName = nameOf(line.name);
    const clock = (frame: number) => (look === "sbb" ? formatTimeOfDay(frame).replace(":", ".") : formatTimeOfDay(frame));

    const ahead = Array.from({ length: Math.max(0, count - 1) }, (_, j) => board.stops[(idx + 1 + j) % count]).filter((x) => !x.skipped).map((x) => nameOf(x.name));
    const destination = destinationOf(board.stops, nameOf, idx);
    // Up to the destination (out-and-back), else the whole loop.
    const toDest = ahead.indexOf(destination) >= 0 ? ahead.slice(0, ahead.indexOf(destination)) : ahead;

    // Rows, with cancelled timetable slots at the departure stop: a slot no vehicle will take
    // while a later one is already taken (the slot was skipped over).
    type Row = { at: number; call?: DepartureCall };
    const rows: Row[] = calls.map((k) => ({ at: k.hasScheduled ? k.scheduled : k.expected, call: k }));
    if (st.anchor && board.timetabled && schedule.timetable && sameEntity(schedule.entity, board.entity)) {
        const taken = calls.filter((k) => k.hasScheduled).map((k) => k.scheduled);
        const lastTaken = taken.length ? Math.max(...taken) : -1;
        for (const abs of departuresOfDay(schedule)) {
            const rel = ((abs - board.now) % DAY + DAY) % DAY;
            if (rel >= live && rel < lastTaken && !taken.some((t) => Math.abs(t - rel) < 60 * 30)) rows.push({ at: rel });
        }
    }
    rows.sort((a, b) => a.at - b.at);

    const entries: Entry[] = rows.map((r) => {
        const time = clock(board.now + r.at);
        if (!r.call) return { key: `x${r.at}`, time, dest: destination, vias: [], number: "", status: "Cancelled", tone: "late" };
        const k = r.call;
        const v = board.vehicles[k.vehicle];
        return {
            key: `${k.vehicle}`, time, dest: k.passes ? "Not stopping" : destination, vias: k.passes ? [] : toDest,
            number: v ? `${k.vehicle + 1}` : "", ...statusOf(k, k.expected - live), follow: v ? () => goTo(v.entity) : undefined,
        };
    });
    /** The board's fixed slots: entries first, then empty ones. */
    const slots = (n: number): (Entry | undefined)[] => Array.from({ length: n }, (_, i) => entries[i]);

    // Depart now: the held vehicle here with the earliest timetabled departure goes first, so
    // bunched vehicles leave in timetable order. "Held" as the board's walk counts it: > 120 frames.
    const heldHere = calls.filter((k) => k.here && !k.passes && k.expected - live > 120);
    const departNow = () => {
        const v = heldHere[0] && board.vehicles[heldHere[0].vehicle];
        if (v) dispatchRelease(v.entity, st.waypoint);
    };
    // key = text: a changed value mounts afresh and drops in like a flap.
    const flap = (text: string, cls?: string) => <div key={text} className={classNames(s.flip, cls)}>{text}</div>;

    let face: JSX.Element;
    if (look === "sbb") {
        face = (
            <div className={s.sbb}>
                <div className={s.sbbHead}>
                    <div className={s.sbbHeadLeft} />
                    <div className={s.sbbTitle}>Abfahrt</div>
                    <div className={s.sbbTitle}>Départ</div>
                    <div className={s.sbbTitle}>Partenza</div>
                </div>
                {slots(SBB_ROWS).map((e, i) => (
                    <div key={e?.key ?? `e${i}`} className={s.sbbRow} onClick={e?.follow}>
                        <div className={classNames(s.tile, s.sbbLine)}>{e ? lineName : ""}</div>
                        <div className={classNames(s.tile, s.sbbTime)}>{e ? flap(e.time) : ""}</div>
                        <div className={classNames(s.tile, s.sbbVia)}>{e?.vias[0] ?? ""}</div>
                        <div className={classNames(s.tile, s.sbbVia2)}>{e?.vias[1] ?? ""}</div>
                        <div className={classNames(s.tile, s.sbbDest)}>{e?.dest ?? ""}</div>
                        <div className={classNames(s.tile, s.sbbNum)}>{e?.number ?? ""}</div>
                        <div className={classNames(s.tile, s.sbbInfo)}>{e?.status ? flap(e.status, classNames(s.orange, e.tone === "due" && s.due)) : ""}</div>
                    </div>
                ))}
            </div>
        );
    } else if (look === "uk") {
        face = (
            <div className={s.uk}>
                {slots(UK_PANELS).map((e, i) => {
                    // The panel is a stack of dot-matrix strips; text lands on fixed strips.
                    const strip: (JSX.Element | null)[] = Array.from({ length: UK_STRIPS }, () => null);
                    if (e) {
                        strip[0] = <><div className={s.ukGrow}>{e.time}</div><div>{e.number}</div></>;
                        strip[1] = <div className={s.ukGrow}>{e.dest}</div>;
                        if (e.vias.length) strip[3] = <div className={classNames(s.ukGrow, s.ukDim)}>Calling at:</div>;
                        e.vias.slice(0, 6).forEach((v, j) => { strip[4 + j] = <div className={s.ukGrow}>{v}</div>; });
                        if (e.status) strip[UK_STRIPS - 3] = flap(e.status, toneCls(e.tone));
                        strip[UK_STRIPS - 1] = <div className={s.ukGrow}>{lineName}</div>;
                    }
                    return (
                        <div key={e?.key ?? `e${i}`} className={s.ukPanel} onClick={e?.follow}>
                            {strip.map((c, j) => <div key={j} className={s.ukStrip}>{c}</div>)}
                        </div>
                    );
                })}
            </div>
        );
    } else {
        const pairs = Array.from({ length: DB_SLABS }, (_, i) => [entries[i * 2], entries[i * 2 + 1]] as const);
        face = (
            <div className={s.db}>
                <div className={s.dbTitle}>
                    <div className={s.dbBig}>Abfahrt</div>
                    <div className={s.dbItalic}>Departure / Départ</div>
                </div>
                <div className={s.dbCols}>
                    <div className={s.dbTime}><span className={s.dbColBig}>Zeit</span><span className={s.dbColSmall}>Time</span></div>
                    <div className={s.dbBadgeCol} />
                    <div className={s.dbVia}><span className={s.dbColBig}>Über</span><span className={s.dbColSmall}>Via</span></div>
                    <div className={s.dbDest}><span className={s.dbColBig}>Ziel</span><span className={s.dbColSmall}>Destination</span></div>
                    <div className={s.dbNum}><span className={s.dbColBig}>Nr.</span><span className={s.dbColSmall}>Vehicle</span></div>
                </div>
                {pairs.map(([a, b], i) => (
                    <div key={i} className={s.dbSlab}>
                        <div className={s.dbTimes}>
                            {[a, b].map((e, j) => <div key={j} className={s.dbLine} onClick={e?.follow}>{e ? flap(e.time) : ""}</div>)}
                        </div>
                        <div className={s.dbBadge}>
                            {[a, b].map((e, j) => <div key={j} className={s.dbLine}>{e ? lineName : ""}</div>)}
                        </div>
                        <div className={s.dbRest}>
                            {[a, b].map((e, j) => (
                                <div key={j} className={s.dbLine} onClick={e?.follow}>
                                    <div className={s.dbVia}>{e?.vias[0] ?? ""}</div>
                                    <div className={s.dbDest}>{e?.dest ?? ""}</div>
                                    <div className={s.dbNum}>{e?.number ?? ""}</div>
                                    <div className={s.dbInfo}>{e?.status ? flap(e.status, toneCls(e.tone)) : ""}</div>
                                </div>
                            ))}
                        </div>
                    </div>
                ))}
            </div>
        );
    }

    return (
        <div className={s.host}>
            {/* The line's stops, as TPF lists the stations beside the board. */}
            <div className={s.side}>
                <div className={s.sideHead}>
                    {STYLES.map(([id, label]) => (
                        <div key={id} className={look === id ? s.pickerOn : s.picker} onClick={() => setLook(id)}>{label}</div>
                    ))}
                </div>
                {/* The selected stop, stepped with ‹ › (the board's own stop order, wrapping). */}
                <div className={s.stopPager}>
                    <div className={s.stopArrow} title="Previous stop" onClick={() => setStop(idx - 1)}>
                        <div className={s.stopArrowIcon} style={{ maskImage: "url(Media/Glyphs/ThickStrokeArrowLeft.svg)" }} />
                    </div>
                    <div className={s.stopPagerText}>{`Stop ${idx + 1} of ${board.stops.length}`}</div>
                    <div className={s.stopArrow} title="Next stop" onClick={() => setStop(idx + 1)}>
                        <div className={s.stopArrowIcon} style={{ maskImage: "url(Media/Glyphs/ThickStrokeArrowRight.svg)" }} />
                    </div>
                </div>
                <Scrollable vertical className={s.sideList}>
                    {/* An explicit column: Scrollable's own content box laid the rows out side by side. */}
                    <div className={s.sideRows}>
                    {board.stops.map((x, k) => (
                        <div key={x.waypoint} className={k === idx ? s.sideRowOn : s.sideRow} onClick={() => setStop(k)}>
                            <div className={s.sideNum}>{`${k + 1}`}</div>
                            <div className={s.sideName}>{nameOf(x.name)}</div>
                            {/* The game's ViewInfo glyph as a mask: the font has no ⌖ and drew a box. */}
                            <div className={s.sideGo} title="Show in the world" onClick={(ev) => { ev.stopPropagation(); goTo(x.entity); }}>
                                <div className={s.sideGoIcon} style={{ maskImage: "url(Media/Glyphs/ViewInfo.svg)" }} />
                            </div>
                        </div>
                    ))}
                    </div>
                </Scrollable>
            </div>
            <div className={s.main}>
                <div className={s.frame}>{face}</div>
                <div className={s.under}>
                    <div className={s.underSide}>{`${st.waiting} waiting${st.skipped ? " · not stopping here now" : ""}`}</div>
                    <div className={s.clock}>{clock(liveNow)}</div>
                    <div className={s.underSide}>
                        {heldHere.length > 0 && <div className={s.action} onClick={departNow}>Depart now</div>}
                        {!board.timetabled && <div>{`every ${Math.round(framesToMinutes(simSecondsToFrames(board.headway)))} min`}</div>}
                    </div>
                </div>
            </div>
        </div>
    );
};
