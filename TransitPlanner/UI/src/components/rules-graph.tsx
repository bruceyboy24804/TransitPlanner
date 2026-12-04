import { useEffect, useMemo, useRef, useState } from "react";
import classNames from "classnames";
import { useValue } from "cs2/api";
import { useRem } from "cs2/utils";
import { Scrollable, Tooltip } from "cs2/ui";
import { applyRules, models$, openRuleFolder, rescanRules, RuleFolderDto, RuleLibrary, ruleLibrary$, rules$, rulesLive$, rulesNodeLive$, setRules, writeRuleLibrary } from "../bindings";
import { formatTimeOfDay, framesToMinutes, Rule, RuleCondition, RuleLive, RuleNodeLive, RuleTrigger } from "../types";
import { vanilla } from "../vanilla";
import { FlatButton } from "./flat-button";
import { TextField } from "./text-field";
import { HelpButton } from "./encyclopedia";
import { SelectDropdown } from "./select-dropdown";
import { SliderField } from "./slider-field";
import { typeLabel } from "./planner-panel";
import { TypeSelection } from "./type-sidebar";
import { ConditionFields, HoursFields, ModelsFields, NameFilter, newRule, OptionsFields, parseRules, ScheduleFields, thresholdText, TimetableFields, triggerLabel } from "./rules-panel";
import styles from "./planner.module.scss";
import g from "./rules-graph.module.scss";

// Rules as a node graph — visual scripting for the line rules, evaluated by the game per line
// (TP_RulesSystem.Graph.cs). Wires are typed:
//
//   lines (blue)   Lines ──▶ Rule's "lines" port: which lines the rule looks at
//   yes/no (violet) Condition, Flag, Time window, Compare, AND / OR / NOT, For…, Hysteresis ──▶ Rule's "when"
//   number (teal)  Measure, Math, Clamp ──▶ Compare, Hysteresis, Math, an action's "value"
//   do (green)     Rule's Then / Else ──▶ actions
//
// A Rule (gate) fires when ALL / ANY of its "when" inputs are yes (none wired = always). When:
// its Then actions stay in place; While: the line is snapshotted and put back when it stops
// firing. Cooldown: at most once per N hours. Else actions run while it does not fire. Rules
// run top to bottom by their gate's height; a later rule wins.
//
// Live: every wire shows this tick's output — for the line selected in the Planner when it is in
// scope ("82%", "yes"), otherwise across lines ("3 of 12", "40–95"). Gates that changed a line
// recently glow.
//
// Gestures: right-click empty space (or Add node) for the add menu; drag a node to move it; drag
// from an output port to a matching input to wire; drag a wire off an input to rewire; right-click
// a node or wire to delete; wheel zooms, dragging empty space pans. Plain <svg>, hit tests done
// here (Gameface does not hit-test inside an svg); hovers use the game's tooltip.

// --- Node kinds and their ports --------------------------------------------------------------------

type PortType = "lines" | "bool" | "num" | "do";
interface PortDef { id: string; type: PortType; label: string; multi?: boolean }
interface KindDef { title: string; family: "input" | "logic" | "math" | "gate" | "action"; inputs: PortDef[]; outputs: PortDef[] }

const B = (id = "out", label = "yes/no"): PortDef => ({ id, type: "bool", label });
const N = (id = "out", label = "value"): PortDef => ({ id, type: "num", label });
const DO: PortDef = { id: "do", type: "do", label: "do" };
const VALUE: PortDef = { id: "value", type: "num", label: "value" };

type Kind = "scope" | "cond" | "measure" | "flag" | "window" | "compare" | "and" | "or" | "not" | "for" | "hyst" | "math" | "clamp" | "gate"
    | "models" | "schedule" | "hours" | "timetable" | "options" | "setFleet" | "addVehicles" | "setHeadway" | "switchPlan" | "alert";
const KINDS: Record<Kind, KindDef> = {
    scope:       { title: "Lines",        family: "input",  inputs: [], outputs: [{ id: "out", type: "lines", label: "lines" }] },
    cond:        { title: "Condition",    family: "input",  inputs: [], outputs: [B()] },
    measure:     { title: "Measure",      family: "input",  inputs: [], outputs: [N()] },
    flag:        { title: "Flag",         family: "input",  inputs: [], outputs: [B()] },
    window:      { title: "Time window",  family: "input",  inputs: [], outputs: [B()] },
    compare:     { title: "Compare",      family: "logic",  inputs: [N("a", "a"), N("b", "b"), N("c", "upper")], outputs: [B()] },
    and:         { title: "AND",          family: "logic",  inputs: [{ ...B("in", "all of"), multi: true }], outputs: [B()] },
    or:          { title: "OR",           family: "logic",  inputs: [{ ...B("in", "any of"), multi: true }], outputs: [B()] },
    not:         { title: "NOT",          family: "logic",  inputs: [B("in", "in")], outputs: [B()] },
    for:         { title: "For…",         family: "logic",  inputs: [B("in", "in")], outputs: [B()] },
    hyst:        { title: "Hysteresis",   family: "logic",  inputs: [N("in", "value")], outputs: [B()] },
    math:        { title: "Math",         family: "math",   inputs: [N("a", "a"), N("b", "b")], outputs: [N()] },
    clamp:       { title: "Clamp",        family: "math",   inputs: [N("in", "value")], outputs: [N()] },
    gate:        { title: "Rule",         family: "gate",   inputs: [{ id: "lines", type: "lines", label: "lines" }, { ...B("in", "when"), multi: true }], outputs: [{ id: "then", type: "do", label: "then" }, { id: "else", type: "do", label: "else" }] },
    models:      { title: "Set models",   family: "action", inputs: [DO], outputs: [] },
    schedule:    { title: "Set schedule", family: "action", inputs: [DO], outputs: [] },
    hours:       { title: "Service hours", family: "action", inputs: [DO], outputs: [] },
    timetable:   { title: "Timetable",    family: "action", inputs: [DO], outputs: [] },
    options:     { title: "Line options", family: "action", inputs: [DO], outputs: [] },
    setFleet:    { title: "Set fleet",    family: "action", inputs: [DO, VALUE], outputs: [] },
    addVehicles: { title: "Add vehicles", family: "action", inputs: [DO, VALUE], outputs: [] },
    setHeadway:  { title: "Set headway",  family: "action", inputs: [DO, VALUE], outputs: [] },
    switchPlan:  { title: "Switch plan",  family: "action", inputs: [DO], outputs: [] },
    alert:       { title: "Alert",        family: "action", inputs: [DO], outputs: [] },
};
const kindDef = (k: Kind): KindDef => KINDS[k];
const CLASSIC_ACTIONS: Kind[] = ["models", "schedule", "hours", "timetable", "options"];

// --- Wire-drop suggestions --------------------------------------------------------------------------
// Dropping a wire on empty canvas offers the nodes a player most likely wants there, best first: what usually follows
// an output, or what usually feeds an input. Everything else that fits is one click further ("All nodes that fit").

const BOOL_SOURCES: Kind[] = ["compare", "flag", "window", "hyst", "for", "and", "or", "not", "cond"];
const NUM_SOURCES: Kind[] = ["measure", "math", "clamp"];
const ACTIONS_BY_USE: Kind[] = ["addVehicles", "setFleet", "setHeadway", "switchPlan", "alert", "schedule", "models", "hours", "timetable", "options"];
/** What usually follows an output of this kind (by port type when the kind has no entry). */
const NEXT: Partial<Record<Kind, Kind[]>> = {
    scope: ["gate"],
    measure: ["compare", "hyst", "setFleet", "addVehicles", "math", "clamp", "setHeadway"],
    math: ["setFleet", "clamp", "setHeadway", "addVehicles", "compare", "math"],
    clamp: ["setFleet", "setHeadway", "addVehicles", "compare"],
};
const NEXT_BY_TYPE: Record<PortType, Kind[]> = { lines: ["gate"], bool: ["gate", "and", "or", "for", "not"], num: ["compare", "hyst", "math", "clamp"], do: ACTIONS_BY_USE };
/** What usually feeds an input, keyed "kind.port" (else by port type). */
const FEED: Record<string, Kind[]> = {
    "gate.lines": ["scope"],
    "gate.in": BOOL_SOURCES,
    "setFleet.value": ["measure", "math", "clamp"], "addVehicles.value": ["measure", "math"], "setHeadway.value": ["measure", "math", "clamp"],
};
const FEED_BY_TYPE: Record<PortType, Kind[]> = { lines: ["scope"], bool: BOOL_SOURCES, num: NUM_SOURCES, do: ["gate"] };
/** Why a suggestion is offered, in a few words. */
const WHY: Partial<Record<Kind, string>> = {
    gate: "Act on it", compare: "Test the number", hyst: "On above, off below", math: "Work it out", clamp: "Keep it in range",
    setFleet: "Use it as the fleet", addVehicles: "Add that many", setHeadway: "Use it as the headway", and: "Combine: all", or: "Combine: any",
    for: "Only once it holds a while", not: "The opposite", flag: "Short of vehicles, new line…", window: "Between two hours",
    cond: "A classic trigger", measure: "Load, wait, fleet…", scope: "Which lines", switchPlan: "Switch to a saved plan",
    alert: "Tell me", schedule: "A preset's bands", models: "Vehicle models", hours: "When the line runs", timetable: "Clock departures", options: "Ticket, unbunching…",
};
/** The suggested kinds that fit, in order, then the rest that fit. */
const ranked = (best: Kind[], fits: (k: Kind) => boolean) => {
    const top = best.filter((k, i) => fits(k) && best.indexOf(k) === i);
    return { top, rest: (Object.keys(KINDS) as Kind[]).filter((k) => fits(k) && !top.includes(k)) };
};

// --- Measures ----------------------------------------------------------------------------------------

const METRICS: [string, string, string][] = [
    ["peakLoad", "Peak load", "%"], ["quietLoad", "Quietest hour load", "%"], ["loadNow", "Load now", "%"],
    ["loadThisHour", "Load this hour", "%"], ["loadAtHour", "Load at an hour", "%"], ["loadTrend", "Load trend (3 h)", "pts"],
    ["loadVsType", "Load vs type average", "%"], ["maxWait", "Longest hourly wait", "min"], ["worstStopWait", "Worst stop wait now", "min"],
    ["worstStopCrowd", "Most waiting at one stop", "people"], ["waiting", "People waiting", "people"], ["late", "Lateness", "min"],
    ["onTime", "On time", "%"], ["fleet", "Vehicles running", "veh"], ["target", "Target vehicles", "veh"], ["headway", "Headway", "min"],
    ["typeVehicles", "Vehicles on the type", "veh"], ["depotSpare", "Spare in depots", "veh"], ["hour", "Hour of day", "h"], ["money", "City money", ""],
];
const metricLabel = (m: string) => METRICS.find((x) => x[0] === m)?.[1] ?? m;
const metricUnit = (m: string) => METRICS.find((x) => x[0] === m)?.[2] ?? "";
const OPS: [string, string][] = [["gt", ">"], ["ge", "≥"], ["lt", "<"], ["le", "≤"], ["eq", "="], ["between", "between"]];
const MATH: [string, string][] = [["add", "+"], ["sub", "−"], ["mul", "×"], ["div", "÷"], ["min", "min"], ["max", "max"]];
const FLAGS: [string, string][] = [["shortOfVehicles", "Short of vehicles"], ["newLine", "New line"], ["always", "Always"]];

// --- Graph model -------------------------------------------------------------------------------------

interface Params {
    metric?: string; hour?: number; from?: number; to?: number; flag?: string; op?: string;
    value?: number; value2?: number; min?: number; max?: number; onAbove?: number; offBelow?: number;
    hours?: number; mode?: "when" | "while"; cooldown?: number; text?: string; group?: string;
}
interface GNode { id: string; kind: Kind; x: number; y: number; d: Rule; not?: boolean; p?: Params }
interface GEdge { from: string; fromPort: string; to: string; toPort: string }
/** A group: a named, coloured frame on the canvas. The nodes whose centre lies inside belong to it. */
interface Frame { id: string; name: string; x: number; y: number; w: number; h: number; color: number; collapsed?: boolean }
interface Graph { nodes: GNode[]; edges: GEdge[]; frames?: Frame[] }

/** Group colours: [fill, edge] (rgb literals, hsl is not parsed). */
const FRAME_COLOURS: [string, string][] = [
    ["rgba(90, 150, 220, 0.08)", "rgb(90, 150, 220)"], ["rgba(220, 170, 60, 0.08)", "rgb(220, 170, 60)"],
    ["rgba(90, 190, 120, 0.08)", "rgb(90, 190, 120)"], ["rgba(170, 130, 230, 0.08)", "rgb(170, 130, 230)"],
    ["rgba(240, 120, 105, 0.08)", "rgb(240, 120, 105)"], ["rgba(200, 200, 210, 0.06)", "rgb(200, 200, 210)"],
];

const DEFAULTS: Partial<Record<Kind, Params>> = {
    measure: { metric: "loadNow", hour: 8 }, flag: { flag: "shortOfVehicles" }, window: { from: 7, to: 10 },
    compare: { op: "gt", value: 80, value2: 100 }, for: { hours: 2 }, hyst: { onAbove: 85, offBelow: 60 },
    math: { op: "mul", value: 1 }, clamp: { min: 1, max: 20 }, gate: { mode: "when", cooldown: 0 },
    setFleet: { value: 6 }, addVehicles: { value: 1 }, setHeadway: { value: 10 },
    switchPlan: { text: "Peak" }, alert: { text: "Needs attention" }, scope: { group: "" },
};
const uid = () => Math.random().toString(36).slice(2, 10);
const portOf = (n: GNode, side: "in" | "out", id: string) => (side === "in" ? kindDef(n.kind).inputs : kindDef(n.kind).outputs).find((p) => p.id === id);

/** Older graphs: wires without ports, Lines wired into conditions. Brought to today's shape. */
const normalize = (gr: Graph): Graph => {
    const byId = new Map(gr.nodes.map((n) => [n.id, n]));
    const nodes = gr.nodes.filter((n) => n.kind in KINDS).map((n) => ({ ...n, p: { ...(DEFAULTS[n.kind] ?? {}), ...(n.p ?? {}) } }));
    const edges: GEdge[] = [];
    const add = (e: GEdge) => { if (!edges.some((x) => x.from === e.from && x.to === e.to && x.fromPort === e.fromPort && x.toPort === e.toPort)) edges.push(e); };
    for (const raw of gr.edges ?? []) {
        const a = byId.get(raw.from), b = byId.get(raw.to);
        if (!a || !b || !(a.kind in KINDS) || !(b.kind in KINDS)) continue;
        if (a.kind === "scope" && b.kind === "cond") {
            // Lines → Condition (old shape): re-wire Lines straight into the rules that condition feeds.
            for (const e of gr.edges) if (e.from === b.id && byId.get(e.to)?.kind === "gate") add({ from: a.id, fromPort: "out", to: e.to, toPort: "lines" });
            continue;
        }
        let fromPort = raw.fromPort || kindDef(a.kind).outputs[0]?.id || "out";
        if (a.kind === "gate" && fromPort === "out") fromPort = "then";
        const toPort = raw.toPort || (b.kind === "gate" ? (a.kind === "scope" ? "lines" : "in") : kindDef(b.kind).family === "action" ? "do" : kindDef(b.kind).inputs[0]?.id ?? "in");
        add({ from: a.id, fromPort, to: b.id, toPort });
    }
    return { nodes, edges, frames: (gr.frames ?? []).filter((f) => f && typeof f.x === "number") };
};

/** The graph as flat rules: what older builds and the live ids (gate id = rule id) need. */
const compile = (gr: Graph) => {
    const byId = new Map(gr.nodes.map((n) => [n.id, n]));
    const gates = gr.nodes.filter((n) => n.kind === "gate").sort((a, b) => a.y - b.y || a.x - b.x);
    const rules: Rule[] = [];
    const problems = new Map<string, string>();
    for (const gate of gates) {
        const ins = gr.edges.filter((e) => e.to === gate.id).map((e) => byId.get(e.from)).filter((n): n is GNode => !!n);
        const scope = ins.find((n) => n.kind === "scope");
        if (!scope) { problems.set(gate.id, "Wire a Lines node into this rule"); continue; }
        const conds = ins.filter((n) => n.kind === "cond").sort((a, b) => a.y - b.y);
        const conditions: RuleCondition[] = conds.map((c) => ({ trigger: c.d.trigger, threshold: c.d.threshold, hour: c.d.hour ?? 8, not: !!c.not }));
        const first = conditions[0];
        const r: Rule = {
            ...newRule({ type: scope.d.type, cargo: scope.d.cargo }),
            id: gate.id, name: gate.d.name, enabled: gate.d.enabled, auto: gate.d.auto, any: !!gate.d.any,
            type: scope.d.type, cargo: scope.d.cargo, nameContains: scope.d.nameContains ?? "",
            trigger: first ? first.trigger : RuleTrigger.Always, threshold: first ? first.threshold : 0, hour: first ? first.hour : 8, conditions,
        };
        const outs = gr.edges.filter((e) => e.from === gate.id && e.fromPort === "then").map((e) => byId.get(e.to)).filter((n): n is GNode => !!n);
        for (const a of outs) {
            if (a.kind === "models") { r.primary = a.d.primary; r.secondary = a.d.secondary; }
            else if (a.kind === "schedule") r.bands = a.d.bands;
            else if (a.kind === "hours") r.serviceHours = a.d.serviceHours ?? null;
            else if (a.kind === "timetable") r.timetable = a.d.timetable ?? null;
            else if (a.kind === "options") r.options = a.d.options ?? null;
        }
        if (!gr.edges.some((e) => e.from === gate.id)) problems.set(gate.id, "Wire an action out of Then or Else");
        rules.push(r);
    }
    return { rules, problems };
};

const COL = [40, 300, 560, 820];

// --- Worked examples -------------------------------------------------------------------------------------
// Whole rules, already wired, to show what the graph can do. Nodes: key → [kind, column, row, params,
// rule fields]; edges: [from, fromPort, to, toPort]. Gates take the example's title as their name.

type ExNode = [Kind, number, number, Params?, Partial<Rule>?];
interface Example { title: string; desc: string; nodes: Record<string, ExNode>; edges: [string, string, string, string][] }

const EXAMPLES: Example[] = [
    {
        // Two time windows OR'd, a load with hysteresis, AND'd, held an hour; a computed fleet.
        title: "Rush-hour surge", desc: "Peak hours + crowded for 1 h → fleet × 1.5",
        nodes: {
            lines: ["scope", -2, -1], am: ["window", -2, 0, { from: 7, to: 10 }], pm: ["window", -2, 1, { from: 16, to: 19 }],
            load: ["measure", -2, 2, { metric: "loadNow" }], or: ["or", -1, 0.5], hyst: ["hyst", -1, 2, { onAbove: 85, offBelow: 60 }],
            and: ["and", 0, 1], for: ["for", 1, 1, { hours: 1 }], gate: ["gate", 2, 0, { mode: "while", cooldown: 0 }],
            fleet: ["measure", 1, 2.5, { metric: "fleet" }], mul: ["math", 2, 2.5, { op: "mul", value: 1.5 }], clamp: ["clamp", 3, 2.5, { min: 2, max: 30 }],
            set: ["setFleet", 4, 1],
        },
        edges: [
            ["lines", "out", "gate", "lines"], ["am", "out", "or", "in"], ["pm", "out", "or", "in"], ["load", "out", "hyst", "in"],
            ["or", "out", "and", "in"], ["hyst", "out", "and", "in"], ["and", "out", "for", "in"], ["for", "out", "gate", "in"],
            ["fleet", "out", "mul", "a"], ["mul", "out", "clamp", "in"], ["clamp", "out", "set", "value"],
            ["gate", "then", "set", "do"],
        ],
    },
    {
        // A fleet computed from live demand: waiting ÷ 40 + the target, clamped; runs all the time.
        title: "Fleet follows the crowd", desc: "Fleet = target + waiting ÷ 40, kept 1–40",
        nodes: {
            lines: ["scope", -2, -1], always: ["flag", -2, 0, { flag: "always" }], gate: ["gate", 0, -0.5, { mode: "while", cooldown: 1 }],
            waiting: ["measure", -2, 1.5, { metric: "waiting" }], div: ["math", -1, 1.5, { op: "div", value: 40 }],
            target: ["measure", -1, 2.7, { metric: "target" }], add: ["math", 0, 2, { op: "add", value: 0 }],
            clamp: ["clamp", 1, 2, { min: 1, max: 40 }], set: ["setFleet", 2, 0.5],
        },
        edges: [
            ["lines", "out", "gate", "lines"], ["always", "out", "gate", "in"], ["waiting", "out", "div", "a"], ["div", "out", "add", "a"],
            ["target", "out", "add", "b"], ["add", "out", "clamp", "in"], ["clamp", "out", "set", "value"], ["gate", "then", "set", "do"],
        ],
    },
    {
        // Lateness held for 2 h OR poor punctuality, only while the depots have spares; cooldown.
        title: "Late-line rescue", desc: "Late for 2 h or < 70% on time, spares free → +1 vehicle",
        nodes: {
            lines: ["scope", -2, -1], late: ["measure", -3, 0, { metric: "late" }], cLate: ["compare", -2, 0, { op: "gt", value: 5 }],
            for: ["for", -1, 0, { hours: 2 }], onTime: ["measure", -3, 1.2, { metric: "onTime" }], cOn: ["compare", -2, 1.2, { op: "lt", value: 70 }],
            or: ["or", 0, 0.6], spare: ["measure", -1, 2.4, { metric: "depotSpare" }], cSpare: ["compare", 0, 2.4, { op: "ge", value: 1 }],
            and: ["and", 1, 1.2], gate: ["gate", 2, 0, { mode: "when", cooldown: 3 }], add: ["addVehicles", 3, -0.5, { value: 1 }],
        },
        edges: [
            ["lines", "out", "gate", "lines"], ["late", "out", "cLate", "a"], ["cLate", "out", "for", "in"], ["for", "out", "or", "in"],
            ["onTime", "out", "cOn", "a"], ["cOn", "out", "or", "in"], ["spare", "out", "cSpare", "a"], ["or", "out", "and", "in"],
            ["cSpare", "out", "and", "in"], ["and", "out", "gate", "in"], ["gate", "then", "add", "do"],
        ],
    },
    {
        // Quiet nights, or the city in debt: stretch the headway while it lasts, put it back after.
        title: "Night & budget saver", desc: "(Night and empty) or money < 0 → every 30 min",
        nodes: {
            lines: ["scope", -2, -1], night: ["window", -3, 0, { from: 22, to: 5 }], load: ["measure", -3, 1, { metric: "loadNow" }],
            cLoad: ["compare", -2, 1, { op: "lt", value: 20 }], and: ["and", -1, 0.5], money: ["measure", -2, 2.2, { metric: "money" }],
            cMoney: ["compare", -1, 2.2, { op: "lt", value: 0 }], or: ["or", 0, 1.2], gate: ["gate", 1, 0, { mode: "while", cooldown: 0 }],
            head: ["setHeadway", 2, -0.5, { value: 30 }],
        },
        edges: [
            ["lines", "out", "gate", "lines"], ["night", "out", "and", "in"], ["load", "out", "cLoad", "a"], ["cLoad", "out", "and", "in"],
            ["and", "out", "or", "in"], ["money", "out", "cMoney", "a"], ["cMoney", "out", "or", "in"], ["or", "out", "gate", "in"],
            ["gate", "then", "head", "do"],
        ],
    },
    {
        // Two rules from one measure: move vehicles towards the type's busiest lines and away from its emptiest.
        title: "Balance the network", desc: "Busier than its type → +1, emptier → −1",
        nodes: {
            lines: ["scope", -2, 0], vs: ["measure", -2, 1.2, { metric: "loadVsType" }],
            hi: ["hyst", -1, 0.6, { onAbove: 130, offBelow: 110 }], spare: ["measure", -2, 2.4, { metric: "depotSpare" }],
            cSpare: ["compare", -1, 2.4, { op: "ge", value: 1 }], and: ["and", 0, 1.2], up: ["gate", 1, 0.4, { mode: "when", cooldown: 2 }],
            add: ["addVehicles", 2, 0.4, { value: 1 }],
            lo: ["compare", -1, -0.8, { op: "lt", value: 60 }], fleet: ["measure", -2, -1.8, { metric: "fleet" }], cFleet: ["compare", -1, -1.8, { op: "gt", value: 2 }],
            and2: ["and", 0, -1.2], down: ["gate", 1, -1.6, { mode: "when", cooldown: 2 }], remove: ["addVehicles", 2, -1.6, { value: -1 }],
        },
        edges: [
            ["lines", "out", "up", "lines"], ["lines", "out", "down", "lines"], ["vs", "out", "hi", "in"], ["vs", "out", "lo", "a"],
            ["spare", "out", "cSpare", "a"], ["hi", "out", "and", "in"], ["cSpare", "out", "and", "in"], ["and", "out", "up", "in"],
            ["fleet", "out", "cFleet", "a"], ["lo", "out", "and2", "in"], ["cFleet", "out", "and2", "in"], ["and2", "out", "down", "in"],
            ["up", "then", "add", "do"], ["down", "then", "remove", "do"],
        ],
    },
    {
        // Then and Else both used: a timetable while on time, plain headways when it falls apart.
        title: "Plan B when late", desc: "Late > 8 for 1 h → switch to plan \"Backup\", else \"Default\"",
        nodes: {
            lines: ["scope", -2, -1], late: ["measure", -2, 0.3, { metric: "late" }], hyst: ["hyst", -1, 0.3, { onAbove: 8, offBelow: 3 }],
            for: ["for", 0, 0.3, { hours: 1 }], gate: ["gate", 1, -0.3, { mode: "when", cooldown: 2 }],
            backup: ["switchPlan", 2, -0.9, { text: "Backup" }], normal: ["switchPlan", 2, 0.3, { text: "Default" }],
        },
        edges: [
            ["lines", "out", "gate", "lines"], ["late", "out", "hyst", "in"], ["hyst", "out", "for", "in"], ["for", "out", "gate", "in"],
            ["gate", "then", "backup", "do"], ["gate", "else", "normal", "do"],
        ],
    },
];

/** A flat rule set as a fresh graph: Lines and conditions into the rule, actions out of Then. */
const fromRules = (rules: Rule[], rowH: number): Graph => {
    const nodes: GNode[] = [], edges: GEdge[] = [];
    let y = 30;
    for (const r of rules) {
        const scope: GNode = { id: uid(), kind: "scope", x: COL[0], y, d: { ...r }, p: { group: "" } };
        const gate: GNode = { id: r.id, kind: "gate", x: COL[2], y, d: { ...r }, p: { mode: "when", cooldown: 0 } };
        nodes.push(scope, gate);
        edges.push({ from: scope.id, fromPort: "out", to: gate.id, toPort: "lines" });
        const conds = r.conditions && r.conditions.length > 0 ? r.conditions
            : r.trigger === RuleTrigger.Always ? [] : [{ trigger: r.trigger, threshold: r.threshold, hour: r.hour ?? 8, not: false }];
        conds.forEach((c, k) => {
            const n: GNode = { id: uid(), kind: "cond", x: COL[1], y: y + (k + 1) * rowH, d: { ...r, trigger: c.trigger, threshold: c.threshold, hour: c.hour }, not: c.not };
            nodes.push(n);
            edges.push({ from: n.id, fromPort: "out", to: gate.id, toPort: "in" });
        });
        const acts: Kind[] = [];
        if (r.primary.length + r.secondary.length > 0) acts.push("models");
        if (r.bands.length > 0) acts.push("schedule");
        if (r.serviceHours) acts.push("hours");
        if (r.timetable) acts.push("timetable");
        if (r.options) acts.push("options");
        acts.forEach((k, j) => {
            const n: GNode = { id: uid(), kind: k, x: COL[3], y: y + j * rowH, d: { ...r } };
            nodes.push(n);
            edges.push({ from: gate.id, fromPort: "then", to: n.id, toPort: "do" });
        });
        y += Math.max(2, conds.length + 1, acts.length) * rowH + 30;
    }
    return { nodes, edges };
};

/** The saved graph (normalised) if it still describes the saved rules; else one rebuilt from them. */
const load = (json: string, rowH: number): Graph => {
    const set = parseRules(json);
    try {
        const raw = set.graph ? (JSON.parse(set.graph) as Graph) : null;
        if (raw && Array.isArray(raw.nodes)) {
            const gr = normalize(raw);
            const gates = new Set(gr.nodes.filter((n) => n.kind === "gate").map((n) => n.id));
            if (set.rules.every((r) => gates.has(r.id))) return gr;
        }
    } catch { /* fall through */ }
    return fromRules(set.rules, rowH);
};

// --- What a node says --------------------------------------------------------------------------------

const fmtNum = (v: number) => (Math.abs(v) >= 1000 ? `${Math.round(v / 100) / 10}k` : Math.abs(v) >= 10 ? `${Math.round(v)}` : `${Math.round(v * 10) / 10}`);
const hh = (h: number) => `${Math.floor(h).toString().padStart(2, "0")}:00`;

const summary = (n: GNode): [string, string] => {
    const d = n.d, p = n.p ?? {};
    switch (n.kind) {
        case "scope": return [`${typeLabel[d.type] ?? "?"} ${d.cargo ? "routes" : "lines"}`, [d.nameContains ? `named "${d.nameContains}"` : "", p.group ? `group "${p.group}"` : ""].filter(Boolean).join(", ") || "every line of the type"];
        case "cond": return [`${n.not ? "NOT " : ""}${triggerLabel[d.trigger]}`, thresholdText(d) || (d.trigger === RuleTrigger.NewLine ? "once per new line" : d.trigger === RuleTrigger.Always ? "every tick" : "right now")];
        case "measure": return [metricLabel(p.metric ?? ""), p.metric === "loadAtHour" ? `at ${hh(p.hour ?? 8)}` : metricUnit(p.metric ?? "") || "number"];
        case "flag": return [FLAGS.find((f) => f[0] === p.flag)?.[1] ?? "Flag", "yes / no"];
        case "window": return [`${hh(p.from ?? 7)}–${hh(p.to ?? 10)}`, "yes inside the window"];
        case "compare": return [`a ${OPS.find((o) => o[0] === p.op)?.[1] ?? ">"} ${p.op === "between" ? `${fmtNum(p.value ?? 0)}…${fmtNum(p.value2 ?? 0)}` : "b"}`, `b = ${fmtNum(p.value ?? 0)} unless wired`];
        case "and": return ["all inputs yes", ""];
        case "or": return ["any input yes", ""];
        case "not": return ["the opposite", ""];
        case "for": return [`held for ${p.hours ?? 2} h`, "yes once true that long"];
        case "hyst": return [`on > ${fmtNum(p.onAbove ?? 85)}, off < ${fmtNum(p.offBelow ?? 60)}`, "no flapping"];
        case "math": return [`a ${MATH.find((o) => o[0] === p.op)?.[1] ?? "×"} b`, `b = ${fmtNum(p.value ?? 0)} unless wired`];
        case "clamp": return [`${fmtNum(p.min ?? 0)} … ${fmtNum(p.max ?? 100)}`, "keeps the value in range"];
        case "gate": return [d.name || "Rule", `${p.mode === "while" ? "While" : "When"} · ${d.any ? "ANY" : "ALL"}${(p.cooldown ?? 0) > 0 ? ` · ${p.cooldown} h cooldown` : ""} · ${d.enabled ? (d.auto ? "auto" : "manual") : "off"}`];
        case "models": return ["Set models", d.primary.length + d.secondary.length > 0 ? `${d.primary.length + d.secondary.length} model(s)` : "pick models →"];
        case "schedule": return ["Set schedule", d.bands.length > 0 ? `${d.bands.length} band(s)` : "pick a preset →"];
        case "hours": return ["Service hours", !d.serviceHours ? "leave alone" : d.serviceHours.on ? `${formatTimeOfDay(d.serviceHours.start)}–${formatTimeOfDay(d.serviceHours.end)}` : "all day"];
        case "timetable": return ["Timetable", !d.timetable ? "leave alone" : d.timetable.on ? `every ${Math.round(framesToMinutes(d.timetable.interval))} min` : "remove it"];
        case "options": {
            const o = d.options;
            const set = o ? [o.unbunching != null && "unbunching", o.paidTicket != null && "ticket", o.routeSchedule != null && "day/night", o.fareMode != null && "fare"].filter(Boolean) : [];
            return ["Line options", set.length ? set.join(", ") : "pick options →"];
        }
        case "setFleet": return [`Fleet = ${fmtNum(p.value ?? 6)}`, "or the wired value"];
        case "addVehicles": return [`${(p.value ?? 1) >= 0 ? "+" : ""}${fmtNum(p.value ?? 1)} vehicles`, "once, when it starts firing"];
        case "setHeadway": return [`Every ${fmtNum(p.value ?? 10)} min`, "or the wired value"];
        case "switchPlan": return [`Plan "${p.text ?? ""}"`, "switch the line to it"];
        case "alert": return [p.text || "Alert", "when it starts firing"];
    }
};

// --- The rule library on disk ------------------------------------------------------------------------
// ModsData/TransitPlanner/Rules/<Folder>/<Rule>.json: one file per rule holding its whole subgraph (the
// Rule node, everything wired into it and the actions out of it; a node two rules share is written
// into both and joined back by id), folder.json per folder (its frame), _scratch.json for nodes not
// wired to any rule. A folder IS a group frame: the rules whose Rule node sits in a frame are that
// folder's files; the rest go in "Unsorted". Joining reverses it, moving a rule into its folder's
// frame when its file was moved between folders by hand.

const UNSORTED = "Unsorted";
interface RuleFile { version: number; rule: string; nodes: GNode[]; edges: GEdge[] }

/** The graph as folders of rule files. `folderOf` names the frame a node is in (or undefined). */
const splitGraph = (gr: Graph, frameOf: (n: GNode) => Frame | undefined): RuleLibrary => {
    const byId = new Map(gr.nodes.map((n) => [n.id, n]));
    const used = new Set<string>();
    const folders = new Map<string, RuleFolderDto>();
    const folderFor = (name: string, meta = "") => {
        let f = folders.get(name.toLowerCase());
        if (!f) { f = { name, meta, files: [] }; folders.set(name.toLowerCase(), f); }
        return f;
    };
    for (const fr of gr.frames ?? []) folderFor(fr.name, JSON.stringify(fr));
    for (const gate of gr.nodes.filter((n) => n.kind === "gate")) {
        // The rule's subgraph: everything connected to its Rule node without passing through another rule.
        const seen = new Set<string>([gate.id]);
        const stack = [gate.id];
        while (stack.length) {
            const id = stack.pop()!;
            for (const e of gr.edges) {
                const other = e.from === id ? e.to : e.to === id ? e.from : null;
                if (!other || seen.has(other)) continue;
                if (byId.get(other)?.kind === "gate") continue;
                seen.add(other); stack.push(other);
            }
        }
        seen.forEach((id) => used.add(id));
        const file: RuleFile = { version: 1, rule: gate.id, nodes: gr.nodes.filter((n) => seen.has(n.id)), edges: gr.edges.filter((e) => seen.has(e.from) && seen.has(e.to)) };
        const fr = frameOf(gate);
        folderFor(fr ? fr.name : UNSORTED).files.push({ name: gate.d.name?.trim() || "Unnamed rule", json: JSON.stringify(file, null, 1) });
    }
    const loose = gr.nodes.filter((n) => !used.has(n.id));
    const looseIds = new Set(loose.map((n) => n.id));
    return {
        root: "", version: 0, exists: true,
        scratch: loose.length ? JSON.stringify({ version: 1, nodes: loose, edges: gr.edges.filter((e) => looseIds.has(e.from) && looseIds.has(e.to)) }) : "",
        folders: [...folders.values()].filter((f) => f.name !== UNSORTED || f.files.length > 0),
    };
};

/** The library joined back into one graph (null when it holds nothing). */
const joinLibrary = (lib: RuleLibrary, nodeW: number, rem: number): Graph | null => {
    const nodes = new Map<string, GNode>();
    const edges: GEdge[] = [];
    const frames: Frame[] = [];
    const addEdge = (e: GEdge) => { if (!edges.some((x) => x.from === e.from && x.to === e.to && x.fromPort === e.fromPort && x.toPort === e.toPort)) edges.push(e); };
    const parse = <T,>(s: string): T | null => { try { return s ? JSON.parse(s) as T : null; } catch { return null; } };
    const placed: { folder: string; gate: string; ids: string[] }[] = [];
    for (const folder of lib.folders) {
        const meta = parse<Frame>(folder.meta);
        if (folder.name !== UNSORTED) frames.push({ id: meta?.id ?? uid(), x: 0, y: 0, w: rem * 700, h: rem * 300, color: frames.length % FRAME_COLOURS.length, ...(meta ?? {}), name: folder.name, ...(meta ? {} : { auto: true } as object) } as Frame);
        for (const file of folder.files) {
            const rf = parse<RuleFile>(file.json);
            if (!rf || !Array.isArray(rf.nodes)) continue;
            rf.nodes.forEach((n) => { if (!nodes.has(n.id)) nodes.set(n.id, n); });
            (rf.edges ?? []).forEach(addEdge);
            placed.push({ folder: folder.name, gate: rf.rule, ids: rf.nodes.map((n) => n.id) });
        }
    }
    const scratch = parse<{ nodes: GNode[]; edges: GEdge[] }>(lib.scratch);
    scratch?.nodes?.forEach((n) => { if (!nodes.has(n.id)) nodes.set(n.id, n); });
    scratch?.edges?.forEach(addEdge);
    if (nodes.size === 0 && frames.length === 0) return null;
    const gr: Graph = normalize({ nodes: [...nodes.values()], edges, frames });

    // Each rule in its folder's frame: a file moved between folders by hand keeps its old position,
    // so move its nodes into the frame (below what is there) and grow the frame round them.
    const inFrame = (n: GNode, f: Frame) => { const cx = n.x + nodeW / 2, cy = n.y + rem * 30; return cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h; };
    const byId = new Map(gr.nodes.map((n) => [n.id, n]));
    const frameByName = new Map((gr.frames ?? []).map((f) => [f.name.toLowerCase(), f]));
    for (const f of gr.frames ?? []) {
        // A folder without folder.json (made by hand): a frame round its rules, wherever they are.
        if (!(f as Frame & { auto?: boolean }).auto) continue;
        const ns = placed.filter((p) => p.folder.toLowerCase() === f.name.toLowerCase()).flatMap((p) => p.ids).map((id) => byId.get(id)).filter((n): n is GNode => !!n);
        if (!ns.length) continue;
        f.x = Math.min(...ns.map((n) => n.x)) - rem * 20; f.y = Math.min(...ns.map((n) => n.y)) - rem * 34;
        f.w = Math.max(...ns.map((n) => n.x + nodeW)) + rem * 20 - f.x; f.h = Math.max(...ns.map((n) => n.y)) + rem * 120 - f.y;
        delete (f as Frame & { auto?: boolean }).auto;
    }
    const bottom = () => Math.max(0, ...gr.nodes.map((n) => n.y + rem * 120), ...(gr.frames ?? []).map((f) => f.y + f.h));
    for (const p of placed) {
        const gate = byId.get(p.gate);
        if (!gate) continue;
        const want = frameByName.get(p.folder.toLowerCase());
        const inside = (gr.frames ?? []).filter((f) => inFrame(gate, f)).sort((a, b) => a.w * a.h - b.w * b.h)[0];
        if (want ? inside === want : !inside) continue;
        const ns = p.ids.map((id) => byId.get(id)).filter((n): n is GNode => !!n);
        const x0 = Math.min(...ns.map((n) => n.x)), y0 = Math.min(...ns.map((n) => n.y));
        const tx = want ? want.x + rem * 20 : 40, ty = want ? want.y + want.h : bottom() + rem * 60;
        ns.forEach((n) => { n.x += tx - x0; n.y += ty - y0; });
        if (want) want.h = Math.max(...ns.map((n) => n.y)) + rem * 120 - want.y;
    }
    return gr;
};

// --- The editor --------------------------------------------------------------------------------------

/** Pane widths (rem) and the left pane's tab, kept for the session. */
const paneState = { left: 250, insp: 340, leftTab: "nodes" as "nodes" | "outline" };

/** Node families as the terrain editor colours them: title, outline and wires in the family colour. */
const FAMILY_COLOURS: Record<string, string> = {
    input: "rgb(95, 160, 230)", logic: "rgb(175, 140, 240)", math: "rgb(70, 195, 195)", gate: "rgb(235, 185, 70)", action: "rgb(100, 200, 130)",
};
const FAMILY_TITLES: [string, string][] = [["input", "Inputs"], ["gate", "Rules"], ["logic", "Logic & time"], ["math", "Math"], ["action", "Actions"]];

/** A vertical grip between two columns (the terrain editor's Splitter): drag sideways to resize. sign +1 = column on its left. */
const Splitter = ({ width, min, max, sign, onResize }: { width: number; min: number; max: number; sign: 1 | -1; onResize: (w: number) => void }) => {
    const rem = useRem();
    const [drag, setDrag] = useState<{ x0: number; w0: number } | null>(null);
    return (
        <>
            {drag && (
                <div className={g.splitBlocker}
                    onMouseMove={(e) => onResize(Math.max(min, Math.min(max, Math.round(drag.w0 + (sign * (e.clientX - drag.x0)) / rem))))}
                    onMouseUp={() => setDrag(null)} onMouseLeave={() => setDrag(null)} />
            )}
            <div className={classNames(g.splitter, drag && g.splitterOn)}
                onMouseDown={(e) => { if (e.button !== 0) return; e.preventDefault(); setDrag({ x0: e.clientX, w0: width }); }} />
        </>
    );
};

/** The slim vertical toolbar's icons: our own SVGs (the game font has no symbols). */
const TOOL_ICONS: Record<string, JSX.Element> = {
    rule: <><rect x="3" y="8" width="6" height="8" rx="1.5" /><rect x="15" y="8" width="6" height="8" rx="1.5" /><path d="M9 12h6" /></>,
    // A node card (header bar, two ports) with a plus badge at its corner.
    add: <><rect x="3" y="8" width="13" height="12" rx="2.5" /><path d="M3 12.5h13" /><circle cx="7" cy="16.5" r="0.9" fill="currentColor" /><circle cx="12" cy="16.5" r="0.9" fill="currentColor" /><path d="M19.5 2.5v7M16 6h7" /></>,
    frame: <><rect x="3" y="5" width="18" height="14" rx="2" strokeDasharray="3 2" /><path d="M3 9h18" /></>,
    tidy: <><path d="M4 6h16M4 12h10M4 18h13" /></>,
    fit: <><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" /></>,
    undo: <><path d="M9 7L4 12l5 5" /><path d="M4 12h11a5 5 0 0 1 0 10h-2" /></>,
    redo: <><path d="M15 7l5 5-5 5" /><path d="M20 12H9a5 5 0 0 0 0 10h2" /></>,
    run: <><path d="M7 4l12 8-12 8z" /></>,
};
/** A fold arrow (the terrain editor's): one drawn chevron, turned when closed — text arrows render at different sizes. */
const Chevron = ({ open }: { open: boolean }) => (
    <svg viewBox="0 0 10 10" style={{ width: "10rem", height: "10rem", transform: open ? "none" : "rotate(-90deg)" }}>
        <path d="M1.5 3 L5 7 L8.5 3" fill="none" stroke="rgb(170, 180, 190)" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
);
const ToolButton = ({ icon, tip, on, off, onClick }: { icon: string; tip: string; on?: boolean; off?: boolean; onClick: () => void }) => (
    <Tooltip tooltip={tip} direction="left">
        <div className={classNames(g.vToolButton, on && g.vToolButtonOn, off && g.vToolButtonOff)} onClick={() => !off && onClick()}>
            <svg viewBox="0 0 24 24" style={{ width: "20rem", height: "20rem" }} fill="none" stroke="currentColor" strokeWidth={1.8}
                strokeLinecap="round" strokeLinejoin="round">{TOOL_ICONS[icon]}</svg>
        </div>
    </Tooltip>
);

export const RulesGraph = ({ typeSel }: { typeSel: TypeSelection }) => {
    const rem = useRem();
    const json = useValue(rules$.binding);
    const live = useValue(rulesLive$.binding);
    const nodeLive = useValue(rulesNodeLive$.binding);
    const catalog = useValue(models$.binding);
    const host = useRef<HTMLDivElement | null>(null);
    const rect = vanilla.useElementRect(host);

    const nodeW = rem * 200, headH = rem * 18, bodyH = rem * 32, portRow = rem * 16, portR = rem * 5.5;
    const rowH = rem * 90;
    const heightOf = (n: GNode) => headH + bodyH + Math.max(kindDef(n.kind).inputs.length, kindDef(n.kind).outputs.length) * portRow + rem * 6;

    const [graph, setGraph] = useState<Graph>(() => load(json, rowH));
    const lastWritten = useRef(json);
    // A change from outside (the settings file edited elsewhere) rebuilds the graph.
    useEffect(() => { if (json !== lastWritten.current) { lastWritten.current = json; setGraph(load(json, rowH)); undoStack.current = []; redoStack.current = []; } }, [json]);

    const [view, setView] = useState({ tx: rem * 10, ty: rem * 10, k: 1 });
    const [selected, setSelected] = useState<string | null>(null);
    const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; ids?: string[] } | null>(null);
    const [wire, setWire] = useState<{ from: string; fromPort: string; x: number; y: number } | null>(null);
    const [hoverEdge, setHoverEdge] = useState(-1);
    const [hoverNode, setHoverNode] = useState<string | null>(null);
    const [menu, setMenu] = useState<{ px: number; py: number; x: number; y: number } | null>(null);
    const [selFrame, setSelFrame] = useState<string | null>(null);
    const [frameDrag, setFrameDrag] = useState<{ id: string; mode: "move" | "size"; dx: number; dy: number } | null>(null);
    const [outline, setOutline] = useState(true);
    const [search, setSearch] = useState("");
    // From the terrain mod's (Gaea-style) editor: box selection, snap guides, the side panes.
    const [picked, setPicked] = useState<string[]>([]);
    const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
    const [guides, setGuides] = useState<{ gx?: number; gy?: number }>({});
    const [leftTab, setLeftTab] = useState<"nodes" | "outline">(paneState.leftTab);
    const [leftW, setLeftW] = useState(paneState.left);
    const [inspW, setInspW] = useState(paneState.insp);
    useEffect(() => { paneState.leftTab = leftTab; paneState.left = leftW; paneState.insp = inspW; }, [leftTab, leftW, inspW]);
    // A wire dragged backwards out of an empty input, and the suggestion list a drop on empty canvas opens.
    const [revWire, setRevWire] = useState<{ to: string; toPort: string; type: PortType; x: number; y: number } | null>(null);
    const [suggest, setSuggest] = useState<{
        px: number; py: number; x: number; y: number; type: PortType; edges: GEdge[]; all?: boolean;
        from?: { id: string; port: string; kind: Kind }; to?: { id: string; port: string; kind: Kind };
    } | null>(null);
    const [libFolded, setLibFolded] = useState<Record<string, boolean>>({});
    const [libGhost, setLibGhost] = useState<{ x: number; y: number; title: string; col: string } | null>(null);
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    // Undo / redo: every commit pushes the graph it replaces (100 steps), as the terrain editor does.
    const undoStack = useRef<Graph[]>([]);
    const redoStack = useRef<Graph[]>([]);

    const compiled = useMemo(() => compile(graph), [graph]);
    const liveById = useMemo(() => new Map<string, RuleLive>(live.map((l) => [l.id, l])), [live]);
    const nodeLiveById = useMemo(() => new Map<string, RuleNodeLive>(nodeLive.map((l) => [l.id, l])), [nodeLive]);
    const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);

    /** Saves the graph and the flat rules it compiles to — to the settings the game runs, and to the library on disk. */
    const commit = (next: Graph, toDisk = true, history = true) => {
        if (history && next !== graph) {
            undoStack.current.push(graph);
            if (undoStack.current.length > 100) undoStack.current.shift();
            redoStack.current = [];
        }
        setGraph(next);
        const out = JSON.stringify({ version: 1, rules: compile(next).rules, graph: JSON.stringify(next) });
        lastWritten.current = out;
        setRules(out);
        if (toDisk) writeRuleLibrary(splitGraph(next, frameOfIn(next)));
    };
    /** The frame a node of `gr` is in (smallest that holds its centre). */
    const frameOfIn = (gr: Graph) => (n: GNode) => (gr.frames ?? []).filter((f) => { const cx = n.x + nodeW / 2, cy = n.y + rem * 30; return cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h; })
        .sort((a, b) => a.w * a.h - b.w * b.h)[0];

    // The library on disk. On first sight: join it into the graph (it is the source of truth), or —
    // when the Rules folder does not exist yet — write the current rules out (groups → folders).
    // Later reads only rejoin after Rescan; our own writes echo back and are ignored.
    const library = useValue(ruleLibrary$.binding);
    const libHandled = useRef<"first" | "rescan" | "done">("first");
    useEffect(() => {
        if (library.version <= 0 || libHandled.current === "done") return;
        if (library.exists) {
            const joined = joinLibrary(library, nodeW, rem);
            // Not an undo step: undoing a load would restore the empty pre-load graph and wipe the folder.
            if (joined) { commit(joined, libHandled.current === "rescan", false); undoStack.current = []; redoStack.current = []; }
            else if (libHandled.current === "first" && graph.nodes.length) writeRuleLibrary(splitGraph(graph, frameOfIn(graph)));
        } else if (graph.nodes.length || (graph.frames ?? []).length) {
            writeRuleLibrary(splitGraph(graph, frameOfIn(graph)));
        }
        libHandled.current = "done";
    }, [library.version]);
    const rescan = () => { libHandled.current = "rescan"; rescanRules(); };
    // Undo never empties a non-empty graph in one step (that wipes the rules folder); delete nodes for that.
    const undo = () => { const prev = undoStack.current.pop(); if (!prev) return; if (!prev.nodes.length && graph.nodes.length) { undoStack.current = []; return; } redoStack.current.push(graph); commit(prev, true, false); setPicked([]); };
    const redo = () => { const next = redoStack.current.pop(); if (!next) return; undoStack.current.push(graph); commit(next, true, false); setPicked([]); };

    // --- Geometry ---
    const width = Math.max(0, rect?.width ?? 0), height = Math.max(rem * 420, rect?.height ?? 0);
    const sx = (wx: number) => wx * view.k + view.tx, sy = (wy: number) => wy * view.k + view.ty;
    const wx = (px: number) => (px - view.tx) / view.k, wy = (py: number) => (py - view.ty) / view.k;
    // --- Groups ---
    const frames = graph.frames ?? [];
    const frameHead = rem * 22;
    const centreIn = (n: GNode, f: Frame) => { const cx = n.x + nodeW / 2, cy = n.y + rem * 30; return cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h; };
    /** The group a node belongs to: the smallest frame its centre lies in. */
    const frameOf = (n: GNode) => frames.filter((f) => centreIn(n, f)).sort((a, b) => a.w * a.h - b.w * b.h)[0];
    const membersOf = (f: Frame) => graph.nodes.filter((n) => frameOf(n)?.id === f.id);
    const hidden = new Set(frames.filter((f) => f.collapsed).flatMap((f) => membersOf(f).map((n) => n.id)));
    const frameRect = (f: Frame) => {
        const d = frameDrag && frameDrag.id === f.id ? frameDrag : null;
        const r = { x: f.x + (d?.mode === "move" ? d.dx : 0), y: f.y + (d?.mode === "move" ? d.dy : 0), w: Math.max(rem * 220, f.w + (d?.mode === "size" ? d.dx : 0)), h: Math.max(rem * 80, f.h + (d?.mode === "size" ? d.dy : 0)) };
        return f.collapsed ? { ...r, h: frameHead } : r;
    };
    const movingWith = (n: GNode) => frameDrag?.mode === "move" && frameOf(n)?.id === frameDrag.id;
    const pos = (n: GNode) => (drag && (drag.id === n.id || drag.ids?.includes(n.id)) ? { x: n.x + drag.dx, y: n.y + drag.dy } : movingWith(n) ? { x: n.x + frameDrag!.dx, y: n.y + frameDrag!.dy } : { x: n.x, y: n.y });
    const portPos = (n: GNode, side: "in" | "out", id: string) => {
        const p = pos(n);
        const list = side === "in" ? kindDef(n.kind).inputs : kindDef(n.kind).outputs;
        const i = Math.max(0, list.findIndex((q) => q.id === id));
        return { x: side === "in" ? p.x : p.x + nodeW, y: p.y + headH + bodyH + i * portRow + portRow / 2 };
    };
    // Gaea's wires (the terrain editor's): a short level stub out of the port, one straight line, a
    // short stub into the port. `bez` is the point a share t along it by length (hit tests, labels).
    type Pt = { x: number; y: number };
    const wirePts = (a: Pt, b: Pt): Pt[] => { const stub = rem * 14; return [a, { x: a.x + stub, y: a.y }, { x: b.x - stub, y: b.y }, b]; };
    const curve = (a: Pt, b: Pt) => wirePts(a, b).map((p, i) => `${i ? "L" : "M"}${p.x},${p.y}`).join(" ");
    const bez = (a: Pt, b: Pt, t: number) => {
        const pts = wirePts(a, b);
        const lens = [0, 1, 2].map((i) => Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y));
        let d = t * (lens[0] + lens[1] + lens[2]);
        for (let i = 0; i < 3; i++) {
            if (d <= lens[i] || i === 2) { const f = lens[i] > 0 ? Math.min(1, d / lens[i]) : 0; return { x: pts[i].x + (pts[i + 1].x - pts[i].x) * f, y: pts[i].y + (pts[i + 1].y - pts[i].y) * f }; }
            d -= lens[i];
        }
        return b;
    };

    // --- Live labels on the wires ---
    const unitOf = (n: GNode): string => (n.kind === "measure" ? metricUnit(n.p?.metric ?? "") : "");
    const edgeLive = (e: GEdge): { text: string; on: boolean } | null => {
        const a = byId.get(e.from), b = byId.get(e.to);
        if (!a || !b) return null;
        const pt = portOf(a, "out", e.fromPort)?.type;
        if (pt === "lines") {
            const lv = b.kind === "gate" ? liveById.get(b.id) : undefined;
            return lv ? { text: `${lv.inScope} line${lv.inScope === 1 ? "" : "s"}`, on: lv.inScope > 0 } : null;
        }
        if (pt === "do") {
            const lv = liveById.get(a.id);
            if (!lv) return null;
            const n = e.fromPort === "else" ? lv.inScope - lv.firing : lv.firing;
            return { text: `${e.fromPort === "else" ? "else on" : "fires on"} ${n}`, on: n > 0 };
        }
        const nl = nodeLiveById.get(a.id);
        if (!nl || nl.count === 0) return null;
        if (pt === "bool") return nl.hasFocus ? { text: nl.focus ? "yes" : "no", on: !!nl.focus } : { text: `${nl.trueCount} of ${nl.count}`, on: nl.trueCount > 0 };
        const u = unitOf(a);
        const fmt = (v: number) => `${fmtNum(v)}${u === "%" ? "%" : u ? ` ${u}` : ""}`;
        return nl.hasFocus ? { text: fmt(nl.focus), on: true } : { text: nl.min === nl.max ? fmt(nl.min) : `${fmtNum(nl.min)}–${fmt(nl.max)}`, on: true };
    };

    // --- Hit tests (world coordinates) ---
    const nodeAt = (x: number, y: number) => [...graph.nodes].reverse().find((n) => { if (hidden.has(n.id)) return false; const p = pos(n); return x >= p.x && x <= p.x + nodeW && y >= p.y && y <= p.y + heightOf(n); });
    const portAt = (x: number, y: number): { node: GNode; side: "in" | "out"; port: PortDef } | null => {
        for (const n of graph.nodes) {
            if (hidden.has(n.id)) continue;
            for (const port of kindDef(n.kind).outputs) { const o = portPos(n, "out", port.id); if (Math.hypot(o.x - x, o.y - y) <= portR * 1.9) return { node: n, side: "out", port }; }
            for (const port of kindDef(n.kind).inputs) { const i = portPos(n, "in", port.id); if (Math.hypot(i.x - x, i.y - y) <= portR * 1.9) return { node: n, side: "in", port }; }
        }
        return null;
    };
    const edgeAt = (x: number, y: number) => {
        let best = -1, bestD = rem * 6 / view.k;
        graph.edges.forEach((e, k) => {
            const a = byId.get(e.from), b = byId.get(e.to);
            if (!a || !b || hidden.has(a.id) || hidden.has(b.id)) return;
            const pa = portPos(a, "out", e.fromPort), pb = portPos(b, "in", e.toPort);
            for (let t = 0; t <= 1; t += 1 / 24) { const p = bez(pa, pb, t); const d = Math.hypot(p.x - x, p.y - y); if (d < bestD) { bestD = d; best = k; } }
        });
        return best;
    };
    /** The input a dragged wire of a type would land on: the port under the pointer, else the first free matching input of the node under it. */
    const dropTarget = (x: number, y: number, type: PortType, from: string): { node: GNode; port: PortDef } | null => {
        const hit = portAt(x, y);
        if (hit && hit.side === "in" && hit.port.type === type && hit.node.id !== from) return { node: hit.node, port: hit.port };
        const n = nodeAt(x, y);
        if (!n || n.id === from) return null;
        const port = kindDef(n.kind).inputs.find((p) => p.type === type);
        return port ? { node: n, port } : null;
    };

    const listen = (move: (ev: MouseEvent) => void, up: (ev: MouseEvent) => void) => {
        const u = (ev: MouseEvent) => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", u); up(ev); };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", u);
    };

    const deleteNode = (id: string) => deleteNodes([id]);
    const deleteNodes = (ids: string[]) => {
        const gone = new Set(ids);
        commit({ ...graph, nodes: graph.nodes.filter((n) => !gone.has(n.id)), edges: graph.edges.filter((x) => !gone.has(x.from) && !gone.has(x.to)) });
        if (selected && gone.has(selected)) setSelected(null);
        setPicked((p) => p.filter((x) => !gone.has(x)));
    };

    const down = (e: React.MouseEvent) => {
        const box = (e.currentTarget as Element).getBoundingClientRect();
        const toW = (cx: number, cy: number) => ({ x: wx(cx - box.left), y: wy(cy - box.top) });
        const p = toW(e.clientX, e.clientY);
        const port = portAt(p.x, p.y);
        const node = port ? null : nodeAt(p.x, p.y);
        // A group is grabbed by its title bar (move it with its nodes), or its corner (resize).
        const fHit = port || node ? undefined : [...frames].reverse().map((f) => ({ f, r: frameRect(f) })).find(({ r }) =>
            p.x >= r.x && p.x <= r.x + r.w && ((p.y >= r.y && p.y <= r.y + frameHead) || (p.x >= r.x + r.w - rem * 16 && p.y >= r.y + r.h - rem * 16 && p.y <= r.y + r.h)));

        // Middle-drag or Alt + left-drag pans (left-drag on empty canvas is the selection box now).
        if (e.button === 1 || (e.button === 0 && e.altKey)) {
            e.preventDefault();
            const v0 = view;
            listen((ev) => setView({ ...v0, tx: v0.tx + ev.clientX - e.clientX, ty: v0.ty + ev.clientY - e.clientY }), () => { });
            return;
        }
        if (e.button === 2) {
            // On a picked node, right-click deletes the whole selection.
            if (node && picked.length > 1 && picked.includes(node.id)) { deleteNodes(picked); return; }
            if (node) { deleteNode(node.id); return; }
            if (fHit) { commit({ ...graph, frames: frames.filter((f) => f.id !== fHit.f.id) }); if (selFrame === fHit.f.id) setSelFrame(null); return; }
            const k = edgeAt(p.x, p.y);
            if (k >= 0) { commit({ ...graph, edges: graph.edges.filter((_, i) => i !== k) }); return; }
            openMenu(e.clientX - box.left, e.clientY - box.top);
            return;
        }
        if (e.button !== 0) return;
        e.preventDefault();
        setMenu(null);

        // Wiring: out of an output port, or pulled off an input to rewire.
        if (port) {
            let from = port.node.id, fromPort = port.port.id, type = port.port.type;
            let edges = graph.edges;
            if (port.side === "in") {
                const last = [...graph.edges].reverse().find((x) => x.to === port.node.id && x.toPort === port.port.id);
                if (!last) {
                    // An empty input: drag a wire backwards out of it — onto an output, or onto empty canvas for suggestions.
                    const to = port.node.id, toPort = port.port.id, ptype = port.port.type, multi = port.port.multi;
                    setRevWire({ to, toPort, type: ptype, x: p.x, y: p.y });
                    listen((ev) => { const q = toW(ev.clientX, ev.clientY); setRevWire({ to, toPort, type: ptype, x: q.x, y: q.y }); }, (ev) => {
                        setRevWire(null);
                        const q = toW(ev.clientX, ev.clientY);
                        const hit = portAt(q.x, q.y);
                        const n = hit ? hit.node : nodeAt(q.x, q.y);
                        const outp = hit && hit.side === "out" && hit.port.type === ptype ? hit.port : n ? kindDef(n.kind).outputs.find((o) => o.type === ptype) : undefined;
                        if (n && outp && n.id !== to) {
                            const cleaned = multi ? graph.edges : graph.edges.filter((x) => !(x.to === to && x.toPort === toPort));
                            commit({ ...graph, edges: [...cleaned, { from: n.id, fromPort: outp.id, to, toPort }] });
                        } else if (!n && Math.hypot(q.x - p.x, q.y - p.y) > rem * 20) {
                            setSuggest({ px: ev.clientX - box.left, py: ev.clientY - box.top, x: q.x, y: q.y, type: ptype, to: { id: to, port: toPort, kind: port.node.kind }, edges: graph.edges });
                        }
                    });
                    return;
                }
                from = last.from; fromPort = last.fromPort;
                type = portOf(byId.get(from)!, "out", fromPort)?.type ?? type;
                edges = graph.edges.filter((x) => x !== last);
                setGraph({ ...graph, edges });
            }
            setWire({ from, fromPort, x: p.x, y: p.y });
            listen((ev) => { const q = toW(ev.clientX, ev.clientY); setWire({ from, fromPort, x: q.x, y: q.y }); }, (ev) => {
                setWire(null);
                const q = toW(ev.clientX, ev.clientY);
                const t = dropTarget(q.x, q.y, type, from);
                if (t && !edges.some((x) => x.from === from && x.fromPort === fromPort && x.to === t.node.id && x.toPort === t.port.id)) {
                    // A single input takes one wire: a new one replaces the old.
                    const cleaned = t.port.multi ? edges : edges.filter((x) => !(x.to === t.node.id && x.toPort === t.port.id));
                    commit({ ...graph, edges: [...cleaned, { from, fromPort, to: t.node.id, toPort: t.port.id }] });
                } else if (!t && !nodeAt(q.x, q.y) && Math.hypot(q.x - p.x, q.y - p.y) > rem * 20) {
                    // Dropped on empty canvas: offer the likely next nodes, wired from here.
                    setSuggest({ px: ev.clientX - box.left, py: ev.clientY - box.top, x: q.x, y: q.y, type, from: { id: from, port: fromPort, kind: byId.get(from)!.kind }, edges });
                } else if (edges !== graph.edges) {
                    commit({ ...graph, edges });
                }
            });
            return;
        }

        if (fHit) {
            const f = fHit.f, r = fHit.r;
            const onHead = p.y <= r.y + frameHead;
            // The ▾ at the right of the title bar folds the group.
            if (onHead && p.x >= r.x + r.w - rem * 22) { commit({ ...graph, frames: frames.map((q) => (q.id === f.id ? { ...q, collapsed: !q.collapsed } : q)) }); return; }
            setSelFrame(f.id); setSelected(null);
            const mode = onHead ? "move" : "size";
            let dx = 0, dy = 0;
            listen((ev) => { dx = (ev.clientX - e.clientX) / view.k; dy = (ev.clientY - e.clientY) / view.k; setFrameDrag({ id: f.id, mode, dx, dy }); }, () => {
                setFrameDrag(null);
                if (Math.abs(dx) + Math.abs(dy) < 3) return;
                const members = new Set(membersOf(f).map((n) => n.id));
                commit({
                    ...graph,
                    nodes: mode === "move" ? graph.nodes.map((n) => (members.has(n.id) ? { ...n, x: Math.round(n.x + dx), y: Math.round(n.y + dy) } : n)) : graph.nodes,
                    frames: frames.map((q) => (q.id !== f.id ? q : mode === "move" ? { ...q, x: Math.round(q.x + dx), y: Math.round(q.y + dy) } : { ...q, w: Math.max(rem * 220, Math.round(q.w + dx)), h: Math.max(rem * 80, Math.round(q.h + dy)) })),
                });
            });
            return;
        }

        // A node: select it, and drag it — with the whole box selection when it is part of one.
        if (node) {
            setSelFrame(null);
            // Ctrl-click toggles the node in the selection, nothing else.
            if (e.ctrlKey) {
                const has = picked.includes(node.id);
                setPicked(has ? picked.filter((x) => x !== node.id) : [...picked, node.id]);
                setSelected(has ? null : node.id);
                return;
            }
            const group = picked.includes(node.id) ? picked : [node.id];
            if (!picked.includes(node.id)) setPicked([node.id]);
            setSelected(node.id);
            // The terrain editor's snapping: the node's left / centre / right and top / middle / bottom line up with
            // another node's within 8 screen px (a guide shows it), else it snaps to a 10-rem grid. Ctrl = free.
            const others = graph.nodes.filter((o) => !group.includes(o.id) && !hidden.has(o.id));
            const nh = heightOf(node);
            const snap = (raw: number, mine: number[], theirs: number[]) => {
                const tol = 8 / view.k;
                let best: { d: number; line: number } | null = null;
                for (const m of mine) for (const t of theirs) {
                    const d = t - (m + raw);
                    if (Math.abs(d) <= tol && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, line: t };
                }
                return best;
            };
            const xs = others.flatMap((o) => [o.x, o.x + nodeW / 2, o.x + nodeW]);
            const ys = others.flatMap((o) => { const h = heightOf(o); return [o.y, o.y + h / 2, o.y + h]; });
            let moved = false, dx = 0, dy = 0;
            listen((ev) => {
                dx = (ev.clientX - e.clientX) / view.k; dy = (ev.clientY - e.clientY) / view.k;
                if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
                if (!moved) return;
                let gx: number | undefined, gy: number | undefined;
                if (!ev.ctrlKey) {
                    const sxh = snap(dx, [node.x, node.x + nodeW / 2, node.x + nodeW], xs);
                    const syh = snap(dy, [node.y, node.y + nh / 2, node.y + nh], ys);
                    const grid = rem * 10;
                    if (sxh) { dx += sxh.d; gx = sxh.line; } else dx = Math.round((node.x + dx) / grid) * grid - node.x;
                    if (syh) { dy += syh.d; gy = syh.line; } else dy = Math.round((node.y + dy) / grid) * grid - node.y;
                }
                setGuides({ gx, gy });
                setDrag({ id: node.id, dx, dy, ids: group });
            }, () => {
                setDrag(null); setGuides({});
                if (moved) commit({ ...graph, nodes: graph.nodes.map((n) => (group.includes(n.id) ? { ...n, x: Math.round(n.x + dx), y: Math.round(n.y + dy) } : n)) });
            });
            return;
        }

        // Empty canvas: a selection box. Shift adds to the selection; a plain click clears it.
        setSelFrame(null);
        const base = e.shiftKey ? picked : [];
        if (!e.shiftKey) { setSelected(null); setPicked([]); }
        let box2 = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
        listen((ev) => { const q = toW(ev.clientX, ev.clientY); box2 = { ...box2, x1: q.x, y1: q.y }; setMarquee(box2); }, () => {
            setMarquee(null);
            const xa = Math.min(box2.x0, box2.x1), xb = Math.max(box2.x0, box2.x1);
            const ya = Math.min(box2.y0, box2.y1), yb = Math.max(box2.y0, box2.y1);
            if (xb - xa < 4 && yb - ya < 4) return;   // a click, not a box
            const hit = graph.nodes.filter((n) => {
                if (hidden.has(n.id)) return false;
                const q = pos(n);
                return q.x <= xb && q.x + nodeW >= xa && q.y <= yb && q.y + heightOf(n) >= ya;
            }).map((n) => n.id);
            const next = Array.from(new Set([...base, ...hit]));
            setPicked(next);
            setSelected(next.length ? next[next.length - 1] : null);
        });
    };

    // Keys (the terrain editor's): Delete removes the selection, Ctrl+Z / Ctrl+Y undo / redo, Ctrl+A picks all.
    // Ignored while typing in a text box.
    const overCanvas = useRef(false);
    const keyRef = useRef<(e: KeyboardEvent) => void>(() => { });
    keyRef.current = (e: KeyboardEvent) => {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
        // Only while the mouse is over the canvas: the listener is on the window, and the game has its own Delete / Ctrl+Z.
        if (!overCanvas.current) return;
        if (e.ctrlKey && e.code === "KeyZ") { e.preventDefault(); undo(); }
        else if (e.ctrlKey && e.code === "KeyY") { e.preventDefault(); redo(); }
        else if (e.ctrlKey && e.code === "KeyA") { e.preventDefault(); setPicked(graph.nodes.map((n) => n.id)); }
        else if (e.code === "Delete" && picked.length) { e.preventDefault(); deleteNodes(picked); }
    };
    useEffect(() => {
        const h = (e: KeyboardEvent) => keyRef.current(e);
        window.addEventListener("keydown", h);
        return () => window.removeEventListener("keydown", h);
    }, []);

    const move = (e: React.MouseEvent) => {
        if (drag || wire || menu) return;
        const box = (e.currentTarget as Element).getBoundingClientRect();
        const x = wx(e.clientX - box.left), y = wy(e.clientY - box.top);
        const n = nodeAt(x, y);
        setHoverNode(n?.id ?? null);
        setHoverEdge(n ? -1 : edgeAt(x, y));
    };

    // Wheel zooms around the pointer (native and capturing, or the panel's Scrollable takes it).
    const viewRef = useRef(view);
    viewRef.current = view;
    useEffect(() => {
        const el = host.current;
        if (!el) return;
        const wheel = (e: WheelEvent) => {
            const svg = el.querySelector("svg");
            if (!svg) return;
            e.preventDefault(); e.stopPropagation();
            const b = svg.getBoundingClientRect();
            const v = viewRef.current;
            const k = Math.min(2, Math.max(0.3, v.k * (e.deltaY > 0 ? 0.88 : 1.14)));
            const px = e.clientX - b.left, py = e.clientY - b.top;
            setView({ k, tx: px - ((px - v.tx) / v.k) * k, ty: py - ((py - v.ty) / v.k) * k });
        };
        el.addEventListener("wheel", wheel, { passive: false, capture: true } as AddEventListenerOptions);
        return () => el.removeEventListener("wheel", wheel, { capture: true } as EventListenerOptions);
    }, [host.current]);

    // --- Adding nodes ---
    const openMenu = (px: number, py: number) => setMenu({ px, py, x: Math.round(wx(px)), y: Math.round(wy(py)) });
    const centre = () => ({ x: Math.round(wx(width / 2) - nodeW / 2), y: Math.round(wy(height / 3)) });
    const add = (kind: Kind, at?: { x: number; y: number }) => {
        const c = at ?? centre();
        const base = newRule(typeSel);
        const n: GNode = { id: uid(), kind, x: c.x, y: c.y, d: kind === "cond" ? { ...base, trigger: RuleTrigger.PeakLoadAbove, threshold: 0.8 } : base, p: { ...(DEFAULTS[kind] ?? {}) } };
        commit({ ...graph, nodes: [...graph.nodes, n] });
        setSelected(n.id);
        setMenu(null);
    };
    /** A whole rule, already wired: Lines and a Measure → Compare → Rule → Alert. */
    const addRule = (at?: { x: number; y: number }) => {
        const c = at ?? centre();
        const base = newRule(typeSel);
        const scope: GNode = { id: uid(), kind: "scope", x: c.x - rem * 250, y: c.y - rem * 70, d: base, p: { group: "" } };
        const measure: GNode = { id: uid(), kind: "measure", x: c.x - rem * 250, y: c.y + rem * 30, d: base, p: { metric: "loadNow", hour: 8 } };
        const compare: GNode = { id: uid(), kind: "compare", x: c.x, y: c.y + rem * 30, d: base, p: { op: "gt", value: 85, value2: 100 } };
        const gate: GNode = { id: base.id, kind: "gate", x: c.x + rem * 250, y: c.y - rem * 20, d: { ...base, name: "Crowded line" }, p: { mode: "while", cooldown: 0 } };
        const act: GNode = { id: uid(), kind: "addVehicles", x: c.x + rem * 500, y: c.y - rem * 20, d: base, p: { value: 1 } };
        commit({
            ...graph,
            nodes: [...graph.nodes, scope, measure, compare, gate, act],
            edges: [...graph.edges,
                { from: scope.id, fromPort: "out", to: gate.id, toPort: "lines" },
                { from: measure.id, fromPort: "out", to: compare.id, toPort: "a" },
                { from: compare.id, fromPort: "out", to: gate.id, toPort: "in" },
                { from: gate.id, fromPort: "then", to: act.id, toPort: "do" }],
        });
        setSelected(gate.id);
        setMenu(null);
    };
    /** Lays the graph out again, one row per rule, rules of a group kept together and the group refitted round them. */
    /** Drops a worked example in: nodes on a grid (col × 250, row × 95 rem) round the point, wired by key. */
    const addExample = (ex: Example, at?: { x: number; y: number }) => {
        const c = at ?? centre();
        const base = newRule(typeSel);
        const ids = new Map<string, string>();
        const nodes: GNode[] = Object.entries(ex.nodes).map(([key, [kind, col, row, p, d]]) => {
            const id = uid();
            ids.set(key, id);
            return {
                id, kind, x: Math.round(c.x + col * rem * 250), y: Math.round(c.y + row * rem * 95),
                d: { ...base, ...(kind === "gate" ? { id, name: ex.title } : {}), ...(d ?? {}) },
                p: { ...(DEFAULTS[kind] ?? {}), ...(p ?? {}) },
            };
        });
        const edges = ex.edges.map(([from, fromPort, to, toPort]) => ({ from: ids.get(from)!, fromPort, to: ids.get(to)!, toPort }));
        commit({ ...graph, nodes: [...graph.nodes, ...nodes], edges: [...graph.edges, ...edges] });
        setSelected(ids.get(Object.keys(ex.nodes).find((k) => ex.nodes[k][0] === "gate") ?? "") ?? null);
        setMenu(null);
    };
    const tidy = () => {
        const rules = compile(graph).rules;
        const groupOf = new Map(rules.map((r) => { const gate = byId.get(r.id); return [r.id, gate ? frameOf(gate)?.id ?? "" : ""]; }));
        const order = ["", ...frames.map((f) => f.id)];
        const sorted = [...rules].sort((a, b) => order.indexOf(groupOf.get(a.id) ?? "") - order.indexOf(groupOf.get(b.id) ?? ""));
        const gr = fromRules(sorted, rowH);
        // Each node follows its rule (the component its gate is in).
        const ruleOfNode = new Map<string, string>();
        for (const r of sorted) {
            const stack = [r.id];
            while (stack.length) {
                const id = stack.pop()!;
                if (ruleOfNode.has(id)) continue;
                ruleOfNode.set(id, r.id);
                for (const e of gr.edges) { if (e.from === id) stack.push(e.to); if (e.to === id) stack.push(e.from); }
            }
        }
        let shiftY = 0;
        const out: Frame[] = [];
        const nodes = [...gr.nodes];
        for (const f of frames) {
            const mine = nodes.filter((n) => groupOf.get(ruleOfNode.get(n.id) ?? "") === f.id);
            if (!mine.length) { out.push(f); continue; }
            mine.forEach((n) => { n.y += shiftY; });
            const x0 = Math.min(...mine.map((n) => n.x)) - rem * 20, y0 = Math.min(...mine.map((n) => n.y)) - frameHead - rem * 12;
            const x1 = Math.max(...mine.map((n) => n.x + nodeW)) + rem * 20, y1 = Math.max(...mine.map((n) => n.y + heightOf(n))) + rem * 16;
            out.push({ ...f, x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
            shiftY += frameHead + rem * 30;
            nodes.filter((n) => !mine.includes(n) && n.y >= y0).forEach((n) => { n.y += frameHead + rem * 30; });
        }
        commit({ nodes, edges: gr.edges, frames: out });
    };
    /** A new group: round the selected node's whole rule, else an empty frame in view. */
    /** A frame name no other frame has (a folder each, so names must differ). */
    const uniqueName = (want: string, except?: string) => {
        const taken = new Set(frames.filter((f) => f.id !== except).map((f) => f.name.toLowerCase()));
        let n = want.trim() || "Folder";
        for (let k = 2; taken.has(n.toLowerCase()) || n.toLowerCase() === UNSORTED.toLowerCase(); k++) n = `${want.trim() || "Folder"} ${k}`;
        return n;
    };
    const addFrame = (empty = false) => {
        const seed = !empty && selected ? byId.get(selected) : undefined;
        const id = uid();
        let r = { ...centre(), w: rem * 700, h: rem * 300 };
        if (seed) {
            const seen = new Set<string>([seed.id]);
            const stack = [seed.id];
            while (stack.length) { const cur = stack.pop()!; for (const e of graph.edges) for (const [a, b] of [[e.from, e.to], [e.to, e.from]]) if (a === cur && !seen.has(b)) { seen.add(b); stack.push(b); } }
            const ns = graph.nodes.filter((n) => seen.has(n.id));
            const x0 = Math.min(...ns.map((n) => n.x)) - rem * 20, y0 = Math.min(...ns.map((n) => n.y)) - frameHead - rem * 12;
            r = { x: x0, y: y0, w: Math.max(...ns.map((n) => n.x + nodeW)) + rem * 20 - x0, h: Math.max(...ns.map((n) => n.y + heightOf(n))) + rem * 16 - y0 };
        }
        commit({ ...graph, frames: [...frames, { id, name: uniqueName(`Folder ${frames.length + 1}`), color: frames.length % FRAME_COLOURS.length, ...r }] });
        setSelFrame(id); setSelected(null);
    };
    const patchFrame = (id: string, p: Partial<Frame>) => commit({ ...graph, frames: frames.map((f) => (f.id === id ? { ...f, ...p } : f)) });
    /** Switches every rule of a group on or off (null = the ungrouped rules). */
    const setGroupEnabled = (fid: string | null, on: boolean) => commit({
        ...graph, nodes: graph.nodes.map((n) => (n.kind === "gate" && (frameOf(n)?.id ?? null) === fid ? { ...n, d: { ...n.d, enabled: on } } : n)),
    });
    /** Puts a node in the middle of the canvas. */
    const centreOn = (n: GNode) => setView((v) => ({ ...v, tx: width / 2 - (n.x + nodeW / 2) * v.k, ty: height / 3 - n.y * v.k }));

    // --- The inspector ---
    const sel = selected ? byId.get(selected) : undefined;
    const patchSel = (d: Partial<Rule>, extra?: Partial<GNode>) => sel && commit({ ...graph, nodes: graph.nodes.map((n) => (n.id === sel.id ? { ...n, ...extra, d: { ...n.d, ...d } } : n)) });
    const patchP = (p: Params) => sel && commit({ ...graph, nodes: graph.nodes.map((n) => (n.id === sel.id ? { ...n, p: { ...(n.p ?? {}), ...p } } : n)) });
    const scopeOfGate = (gid: string) => graph.edges.filter((e) => e.to === gid && e.toPort === "lines").map((e) => byId.get(e.from)).find((n) => n?.kind === "scope");
    const scopeFor = (n: GNode): GNode | undefined => {
        if (n.kind === "scope") return n;
        if (n.kind === "gate") return scopeOfGate(n.id);
        const gate = graph.edges.filter((e) => e.to === n.id).map((e) => byId.get(e.from)).find((x) => x?.kind === "gate");
        return gate ? scopeOfGate(gate.id) : undefined;
    };
    const selScope = sel ? scopeFor(sel) : undefined;
    const selRule: Rule | undefined = sel ? { ...sel.d, type: selScope?.d.type ?? sel.d.type, cargo: selScope?.d.cargo ?? sel.d.cargo } : undefined;
    const selLive = sel?.kind === "gate" ? liveById.get(sel.id) : undefined;
    const selP = sel?.p ?? {};
    const ruleNumber = (gid: string) => compiled.rules.findIndex((r) => r.id === gid) + 1;

    const hovered = hoverNode ? byId.get(hoverNode) : undefined;
    const hoverText = hovered ? (() => {
        const [a, b] = summary(hovered);
        const lv = hovered.kind === "gate" ? liveById.get(hovered.id) : undefined;
        const problem = hovered.kind === "gate" ? compiled.problems.get(hovered.id) : undefined;
        return { title: `${kindDef(hovered.kind).title}: ${a}`, lines: [b, ...(lv ? [`${lv.inScope} in scope · fires on ${lv.firing}${lv.active ? ` · holding ${lv.active}` : ""}${lv.sinceApplied >= 0 ? ` · changed ${lv.lastApplied} line(s) ${Math.round(framesToMinutes(lv.sinceApplied))} min ago` : ""}`] : []), ...(problem ? [problem] : [])].filter(Boolean) };
    })() : null;

    const familyCls = (k: Kind) => ({ input: g.kInput, logic: g.kLogic, math: g.kMath, gate: g.kGate, action: g.kAction }[kindDef(k).family]);
    const portCls = (t: PortType) => ({ lines: g.pLines, bool: g.pBool, num: g.pNum, do: g.pDo }[t]);
    const wireCls = (t: PortType | undefined) => (t ? { lines: g.wLines, bool: g.wBool, num: g.wNum, do: g.wDo }[t] : g.wire);

    /** A rule's nodes: everything wired to its Rule node, walking both ways but not through another Rule node. */
    const ruleMembers = (gid: string) => {
        const seen = new Set([gid]), todo = [gid];
        while (todo.length) {
            const id = todo.pop()!;
            for (const e of graph.edges) {
                const other = e.from === id ? e.to : e.to === id ? e.from : null;
                if (!other || seen.has(other)) continue;
                seen.add(other);
                if (byId.get(other)?.kind !== "gate") todo.push(other);
            }
        }
        return graph.nodes.filter((x) => seen.has(x.id) && !(x.kind === "gate" && x.id !== gid));
    };

    // Library entries (the add menu's, without the examples).
    const LIBRARY: { kind: Kind; title: string; desc: string }[] = [
        { kind: "scope", title: "Lines", desc: "Type, name, group" },
        { kind: "measure", title: "Measure", desc: "Load, wait, fleet, money…" },
        { kind: "flag", title: "Flag", desc: "Short of vehicles, new line…" },
        { kind: "window", title: "Time window", desc: "Yes between two hours" },
        { kind: "cond", title: "Condition", desc: "A classic trigger" },
        { kind: "gate", title: "Rule", desc: "When / While, Then / Else" },
        { kind: "compare", title: "Compare", desc: "A number against a value" },
        { kind: "and", title: "AND", desc: "All inputs yes" },
        { kind: "or", title: "OR", desc: "Any input yes" },
        { kind: "not", title: "NOT", desc: "The opposite" },
        { kind: "for", title: "For…", desc: "Held for N hours" },
        { kind: "hyst", title: "Hysteresis", desc: "On above, off below" },
        { kind: "math", title: "Math", desc: "a + − × ÷ min max b" },
        { kind: "clamp", title: "Clamp", desc: "Keep a number in range" },
        { kind: "setFleet", title: "Set fleet", desc: "N vehicles, or wired" },
        { kind: "addVehicles", title: "Add vehicles", desc: "± N, once per firing" },
        { kind: "setHeadway", title: "Set headway", desc: "Every N min, all day" },
        { kind: "switchPlan", title: "Switch plan", desc: "A saved plan" },
        ...CLASSIC_ACTIONS.map((k) => ({ kind: k, title: kindDef(k).title, desc: classicDesc[k] })),
    ];
    /** Library press: a click adds at the canvas centre; a drag (a label follows the pointer) drops it where the mouse
        is let go over the canvas, and is cancelled anywhere else. */
    const libDown = (e: React.MouseEvent, title: string, col: string, place: (at: { x: number; y: number }) => void) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const x0 = e.clientX, y0 = e.clientY;
        let dragged = false;
        const move = (ev: MouseEvent) => {
            if (!dragged && Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) > 6) dragged = true;
            if (dragged) setLibGhost({ x: ev.clientX, y: ev.clientY, title, col });
        };
        const up = (ev: MouseEvent) => {
            window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up);
            setLibGhost(null);
            const box = host.current?.getBoundingClientRect();
            if (!dragged) place({ x: Math.round(wx(width / 2) - nodeW / 2), y: Math.round(wy(height / 3)) });
            else if (box && ev.clientX >= box.left && ev.clientX <= box.right && ev.clientY >= box.top && ev.clientY <= box.bottom)
                place({ x: Math.round(wx(ev.clientX - box.left) - nodeW / 2), y: Math.round(wy(ev.clientY - box.top) - headH / 2) });
        };
        window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
    };
    /** Fit every visible node in view. */
    const fitAll = () => {
        const ns = graph.nodes.filter((n) => !hidden.has(n.id));
        if (!ns.length || !width) return;
        const x0 = Math.min(...ns.map((n) => n.x)), y0 = Math.min(...ns.map((n) => n.y));
        const x1 = Math.max(...ns.map((n) => n.x + nodeW)), y1 = Math.max(...ns.map((n) => n.y + heightOf(n)));
        const k = Math.max(0.25, Math.min(1.5, Math.min((width - rem * 40) / (x1 - x0), (height - rem * 40) / (y1 - y0))));
        setView({ k, tx: width / 2 - ((x0 + x1) / 2) * k, ty: height / 2 - ((y0 + y1) / 2) * k });
    };

    /** Adds a suggested node at the drop point, wired to the port the wire came from. */
    const addSuggested = (kind: Kind) => {
        if (!suggest) return;
        const def = kindDef(kind), base = newRule(typeSel);
        const n: GNode = {
            id: uid(), kind, x: Math.round(suggest.from ? suggest.x + rem * 12 : suggest.x - nodeW - rem * 12), y: Math.round(suggest.y - headH - bodyH),
            d: kind === "cond" ? { ...base, trigger: RuleTrigger.PeakLoadAbove, threshold: 0.8 } : base, p: { ...(DEFAULTS[kind] ?? {}) },
        };
        let edge: GEdge | null = null, edges = suggest.edges;
        if (suggest.from) {
            // A number into an action goes to its value, not its first port.
            const inp = def.inputs.find((q) => q.type === suggest.type && q.id === "value") ?? def.inputs.find((q) => q.type === suggest.type);
            if (inp) edge = { from: suggest.from.id, fromPort: suggest.from.port, to: n.id, toPort: inp.id };
        } else if (suggest.to) {
            const into = byId.get(suggest.to.id);
            if (!(into && portOf(into, "in", suggest.to.port)?.multi)) edges = edges.filter((x) => !(x.to === suggest.to!.id && x.toPort === suggest.to!.port));
            const outp = def.outputs.find((q) => q.type === suggest.type);
            if (outp) edge = { from: n.id, fromPort: outp.id, to: suggest.to.id, toPort: suggest.to.port };
        }
        commit({ ...graph, nodes: [...graph.nodes, n], edges: edge ? [...edges, edge] : edges });
        setSelected(n.id); setPicked([n.id]); setSuggest(null);
    };
    /** Closing without a pick: a wire pulled off an input stays removed, as a plain drop would. */
    const closeSuggest = () => { if (suggest && suggest.edges !== graph.edges) commit({ ...graph, edges: suggest.edges }); setSuggest(null); };

    const outlinePane = () => {
                // The outline: every group with its rules, then the ungrouped ones; filter by name.
                const q = search.trim().toLowerCase();
                const gates = graph.nodes.filter((n) => n.kind === "gate").sort((a, b) => a.y - b.y || a.x - b.x);
                const match = (n: GNode) => !q || (n.d.name ?? "").toLowerCase().includes(q);
                const sections: { f: Frame | null; rules: GNode[] }[] = [
                    ...frames.map((f) => ({ f, rules: gates.filter((n) => frameOf(n)?.id === f.id) })),
                    { f: null, rules: gates.filter((n) => !frameOf(n)) },
                ];
                const Rule = ({ n }: { n: GNode }) => {
                    const lv = liveById.get(n.id);
                    const open = !!expanded[n.id];
                    return (
                        <>
                        <div className={classNames(g.olRule, n.id === selected && g.olSel)} onClick={() => { setSelected(n.id); setSelFrame(null); const f = frameOf(n); if (f?.collapsed) patchFrame(f.id, { collapsed: false }); centreOn(n); }}>
                            <vanilla.Checkbox checked={n.d.enabled} onChange={() => commit({ ...graph, nodes: graph.nodes.map((x) => (x.id === n.id ? { ...x, d: { ...x.d, enabled: !x.d.enabled } } : x)) })} />
                            <span className={n.d.enabled ? g.olName : g.olNameOff}>{`${ruleNumber(n.id)}. ${n.d.name || "Unnamed rule"}`}</span>
                            {lv && lv.firing > 0 && <span className={g.olFire}>{`${lv.firing}`}</span>}
                            {compiled.problems.has(n.id) && <span className={g.olWarn}>!</span>}
                            <span className={g.olFold} onClick={(ev) => { ev.stopPropagation(); setExpanded({ ...expanded, [n.id]: !open }); }}>{open ? "▾" : "▸"}</span>
                        </div>
                        {/* Expanded: the rule's own nodes (its connected part, not crossing other rules). */}
                        {open && ruleMembers(n.id).filter((m) => m.id !== n.id).map((m) => (
                            <div key={m.id} className={classNames(g.olNode, m.id === selected && g.olSel)}
                                onClick={() => { setSelected(m.id); setPicked([m.id]); setSelFrame(null); centreOn(m); }}>
                                <div className={g.libSw} style={{ backgroundColor: FAMILY_COLOURS[kindDef(m.kind).family] }} />
                                <span className={g.olName}>{`${kindDef(m.kind).title}: ${clip(summary(m)[0], 24)}`}</span>
                            </div>
                        ))}
                        </>
                    );
                };
                return (
                    <div className={g.outline}>
                        <div className={g.olBar}>
                            <FlatButton onClick={() => { setSelected(null); addFrame(true); }} tooltip="A new folder (a group frame on the canvas); drag rules into it">+ Folder</FlatButton>
                            <FlatButton onClick={() => openRuleFolder()} tooltip={`Open the rules folder in Explorer: ${library.root || "ModsData/TransitPlanner/Rules"}. One file per rule; copy files in to share rules, then Rescan.`}>Open</FlatButton>
                            <FlatButton onClick={rescan} tooltip="Read the rules folder again (after adding, moving or editing files by hand)">Rescan</FlatButton>
                        </div>
                        <div className={g.olSearch}><TextCommit value={search} placeholder="Find a rule…" onCommit={setSearch} /></div>
                        <Scrollable vertical className={g.olScroll}>
                            {sections.filter((s) => s.f || s.rules.length).map((s) => {
                                const shown = s.rules.filter(match);
                                if (q && !shown.length) return null;
                                const on = s.rules.filter((n) => n.d.enabled).length;
                                const col = s.f ? FRAME_COLOURS[s.f.color % FRAME_COLOURS.length][1] : "rgba(255,255,255,0.4)";
                                return (
                                    <div key={s.f?.id ?? "-"} className={g.olGroup}>
                                        <div className={classNames(g.olHead, s.f && s.f.id === selFrame && g.olSel)}
                                            onClick={() => { if (!s.f) return; setSelFrame(s.f.id); setSelected(null); setView((v) => ({ ...v, tx: width / 2 - (s.f!.x + s.f!.w / 2) * v.k, ty: rem * 30 - s.f!.y * v.k })); }}>
                                            <vanilla.Checkbox checked={on > 0} onChange={() => setGroupEnabled(s.f?.id ?? null, on === 0)} />
                                            <div className={g.olSw} style={{ backgroundColor: col }} />
                                            <span className={g.olHeadName}>{s.f ? s.f.name : "Ungrouped"}</span>
                                            <span className={g.olCount}>{`${on}/${s.rules.length}`}</span>
                                            {s.f && <span className={g.olFold} onClick={(ev) => { ev.stopPropagation(); patchFrame(s.f!.id, { collapsed: !s.f!.collapsed }); }}>{s.f.collapsed ? "▸" : "▾"}</span>}
                                        </div>
                                        {shown.map((n) => <Rule key={n.id} n={n} />)}
                                        {s.f && s.rules.length === 0 && <div className={g.olEmpty}>Drag rules into the frame</div>}
                                    </div>
                                );
                            })}
                            {gates.length === 0 && <div className={g.olEmpty}>No rules yet</div>}
                        </Scrollable>
                    </div>
                );
    };

    return (
        <div className={g.layout}>
            {outline && (
                <div className={g.leftPane} style={{ width: `${leftW}rem` }}>
                    {leftTab === "nodes" ? (
                        // The terrain editor's node library: a foldable section per family, its nodes as buttons two to a
                        // row with the name in the family colour (what each does on hover). Click adds at the canvas
                        // centre; drag drops it where the mouse is let go (a label follows the pointer).
                        <Scrollable vertical trackVisibility="scrollable" className={g.libScroll}>
                            {[...FAMILY_TITLES.map(([fam, label]) => ({ fam, label, items: LIBRARY.filter((it) => kindDef(it.kind).family === fam).map((it) => ({ key: it.kind as string, title: it.title, desc: it.desc, kind: it.kind as Kind | null, ex: null as (typeof EXAMPLES)[number] | null })) })),
                              { fam: "examples", label: "Examples", items: EXAMPLES.map((ex) => ({ key: ex.title, title: ex.title, desc: ex.desc, kind: null as Kind | null, ex })) }]
                                .filter((sec) => sec.items.length).map((sec) => {
                                    const closed = !!libFolded[sec.fam];
                                    const col = FAMILY_COLOURS[sec.fam] ?? FAMILY_COLOURS.gate;
                                    const rows: (typeof sec.items)[] = [];
                                    for (let i = 0; i < sec.items.length; i += 2) rows.push(sec.items.slice(i, i + 2));
                                    return (
                                        <div key={sec.fam} className={g.libSection}>
                                            <div className={g.libHead} onClick={() => setLibFolded({ ...libFolded, [sec.fam]: !closed })}>
                                                <div className={g.libArrow}><Chevron open={!closed} /></div>
                                                {sec.label}
                                            </div>
                                            {!closed && rows.map((row, r) => (
                                                <div key={r} className={g.libRow}>
                                                    {row.map((it) => (
                                                        <Tooltip key={it.key} tooltip={it.desc} direction="right">
                                                            <div className={g.libItem} style={{ color: col }}
                                                                onMouseDown={(e) => libDown(e, it.title, col, (at) => (it.kind ? add(it.kind, at) : addExample(it.ex!, at)))}>
                                                                {it.title}
                                                            </div>
                                                        </Tooltip>
                                                    ))}
                                                    {row.length === 1 && <div className={g.libItemGap} />}
                                                </div>
                                            ))}
                                        </div>
                                    );
                                })}
                        </Scrollable>
                    ) : outlinePane()}
                    {/* Tabs at the bottom, as in the terrain editor. */}
                    <div className={g.paneTabs}>
                        {([["nodes", "Nodes"], ["outline", "Outline"]] as const).map(([id, label]) => (
                            <div key={id} className={leftTab === id ? g.paneTabOn : g.paneTab} onClick={() => setLeftTab(id)}>{label}</div>
                        ))}
                    </div>
                    {libGhost && <div className={g.libGhost} style={{ left: `${libGhost.x + 12}px`, top: `${libGhost.y + 8}px`, color: libGhost.col }}>{libGhost.title}</div>}
                </div>
            )}
            {outline && <Splitter width={leftW} min={170} max={480} sign={1} onResize={setLeftW} />}
            <div className={g.canvasCol}>
                <div className={g.toolbar}>
                    <FlatButton selected={outline} onClick={() => setOutline(!outline)} tooltip="The node library and the outline beside the canvas">Side pane</FlatButton>
                    <span className={g.spacer} />
                    <span className={g.counts}>{`${compiled.rules.length} rule${compiled.rules.length === 1 ? "" : "s"}${picked.length > 1 ? ` · ${picked.length} nodes picked` : ""} · ${Math.round(view.k * 100)}%`}</span>
                    <HelpButton section="rules.graph" inline />
                </div>
                <div className={g.canvas} ref={host} onMouseEnter={() => { overCanvas.current = true; }} onMouseLeave={() => { overCanvas.current = false; }} onContextMenu={(e) => e.preventDefault()}>
                    {width > 0 && (
                        <svg width={width} height={height} onMouseDown={down} onMouseMove={move} onMouseLeave={() => { setHoverNode(null); setHoverEdge(-1); }}>
                            {/* The terrain editor's grid: minor lines on the 10-rem snap step (dropped when they would
                                crowd), major every fifth, drawn in screen space so line widths stay crisp. */}
                            {(() => {
                                const step = rem * 10 * (view.k < 0.6 ? 5 : 1), px = step * view.k;
                                let minor = "", major = "";
                                const i0 = Math.floor(wx(0) / step), i1 = Math.ceil(wx(width) / step);
                                const j0 = Math.floor(wy(0) / step), j1 = Math.ceil(wy(height) / step);
                                for (let i = i0; i <= i1; i++) { const x = Math.round(i * px + view.tx) + 0.5; const s = `M${x},0V${height}`; if (i % 5 === 0) major += s; else if (px >= 6) minor += s; }
                                for (let j = j0; j <= j1; j++) { const y = Math.round(j * px + view.ty) + 0.5; const s = `M0,${y}H${width}`; if (j % 5 === 0) major += s; else if (px >= 6) minor += s; }
                                return <>{minor && <path d={minor} className={g.gridMinor} />}<path d={major} className={g.gridMajor} /></>;
                            })()}
                            <g transform={`matrix(${view.k} 0 0 ${view.k} ${view.tx} ${view.ty})`}>

                                {/* Groups, behind everything: a tinted frame with a title bar (drag it to move the
                                    group with its nodes, the corner to resize, ▾ to fold it). */}
                                {frames.map((f) => {
                                    const r = frameRect(f), [fill, edge] = FRAME_COLOURS[f.color % FRAME_COLOURS.length];
                                    const gates = membersOf(f).filter((n) => n.kind === "gate");
                                    const on = gates.filter((n) => n.d.enabled).length;
                                    return (
                                        <g key={f.id}>
                                            <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={rem * 8} fill={fill} stroke={edge} strokeWidth={f.id === selFrame ? 2.5 : 1} strokeDasharray={f.collapsed ? undefined : "6 4"} />
                                            <rect x={r.x} y={r.y} width={r.w} height={frameHead} rx={rem * 8} fill={edge} opacity={0.35} />
                                            <text x={r.x + rem * 10} y={r.y + rem * 15} className={g.frameTitle}>{`${f.name}  ·  ${gates.length} rule${gates.length === 1 ? "" : "s"}${gates.length && on < gates.length ? `, ${gates.length - on} off` : ""}`}</text>
                                            <text x={r.x + r.w - rem * 12} y={r.y + rem * 15} textAnchor="end" className={g.frameTitle}>{f.collapsed ? "▸" : "▾"}</text>
                                            {!f.collapsed && <path d={`M${r.x + r.w - rem * 4},${r.y + r.h - rem * 14} L${r.x + r.w - rem * 4},${r.y + r.h - rem * 4} L${r.x + r.w - rem * 14},${r.y + r.h - rem * 4}`} fill="none" stroke={edge} strokeWidth={2} />}
                                        </g>
                                    );
                                })}

                                {/* Wires, typed by colour, with this tick's values. */}
                                {graph.edges.map((e, k) => {
                                    const a = byId.get(e.from), b = byId.get(e.to);
                                    if (!a || !b || hidden.has(a.id) || hidden.has(b.id)) return null;
                                    const pa = portPos(a, "out", e.fromPort), pb = portPos(b, "in", e.toPort);
                                    const type = portOf(a, "out", e.fromPort)?.type;
                                    const lv = edgeLive(e);
                                    const mid = bez(pa, pb, 0.5);
                                    return (
                                        <g key={`e${k}`}>
                                            <path d={curve(pa, pb)} className={k === hoverEdge ? g.wireHot : wireCls(type)} />
                                            {lv?.on && <path d={curve(pa, pb)} className={g.flow} />}
                                            {lv && (
                                                <g>
                                                    <rect x={mid.x - rem * (lv.text.length * 2.9 + 6)} y={mid.y - rem * 8} width={rem * (lv.text.length * 5.8 + 12)} height={rem * 15} rx={rem * 7} className={lv.on ? g.chipOn : g.chip} />
                                                    <text x={mid.x} y={mid.y + rem * 3.5} textAnchor="middle" className={lv.on ? g.chipTextOn : g.chipText}>{lv.text}</text>
                                                </g>
                                            )}
                                        </g>
                                    );
                                })}
                                {wire && (() => {
                                    const a = byId.get(wire.from);
                                    return a ? <path d={curve(portPos(a, "out", wire.fromPort), { x: wire.x, y: wire.y })} className={g.wireDrag} /> : null;
                                })()}
                                {revWire && (() => {
                                    const b = byId.get(revWire.to);
                                    return b ? <path d={curve({ x: revWire.x, y: revWire.y }, portPos(b, "in", revWire.toPort))} className={g.wireDrag} /> : null;
                                })()}

                                {/* Nodes, as the terrain editor's cards: a dark body outlined in the family colour, the
                                    title in that colour over a hairline, round port dots on the edges. Zoomed out
                                    (far), only the card and a larger title are drawn. */}
                                {graph.nodes.filter((n) => !hidden.has(n.id)).map((n) => {
                                    const p = pos(n), def = kindDef(n.kind), h = heightOf(n);
                                    const [a, b] = summary(n);
                                    const lv = n.kind === "gate" ? liveById.get(n.id) : undefined;
                                    const recentFire = lv && lv.sinceApplied >= 0 && framesToMinutes(lv.sinceApplied) < 15;
                                    const problem = n.kind === "gate" ? compiled.problems.get(n.id) : undefined;
                                    const off = n.kind === "gate" && !n.d.enabled;
                                    const num = n.kind === "gate" ? ruleNumber(n.id) : 0;
                                    const col = FAMILY_COLOURS[def.family];
                                    const isSel = n.id === selected || picked.includes(n.id);
                                    const far = view.k < 0.55;
                                    const title = num > 0 ? `${def.title} ${num}` : def.title;
                                    return (
                                        <g key={n.id} className={off ? g.nodeOff : undefined}>
                                            {recentFire && <rect x={p.x - rem * 5} y={p.y - rem * 5} width={nodeW + rem * 10} height={h + rem * 10} rx={rem * 10} className={g.glow} />}
                                            {isSel && <rect x={p.x - rem * 3} y={p.y - rem * 3} width={nodeW + rem * 6} height={h + rem * 6} rx={rem * 8} fill="none" stroke="rgba(255,255,255,0.85)" strokeWidth={1.5 / view.k} />}
                                            <rect x={p.x} y={p.y} width={nodeW} height={h} rx={rem * 5} className={n.id === hoverNode ? g.cardHot : g.card} stroke={col} strokeWidth={(isSel ? 2 : 1.25) / view.k} />
                                            {far ? (
                                                <text x={p.x + nodeW / 2} y={p.y + h / 2 + rem * 9} textAnchor="middle" className={g.cardTitleFar} fill={col}>{clip(n.kind === "gate" && n.d.name ? n.d.name : title, 14)}</text>
                                            ) : (
                                                <>
                                                    <text x={p.x + rem * 8} y={p.y + rem * 13} className={g.cardTitle} fill={col}>{title}</text>
                                                    {n.kind === "gate" && <text x={p.x + nodeW - rem * 8} y={p.y + rem * 13} textAnchor="end" className={g.cardTag}>{`${(n.p?.mode ?? "when").toUpperCase()} · ${n.d.any ? "ANY" : "ALL"}`}</text>}
                                                    {n.kind === "cond" && n.not && <text x={p.x + nodeW - rem * 8} y={p.y + rem * 13} textAnchor="end" className={g.cardTag}>NOT</text>}
                                                    <path d={`M${p.x + rem * 6},${p.y + headH}H${p.x + nodeW - rem * 6}`} stroke={col} strokeOpacity={0.35} strokeWidth={1 / view.k} />
                                                    <text x={p.x + rem * 8} y={p.y + headH + rem * 13} className={g.nodeMain}>{clip(a, 27)}</text>
                                                    <text x={p.x + rem * 8} y={p.y + headH + rem * 26} className={problem ? g.nodeWarn : g.nodeSub}>{clip(problem ?? (lv ? `fires on ${lv.firing} of ${lv.inScope}${lv.active ? ` · holding ${lv.active}` : ""}` : b), 34)}</text>
                                                </>
                                            )}
                                            {def.inputs.map((port) => {
                                                const pp = portPos(n, "in", port.id);
                                                return (
                                                    <g key={`i${port.id}`}>
                                                        <circle cx={pp.x} cy={pp.y} r={portR} className={portCls(port.type)} />
                                                        {!far && <text x={pp.x + rem * 9} y={pp.y + rem * 3.5} className={g.portLabel}>{port.label}</text>}
                                                    </g>
                                                );
                                            })}
                                            {def.outputs.map((port) => {
                                                const pp = portPos(n, "out", port.id);
                                                return (
                                                    <g key={`o${port.id}`}>
                                                        <circle cx={pp.x} cy={pp.y} r={portR} className={portCls(port.type)} />
                                                        {!far && <text x={pp.x - rem * 9} y={pp.y + rem * 3.5} textAnchor="end" className={g.portLabel}>{port.label}</text>}
                                                    </g>
                                                );
                                            })}
                                        </g>
                                    );
                                })}

                                {/* Snap guides and the selection box. */}
                                {guides.gx !== undefined && <path d={`M${guides.gx},${wy(0)}V${wy(height)}`} className={g.guide} strokeWidth={1 / view.k} />}
                                {guides.gy !== undefined && <path d={`M${wx(0)},${guides.gy}H${wx(width)}`} className={g.guide} strokeWidth={1 / view.k} />}
                                {marquee && (
                                    <rect x={Math.min(marquee.x0, marquee.x1)} y={Math.min(marquee.y0, marquee.y1)} width={Math.abs(marquee.x1 - marquee.x0)} height={Math.abs(marquee.y1 - marquee.y0)}
                                        className={g.marquee} strokeWidth={1 / view.k} />
                                )}
                            </g>
                            {graph.nodes.length === 0 && (
                                <text x={width / 2} y={height / 2} textAnchor="middle" className={g.empty}>No rules yet — press "+ Rule" for a whole rule, or right-click to add nodes</text>
                            )}
                        </svg>
                    )}

                    {/* The add menu, inside the canvas on a canvas-sized backdrop (a press on the
                        backdrop closes it). Not a Portal: cs2/ui's Portal lands under the game's
                        other layers and no item would take a click. */}
                    {menu && (
                        <div className={g.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget) setMenu(null); }} onContextMenu={(e) => e.preventDefault()}>
                            {/* Three columns, sized to stay inside the canvas; a short canvas scrolls it. */}
                            {(() => {
                                const menuW = Math.min(rem * 790, width - rem * 8), menuH = Math.min(height - rem * 16, rem * 400);
                                return (
                                    <div className={g.menu} style={{ width: `${menuW}px`, height: `${menuH}px`, left: `${Math.max(rem * 4, Math.min(width - menuW - rem * 4, menu.px))}px`, top: `${Math.max(rem * 4, Math.min(height - menuH - rem * 4, menu.py))}px` }}>
                                        <Scrollable vertical className={g.menuScroll}>
                                            <div className={g.menuCols}>
                                                <div className={g.menuCol}>
                                                    <MenuItem cls={g.kGateSw} title="Whole rule" desc="A worked example, wired" onClick={() => addRule({ x: menu.x, y: menu.y })} />
                                                    <div className={g.menuGroup}>Examples</div>
                                                    {EXAMPLES.map((ex) => <MenuItem key={ex.title} cls={g.kGateSw} title={ex.title} desc={ex.desc} onClick={() => addExample(ex, { x: menu.x, y: menu.y })} />)}
                                                    <div className={g.menuGroup}>Inputs</div>
                                                    <MenuItem cls={g.kInputSw} title="Lines" desc="Type, name, group" onClick={() => add("scope", menu)} />
                                                    <MenuItem cls={g.kInputSw} title="Measure" desc="Load, wait, fleet, money…" onClick={() => add("measure", menu)} />
                                                    <MenuItem cls={g.kInputSw} title="Flag" desc="Short of vehicles, new line…" onClick={() => add("flag", menu)} />
                                                    <MenuItem cls={g.kInputSw} title="Time window" desc="Yes between two hours" onClick={() => add("window", menu)} />
                                                    <MenuItem cls={g.kInputSw} title="Condition" desc="A classic trigger" onClick={() => add("cond", menu)} />
                                                </div>
                                                <div className={g.menuCol}>
                                                    <div className={g.menuGroup}>Logic</div>
                                                    <MenuItem cls={g.kGateSw} title="Rule" desc="When / While, Then / Else" onClick={() => add("gate", menu)} />
                                                    <MenuItem cls={g.kLogicSw} title="Compare" desc="A number against a value" onClick={() => add("compare", menu)} />
                                                    <MenuItem cls={g.kLogicSw} title="AND" desc="All inputs yes" onClick={() => add("and", menu)} />
                                                    <MenuItem cls={g.kLogicSw} title="OR" desc="Any input yes" onClick={() => add("or", menu)} />
                                                    <MenuItem cls={g.kLogicSw} title="NOT" desc="The opposite" onClick={() => add("not", menu)} />
                                                    <div className={g.menuGroup}>Time · Math</div>
                                                    <MenuItem cls={g.kLogicSw} title="For…" desc="Held for N hours" onClick={() => add("for", menu)} />
                                                    <MenuItem cls={g.kLogicSw} title="Hysteresis" desc="On above, off below" onClick={() => add("hyst", menu)} />
                                                    <MenuItem cls={g.kMathSw} title="Math" desc="a + − × ÷ min max b" onClick={() => add("math", menu)} />
                                                    <MenuItem cls={g.kMathSw} title="Clamp" desc="Keep a number in range" onClick={() => add("clamp", menu)} />
                                                </div>
                                                <div className={g.menuCol}>
                                                    <div className={g.menuGroup}>Actions</div>
                                                    <MenuItem cls={g.kActionSw} title="Set fleet" desc="N vehicles, or wired" onClick={() => add("setFleet", menu)} />
                                                    <MenuItem cls={g.kActionSw} title="Add vehicles" desc="± N, once per firing" onClick={() => add("addVehicles", menu)} />
                                                    <MenuItem cls={g.kActionSw} title="Set headway" desc="Every N min, all day" onClick={() => add("setHeadway", menu)} />
                                                    <MenuItem cls={g.kActionSw} title="Switch plan" desc="A Schedule-tab plan" onClick={() => add("switchPlan", menu)} />
                                                    {CLASSIC_ACTIONS.map((k) => <MenuItem key={k} cls={g.kActionSw} title={kindDef(k).title} desc={classicDesc[k]} onClick={() => add(k, menu)} />)}
                                                </div>
                                            </div>
                                        </Scrollable>
                                    </div>
                                );
                            })()}
                        </div>
                    )}

                    {/* Wire-drop suggestions, inside the canvas on a backdrop like the add menu. */}
                    {suggest && (() => {
                        const fits = (k: Kind) => (suggest.from ? kindDef(k).inputs : kindDef(k).outputs).some((q) => q.type === suggest.type);
                        const best = suggest.from ? (NEXT[suggest.from.kind] ?? NEXT_BY_TYPE[suggest.type]) : (FEED[`${suggest.to!.kind}.${suggest.to!.port}`] ?? FEED_BY_TYPE[suggest.type]);
                        const { top, rest } = ranked(best, fits);
                        const list = suggest.all ? [...top, ...rest] : top.slice(0, 6);
                        const more = !suggest.all && top.length + rest.length > list.length;
                        const w = rem * 250, h = Math.min(height - rem * 8, rem * (32 + list.length * 30 + (more ? 28 : 0)));
                        return (
                            <div className={g.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget) closeSuggest(); }} onContextMenu={(e) => e.preventDefault()}>
                                <div className={g.suggest} style={{ width: `${w}px`, height: `${h}px`, left: `${Math.max(rem * 4, Math.min(width - w - rem * 4, suggest.px + rem * 6))}px`, top: `${Math.max(rem * 4, Math.min(height - h - rem * 4, suggest.py - rem * 16))}px` }}>
                                    <div className={g.suggestHead}>{suggest.from ? "Connect to…" : "Feed it from…"}</div>
                                    <Scrollable vertical className={g.menuScroll}>
                                        {list.map((k) => (
                                            <div key={k} className={g.suggestRow} onMouseDown={(e) => { if (e.button !== 0) return; e.stopPropagation(); addSuggested(k); }}>
                                                <div className={g.suggestTitle} style={{ color: FAMILY_COLOURS[kindDef(k).family] }}>{kindDef(k).title}</div>
                                                <div className={g.suggestWhy}>{WHY[k] ?? ""}</div>
                                            </div>
                                        ))}
                                        {more && <div className={g.suggestMore} onMouseDown={(e) => { e.stopPropagation(); setSuggest({ ...suggest, all: true }); }}>{`All nodes that fit (${top.length + rest.length})`}</div>}
                                    </Scrollable>
                                </div>
                            </div>
                        );
                    })()}

                    {hovered && hoverText && !drag && !wire && !menu && (
                        <Tooltip key={hovered.id} forceVisible direction="up" tooltip={
                            <div className={g.tip}>
                                <div className={g.tipTitle}>{hoverText.title}</div>
                                {hoverText.lines.map((l, i) => <div key={i} className={g.tipLine}>{l}</div>)}
                                <div className={g.tipHint}>Click → edit · drag → move · right-click → delete</div>
                            </div>
                        }>
                            <div className={g.tipAnchor} style={{ left: `${sx(pos(hovered).x + nodeW / 2)}px`, top: `${sy(pos(hovered).y)}px` }} />
                        </Tooltip>
                    )}
                </div>
                <div className={g.legend}>
                    Wires: blue = lines · violet = yes/no · teal = number · green = do. Values shown are for the line selected in the Planner when a rule covers it, otherwise across lines. Rules run top to bottom by their Rule node's height.
                </div>
            </div>

            {/* The terrain editor's slim vertical toolbar. */}
            <div className={g.vToolbar}>
                <ToolButton icon="rule" tip="A whole rule, already wired: Lines + Measure → Compare → Rule → Add vehicles" onClick={() => addRule()} />
                <ToolButton icon="add" tip="Add one node (or right-click empty canvas, or drag from the Nodes pane)" on={!!menu} onClick={() => (menu ? setMenu(null) : openMenu(width / 2 - rem * 270, rem * 20))} />
                <ToolButton icon="frame" tip={selected ? "Put the selected node's whole rule in a new folder" : "Add an empty folder; drag rules into it"} onClick={() => addFrame()} />
                <div className={g.vToolSep} />
                <ToolButton icon="undo" tip="Undo (Ctrl+Z)" off={!undoStack.current.length} onClick={undo} />
                <ToolButton icon="redo" tip="Redo (Ctrl+Y)" off={!redoStack.current.length} onClick={redo} />
                <div className={g.vToolSep} />
                <ToolButton icon="fit" tip="Fit everything in view" onClick={fitAll} />
                <ToolButton icon="tidy" tip="Lay the graph out again, one row per rule (keeps classic nodes only)" onClick={tidy} />
                <div className={g.vToolSep} />
                <ToolButton icon="run" tip="Run every enabled rule once, now" off={compiled.rules.length === 0} onClick={() => applyRules()} />
            </div>
            <Splitter width={inspW} min={240} max={560} sign={-1} onResize={setInspW} />

            {/* The inspector: the selected node's settings. */}
            <Scrollable vertical className={g.inspector} style={{ width: `${inspW}rem` }}>
                {selFrame && frames.some((f) => f.id === selFrame) ? (() => {
                    const f = frames.find((x) => x.id === selFrame)!;
                    const gates = membersOf(f).filter((n) => n.kind === "gate");
                    return (
                        <>
                            <div className={g.inspTitle}>Group</div>
                            <Field label="Name"><TextCommit value={f.name} onCommit={(v) => patchFrame(f.id, { name: uniqueName(v || f.name, f.id) })} /></Field>
                            <Field label="Colour">
                                {FRAME_COLOURS.map(([, edge], k) => <div key={k} className={classNames(g.colourSw, k === f.color && g.colourSel)} style={{ backgroundColor: edge }} onClick={() => patchFrame(f.id, { color: k })} />)}
                            </Field>
                            <Field label="Rules">
                                <FlatButton onClick={() => setGroupEnabled(f.id, true)}>All on</FlatButton>
                                <FlatButton onClick={() => setGroupEnabled(f.id, false)}>All off</FlatButton>
                                <FlatButton selected={!!f.collapsed} onClick={() => patchFrame(f.id, { collapsed: !f.collapsed })}>{f.collapsed ? "Unfold" : "Fold"}</FlatButton>
                            </Field>
                            <div className={g.inspList}>
                                <div className={g.inspListHead}>{`${gates.length} rule${gates.length === 1 ? "" : "s"} in this group`}</div>
                                {gates.map((n) => <div key={n.id} className={g.inspListRow}>{`${ruleNumber(n.id)}. ${n.d.name || "Unnamed rule"}${n.d.enabled ? "" : " (off)"}`}</div>)}
                            </div>
                            <Field label="">
                                <FlatButton onClick={() => { commit({ ...graph, frames: frames.filter((x) => x.id !== f.id) }); setSelFrame(null); }} tooltip="Remove the frame; its rules stay">Ungroup</FlatButton>
                                <FlatButton onClick={() => { const ids = new Set(membersOf(f).map((n) => n.id)); commit({ nodes: graph.nodes.filter((n) => !ids.has(n.id)), edges: graph.edges.filter((e) => !ids.has(e.from) && !ids.has(e.to)), frames: frames.filter((x) => x.id !== f.id) }); setSelFrame(null); }} tooltip="Delete the group and every node in it">Delete with rules</FlatButton>
                            </Field>
                            <div className={styles.hint}>A node belongs to the group its centre sits in. Drag the title bar to move the group with its rules, the corner to resize it, ▾ to fold it away. Switching a group off switches off every rule in it.</div>
                        </>
                    );
                })() : !sel || !selRule ? (
                    <div className={styles.hint}>
                        {"Select a node to edit it. A rule is: Lines (which lines) into a Rule's lines port; yes/no nodes into its when port (Condition, Compare a Measure, Flag, Time window, combine with AND / OR / NOT, steady them with For… and Hysteresis); actions out of Then (while it fires) and Else (while it does not)."}
                    </div>
                ) : (
                    <>
                        <div className={g.inspTitle}>{`${kindDef(sel.kind).title}${sel.kind === "gate" && ruleNumber(sel.id) > 0 ? ` ${ruleNumber(sel.id)}` : ""}`}</div>
                        {sel.kind === "scope" && (
                            <>
                                <Field label="Applies to">
                                    <span className={styles.formValue}>{`${typeLabel[sel.d.type]} ${sel.d.cargo ? "routes" : "lines"}`}</span>
                                    <FlatButton onClick={() => patchSel({ type: typeSel.type, cargo: typeSel.cargo })} tooltip="Use the type selected in the sidebar">Use sidebar type</FlatButton>
                                </Field>
                                <Field label="Name contains"><NameFilter value={sel.d.nameContains ?? ""} onCommit={(v) => patchSel({ nameContains: v })} /></Field>
                                <Field label="Group"><TextCommit value={selP.group ?? ""} placeholder="Any group (Schedule tab)" onCommit={(v) => patchP({ group: v })} /></Field>
                            </>
                        )}
                        {sel.kind === "cond" && (
                            <>
                                <ConditionFields rule={selRule} patch={(p) => patchSel(p)} />
                                <FlatButton selected={!!sel.not} onClick={() => patchSel({}, { not: !sel.not })} tooltip="Pass when the condition does NOT hold">NOT</FlatButton>
                            </>
                        )}
                        {sel.kind === "measure" && (
                            <>
                                <Field label="Measure">
                                    <SelectDropdown<string> options={METRICS.map((m) => [`${m[1]}${m[2] ? ` (${m[2]})` : ""}`, m[0]] as [string, string])} value={selP.metric ?? "loadNow"} onChange={(v) => patchP({ metric: v })} />
                                </Field>
                                {selP.metric === "loadAtHour" && <SliderField label={`Hour (${hh(selP.hour ?? 8)})`} value={selP.hour ?? 8} min={0} max={23} onChange={(v) => patchP({ hour: v })} />}
                                <div className={styles.hint}>{measureHint(selP.metric ?? "")}</div>
                            </>
                        )}
                        {sel.kind === "flag" && (
                            <Field label="Flag"><SelectDropdown<string> options={FLAGS.map((f) => [f[1], f[0]] as [string, string])} value={selP.flag ?? "shortOfVehicles"} onChange={(v) => patchP({ flag: v })} /></Field>
                        )}
                        {sel.kind === "window" && (
                            <>
                                <SliderField label={`From (${hh(selP.from ?? 7)})`} value={selP.from ?? 7} min={0} max={23} onChange={(v) => patchP({ from: v })} />
                                <SliderField label={`To (${hh(selP.to ?? 10)})`} value={selP.to ?? 10} min={0} max={24} onChange={(v) => patchP({ to: v })} />
                                <div className={styles.hint}>Yes from the first hour up to the second. A window past midnight (22 → 6) works too.</div>
                            </>
                        )}
                        {sel.kind === "compare" && (
                            <>
                                <Field label="Test"><SelectDropdown<string> options={OPS.map((o) => [`a ${o[1]} b`, o[0]] as [string, string])} value={selP.op ?? "gt"} onChange={(v) => patchP({ op: v })} /></Field>
                                <Field label={selP.op === "between" ? "From (b)" : "b"}><NumberCommit value={selP.value ?? 0} onCommit={(v) => patchP({ value: v })} /></Field>
                                {selP.op === "between" && <Field label="To"><NumberCommit value={selP.value2 ?? 0} onCommit={(v) => patchP({ value2: v })} /></Field>}
                                <div className={styles.hint}>Wire a Measure into a. b (and the upper bound) are the values here unless something is wired into them. Values are in the measure's own unit: load in %, waits in minutes.</div>
                            </>
                        )}
                        {sel.kind === "for" && (
                            <>
                                <SliderField label="Hours" unit="h" value={selP.hours ?? 2} min={0} max={24} onChange={(v) => patchP({ hours: v })} />
                                <div className={styles.hint}>Yes only once its input has been yes this long without a break — so a short spike does not fire the rule.</div>
                            </>
                        )}
                        {sel.kind === "hyst" && (
                            <>
                                <Field label="On above"><NumberCommit value={selP.onAbove ?? 85} onCommit={(v) => patchP({ onAbove: v })} /></Field>
                                <Field label="Off below"><NumberCommit value={selP.offBelow ?? 60} onCommit={(v) => patchP({ offBelow: v })} /></Field>
                                <div className={styles.hint}>Turns on when the value rises above the first number and stays on until it falls below the second — no flapping around one threshold.</div>
                            </>
                        )}
                        {sel.kind === "math" && (
                            <>
                                <Field label="Operation"><SelectDropdown<string> options={MATH.map((o) => [`a ${o[1]} b`, o[0]] as [string, string])} value={selP.op ?? "mul"} onChange={(v) => patchP({ op: v })} /></Field>
                                <Field label="b"><NumberCommit value={selP.value ?? 1} onCommit={(v) => patchP({ value: v })} /></Field>
                            </>
                        )}
                        {sel.kind === "clamp" && (
                            <>
                                <Field label="Min"><NumberCommit value={selP.min ?? 0} onCommit={(v) => patchP({ min: v })} /></Field>
                                <Field label="Max"><NumberCommit value={selP.max ?? 100} onCommit={(v) => patchP({ max: v })} /></Field>
                            </>
                        )}
                        {sel.kind === "gate" && (
                            <>
                                <Field label="Name"><TextCommit value={sel.d.name} placeholder="Rule" onCommit={(v) => patchSel({ name: v })} /></Field>
                                <Field label="">
                                    <FlatButton selected={sel.d.enabled} onClick={() => patchSel({ enabled: !sel.d.enabled })}>{sel.d.enabled ? "Enabled" : "Disabled"}</FlatButton>
                                    <FlatButton selected={sel.d.auto} onClick={() => patchSel({ auto: !sel.d.auto })} tooltip="Evaluated automatically on the simulation tick; off, only on Apply now (a dry run: the wires still show what it would do)">Auto</FlatButton>
                                </Field>
                                <Field label="Fires when">
                                    <FlatButton selected={!sel.d.any} onClick={() => patchSel({ any: false })} tooltip="Every wired input must be yes">ALL</FlatButton>
                                    <FlatButton selected={!!sel.d.any} onClick={() => patchSel({ any: true })} tooltip="Any one wired input is enough">ANY</FlatButton>
                                </Field>
                                <Field label="Mode">
                                    <FlatButton selected={(selP.mode ?? "when") === "when"} onClick={() => patchP({ mode: "when" })} tooltip="Its changes stay after it stops firing">When</FlatButton>
                                    <FlatButton selected={selP.mode === "while"} onClick={() => patchP({ mode: "while" })} tooltip="The line is put back as it was when it stops firing">While</FlatButton>
                                </Field>
                                <SliderField label="Cooldown" unit="h" value={selP.cooldown ?? 0} min={0} max={24} onChange={(v) => patchP({ cooldown: v })} />
                                {compiled.problems.get(sel.id) && <div className={styles.warn}>{compiled.problems.get(sel.id)}</div>}
                                {selLive && (
                                    <div className={styles.hint}>
                                        {`This tick: ${selLive.inScope} line(s) in scope, fires on ${selLive.firing}${selLive.active ? `, holding ${selLive.active} in its While state` : ""}.${selLive.sinceApplied >= 0 ? ` Last changed ${selLive.lastApplied} line(s) ${Math.round(framesToMinutes(selLive.sinceApplied))} clock min ago.` : " Has not changed a line this session."}`}
                                    </div>
                                )}
                                {selLive?.firingLines && selLive.firingLines.length > 0 && (
                                    <div className={g.inspList}>
                                        <div className={g.inspListHead}>Fires on</div>
                                        {selLive.firingLines.map((l, i) => <div key={i} className={g.inspListRow}>{l}</div>)}
                                    </div>
                                )}
                                <div className={styles.hint}>{"No yes/no input wired = always. When: changes stay. While: the line is put back when the rule stops firing (also after a reload). Cooldown: Then actions at most once per N hours. Auto off = a dry run — the wires show what it would do, Apply now runs it once."}</div>
                            </>
                        )}
                        {sel.kind === "models" && <ModelsFields rule={selRule} patch={(p) => patchSel(p)} catalog={catalog} />}
                        {sel.kind === "schedule" && <ScheduleFields rule={selRule} patch={(p) => patchSel(p)} />}
                        {sel.kind === "hours" && <HoursFields rule={selRule} patch={(p) => patchSel(p)} />}
                        {sel.kind === "timetable" && <TimetableFields rule={selRule} patch={(p) => patchSel(p)} />}
                        {sel.kind === "options" && <OptionsFields rule={selRule} patch={(p) => patchSel(p)} />}
                        {(sel.kind === "setFleet" || sel.kind === "addVehicles" || sel.kind === "setHeadway") && (
                            <>
                                <Field label={sel.kind === "setHeadway" ? "Minutes" : sel.kind === "addVehicles" ? "Change by" : "Vehicles"}>
                                    <NumberCommit value={selP.value ?? 0} onCommit={(v) => patchP({ value: v })} />
                                </Field>
                                <div className={styles.hint}>
                                    {sel.kind === "addVehicles"
                                        ? "Adds (or with a negative number removes) vehicles from the line's current target, once each time the rule starts firing — never every tick. The line runs one all-day Fleet band."
                                        : `The line runs one all-day ${sel.kind === "setFleet" ? "Fleet" : "Headway"} band. Wire a number into "value" to drive it (e.g. a Measure through Math and Clamp).`}
                                </div>
                            </>
                        )}
                        {sel.kind === "switchPlan" && (
                            <>
                                <Field label="Plan"><TextCommit value={selP.text ?? ""} placeholder="Plan name" onCommit={(v) => patchP({ text: v })} /></Field>
                                <div className={styles.hint}>Switches the line to a named plan (Schedule tab). A While rule switches it back when it stops firing.</div>
                            </>
                        )}
                        {sel.kind === "alert" && (
                            <>
                                <Field label="Message"><TextCommit value={selP.text ?? ""} placeholder="What to say" onCommit={(v) => patchP({ text: v })} /></Field>
                                <div className={styles.hint}>Alerts are no longer shown anywhere (the rules log was removed): this node does nothing and can be deleted.</div>
                            </>
                        )}
                        {kindDef(sel.kind).family === "action" && !selScope && <div className={styles.hint}>Wire this action out of a Rule that has Lines wired in, so it knows which type's models and presets to offer.</div>}
                        <Field label=""><FlatButton onClick={() => deleteNode(sel.id)}>Delete node</FlatButton></Field>
                    </>
                )}
            </Scrollable>
        </div>
    );
};

const classicDesc: Record<string, string> = {
    models: "Vehicle models",
    schedule: "A preset's bands",
    hours: "When the line runs",
    timetable: "Clock departures",
    options: "Ticket, unbunching…",
};

const measureHint = (m: string) => {
    switch (m) {
        case "peakLoad": case "quietLoad": case "loadThisHour": case "loadAtHour": case "maxWait":
            return "From the line's measured hourly history (it fills in as the game runs).";
        case "loadTrend": return "This hour's load minus three hours ago, in percentage points: positive = filling up.";
        case "loadVsType": return "100 = as full as the type's average line right now; 150 = half again as full.";
        case "late": case "onTime": return "Timetabled lines only.";
        case "typeVehicles": case "depotSpare": return "Across every line / depot of the rule's type.";
        default: return "Measured on the line right now.";
    }
};

/** One labelled row of the inspector. */
const Field = ({ label, children }: { label: string; children: React.ReactNode }) => (
    <div className={styles.row}>
        {label && <span className={styles.fieldLabel}>{label}</span>}
        {children}
    </div>
);

/** A text input committed on blur or Enter. */
const TextCommit = ({ value, placeholder, onCommit }: { value: string; placeholder?: string; onCommit: (v: string) => void }) => {
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);
    const commit = () => { if (draft.trim() !== value) onCommit(draft.trim()); };
    return <TextField value={draft} placeholder={placeholder} onChange={setDraft} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); else if (e.key === "Escape") setDraft(value); }} />;
};

/** A number input committed on blur or Enter (anything unparseable is put back). */
const NumberCommit = ({ value, onCommit }: { value: number; onCommit: (v: number) => void }) => {
    const [draft, setDraft] = useState(`${value}`);
    useEffect(() => setDraft(`${value}`), [value]);
    const commit = () => { const v = parseFloat(draft.replace(",", ".")); if (isFinite(v)) { if (v !== value) onCommit(v); } else setDraft(`${value}`); };
    return <TextField value={draft} onChange={setDraft} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); else if (e.key === "Escape") setDraft(`${value}`); }} />;
};

/** One row of the add menu: a colour swatch for the node family, its name and what it does. */
const MenuItem = ({ cls, title, desc, onClick }: { cls: string; title: string; desc: string; onClick: () => void }) => (
    <div className={g.menuItem} onMouseDown={(e) => { e.stopPropagation(); onClick(); }}>
        <div className={cls} />
        <div className={g.menuText}>
            <div className={g.menuTitle}>{title}</div>
            <div className={g.menuDesc}>{desc}</div>
        </div>
    </div>
);

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);