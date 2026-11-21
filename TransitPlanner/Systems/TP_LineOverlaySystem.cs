namespace TransitPlanner.Systems {
    #region Using Statements

    using Colossal.Mathematics;

    using Game;
    using Game.Common;
    using Game.Net;
    using Game.Pathfind;
    using Game.Prefabs;
    using Game.Rendering;
    using Game.Routes;
    using Game.Simulation;
    using Game.Tools;
    using Game.Vehicles;

    using Unity.Burst;
    using Unity.Collections;
    using Unity.Entities;
    using Unity.Jobs;
    using Unity.Mathematics;

    using ModsCommon.Systems;

    using TransitPlanner.Components;
    using TransitPlanner.Domain;

    using Color = UnityEngine.Color;

    #endregion

    /// <summary>
    /// The schedule drawn on the city: every passenger line over the roads and tracks it really
    /// uses, through the game's overlay renderer (Rendering phase, as <see cref="TP_WorldOverlaySystem"/>).
    /// What sets it apart from a plain "bold lines" view is that the picture is the schedule:
    /// <list type="bullet">
    /// <item>width = how often the line runs right now (a frequent-network map that changes through the day);</item>
    /// <item>a line that is not running now (closed period, Off band, Inactive, day/night-only) is faint and dashed;</item>
    /// <item>stops grow with the crowd waiting and warm up when the average wait is long; the timetable's
    /// departure stop and timed stops carry the line map's marks; a stop skipped by every line is hollow;</item>
    /// <item>vehicles as capsules on their line: hollow while boarding, amber while held;</item>
    /// <item>colour by line, by load per leg, or by lateness per leg (<see cref="Setting.LineOverlayColor"/>).</item>
    /// </list>
    /// </summary>
    /// <remarks>
    /// Geometry as Better Transit View (kurupted/CS2TransitView, MIT) found it: each segment's
    /// <c>PathElement</c> lanes' <c>Curve</c>, cut to <c>m_TargetDelta</c>, with lanes shared by
    /// several lines tallied first so each line takes its place in a ribbon. The schedule data is
    /// read on the main thread every <see cref="kRefresh"/> frames into persistent maps; the
    /// drawing is a Burst job chained on the overlay buffer, reading vehicle positions live.
    /// </remarks>
    public partial class TP_LineOverlaySystem : CommonGameSystemBase {
        private const int   kRefresh = 15;
        /// <summary>Simulation seconds in a clock hour (a day is ~4369 s).</summary>
        private const float kHourSeconds = TimeSystem.kTicksPerDay / 24f / 60f;
        /// <summary>A boarding vehicle whose departure is this many frames away is "held".</summary>
        private const uint  kHeldFrames = 120;

        private struct LineInfo { public Color color; public float width; public bool running; }
        private struct StopInfo { public int waiting; public float wait; public bool anchor; public bool timed; public bool hollow; }
        private struct VehicleInfo { public Entity entity; public Color color; public byte state; }
        private const byte kRunning = 0, kBoarding = 1, kHeld = 2;

        private OverlayRenderSystem m_Overlay;
        private CameraUpdateSystem  m_Camera;
        private ToolSystem          m_Tools;
        private TimeSystem          m_Time;
        private SimulationSystem    m_Simulation;
        private TP_InfoviewSystem   m_Infoview;
        private EntityQuery         m_Lines;

        private NativeHashMap<Entity, LineInfo> m_LineInfo;
        private NativeHashMap<Entity, Color>    m_SegmentColor;
        private NativeHashMap<Entity, StopInfo> m_StopInfo;
        private NativeList<VehicleInfo>         m_Vehicles;
        private JobHandle m_Last;
        private int       m_Countdown;
        private int       m_HiddenTypes;

        protected override void OnCreate() {
            base.OnCreate();
            m_Overlay    = World.GetOrCreateSystemManaged<OverlayRenderSystem>();
            m_Camera     = World.GetOrCreateSystemManaged<CameraUpdateSystem>();
            m_Tools      = World.GetOrCreateSystemManaged<ToolSystem>();
            m_Time       = World.GetOrCreateSystemManaged<TimeSystem>();
            m_Simulation = World.GetOrCreateSystemManaged<SimulationSystem>();
            m_Infoview   = World.GetOrCreateSystemManaged<TP_InfoviewSystem>();
            m_Lines = SystemAPI.QueryBuilder()
                               .WithAll<Route, TransportLine, Game.Routes.Color, RouteSegment, RouteWaypoint, PrefabRef>()
                               .WithNone<HiddenRoute, Temp, Deleted>()
                               .Build();
            m_LineInfo     = new NativeHashMap<Entity, LineInfo>(256, Allocator.Persistent);
            m_SegmentColor = new NativeHashMap<Entity, Color>(2048, Allocator.Persistent);
            m_StopInfo     = new NativeHashMap<Entity, StopInfo>(2048, Allocator.Persistent);
            m_Vehicles     = new NativeList<VehicleInfo>(512, Allocator.Persistent);
        }

        protected override void OnDestroy() {
            m_Last.Complete();
            m_LineInfo.Dispose();
            m_SegmentColor.Dispose();
            m_StopInfo.Dispose();
            m_Vehicles.Dispose();
            base.OnDestroy();
        }

        private bool Wanted(Setting setting) {
            switch (setting.LineOverlay) {
                case LineOverlayMode.Always: return true;
                case LineOverlayMode.TransitViews:
                    if (m_Infoview.Active) return true;
                    var name = m_Tools.activeInfoview != null ? m_Tools.activeInfoview.name : null;
                    return name == "Transport" || name == "TransitPlanner";
                default: return false;
            }
        }

        protected override void OnUpdate() {
            var setting = Mod.Instance?.Settings as Setting;
            if (setting == null || m_Lines.IsEmptyIgnoreFilter || !Wanted(setting)) { m_Countdown = 0; return; }
            var lines = m_Lines.ToEntityArray(Allocator.TempJob);
            // A change of the type filter is shown at once, not on the next refresh.
            if (setting.LineOverlayHiddenTypes != m_HiddenTypes) { m_HiddenTypes = setting.LineOverlayHiddenTypes; m_Countdown = 0; }
            if (--m_Countdown <= 0) {
                m_Countdown = kRefresh;
                m_Last.Complete();
                Refresh(lines, setting);
            }

            var buffer = m_Overlay.GetBuffer(out var deps);
            var job = new DrawJob {
                m_Lines        = lines,
                m_Buffer       = buffer,
                m_Zoom         = m_Camera.zoom,
                m_Scale        = setting.LineOverlayWidth / 100f,
                m_Schedule     = setting.LineOverlayFrequencyWidth,
                m_Arrows       = setting.LineOverlayArrows,
                m_Stops        = setting.LineOverlayStops,
                m_DrawVehicles = setting.LineOverlayVehicles,
                m_ByLeg        = setting.LineOverlayColor != LineOverlayColorMode.Line,
                m_LineInfo     = m_LineInfo,
                m_SegmentColor = m_SegmentColor,
                m_StopInfo     = m_StopInfo,
                m_Vehicles     = m_Vehicles.AsDeferredJobArray(),
                m_Segments     = SystemAPI.GetBufferLookup<RouteSegment>(true),
                m_Waypoints    = SystemAPI.GetBufferLookup<RouteWaypoint>(true),
                m_Paths        = SystemAPI.GetBufferLookup<PathElement>(true),
                m_Curves       = SystemAPI.GetComponentLookup<Curve>(true),
                m_Connected    = SystemAPI.GetComponentLookup<Connected>(true),
                m_TransportStops = SystemAPI.GetComponentLookup<Game.Routes.TransportStop>(true),
                m_Transforms   = SystemAPI.GetComponentLookup<Game.Objects.Transform>(true),
                m_Interpolated = SystemAPI.GetComponentLookup<InterpolatedTransform>(true),
            };
            m_Last = job.Schedule(JobHandle.CombineDependencies(Dependency, deps));
            lines.Dispose(m_Last);
            m_Overlay.AddBufferWriter(m_Last);
            Dependency = m_Last;
        }

        /// <summary>Reads the schedule side of the picture: per line, per leg, per stop, per vehicle.</summary>
        private void Refresh(NativeArray<Entity> lines, Setting setting) {
            var em = EntityManager;
            m_LineInfo.Clear(); m_SegmentColor.Clear(); m_StopInfo.Clear(); m_Vehicles.Clear();
            var t          = math.frac(m_Time.normalizedTime);
            var frameOfDay = (uint)(t * TimeSystem.kTicksPerDay);
            var night      = t < 0.25f || t >= 11f / 12f;
            var frame      = m_Simulation.frameIndex;
            var byFrequency = setting.LineOverlayFrequencyWidth;
            // Stops: how many lines call and how many of them skip it now (hollow only when all do).
            var calls = new NativeHashMap<Entity, int2>(1024, Allocator.Temp);

            foreach (var line in lines) {
                var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
                if (!em.HasComponent<TransportLineData>(prefab)) continue;
                var lineData = em.GetComponentData<TransportLineData>(prefab);
                if (!lineData.m_PassengerTransport) continue;
                // The legend's type filter: a hidden type's lines are not drawn (and their stops and vehicles with them).
                if ((setting.LineOverlayHiddenTypes & (1 << (int)lineData.m_TransportType)) != 0) continue;
                Color color = em.GetComponentData<Game.Routes.Color>(line).m_Color;
                color.a = 1f;

                // Running now? The vanilla options (as TransportLineSystem decides) and our closed periods.
                var mask = em.GetComponentData<Route>(line).m_OptionMask;
                bool Has(RouteOption o) => (mask & (1u << (int)o)) != 0;
                var running = !Has(RouteOption.Inactive) && !(Has(RouteOption.Day) && night) && !(Has(RouteOption.Night) && !night);
                if (running && em.HasBuffer<TP_ClosedPeriod>(line) && em.HasComponent<TP_LineSchedule>(line)) {
                    running = ClosedHours.InService(em.GetBuffer<TP_ClosedPeriod>(line, true), em.GetComponentData<TP_LineSchedule>(line), frameOfDay);
                }
                // Width from departures per clock hour: ~4 an hour is the reference, sqrt so a 2-min
                // line is not ten times a 20-min one.
                var interval = em.GetComponentData<TransportLine>(line).m_VehicleInterval;
                var trips    = interval > 0f ? kHourSeconds / interval : 0f;
                var width    = byFrequency ? math.clamp(math.sqrt(trips / 4f), 0.45f, 1.7f) : 1f;
                m_LineInfo[line] = new LineInfo { color = color, width = width, running = running };

                var waypoints = em.GetBuffer<RouteWaypoint>(line, true);
                var segments  = em.GetBuffer<RouteSegment>(line, true);

                // Colour per leg: load of the vehicles heading to the leg's end, or achieved / planned time.
                if (setting.LineOverlayColor == LineOverlayColorMode.Lateness) {
                    foreach (var s in segments) {
                        var seg = s.m_Segment;
                        if (!em.HasComponent<RouteInfo>(seg) || !em.HasComponent<PathInformation>(seg)) continue;
                        var plan = em.GetComponentData<PathInformation>(seg).m_Duration;
                        var real = em.GetComponentData<RouteInfo>(seg).m_Duration;
                        var r = plan > 0f && real > 0f ? real / plan : 1f;
                        m_SegmentColor[seg] = r >= 1.5f ? new Color(0.94f, 0.33f, 0.29f) : r >= 1.2f ? new Color(0.98f, 0.76f, 0.27f) : new Color(0.47f, 0.80f, 0.55f);
                    }
                } else if (setting.LineOverlayColor == LineOverlayColorMode.Load && em.HasBuffer<RouteVehicle>(line)) {
                    var sum = new NativeArray<float2>(segments.Length, Allocator.Temp);
                    foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                        if (!em.HasComponent<Target>(rv.m_Vehicle)) continue;
                        var target = em.GetComponentData<Target>(rv.m_Vehicle).m_Target;
                        if (!em.HasComponent<Waypoint>(target) || segments.Length == 0) continue;
                        var load = CargoMath.LoadShare(em, rv.m_Vehicle);
                        if (load < 0f) continue;
                        // Segment j runs from waypoint j to j + 1: heading to w = on segment w − 1.
                        var j = (em.GetComponentData<Waypoint>(target).m_Index - 1 + segments.Length) % segments.Length;
                        sum[j] += new float2(load, 1f);
                    }
                    for (var j = 0; j < segments.Length; j++) {
                        m_SegmentColor[segments[j].m_Segment] = sum[j].y > 0f ? LoadColor(sum[j].x / sum[j].y) : new Color(0.55f, 0.58f, 0.62f);
                    }
                    sum.Dispose();
                }

                // Stops: waiting on this line's waypoint, the schedule's marks, skipped now.
                var anchor = em.HasComponent<TP_Timetable>(line) ? em.GetComponentData<TP_Timetable>(line).m_StopIndex : -1;
                var timed  = em.HasBuffer<TP_TimingPoint>(line) ? em.GetBuffer<TP_TimingPoint>(line, true) : default;
                for (var w = 0; w < waypoints.Length; w++) {
                    var wp = waypoints[w].m_Waypoint;
                    if (!em.HasComponent<Connected>(wp)) continue;
                    var stop = em.GetComponentData<Connected>(wp).m_Connected;
                    if (stop == Entity.Null || !em.HasComponent<Game.Objects.Transform>(stop)) continue;
                    m_StopInfo.TryGetValue(stop, out var info);
                    if (em.HasComponent<WaitingPassengers>(wp)) {
                        var wq = em.GetComponentData<WaitingPassengers>(wp);
                        info.waiting += wq.m_Count;
                        info.wait = math.max(info.wait, wq.m_AverageWaitingTime);
                    }
                    if (w == anchor && em.HasComponent<TP_Timetable>(line)) info.anchor = true;
                    if (timed.IsCreated) for (var k = 0; k < timed.Length; k++) if (timed[k].m_Waypoint == w && timed[k].ActiveAt(frameOfDay)) info.timed = true;
                    m_StopInfo[stop] = info;
                    calls.TryGetValue(stop, out var c);
                    calls[stop] = c + new int2(1, em.HasComponent<TP_SkippedNow>(wp) ? 1 : 0);
                }

                // Vehicles: their state now; the job reads their position every frame.
                if (setting.LineOverlayVehicles && em.HasBuffer<RouteVehicle>(line)) {
                    foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                        var v = rv.m_Vehicle;
                        var state = kRunning;
                        if (em.HasComponent<Game.Vehicles.PublicTransport>(v)) {
                            var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(v);
                            if ((pt.m_State & PublicTransportFlags.Boarding) != 0) state = pt.m_DepartureFrame > frame + kHeldFrames ? kHeld : kBoarding;
                        }
                        m_Vehicles.Add(new VehicleInfo { entity = v, color = color, state = state });
                    }
                }
            }
            foreach (var kv in calls) {
                if (kv.Value.y < kv.Value.x || !m_StopInfo.TryGetValue(kv.Key, out var info)) continue;
                info.hollow = true;
                m_StopInfo[kv.Key] = info;
            }
            calls.Dispose();
        }

        private static Color LoadColor(float r) =>
            r >= 0.9f ? new Color(0.94f, 0.35f, 0.29f) : r >= 0.6f ? new Color(0.98f, 0.76f, 0.27f) : new Color(0.47f, 0.80f, 0.55f);

        /// <summary>
        /// The drawing, matched to Better Transit View's look number for number (kurupted/CS2TransitView,
        /// MIT, Copyright (c) 2025 gnznroses): line width 4–48 m over camera zoom 1600–10000, no
        /// casing, whole lane curves with a round end cap, shared lanes as a ribbon (85 % spacing,
        /// each line 30 % thinner per extra line, floor 35 %); stops 4.5–49.5 m over zoom
        /// 1000–14000 (pow 0.7) as black / colour (or a ring split per line) / black / white discs
        /// lifted 1.2 m; vehicles as white-edged capsules 6–20 m wide. With <see cref="m_Schedule"/>
        /// the planner's own layer goes on top: width by frequency, dashed when not running, the
        /// wait glow, the timetable marks and vehicle states.
        /// </summary>
        [BurstCompile]
        private struct DrawJob : IJob {
            [ReadOnly] public NativeArray<Entity> m_Lines;
            public OverlayRenderSystem.Buffer m_Buffer;
            public float m_Zoom;
            /// <summary>The Line width setting as a factor (1 = Better Transit View's size).</summary>
            public float m_Scale;
            public bool  m_Arrows, m_Stops, m_DrawVehicles, m_ByLeg, m_Schedule;
            [ReadOnly] public NativeHashMap<Entity, LineInfo> m_LineInfo;
            [ReadOnly] public NativeHashMap<Entity, Color>    m_SegmentColor;
            [ReadOnly] public NativeHashMap<Entity, StopInfo> m_StopInfo;
            [ReadOnly] public NativeArray<VehicleInfo>        m_Vehicles;
            [ReadOnly] public BufferLookup<RouteSegment>  m_Segments;
            [ReadOnly] public BufferLookup<RouteWaypoint> m_Waypoints;
            [ReadOnly] public BufferLookup<PathElement>   m_Paths;
            [ReadOnly] public ComponentLookup<Curve>                  m_Curves;
            [ReadOnly] public ComponentLookup<Connected>              m_Connected;
            [ReadOnly] public ComponentLookup<Game.Routes.TransportStop>          m_TransportStops;
            [ReadOnly] public ComponentLookup<Game.Objects.Transform> m_Transforms;
            [ReadOnly] public ComponentLookup<InterpolatedTransform>  m_Interpolated;

            private float LineThickness => math.lerp(4f, 48f, math.saturate((m_Zoom - 1600f) / (10000f - 1600f))) * m_Scale;
            private float FarT => math.pow(math.saturate((m_Zoom - 1000f) / (14000f - 1000f)), 0.7f);

            public void Execute() {
                // Pass 1: which lines use each lane.
                var lanes = new NativeParallelMultiHashMap<Entity, Entity>(4096, Allocator.Temp);
                for (var i = 0; i < m_Lines.Length; i++) {
                    var line = m_Lines[i];
                    if (!m_LineInfo.ContainsKey(line)) continue;
                    foreach (var seg in m_Segments[line]) {
                        if (!m_Paths.TryGetBuffer(seg.m_Segment, out var path)) continue;
                        foreach (var el in path) if (!Contains(lanes, el.m_Target, line)) lanes.Add(el.m_Target, line);
                    }
                }
                // Pass 2: lines; with the schedule layer, the ones not running now first (dashed, underneath).
                for (var pass = 0; pass < 2; pass++) {
                    for (var i = 0; i < m_Lines.Length; i++) {
                        var line = m_Lines[i];
                        if (!m_LineInfo.TryGetValue(line, out var info)) continue;
                        var running = info.running || !m_Schedule;
                        if (running != (pass == 1)) continue;
                        DrawLine(line, info, running, lanes);
                    }
                }
                // Vehicles, then stops on top, as Better Transit View layers them.
                if (m_DrawVehicles) DrawVehicles();
                if (m_Stops) DrawStops();
                lanes.Dispose();
            }

            private void DrawLine(Entity line, LineInfo info, bool running, NativeParallelMultiHashMap<Entity, Entity> lanes) {
                var thickness = LineThickness;
                var ribbon = thickness * 0.85f;
                foreach (var seg in m_Segments[line]) {
                    if (!m_Paths.TryGetBuffer(seg.m_Segment, out var path)) continue;
                    var color = info.color;
                    if (m_ByLeg && m_SegmentColor.TryGetValue(seg.m_Segment, out var legColor)) color = legColor;
                    foreach (var el in path) {
                        if (!m_Curves.TryGetComponent(el.m_Target, out var curve)) continue;
                        int count = 0, index = 0;
                        if (lanes.TryGetFirstValue(el.m_Target, out var other, out var it)) {
                            do { count++; if (other.Index < line.Index) index++; } while (lanes.TryGetNextValue(out other, ref it));
                        }
                        var scale = count > 1 ? math.max(0.35f, 1f - (count - 1) * 0.3f) : 1f;
                        var width = thickness * scale * (m_Schedule ? info.width : 1f);
                        var bezier = curve.m_Bezier;
                        if (count > 1) bezier = Offset(bezier, (index - (count - 1) / 2f) * ribbon * scale);
                        if (running) {
                            m_Buffer.DrawCurve(color, bezier, width, new float2(0f, 1f));
                            if (m_Arrows) {
                                var part = MathUtils.Cut(bezier, el.m_TargetDelta);
                                if (MathUtils.Length(part.xz) > width * 6f) Arrow(part, width);
                            }
                        } else {
                            // Not running now (schedule layer): faint dashes.
                            color.a = 0.35f;
                            var len = MathUtils.Length(bezier.xz);
                            var n = math.max(1, (int)(len / (thickness * 2.5f)));
                            for (var k = 0; k < n; k += 2) m_Buffer.DrawCurve(color, MathUtils.Cut(bezier, new float2(k / (float)n, (k + 1) / (float)n)), width * 0.7f);
                        }
                    }
                }
            }

            private static bool Contains(NativeParallelMultiHashMap<Entity, Entity> map, Entity key, Entity value) {
                if (!map.TryGetFirstValue(key, out var v, out var it)) return false;
                do { if (v == value) return true; } while (map.TryGetNextValue(out v, ref it));
                return false;
            }

            private static Bezier4x3 Offset(Bezier4x3 c, float by) {
                var up = new float3(0f, 1f, 0f);
                var ra = math.normalizesafe(math.cross(up, MathUtils.Tangent(c, 0f)));
                var rd = math.normalizesafe(math.cross(up, MathUtils.Tangent(c, 1f)));
                var rm = math.normalizesafe(ra + rd);
                c.a += ra * by; c.b += rm * by; c.c += rm * by; c.d += rd * by;
                return c;
            }

            private void Arrow(Bezier4x3 c, float width) {
                var p = MathUtils.Position(c, 0.5f);
                var t = MathUtils.Tangent(c, 0.5f);
                var d = math.normalizesafe(new float3(t.x, 0f, t.z));
                var r = new float3(-d.z, 0f, d.x);
                var size = width * 0.6f;
                var tip = p + d * size * 0.5f;
                var white = new Color(1f, 1f, 1f, 0.85f);
                m_Buffer.DrawLine(white, new Line3.Segment(tip - d * size + r * size * 0.7f, tip), width * 0.2f);
                m_Buffer.DrawLine(white, new Line3.Segment(tip - d * size - r * size * 0.7f, tip), width * 0.2f);
            }

            private void DrawStops() {
                // Stop → line colours (deduplicated by colour, as Better Transit View does).
                var stops = new NativeParallelMultiHashMap<Entity, Color>(1024, Allocator.Temp);
                for (var i = 0; i < m_Lines.Length; i++) {
                    var line = m_Lines[i];
                    if (!m_LineInfo.TryGetValue(line, out var info)) continue;
                    foreach (var wp in m_Waypoints[line]) {
                        if (!m_Connected.TryGetComponent(wp.m_Waypoint, out var conn) || !m_TransportStops.HasComponent(conn.m_Connected)) continue;
                        if (!m_Transforms.HasComponent(conn.m_Connected)) continue;
                        stops.Add(conn.m_Connected, info.color);
                    }
                }
                var stopThickness = math.lerp(4.5f, 4.5f * 11f, FarT) * m_Scale;
                var black = new Color(0f, 0f, 0f, 0.8f);
                var white = new Color(1f, 1f, 1f, 0.9f);
                var keys   = stops.GetKeyArray(Allocator.Temp);
                var done   = new NativeParallelHashSet<Entity>(keys.Length, Allocator.Temp);
                var colors = new NativeList<Color>(8, Allocator.Temp);
                foreach (var stop in keys) {
                    if (!done.Add(stop)) continue;
                    colors.Clear();
                    if (stops.TryGetFirstValue(stop, out var c, out var it)) {
                        do {
                            var dup = false;
                            for (var k = 0; k < colors.Length; k++) if (colors[k].r == c.r && colors[k].g == c.g && colors[k].b == c.b) { dup = true; break; }
                            if (!dup) colors.Add(c);
                        } while (stops.TryGetNextValue(out c, ref it));
                    }
                    if (colors.Length == 0) continue;
                    m_StopInfo.TryGetValue(stop, out var si);
                    var pos = m_Transforms[stop].m_Position + new float3(0f, 1.2f, 0f);
                    var outer = stopThickness * 2.5f;
                    var inner = stopThickness * 1.5f;
                    if (m_Schedule) {
                        // Schedule layer: the stop grows with the crowd; a long wait glows around it.
                        var grow = 1f + math.min(0.8f, 0.06f * math.sqrt(si.waiting));
                        outer *= grow; inner *= grow;
                        if (si.wait > 60f) { var halo = WaitColor(si.wait); halo.a = 0.45f; m_Buffer.DrawCircle(halo, pos, outer + stopThickness * 1.6f); }
                    }
                    m_Buffer.DrawCircle(black, pos, outer + stopThickness * 0.4f);
                    if (colors.Length == 1) m_Buffer.DrawCircle(colors[0], pos, outer);
                    else {
                        // Better Transit View's numbers as they are (ring at the mean of the two sizes).
                        var ringRadius = (outer + inner) * 0.5f;
                        var ringWidth  = (outer - inner) * 1.2f;
                        const int kPerColor = 10;
                        var per = math.PI * 2f / colors.Length;
                        var step = per / kPerColor;
                        for (var k = 0; k < colors.Length; k++) {
                            for (var sgm = 0; sgm < kPerColor; sgm++) {
                                var a1 = k * per + sgm * step;
                                var a2 = a1 + step;
                                m_Buffer.DrawLine(colors[k], new Line3.Segment(pos + new float3(math.cos(a1), 0f, math.sin(a1)) * ringRadius,
                                                                               pos + new float3(math.cos(a2), 0f, math.sin(a2)) * ringRadius), ringWidth);
                            }
                        }
                    }
                    m_Buffer.DrawCircle(black, pos, inner + stopThickness * 0.2f);
                    if (!(m_Schedule && si.hollow)) m_Buffer.DrawCircle(white, pos, inner);
                    if (m_Schedule) {
                        // Timetable marks, top right: a square for the departure stop, a ring for a timed stop.
                        var mark = pos + new float3(outer * 0.4f, 0f, outer * 0.4f);
                        var ms = stopThickness * 0.7f;
                        var gold = new Color(1f, 0.8f, 0.35f);
                        if (si.anchor) m_Buffer.DrawLine(gold, new Line3.Segment(mark - new float3(ms * 0.5f, 0f, 0f), mark + new float3(ms * 0.5f, 0f, 0f)), ms);
                        else if (si.timed) { m_Buffer.DrawCircle(gold, mark, ms * 1.2f); m_Buffer.DrawCircle(black, mark, ms * 0.6f); }
                    }
                }
                keys.Dispose(); done.Dispose(); colors.Dispose(); stops.Dispose();
            }

            private static Color WaitColor(float seconds) {
                var white = new Color(1f, 1f, 1f, 0.95f);
                var amber = new Color(1f, 0.72f, 0.3f, 0.95f);
                var red   = new Color(0.95f, 0.33f, 0.28f, 0.95f);
                if (seconds <= 120f) return Color.Lerp(white, amber, math.saturate((seconds - 60f) / 60f));
                return Color.Lerp(amber, red, math.saturate((seconds - 120f) / 120f));
            }

            private void DrawVehicles() {
                var width = math.lerp(6f, 20f, FarT) * m_Scale;
                var half  = width * 1.5f;
                var white = new Color(1f, 1f, 1f, 1f);
                var amber = new Color(1f, 0.72f, 0.3f, 1f);
                for (var i = 0; i < m_Vehicles.Length; i++) {
                    var v = m_Vehicles[i];
                    float3 pos; quaternion rot;
                    if (m_Interpolated.TryGetComponent(v.entity, out var it)) { pos = it.m_Position; rot = it.m_Rotation; }
                    else if (m_Transforms.TryGetComponent(v.entity, out var tr)) { pos = tr.m_Position; rot = tr.m_Rotation; }
                    else continue;
                    var fwd   = math.mul(rot, new float3(0f, 0f, 1f));
                    var raise = new float3(0f, 0.9f, 0f);
                    var front = pos + fwd * half + raise;
                    var back  = pos - fwd * half + raise;
                    var extra = fwd * width * 0.15f;
                    m_Buffer.DrawLine(white, new Line3.Segment(back - extra, front + extra), width * 1.3f);
                    // Body in the line colour; with the schedule layer, amber while held and hollow (edge only) while boarding.
                    if (m_Schedule && v.state == kBoarding) continue;
                    var body = m_Schedule && v.state == kHeld ? amber : v.color;
                    var lift = new float3(0f, 0.15f, 0f);
                    m_Buffer.DrawLine(body, new Line3.Segment(back + lift, front + lift), width);
                }
            }
        }
    }
}
