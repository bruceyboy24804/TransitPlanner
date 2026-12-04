import { useEffect, useRef, useState } from "react";
import type { GroundLayer, RoadLayer, TerrainLayer } from "../types";

// The Network tab's background — terrain, water, zone blocks, building footprints, roads and
// tracks — as canvas TILES, the way web maps do it.
//
// Why tiles: Gameface rasterises canvas drawing slowly — repainting the whole visible city in one
// canvas cost 650–1000 ms per zoom step (measured live 2026-10-16; with canvas painting disabled a
// zoom step was a normal ~50 ms frame, so the SVG layers were never the problem). So the map is cut
// into 512 px tiles per zoom level (level z = 2^z screen px per metre). Each tile is painted once
// and kept; panning only moves tiles already painted; new tiles are painted ONE PER FRAME, nearest
// the centre first, so no frame stalls; and tiles of other levels stay underneath (stretched) until
// the sharp ones arrive. Data or layer changes drop the cache.
//
// Verified live in Gameface: getContext("2d"), fill, stroke, setTransform work; there is no Path2D,
// getImageData or toDataURL, and nothing here needs them. performance.now() does not advance inside
// one script run, so time tile work by frames, not by timers.

export interface MapView { cx: number; cy: number; scale: number }
export interface BackgroundLayers { terrain: boolean; ground: boolean; buildings: boolean; roads: boolean }

const T = 512;
/** Tiles kept at most (oldest dropped first). */
const MAX_TILES = 260;
/** Tiles painted per animation frame (each is small: a spatial index hands it only the shapes near it). */
const PER_FRAME = 4;
/** Tiles painted ahead of the view on every side, so panning reveals tiles that already exist. */
const PREFETCH = 1;
/** Spatial index cell, metres. */
const CELL = 256;

/** Shape indices by grid cell, built once per data version: a tile reads only the cells it covers. */
interface Index { roads: Map<number, number[]>; tracks: Map<number, number[]>; blocks: Map<number, number[]>; buildings: Map<number, number[]> }
const cellKey = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);
const buildIndex = (ground: GroundLayer, roads: RoadLayer): Index => {
    const put = (m: Map<number, number[]>, x0: number, y0: number, x1: number, y1: number, i: number) => {
        const a0 = Math.floor(Math.min(x0, x1) / CELL), a1 = Math.floor(Math.max(x0, x1) / CELL);
        const b0 = Math.floor(Math.min(y0, y1) / CELL), b1 = Math.floor(Math.max(y0, y1) / CELL);
        for (let a = a0; a <= a1; a++) for (let b = b0; b <= b1; b++) { const k = cellKey(a, b); const l = m.get(k); if (l) l.push(i); else m.set(k, [i]); }
    };
    const idx: Index = { roads: new Map(), tracks: new Map(), blocks: new Map(), buildings: new Map() };
    const r = roads.roads ?? [], t = roads.tracks ?? [], bl = ground.blocks ?? [], bd = ground.buildings ?? [];
    for (let i = 0; i + 6 < r.length; i += 7) put(idx.roads, Math.min(r[i], r[i + 2], r[i + 4]), Math.min(r[i + 1], r[i + 3], r[i + 5]), Math.max(r[i], r[i + 2], r[i + 4]), Math.max(r[i + 1], r[i + 3], r[i + 5]), i);
    for (let i = 0; i + 6 < t.length; i += 7) put(idx.tracks, Math.min(t[i], t[i + 2], t[i + 4]), Math.min(t[i + 1], t[i + 3], t[i + 5]), Math.max(t[i], t[i + 2], t[i + 4]), Math.max(t[i + 1], t[i + 3], t[i + 5]), i);
    for (let i = 0; i + 7 < bl.length; i += 8) put(idx.blocks, Math.min(bl[i], bl[i + 2], bl[i + 4], bl[i + 6]), Math.min(bl[i + 1], bl[i + 3], bl[i + 5], bl[i + 7]), Math.max(bl[i], bl[i + 2], bl[i + 4], bl[i + 6]), Math.max(bl[i + 1], bl[i + 3], bl[i + 5], bl[i + 7]), i);
    for (let i = 0; i + 4 < bd.length; i += 5) put(idx.buildings, bd[i] - 40, bd[i + 1] - 40, bd[i] + 40, bd[i + 1] + 40, i);
    return idx;
};
/** The shape indices of the cells a world rectangle covers, each once. */
const near = (m: Map<number, number[]>, x0: number, y0: number, x1: number, y1: number): number[] => {
    const seen = new Set<number>();
    for (let a = Math.floor(x0 / CELL); a <= Math.floor(x1 / CELL); a++) for (let b = Math.floor(y0 / CELL); b <= Math.floor(y1 / CELL); b++) {
        const l = m.get(cellKey(a, b));
        if (l) for (const i of l) seen.add(i);
    }
    return [...seen];
};

interface Tile { key: string; z: number; i: number; j: number; el: HTMLCanvasElement | null; painted: boolean; used: number }

export const MapBackground = ({ width, height, view, layers, terrain, ground, roads }: {
    width: number; height: number; view: MapView; layers: BackgroundLayers;
    terrain: TerrainLayer; ground: GroundLayer; roads: RoadLayer;
}) => {
    const tiles = useRef(new Map<string, Tile>());
    const [, setTick] = useState(0);
    const clock = useRef(0);
    const want = useRef<string[]>([]);
    const index = useRef<{ sig: string; idx: Index } | null>(null);
    const idxSig = `${ground.version}|${roads.version}`;
    if (!index.current || index.current.sig !== idxSig) index.current = { sig: idxSig, idx: buildIndex(ground, roads) };

    // The level whose tiles are about one screen pixel per tile pixel.
    const z = Math.max(-8, Math.min(4, Math.round(Math.log2(Math.max(1e-4, view.scale)))));
    const s = Math.pow(2, z);
    const wpt = T / s; // world metres per tile
    const vx0 = view.cx - width / 2 / view.scale, vx1 = view.cx + width / 2 / view.scale;
    const vy0 = view.cy - height / 2 / view.scale, vy1 = view.cy + height / 2 / view.scale;

    // Data or layers changed: every tile is stale.
    const sig = `${terrain.version}|${ground.version}|${roads.version}|${+layers.terrain}${+layers.ground}${+layers.buildings}${+layers.roads}`;
    const lastSig = useRef(sig);
    if (lastSig.current !== sig) { lastSig.current = sig; tiles.current.clear(); }

    // The tiles this view needs at level z, nearest the centre first.
    const needed: Tile[] = [];
    {
        const i0 = Math.floor(vx0 / wpt) - PREFETCH, i1 = Math.floor(vx1 / wpt) + PREFETCH, j0 = Math.floor(vy0 / wpt) - PREFETCH, j1 = Math.floor(vy1 / wpt) + PREFETCH;
        const ci = view.cx / wpt, cj = view.cy / wpt;
        const keys: { i: number; j: number; d: number }[] = [];
        for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) keys.push({ i, j, d: (i + 0.5 - ci) ** 2 + (j + 0.5 - cj) ** 2 });
        keys.sort((a, b) => a.d - b.d);
        clock.current++;
        for (const { i, j } of keys) {
            const key = `${z}:${i}:${j}`;
            let t = tiles.current.get(key);
            if (!t) { t = { key, z, i, j, el: null, painted: false, used: 0 }; tiles.current.set(key, t); }
            t.used = clock.current;
            needed.push(t);
        }
    }
    want.current = needed.filter((t) => !t.painted).map((t) => t.key);

    // Drop the least recently used beyond the cap.
    if (tiles.current.size > MAX_TILES) {
        const old = [...tiles.current.values()].sort((a, b) => a.used - b.used);
        for (const t of old.slice(0, tiles.current.size - MAX_TILES)) tiles.current.delete(t.key);
    }

    // The painter: one tile per frame while any is wanted.
    useEffect(() => {
        let raf = 0;
        const step = () => {
            let n = 0;
            while (n < PER_FRAME && want.current.length) {
                const key = want.current.shift()!;
                const t = tiles.current.get(key);
                if (!t || t.painted || !t.el) continue;
                paintTile(t, terrain, ground, roads, layers, index.current!.idx);
                t.painted = true;
                n++;
            }
            if (n > 0) setTick((x) => x + 1);
            raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
        return () => cancelAnimationFrame(raf);
    }, [terrain, ground, roads, layers.terrain, layers.ground, layers.buildings, layers.roads]);

    // Draw painted tiles of nearby levels underneath (coarse first), then this level's on top.
    const shown = [...tiles.current.values()]
        .filter((t) => t.z >= z - 3 && t.z <= z + 1)
        .filter((t) => {
            const w = T / Math.pow(2, t.z);
            return !(t.i * w > vx1 || (t.i + 1) * w < vx0 || t.j * w > vy1 || (t.j + 1) * w < vy0);
        })
        .sort((a, b) => (a.z === z ? 1 : 0) - (b.z === z ? 1 : 0) || a.z - b.z);

    return (
        <div style={{ position: "absolute", left: "0px", top: "0px", width: `${width}px`, height: `${height}px`, overflow: "hidden", pointerEvents: "none" }}>
            {shown.map((t) => {
                const w = T / Math.pow(2, t.z);
                const left = (t.i * w - view.cx) * view.scale + width / 2;
                const top = height / 2 - ((t.j + 1) * w - view.cy) * view.scale;
                const size = w * view.scale;
                return (
                    <canvas key={t.key} width={T} height={T}
                        ref={(el) => { t.el = el; }}
                        style={{ position: "absolute", left: `${left}px`, top: `${top}px`, width: `${size + 0.5}px`, height: `${size + 0.5}px`, visibility: t.painted ? "visible" : "hidden" }} />
                );
            })}
        </div>
    );
};

/** Paints one tile: world (i·w … (i+1)·w, j·w … (j+1)·w) onto its 512² canvas. */
const paintTile = (t: Tile, terrain: TerrainLayer, ground: GroundLayer, roads: RoadLayer, layers: BackgroundLayers, idx: Index) => {
    const el = t.el;
    const g = el?.getContext("2d");
    if (!el || !g) return;
    const k = Math.pow(2, t.z), w = T / k;
    const x0 = t.i * w, y0 = t.j * w, x1 = x0 + w, y1 = y0 + w;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, T, T);
    // World → tile pixels (y flips: world z grows north).
    g.setTransform(k, 0, 0, -k, -x0 * k, T + y0 * k);
    const pad = 30; // metres: shapes straddling the edge are drawn by both tiles
    const touches = (ax: number, ay: number, bx: number, by: number) => !(Math.max(ax, bx) < x0 - pad || Math.min(ax, bx) > x1 + pad || Math.max(ay, by) < y0 - pad || Math.min(ay, by) > y1 + pad);

    if (layers.terrain && terrain.cells) {
        const n = terrain.cells;
        for (let b = -1; b < terrain.bands; b++) {
            g.fillStyle = b < 0 ? "rgba(70, 130, 200, 0.45)" : `rgba(255, 255, 255, ${(0.05 + (0.18 * b) / Math.max(1, terrain.bands - 1)).toFixed(3)})`;
            g.beginPath();
            let any = false;
            for (let j = 0; j < n; j++) {
                const y = terrain.originY + j * terrain.cellY;
                if (y + terrain.cellY < y0 || y > y1) continue;
                let i = 0;
                while (i < n) {
                    const at = (q: number) => (b < 0 ? terrain.water[j * n + q] === 1 : terrain.water[j * n + q] === 0 && terrain.band[j * n + q] === b);
                    if (!at(i)) { i++; continue; }
                    const i0 = i;
                    while (i < n && at(i)) i++;
                    const rx = terrain.originX + i0 * terrain.cellX, rw = (i - i0) * terrain.cellX;
                    if (rx + rw < x0 || rx > x1) continue;
                    g.rect(rx, y, rw, terrain.cellY);
                    any = true;
                }
            }
            if (any) g.fill();
        }
    }

    if (layers.ground) {
        const bl = ground.blocks ?? [];
        g.fillStyle = "rgba(255, 255, 255, 0.04)";
        g.beginPath();
        for (const i of near(idx.blocks, x0 - pad, y0 - pad, x1 + pad, y1 + pad)) {
            g.moveTo(bl[i], bl[i + 1]); g.lineTo(bl[i + 2], bl[i + 3]); g.lineTo(bl[i + 4], bl[i + 5]); g.lineTo(bl[i + 6], bl[i + 7]); g.closePath();
        }
        g.fill();
        if (layers.buildings) {
            const bd = ground.buildings ?? [];
            g.fillStyle = "rgba(255, 255, 255, 0.10)";
            g.beginPath();
            for (const i of near(idx.buildings, x0 - pad, y0 - pad, x1 + pad, y1 + pad)) {
                const cx = bd[i], cy = bd[i + 1], hw = bd[i + 2] / 2, hh = bd[i + 3] / 2;
                const a = (bd[i + 4] * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
                const px = (dx: number, dy: number) => cx + dx * ca + dy * sa, py = (dx: number, dy: number) => cy - dx * sa + dy * ca;
                g.moveTo(px(-hw, -hh), py(-hw, -hh)); g.lineTo(px(hw, -hh), py(hw, -hh)); g.lineTo(px(hw, hh), py(hw, hh)); g.lineTo(px(-hw, hh), py(-hw, hh)); g.closePath();
            }
            g.fill();
        }
    }

    if (layers.roads) {
        g.lineCap = "round";
        g.lineJoin = "round";
        const draw = (arr: number[], cells: Map<number, number[]>, colour: string, widths: number[]) => {
            const mine = near(cells, x0 - pad, y0 - pad, x1 + pad, y1 + pad);
            for (let b = 0; b < 3; b++) {
                g.strokeStyle = colour;
                g.lineWidth = Math.max(widths[b], 1.5 / k);
                g.beginPath();
                for (const i of mine) {
                    const wd = arr[i + 6];
                    if ((wd < 12 ? 0 : wd < 24 ? 1 : 2) !== b) continue;
                    g.moveTo(arr[i], arr[i + 1]); g.lineTo(arr[i + 2], arr[i + 3]); g.lineTo(arr[i + 4], arr[i + 5]);
                }
                g.stroke();
            }
        };
        draw(roads.roads ?? [], idx.roads, "rgba(255, 255, 255, 0.14)", [8, 16, 28]);
        draw(roads.tracks ?? [], idx.tracks, "rgba(180, 200, 255, 0.22)", [4, 8, 12]);
    }
    g.setTransform(1, 0, 0, 1, 0, 0);
};
