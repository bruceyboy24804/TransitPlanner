import { Tooltip } from "cs2/ui";
import w from "./workspace.module.scss";

/** What a canvas shows for the hovered thing: a title, lines, a hint of what the pointer can do. */
export interface CanvasTipData { x: number; y: number; title: string; lines: string[]; hint?: string }

/**
 * The game's tooltip over an svg: a balloon anchors to an HTML element and nothing inside an svg is
 * one, so an invisible 1px div is placed at (x, y) in the host's coordinates (plus its padding) and
 * the Tooltip wraps it. Keyed by the title, so it re-anchors when what is hovered changes.
 */
export const CanvasTip = ({ tip, padX, padY }: { tip: CanvasTipData | null; padX: number; padY: number }) =>
    !tip ? null : (
        <Tooltip key={tip.title} forceVisible direction="up" tooltip={
            <div className={w.tip}>
                <div className={w.tipTitle}>{tip.title}</div>
                {tip.lines.map((l, j) => <div key={j} className={w.tipLine}>{l}</div>)}
                {tip.hint && <div className={w.tipHint}>{tip.hint}</div>}
            </div>
        }>
            <div className={w.tipAnchor} style={{ left: `${padX + tip.x}px`, top: `${padY + tip.y}px` }} />
        </Tooltip>
    );
