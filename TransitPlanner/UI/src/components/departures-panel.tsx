import { useEffect, useState } from "react";
import { useValue } from "cs2/api";
import { Scrollable, Tooltip } from "cs2/ui";
import { departures$, watchDepartures } from "../bindings";
import { LineRow, sameEntity } from "../types";
import { LineProblems } from "./line-problems";
import { StationBoard } from "./station-board";

type DispatchPart = "line" | "board";
const parts: [DispatchPart, string, string][] = [
    ["board", "Board", "A stop's departure board: the next departures, where they call and whether they are on time"],
    ["line", "Spacing", "How evenly the buses are spaced, what is wrong now, and what would help"],];
/** Remembered while the game runs. */
let lastPart: DispatchPart = "board";
import styles from "./planner.module.scss";

// The Dispatch view of the Timetable tab: a departure board (station-board.tsx) and the line's
// spacing problems with their fixes (line-problems.tsx). From TP_PlannerUISystem.Departures.cs.

/**
 * The selected line's live board. Hosted by the Timetable tab under its split, as the
 * "Departures" view beside the timetable editor.
 */
export const DeparturesBoard = ({ line }: { line: LineRow }) => {
    const board = useValue(departures$.binding);
    // Only read while the board is shown: the walk is vehicles × stops every 15 UI frames.
    useEffect(() => {
        watchDepartures(true);
        return () => watchDepartures(false);
    }, []);
    const [part, setPartState] = useState<DispatchPart>(lastPart);
    const setPart = (p: DispatchPart) => { lastPart = p; setPartState(p); };
    const ready = board.valid && sameEntity(board.entity, line.entity);
    return (
        <>
            <div className={styles.lineTabs}>
                {parts.map(([id, label, tip]) => (
                    <Tooltip key={id} tooltip={tip}>
                        <div className={part === id ? styles.lineTabOn : styles.lineTab} onClick={() => setPart(id)}>{label}</div>
                    </Tooltip>
                ))}
            </div>
            <Scrollable vertical className={styles.ttDetailScroll}>
                {ready && {
                    board: <StationBoard board={board} line={line} />,                    line: <LineProblems board={board} />,
                }[part]}
                {ready ? null : <div className={styles.empty}>Reading departures…</div>}
            </Scrollable>
        </>
    );
};
