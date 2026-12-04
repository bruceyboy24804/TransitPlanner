import { createContext, useEffect, useState } from "react";
import { getModule } from "cs2/modding";

// Traffic's docking recipe: a plain div inserted into the game's bottom toolbar, right after its
// social-menu anchor, which a React portal renders into. The class names come from the game's own
// class maps (normal and legacy toolbar), never typed out, since their suffixes change per version.

const RECHECK_MS = 1000;

const toolbars = [
    getModule("game-ui/game/components/toolbar/toolbar.module.scss", "classes"),
    getModule("game-ui/game/components/toolbar/toolbar-legacy.module.scss", "classes"),
] as ({ toolbar?: string; socialMenuAnchor?: string } | undefined)[];

const selector = (classes?: string) => (classes ? `.${classes.split(" ")[0]}` : "");

const findToolbar = (): { root: Element; anchor: Element } | null => {
    for (const map of toolbars) {
        const rootSel = selector(map?.toolbar), anchorSel = selector(map?.socialMenuAnchor);
        if (!rootSel || !anchorSel) continue;
        const root = document.querySelector(rootSel);
        const anchor = root?.querySelector(anchorSel);
        if (root && anchor && anchor.parentElement === root) return { root, anchor };
    }
    return null;
};

/**
 * The element to portal into while `enabled`, or null when the toolbar cannot be found (the caller
 * then floats instead). Re-checked on a timer: the game can rebuild its toolbar under us.
 */
export const useToolbarHost = (enabled: boolean): HTMLDivElement | null => {
    const [host] = useState(() => {
        const el = document.createElement("div");
        // The panel hangs from this: unpositioned, `bottom: 100%` measured from the whole screen.
        el.style.position = "relative";
        el.style.width = "100%";
        return el;
    });
    const [placed, setPlaced] = useState(false);
    useEffect(() => {
        if (!enabled) return undefined;
        const place = () => {
            const bar = findToolbar();
            if (bar && (host.parentElement !== bar.root || host.previousSibling !== bar.anchor)) bar.root.insertBefore(host, bar.anchor.nextSibling);
            setPlaced(!!bar);
        };
        place();
        const timer = setInterval(place, RECHECK_MS);
        return () => { clearInterval(timer); host.remove(); setPlaced(false); };
    }, [enabled, host]);
    return enabled && placed ? host : null;
};

/** The dock's edge tabs: a view renders its legend and zoom into these when it is docked. */
export const DockSlots = createContext<{ legend: HTMLElement | null; zoom: HTMLElement | null; height: number }>({ legend: null, zoom: null, height: 0 });
