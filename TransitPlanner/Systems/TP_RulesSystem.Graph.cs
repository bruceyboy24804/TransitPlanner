namespace TransitPlanner.Systems {
    #region Using Statements

    // This partial sorts FIRST among TP_RulesSystem's files, so it carries the union of usings the
    // system's SystemAPI code needs (the source generator emits it under this file's usings).
    using System;
    using System.Collections.Generic;

    using Game;
    using Game.City;
    using Game.Common;
    using Game.Pathfind;
    using Game.Prefabs;
    using Game.Routes;
    using Game.Simulation;
    using Game.Tools;
    using Game.UI;
    using Game.UI.InGame;
    using Game.Vehicles;

    using Newtonsoft.Json;

    using Unity.Collections;
    using Unity.Entities;
    using Unity.Mathematics;

    using ModsCommon.Systems;

    using TransitPlanner.Components;
    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// The rules node graph, evaluated per line. Each gate node is one rule: its scope is the Lines
    /// node upstream of it, its conditions are the yes/no nodes wired into it (ALL or ANY), and the
    /// actions wired out of its Then port run while it fires, those out of its Else port while it
    /// does not. A When gate leaves its changes in place; a While gate snapshots the line first
    /// and puts it back when it stops firing. Stateful nodes (For, Hysteresis, a gate's cooldown and
    /// While state) remember per line in <see cref="TP_RuleState"/>, saved with the line.
    /// </summary>
    /// <remarks>
    /// Values are in display units — load in %, waits and headways in clock minutes — so a Compare
    /// threshold reads the way the player typed it. Every enabled gate is evaluated each tick for
    /// the live wires; only auto gates (or every gate on "apply now") write. Actions only write
    /// when they would change something, so a rule that holds does not flap.
    /// </remarks>
    public partial class TP_RulesSystem {
        private const int kLogMax = 120;
        private const int kFiringNames = 12;

        private string    m_GraphJson;
        private RuleGraph m_Graph;
        private readonly List<RuleLogEntry> m_Log2 = new List<RuleLogEntry>();
        private int m_LogSeq;
        private TP_PlannerUISystem m_Planner;
        private CitySystem m_City;
        private TimeSystem m_TimeSys;

        /// <summary>The line selected in the Planner: wires show its values.</summary>
        public Entity FocusLine { get; set; }
        /// <summary>Every node's live output on the last tick.</summary>
        public RuleNodeLive[] NodeLive { get; private set; } = Array.Empty<RuleNodeLive>();
        /// <summary>Recent rule changes and alerts, newest last.</summary>
        public RuleLogEntry[] Log { get; private set; } = Array.Empty<RuleLogEntry>();

        // --- The graph ---

        private sealed class Graph {
            public RuleGraph g;
            public Dictionary<string, RuleGraphNode> byId = new Dictionary<string, RuleGraphNode>();
            public Dictionary<string, List<RuleGraphEdge>> into = new Dictionary<string, List<RuleGraphEdge>>();
            public Dictionary<string, List<RuleGraphEdge>> outOf = new Dictionary<string, List<RuleGraphEdge>>();
            public List<RuleGraphNode> gates = new List<RuleGraphNode>();
            public Dictionary<string, RuleGraphNode> scopeOf = new Dictionary<string, RuleGraphNode>();
        }

        private Graph m_G;

        /// <summary>The saved graph, parsed and indexed (re-parsed only when the JSON changes).</summary>
        private Graph CurrentGraph(string json) {
            if (string.IsNullOrEmpty(json)) return null;
            if (json == m_GraphJson) return m_G;
            m_GraphJson = json;
            try {
                var g = JsonConvert.DeserializeObject<RuleGraph>(json);
                if (g?.nodes == null) return m_G = null;
                var G = new Graph { g = g };
                foreach (var n in g.nodes) { n.d ??= new Rule(); n.p ??= new RuleNodeParams(); G.byId[n.id] = n; }
                foreach (var e in g.edges ?? new List<RuleGraphEdge>()) {
                    if (!G.byId.ContainsKey(e.from) || !G.byId.ContainsKey(e.to)) continue;
                    e.fromPort ??= "out"; e.toPort ??= "in";
                    if (!G.into.TryGetValue(e.to, out var li)) G.into[e.to] = li = new List<RuleGraphEdge>();
                    li.Add(e);
                    if (!G.outOf.TryGetValue(e.from, out var lo)) G.outOf[e.from] = lo = new List<RuleGraphEdge>();
                    lo.Add(e);
                }
                G.gates = g.nodes.FindAll(n => n.kind == "gate");
                G.gates.Sort((a, b) => a.y != b.y ? a.y.CompareTo(b.y) : a.x.CompareTo(b.x));
                foreach (var gate in G.gates) { var s = FindScope(G, gate.id, new HashSet<string>()); if (s != null) G.scopeOf[gate.id] = s; }
                return m_G = G;
            } catch (Exception e) {
                m_Log.Warn($"Rules graph unreadable, ignoring: {e.Message}");
                return m_G = null;
            }
        }

        /// <summary>The Lines node upstream of a node (through any chain of nodes).</summary>
        private static RuleGraphNode FindScope(Graph G, string id, HashSet<string> seen) {
            if (!seen.Add(id) || !G.into.TryGetValue(id, out var ins)) return null;
            foreach (var e in ins) if (G.byId[e.from].kind == "scope") return G.byId[e.from];
            foreach (var e in ins) { var s = FindScope(G, e.from, seen); if (s != null) return s; }
            return null;
        }

        private static RuleGraphEdge Wire(Graph G, string id, string port) {
            if (!G.into.TryGetValue(id, out var ins)) return null;
            foreach (var e in ins) if (e.toPort == port) return e;
            return null;
        }

        // --- One line, as the graph sees it ---

        private sealed class LineCtx {
            public Entity line;
            public TransportLineData data;
            public int type;
            public bool cargo;
            public LineFacts facts;
            public string name;
            public readonly Dictionary<string, double> num = new Dictionary<string, double>();
            public readonly Dictionary<string, bool> yes = new Dictionary<string, bool>();
            public readonly Dictionary<string, double> metrics = new Dictionary<string, double>();
            public readonly List<(string id, RuleTP_StateWrite w)> writes = new List<(string, RuleTP_StateWrite)>();
        }

        /// <summary>A pending state change for one node on one line (written after the line is evaluated).</summary>
        private struct RuleTP_StateWrite {
            public RuleStateFlags set, clear;
            public uint? since, lastFired;
        }

        private sealed class TypeStats { public double loadSum; public int count; public int vehicles; public int depotSpare = -1; }
        private Dictionary<(int, bool), TypeStats> m_TypeStats;

        private sealed class LiveAcc { public int t, n; public double min = double.MaxValue, max = double.MinValue; public bool hasFocus; public double focus; }
        private Dictionary<string, LiveAcc> m_LiveAcc;

        private void Observe(string id, double v, bool focus) {
            if (!m_LiveAcc.TryGetValue(id, out var a)) m_LiveAcc[id] = a = new LiveAcc();
            a.n++; if (v != 0) a.t++;
            a.min = Math.Min(a.min, v); a.max = Math.Max(a.max, v);
            if (focus) { a.hasFocus = true; a.focus = v; }
        }

        // --- Evaluation ---

        private bool Bool(Graph G, string id, LineCtx c) {
            if (c.yes.TryGetValue(id, out var memo)) return memo;
            c.yes[id] = false; // a cycle evaluates to false rather than recursing forever
            var n = G.byId[id];
            var p = n.p;
            bool r;
            switch (n.kind) {
                case "cond": r = Fires((RuleTrigger)n.d.trigger, n.d.threshold, n.d.hour, c.facts) != n.not; break;
                case "flag":
                    r = p.flag switch {
                        "newLine" => c.facts.isNew,
                        "shortOfVehicles" => c.facts.shortOfVehicles,
                        "always" => true,
                        _ => false,
                    };
                    break;
                case "window": {
                    var h = Metric(c, RuleMetrics.Hour);
                    r = p.from <= p.to ? h >= p.from && h < p.to : h >= p.from || h < p.to;
                    break;
                }
                case "compare": {
                    var a = InNum(G, id, "a", c, 0);
                    var b = InNum(G, id, "b", c, p.value);
                    r = p.op switch {
                        "gt" => a > b, "lt" => a < b, "ge" => a >= b, "le" => a <= b,
                        "eq" => Math.Abs(a - b) < 1e-6,
                        "between" => a >= b && a <= InNum(G, id, "c", c, p.value2),
                        _ => false,
                    };
                    break;
                }
                case "and": case "or": {
                    var ins = G.into.TryGetValue(id, out var l) ? l : null;
                    if (ins == null || ins.Count == 0) { r = false; break; }
                    r = n.kind == "and";
                    foreach (var e in ins) { var v = Bool(G, e.from, c); r = n.kind == "and" ? r && v : r || v; }
                    break;
                }
                case "not": { var e = Wire(G, id, "in"); r = e != null && !Bool(G, e.from, c); break; }
                case "for": {
                    var e = Wire(G, id, "in");
                    var input = e != null && Bool(G, e.from, c);
                    var st = Get(c, id);
                    var holding = (st.m_Flags & RuleStateFlags.Holding) != 0;
                    if (!input) { r = false; if (holding) Set(c, id, new RuleTP_StateWrite { clear = RuleStateFlags.Holding }); break; }
                    if (!holding) { Set(c, id, new RuleTP_StateWrite { set = RuleStateFlags.Holding, since = m_Frame }); r = p.hours <= 0; break; }
                    r = m_Frame - st.m_Since >= p.hours * HourFrames;
                    break;
                }
                case "hyst": {
                    var v = InNum(G, id, "in", c, 0);
                    var on = (Get(c, id).m_Flags & RuleStateFlags.On) != 0;
                    if (!on && v > p.onAbove) { on = true; Set(c, id, new RuleTP_StateWrite { set = RuleStateFlags.On }); }
                    else if (on && v < p.offBelow) { on = false; Set(c, id, new RuleTP_StateWrite { clear = RuleStateFlags.On }); }
                    r = on;
                    break;
                }
                default: r = Num(G, id, c) != 0; break;
            }
            c.yes[id] = r;
            Observe(id, r ? 1 : 0, c.line == FocusLine);
            return r;
        }

        private double Num(Graph G, string id, LineCtx c) {
            if (c.num.TryGetValue(id, out var memo)) return memo;
            c.num[id] = 0;
            var n = G.byId[id];
            var p = n.p;
            double r;
            switch (n.kind) {
                case "measure": r = Metric(c, p.metric, p.hour); break;
                case "math": {
                    var a = InNum(G, id, "a", c, 0);
                    var b = InNum(G, id, "b", c, p.value);
                    r = p.op switch {
                        "add" => a + b, "sub" => a - b, "mul" => a * b,
                        "div" => Math.Abs(b) < 1e-9 ? 0 : a / b,
                        "min" => Math.Min(a, b), "max" => Math.Max(a, b),
                        _ => a,
                    };
                    break;
                }
                case "clamp": r = Math.Max(p.min, Math.Min(p.max, InNum(G, id, "in", c, 0))); break;
                default: r = Bool(G, id, c) ? 1 : 0; break;
            }
            c.num[id] = r;
            Observe(id, r, c.line == FocusLine);
            return r;
        }

        private double InNum(Graph G, string id, string port, LineCtx c, double fallback) {
            var e = Wire(G, id, port);
            return e == null ? fallback : Num(G, e.from, c);
        }

        // --- Measures, in display units, read once per line per tick ---

        private double Metric(LineCtx c, string metric, int hour = 8) {
            var key = metric == RuleMetrics.LoadAtHour ? $"{metric}@{hour}" : metric;
            if (c.metrics.TryGetValue(key, out var v)) return v;
            var em = EntityManager;
            var f = c.facts;
            switch (metric) {
                case RuleMetrics.PeakLoad: v = f.peak * 100; break;
                case RuleMetrics.QuietLoad: v = f.low * 100; break;
                case RuleMetrics.LoadNow: v = LoadNow(c.line) * 100; break;
                case RuleMetrics.LoadThisHour: v = LoadAt(c.line, CurrentHour(), out var lh) ? lh * 100 : 0; break;
                case RuleMetrics.LoadAtHour: v = LoadAt(c.line, hour, out var la) ? la * 100 : 0; break;
                case RuleMetrics.LoadTrend: {
                    var h = CurrentHour();
                    v = LoadAt(c.line, h, out var now) && LoadAt(c.line, (h + 21) % 24, out var before) ? (now - before) * 100 : 0;
                    break;
                }
                case RuleMetrics.LoadVsType: {
                    var ts = Stats(c);
                    var avg = ts.count > 0 ? ts.loadSum / ts.count : 0;
                    v = avg > 1e-6 ? LoadNow(c.line) / avg * 100 : 100;
                    break;
                }
                case RuleMetrics.MaxWait: v = f.wait / BandMath.kSecondsPerClockMinute; break;
                case RuleMetrics.WorstStopWait:
                case RuleMetrics.WorstStopCrowd:
                case RuleMetrics.Waiting: {
                    double worstWait = 0, worstCrowd = 0, total = 0;
                    foreach (var wp in em.GetBuffer<RouteWaypoint>(c.line, true)) {
                        if (!em.HasComponent<WaitingPassengers>(wp.m_Waypoint)) continue;
                        var w = em.GetComponentData<WaitingPassengers>(wp.m_Waypoint);
                        worstWait = Math.Max(worstWait, w.m_AverageWaitingTime);
                        worstCrowd = Math.Max(worstCrowd, w.m_Count);
                        total += w.m_Count;
                    }
                    c.metrics[RuleMetrics.WorstStopWait] = worstWait / BandMath.kSecondsPerClockMinute;
                    c.metrics[RuleMetrics.WorstStopCrowd] = worstCrowd;
                    c.metrics[RuleMetrics.Waiting] = total;
                    return c.metrics[metric];
                }
                case RuleMetrics.Late: v = Punctuality(c.line, out _, out var late) > 0 ? late / BandMath.kSecondsPerClockMinute : 0; break;
                case RuleMetrics.OnTime: v = Punctuality(c.line, out var onTime, out _) > 0 ? onTime * 100 : 100; break;
                case RuleMetrics.Fleet: v = f.fleet; break;
                case RuleMetrics.Target: v = Planner()?.TargetFleet(c.line, c.data) ?? f.fleet; break;
                case RuleMetrics.Headway: v = em.GetComponentData<TransportLine>(c.line).m_VehicleInterval / BandMath.kSecondsPerClockMinute; break;
                case RuleMetrics.TypeVehicles: v = Stats(c).vehicles; break;
                case RuleMetrics.DepotSpare: v = DepotSpare(c); break;
                case RuleMetrics.Hour: v = math.frac(Time().normalizedTime) * 24; break;
                case RuleMetrics.Money: {
                    m_City ??= World.GetOrCreateSystemManaged<CitySystem>();
                    v = m_City.City != Entity.Null && em.HasComponent<PlayerMoney>(m_City.City) ? em.GetComponentData<PlayerMoney>(m_City.City).money : 0;
                    break;
                }
                default: v = 0; break;
            }
            c.metrics[key] = v;
            return v;
        }

        private int CurrentHour() => (int)math.clamp(math.frac(Time().normalizedTime) * 24f, 0f, 23f);
        private TimeSystem Time() => m_TimeSys ??= World.GetOrCreateSystemManaged<TimeSystem>();
        private TP_PlannerUISystem Planner() => m_Planner ??= World.GetExistingSystemManaged<TP_PlannerUISystem>();
        /// <summary>A game hour in simulation frames (longer under a slower-time mod, see <see cref="DayClock"/>).</summary>
        private double HourFrames => TimeSystem.kTicksPerDay / 24.0 * DayClock.Scale;

        private double LoadNow(Entity line) {
            var em = EntityManager;
            var planner = Planner();
            if (planner == null || !em.HasBuffer<RouteVehicle>(line)) return 0;
            int riders = 0, seats = 0;
            foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                if (!em.Exists(rv.m_Vehicle)) continue;
                planner.CountRiders(rv.m_Vehicle, out var r, out var s);
                riders += r; seats += s;
            }
            return seats > 0 ? (double)riders / seats : 0;
        }

        private TypeStats Stats(LineCtx c) => m_TypeStats.TryGetValue((c.type, c.cargo), out var s) ? s : new TypeStats();

        private int DepotSpare(LineCtx c) {
            var ts = Stats(c);
            if (ts.depotSpare >= 0) return ts.depotSpare;
            var em = EntityManager;
            var spare = 0;
            var depots = m_DepotQuery.ToEntityArray(Allocator.Temp);
            foreach (var d in depots) {
                var prefab = em.GetComponentData<PrefabRef>(d).m_Prefab;
                if (!em.HasComponent<TransportDepotData>(prefab) || (int)em.GetComponentData<TransportDepotData>(prefab).m_TransportType != c.type) continue;
                spare += em.GetComponentData<Game.Buildings.TransportDepot>(d).m_AvailableVehicles;
            }
            depots.Dispose();
            ts.depotSpare = spare;
            return spare;
        }

        // --- State ---

        // The state buffer is fetched fresh at every use: an action (a schedule write through the
        // planner) can add components to the line, which invalidates any buffer handle held across it.
        private TP_RuleState Get(LineCtx c, string id) {
            var key = TP_RuleState.Key(id);
            foreach (var s in EntityManager.GetBuffer<TP_RuleState>(c.line, true)) if (s.m_Key == key) return s;
            return new TP_RuleState { m_Key = key };
        }

        private void Set(LineCtx c, string id, RuleTP_StateWrite w) => c.writes.Add((id, w));

        private void Flush(LineCtx c) {
            if (c.writes.Count == 0) return;
            var state = EntityManager.GetBuffer<TP_RuleState>(c.line);
            foreach (var (id, w) in c.writes) {
                var key = TP_RuleState.Key(id);
                var i = -1;
                for (var k = 0; k < state.Length; k++) if (state[k].m_Key == key) { i = k; break; }
                var s = i >= 0 ? state[i] : new TP_RuleState { m_Key = key };
                s.m_Flags = (s.m_Flags | w.set) & ~w.clear;
                if (w.since.HasValue) s.m_Since = w.since.Value;
                if (w.lastFired.HasValue) s.m_LastFired = w.lastFired.Value;
                if (i >= 0) state[i] = s; else state.Add(s);
            }
            c.writes.Clear();
        }

        private uint m_Frame;

        // --- The tick ---

        /// <summary>Runs the graph over every line; called from OnUpdate when a graph is saved.</summary>
        private void RunGraph(Graph G, NativeArray<Entity> lines, Setting setting, bool applyAll) {
            var em = EntityManager;
            m_Frame = m_Simulation.frameIndex;
            m_LiveAcc = new Dictionary<string, LiveAcc>();
            m_TypeStats = new Dictionary<(int, bool), TypeStats>();
            var namesToPrefabs = PrefabsByName();

            // Structural pass first: every line gets its state buffers (adding invalidates buffers).
            foreach (var line in lines) {
                if (!em.HasBuffer<TP_RuleState>(line)) em.AddBuffer<TP_RuleState>(line);
                if (!em.HasBuffer<TP_RuleSnapshot>(line)) em.AddBuffer<TP_RuleSnapshot>(line);
            }

            // Per-type figures the measures compare against.
            var ctxs = new List<LineCtx>(lines.Length);
            foreach (var line in lines) {
                var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
                if (!em.HasComponent<TransportLineData>(prefab)) continue;
                var data = em.GetComponentData<TransportLineData>(prefab);
                var schedule = em.GetComponentData<TP_LineSchedule>(line);
                var c = new LineCtx {
                    line = line, data = data, type = (int)data.m_TransportType,
                    cargo = data.m_CargoTransport && !data.m_PassengerTransport,
                };
                c.facts = new LineFacts { line = line, isNew = (schedule.m_Flags & LineScheduleFlags.RulesSeen) == 0 && setting.ApplyDefaultsToNewLines };
                Summarise(line, out c.facts.peak, out c.facts.low, out c.facts.wait, out c.facts.sampled);
                c.facts.fleet = em.HasBuffer<RouteVehicle>(line) ? em.GetBuffer<RouteVehicle>(line, true).Length : 0;
                c.facts.shortOfVehicles = (em.GetComponentData<TransportLine>(line).m_Flags & TransportLineFlags.NotEnoughVehicles) != 0;
                if (!m_TypeStats.TryGetValue((c.type, c.cargo), out var ts)) m_TypeStats[(c.type, c.cargo)] = ts = new TypeStats();
                ts.count++; ts.vehicles += c.facts.fleet; ts.loadSum += LoadNow(line);
                ctxs.Add(c);
            }

            var live = new Dictionary<string, RuleLive>();
            var firingNames = new Dictionary<string, List<string>>();
            foreach (var gate in G.gates) live[gate.id] = new RuleLive { id = gate.id };

            foreach (var c in ctxs) {
                foreach (var gate in G.gates) {
                    var rule = gate.d;
                    if (!rule.enabled) {
                        // Switched off while a While rule held the line: let it go.
                        if ((Get(c, gate.id).m_Flags & RuleStateFlags.Active) != 0) { Release(G, gate, c, "the rule was disabled"); Flush(c); }
                        continue;
                    }
                    if (!G.scopeOf.TryGetValue(gate.id, out var scope) || !InScope(c, scope)) {
                        // Out of scope (or the scope was unwired): a While rule still holding the line lets it go.
                        if ((Get(c, gate.id).m_Flags & RuleStateFlags.Active) != 0 && (rule.auto || applyAll)) {
                            Release(G, gate, c, "left the rule's scope");
                            Flush(c);
                        }
                        continue;
                    }
                    var lv = live[gate.id];
                    lv.inScope++;

                    // The gate's yes/no inputs: ALL or ANY; none wired = always.
                    var conds = G.into.TryGetValue(gate.id, out var ins) ? ins.FindAll(e => G.byId[e.from].kind != "scope") : new List<RuleGraphEdge>();
                    var fires = conds.Count == 0 || (rule.any ? conds.Exists(e => Bool(G, e.from, c)) : conds.TrueForAll(e => Bool(G, e.from, c)));
                    // Evaluate every input (ANY short-circuits), so all wires show live values.
                    foreach (var e in conds) Bool(G, e.from, c);
                    if (fires) {
                        lv.firing++;
                        if (!firingNames.TryGetValue(gate.id, out var names)) firingNames[gate.id] = names = new List<string>();
                        if (names.Count < kFiringNames) names.Add(c.name ??= LineName(c.line));
                    }

                    var st = Get(c, gate.id);
                    var wasFiring = (st.m_Flags & RuleStateFlags.Holding) != 0; // Holding on a gate = "was firing"
                    var active = (st.m_Flags & RuleStateFlags.Active) != 0;
                    var writes = rule.auto || applyAll;
                    if (writes) {
                        var whileMode = gate.p.mode == "while";
                        var cooling = gate.p.cooldown > 0 && st.m_LastFired != 0 && m_Frame - st.m_LastFired < gate.p.cooldown * HourFrames;
                        if (fires) {
                            if (whileMode && !active) { Snapshot(gate, c); Set(c, gate.id, new RuleTP_StateWrite { set = RuleStateFlags.Active }); active = true; }
                            if (!cooling || whileMode && !wasFiring) RunActions(G, gate, "then", c, !wasFiring, namesToPrefabs);
                        } else {
                            if (whileMode && active) { Release(G, gate, c, "conditions stopped holding"); active = false; }
                            RunActions(G, gate, "else", c, wasFiring, namesToPrefabs);
                        }
                        Set(c, gate.id, fires ? new RuleTP_StateWrite { set = RuleStateFlags.Holding } : new RuleTP_StateWrite { clear = RuleStateFlags.Holding });
                    }
                    if (active) lv.active++;
                    Flush(c);
                }

                if (c.facts.isNew || (em.GetComponentData<TP_LineSchedule>(c.line).m_Flags & LineScheduleFlags.RulesSeen) == 0) {
                    var schedule = em.GetComponentData<TP_LineSchedule>(c.line);
                    schedule.m_Flags |= LineScheduleFlags.RulesSeen;
                    em.SetComponentData(c.line, schedule);
                }
            }

            // Publish.
            var list = new List<RuleLive>(live.Count);
            foreach (var lv in live.Values) {
                if (m_LastApplied.TryGetValue(lv.id, out var last)) { lv.sinceApplied = (int)Math.Min(int.MaxValue, m_Frame - last.frame); lv.lastApplied = last.lines; }
                if (firingNames.TryGetValue(lv.id, out var names)) lv.firingLines = names.ToArray();
                list.Add(lv);
            }
            Live = list.ToArray();
            LiveFrame = m_Frame;
            var nodes = new List<RuleNodeLive>(m_LiveAcc.Count);
            foreach (var kv in m_LiveAcc) nodes.Add(new RuleNodeLive { id = kv.Key, trueCount = kv.Value.t, count = kv.Value.n, min = kv.Value.min, max = kv.Value.max, hasFocus = kv.Value.hasFocus, focus = kv.Value.focus });
            NodeLive = nodes.ToArray();
        }

        private bool InScope(LineCtx c, RuleGraphNode scope) {
            if (scope.d.type != c.type || scope.d.cargo != c.cargo) return false;
            if (!string.IsNullOrEmpty(scope.d.nameContains)) {
                c.name ??= LineName(c.line);
                if (c.name.IndexOf(scope.d.nameContains, StringComparison.OrdinalIgnoreCase) < 0) return false;
            }
            if (!string.IsNullOrEmpty(scope.p.group)) {
                var em = EntityManager;
                if (!em.HasComponent<TP_BoardLink>(c.line)) return false;
                if (!string.Equals(em.GetComponentData<TP_BoardLink>(c.line).m_Group.ToString(), scope.p.group, StringComparison.OrdinalIgnoreCase)) return false;
            }
            return true;
        }

        // --- Actions ---

        /// <summary>The actions wired out of a gate's port; <paramref name="edge"/> = the gate just switched to this side.</summary>
        private void RunActions(Graph G, RuleGraphNode gate, string port, LineCtx c, bool edge, Dictionary<string, Entity> prefabs) {
            if (!G.outOf.TryGetValue(gate.id, out var outs)) return;
            foreach (var e in outs) {
                // Older graphs wire actions from "out": that is Then.
                var from = e.fromPort == "out" ? "then" : e.fromPort;
                if (from != port) continue;
                var a = G.byId[e.to];
                var what = ApplyAction(G, a, c, edge, prefabs);
                if (what == null) continue;
                var st = Get(c, gate.id);
                Set(c, gate.id, new RuleTP_StateWrite { lastFired = m_Frame });
                _ = st;
                var count = m_LastApplied.TryGetValue(gate.id, out var last) && last.frame == m_Frame ? last.lines + 1 : 1;
                m_LastApplied[gate.id] = (m_Frame, count);
                AddLog(gate, c, what, a.kind == "alert");
            }
        }

        /// <summary>One action on one line: what it changed (for the log), or null when nothing changed.</summary>
        private string ApplyAction(Graph G, RuleGraphNode a, LineCtx c, bool edge, Dictionary<string, Entity> prefabs) {
            var em = EntityManager;
            var p = a.p;
            switch (a.kind) {
                case "models": case "schedule": case "hours": case "timetable": case "options": {
                    var r = new Rule { type = c.type, cargo = c.cargo };
                    if (a.kind == "models") { r.primary = a.d.primary ?? new List<string>(); r.secondary = a.d.secondary ?? new List<string>(); }
                    if (a.kind == "schedule") r.bands = a.d.bands ?? new List<BandDto>();
                    if (a.kind == "hours") r.serviceHours = a.d.serviceHours;
                    if (a.kind == "timetable") r.timetable = a.d.timetable;
                    if (a.kind == "options") r.options = a.d.options;
                    return ApplyRule(c.line, r, prefabs) ? a.kind switch {
                        "models" => "set the vehicle models",
                        "schedule" => "set the schedule",
                        "hours" => "set the service hours",
                        "timetable" => "set the timetable",
                        _ => "set the line options",
                    } : null;
                }
                case "setFleet": {
                    var n = (int)Math.Round(InNum(G, a.id, "value", c, p.value));
                    return SetAllDay(c.line, BandMode.Fleet, Math.Max(1, Math.Min(200, n))) ? $"fleet set to {Math.Max(1, Math.Min(200, n))}" : null;
                }
                case "addVehicles": {
                    // Relative: only on the gate's switch (or after its cooldown), never every tick.
                    if (!edge) return null;
                    var d = (int)Math.Round(InNum(G, a.id, "value", c, p.value));
                    var baseFleet = (int)Math.Round(Metric(c, RuleMetrics.Target));
                    var n = Math.Max(1, Math.Min(200, baseFleet + d));
                    return SetAllDay(c.line, BandMode.Fleet, n) ? $"fleet {baseFleet} → {n} ({(d >= 0 ? "+" : "")}{d})" : null;
                }
                case "setHeadway": {
                    var minutes = Math.Max(0.5, InNum(G, a.id, "value", c, p.value));
                    var seconds = (float)(minutes * BandMath.kSecondsPerClockMinute);
                    return SetAllDay(c.line, BandMode.Headway, 0, seconds) ? $"headway set to {Math.Round(minutes)} min" : null;
                }
                case "switchPlan": {
                    var planner = Planner();
                    if (planner == null || string.IsNullOrWhiteSpace(p.text)) return null;
                    var before = planner.ReadScheduleOf(c.line).plan;
                    planner.SwitchPlan(new[] { c.line }, p.text);
                    var after = planner.ReadScheduleOf(c.line).plan;
                    return before != after ? $"switched to plan \"{p.text}\"" : null;
                }
                case "alert":
                    // Once as the rule starts firing on the line, not every tick.
                    return edge ? (string.IsNullOrWhiteSpace(p.text) ? "alert" : p.text) : null;
                default:
                    return null;
            }
        }

        /// <summary>The line's schedule as one all-day band of a mode (Fleet or Headway), switched on; true if it changed.</summary>
        private bool SetAllDay(Entity line, BandMode mode, int fleet, float headway = 0) {
            var planner = Planner();
            if (planner == null) return false;
            var dto = planner.ReadScheduleOf(line);
            var b = dto.bands.Length == 1 ? dto.bands[0] : null;
            if (dto.enabled && b != null && b.start == 0 && b.end == (uint)TimeSystem.kTicksPerDay && (BandMode)b.mode == mode
                && (mode == BandMode.Fleet ? b.fleet == fleet : Math.Abs(b.headway - headway) < 0.5f)) return false;
            dto.enabled = true;
            dto.template = null; dto.group = null;
            dto.bands = new[] { new BandDto { start = 0, end = (uint)TimeSystem.kTicksPerDay, mode = (int)mode, fleet = fleet, headway = headway, fare = -1 } };
            planner.WriteSchedule(dto);
            return true;
        }

        // --- While: snapshot and restore ---

        private sealed class Snap {
            public ScheduleDto schedule;
            public List<string> primary = new List<string>(), secondary = new List<string>();
            public bool baseline;
            public bool paid, day, night;
        }

        private void Snapshot(RuleGraphNode gate, LineCtx c) {
            var em = EntityManager;
            var planner = Planner();
            if (planner == null) return;
            var s = new Snap { schedule = planner.ReadScheduleOf(c.line) };
            var sched = em.GetComponentData<TP_LineSchedule>(c.line);
            s.baseline = sched.m_AppliedModelBand >= 0 && em.HasBuffer<TP_BaselineModel>(c.line);
            if (s.baseline) foreach (var m in em.GetBuffer<TP_BaselineModel>(c.line, true)) { s.primary.Add(PrefabName(m.m_Primary)); s.secondary.Add(PrefabName(m.m_Secondary)); }
            else if (em.HasBuffer<VehicleModel>(c.line)) foreach (var m in em.GetBuffer<VehicleModel>(c.line, true)) { s.primary.Add(PrefabName(m.m_PrimaryPrefab)); s.secondary.Add(PrefabName(m.m_SecondaryPrefab)); }
            var route = em.GetComponentData<Route>(c.line);
            s.paid = RouteUtils.CheckOption(route, RouteOption.PaidTicket);
            s.day = RouteUtils.CheckOption(route, RouteOption.Day);
            s.night = RouteUtils.CheckOption(route, RouteOption.Night);
            var buf = em.GetBuffer<TP_RuleSnapshot>(c.line);
            TP_RuleSnapshot.Write(buf, TP_RuleState.Key(gate.id), JsonConvert.SerializeObject(s));
        }

        /// <summary>A While rule lets the line go: its snapshot is put back.</summary>
        private void Release(Graph G, RuleGraphNode gate, LineCtx c, string why) {
            var em = EntityManager;
            var key = TP_RuleState.Key(gate.id);
            Set(c, gate.id, new RuleTP_StateWrite { clear = RuleStateFlags.Active | RuleStateFlags.Holding });
            var json = em.HasBuffer<TP_RuleSnapshot>(c.line) ? TP_RuleSnapshot.Read(em.GetBuffer<TP_RuleSnapshot>(c.line), key) : null;
            if (json == null) return;
            try {
                var s = JsonConvert.DeserializeObject<Snap>(json);
                var planner = Planner();
                if (s?.schedule != null && planner != null) {
                    s.schedule.entity = c.line;
                    s.schedule.template = null; s.schedule.group = null;
                    // Entity references from before a reload are stale; drop them rather than write garbage.
                    foreach (var b in s.schedule.bands ?? Array.Empty<BandDto>()) {
                        if (b.line != Entity.Null && !em.Exists(b.line)) b.line = Entity.Null;
                        b.primary = Array.FindAll(b.primary ?? Array.Empty<Entity>(), x => em.Exists(x));
                        b.secondary = Array.FindAll(b.secondary ?? Array.Empty<Entity>(), x => em.Exists(x));
                    }
                    planner.WriteSchedule(s.schedule);
                }
                if (s != null) {
                    var prefabs = PrefabsByName();
                    var primary = new List<Entity>(); var secondary = new List<Entity>();
                    foreach (var n in s.primary) primary.Add(n != null && prefabs.TryGetValue(n, out var e) ? e : Entity.Null);
                    foreach (var n in s.secondary) secondary.Add(n != null && prefabs.TryGetValue(n, out var e) ? e : Entity.Null);
                    SetModelsExact(c.line, primary, secondary);
                    SetOption(c.line, RouteOption.PaidTicket, s.paid);
                    SetOption(c.line, RouteOption.Day, s.day);
                    SetOption(c.line, RouteOption.Night, s.night);
                }
            } catch (Exception ex) {
                m_Log.Warn($"Rule snapshot for {c.line} unreadable: {ex.Message}");
            }
            TP_RuleSnapshot.Remove(em.GetBuffer<TP_RuleSnapshot>(c.line), key);
            AddLog(gate, c, $"put back as it was ({why})", false);
        }

        /// <summary>Writes the line's models exactly (an empty list = any model), where a rule would.</summary>
        private void SetModelsExact(Entity line, List<Entity> primary, List<Entity> secondary) {
            var em = EntityManager;
            var n = Math.Max(primary.Count, secondary.Count);
            var schedule = em.GetComponentData<TP_LineSchedule>(line);
            if (schedule.m_AppliedModelBand >= 0 && em.HasBuffer<TP_BaselineModel>(line)) {
                var baseline = em.GetBuffer<TP_BaselineModel>(line);
                if (SameModels(baseline, primary, secondary)) return;
                baseline.Clear();
                for (var i = 0; i < n; i++) baseline.Add(new TP_BaselineModel { m_Primary = At(primary, i), m_Secondary = At(secondary, i) });
            } else if (em.HasBuffer<VehicleModel>(line)) {
                var models = em.GetBuffer<VehicleModel>(line);
                if (SameModels(models, primary, secondary)) return;
                models.Clear();
                for (var i = 0; i < n; i++) models.Add(new VehicleModel { m_PrimaryPrefab = At(primary, i), m_SecondaryPrefab = At(secondary, i) });
            }
        }

        private string PrefabName(Entity prefab) => prefab == Entity.Null ? null : m_Prefabs.GetPrefabName(prefab);

        // --- Log ---

        private void AddLog(RuleGraphNode gate, LineCtx c, string text, bool alert) {
            m_Log2.Add(new RuleLogEntry {
                seq = ++m_LogSeq,
                time = (int)(math.frac(Time().normalizedTime) * TimeSystem.kTicksPerDay),
                rule = gate.id,
                ruleName = string.IsNullOrEmpty(gate.d.name) ? "Rule" : gate.d.name,
                line = c.name ??= LineName(c.line),
                text = text,
                alert = alert,
            });
            if (m_Log2.Count > kLogMax) m_Log2.RemoveRange(0, m_Log2.Count - kLogMax);
            Log = m_Log2.ToArray();
        }
    }
}
