namespace TransitPlanner.Systems {
    #region Using Statements

    using System.Collections.Generic;

    using Colossal.UI.Binding;

    using Game.Common;
    using Game.Prefabs;
    using Game.Routes;
    using Game.Simulation;
    using Game.UI;
    using Game.UI.InGame;
    using Game.Vehicles;

    using Unity.Entities;
    using Unity.Mathematics;

    using TransitPlanner.Components;
    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// A "Transit Planner" section in the game's own selected-info panel for a line, one of its
    /// stops or one of its vehicles (TPF's Timetables recipe). For the line: vehicles running vs
    /// needed, the band in force, punctuality, load now vs usual this hour, the rule that last
    /// touched it and its worst problem. For a stop: waiting and average wait, what the line does
    /// there (editable), next times, other lines. For a vehicle: why and how long it is held, load,
    /// next stop, gap to the vehicle ahead, hold / release. And a button to the planner.
    /// </summary>
    /// <remarks>
    /// Not registered with the update system: created from <c>Mod.RegisterSystems</c> and added
    /// with <see cref="SelectedInfoUISystem.AddMiddleSection"/>, which pumps it. The UI side is
    /// <c>components/info-section.tsx</c>, keyed on this type's full name in
    /// <c>selectedInfoSectionComponents</c>. Its buttons use the planner's triggers.
    /// </remarks>
    public partial class TP_TimetableInfoSection : InfoSectionBase {
        protected override string group => nameof(TP_TimetableInfoSection);

        private TP_PlannerUISystem m_Planner;
        private TP_RulesSystem     m_Rules;
        private TimeSystem         m_Time;
        private SimulationSystem   m_Simulation;

        private Entity m_Line;
        private string m_Kind;
        private bool   m_Timetabled;
        private bool   m_Scheduled;
        private int    m_NextDeparture;
        private float  m_HeldMinutes;
        private float  m_GapMinutes;
        private string m_HoldReason;

        // Line
        private int    m_FleetNow, m_FleetTarget;
        private bool   m_Short;
        private string m_Band, m_NextBand;
        private float  m_OnTime, m_LateMinutes;
        private float  m_LoadNow, m_LoadUsual;
        private string m_LastRule;
        private string m_Problem, m_Fix;

        // Stop
        private int      m_Waypoint;
        private int      m_Waiting;
        private float    m_AvgWaitMinutes;
        private string   m_Mode;
        private bool     m_Cargo;
        private uint[]   m_Times;
        private List<Entity> m_Others = new List<Entity>();

        // Vehicle
        private Entity          m_Vehicle;
        private int             m_Riders, m_Capacity;
        private NameSystem.Name m_NextStop;
        private bool            m_HasNextStop;
        private float           m_EtaMinutes, m_AheadMinutes;
        private bool            m_Boarding, m_DispatchHeld;

        protected override void OnCreate() {
            base.OnCreate();
            m_Planner    = World.GetOrCreateSystemManaged<TP_PlannerUISystem>();
            m_Rules      = World.GetOrCreateSystemManaged<TP_RulesSystem>();
            m_Time       = World.GetOrCreateSystemManaged<TimeSystem>();
            m_Simulation = World.GetOrCreateSystemManaged<SimulationSystem>();
            m_InfoUISystem.AddMiddleSection(this);
        }

        protected override void Reset() {
            m_Line = Entity.Null;
            m_Kind = "";
            m_Timetabled = false;
            m_Scheduled = false;
            m_NextDeparture = -1;
            m_HeldMinutes = -1f;
            m_GapMinutes = -1f;
            m_HoldReason = "";
            m_FleetNow = m_FleetTarget = 0;
            m_Short = false;
            m_Band = m_NextBand = "";
            m_OnTime = m_LateMinutes = -1f;
            m_LoadNow = m_LoadUsual = -1f;
            m_LastRule = "";
            m_Problem = m_Fix = "";
            m_Waypoint = -1;
            m_Waiting = 0;
            m_AvgWaitMinutes = -1f;
            m_Mode = "";
            m_Cargo = false;
            m_Times = System.Array.Empty<uint>();
            m_Others.Clear();
            m_Vehicle = Entity.Null;
            m_Riders = m_Capacity = 0;
            m_NextStop = default;
            m_HasNextStop = false;
            m_EtaMinutes = m_AheadMinutes = -1f;
            m_Boarding = m_DispatchHeld = false;
        }

        /// <summary>Visible for anything that resolves to a transport line.</summary>
        protected override void OnUpdate() {
            var e = selectedEntity;
            var line = e == Entity.Null ? Entity.Null : m_Planner.ResolveLine(e, Entity.Null);
            visible = line != Entity.Null;
            // Live values (held time, next departure) move with the clock: refresh every update.
            if (visible) RequestUpdate();
        }

        /// <summary>Simulation seconds → clock minutes (DayClock under a slower-time mod).</summary>
        private static float Minutes(float seconds) => DayClock.ToDay(seconds * 60f) * 1440f / TimeSystem.kTicksPerDay;

        /// <summary>Simulation frames → clock minutes.</summary>
        private static float FrameMinutes(float frames) => DayClock.ToDay(frames) * 1440f / TimeSystem.kTicksPerDay;

        protected override void OnProcess() {
            var em = EntityManager;
            var e  = selectedEntity;
            m_Line = m_Planner.ResolveLine(e, Entity.Null);
            m_Kind = em.HasComponent<TransportLine>(e) ? "line" : em.HasComponent<Vehicle>(e) ? "vehicle" : "stop";
            m_Timetabled = em.HasComponent<TP_Timetable>(m_Line);
            m_Scheduled = em.HasComponent<TP_LineSchedule>(m_Line) && em.GetComponentData<TP_LineSchedule>(m_Line).Enabled;

            // The target gap (Improved Public Transport shows it on the line panel): the live headway.
            if (em.HasComponent<TransportLine>(m_Line))
                m_GapMinutes = Minutes(em.GetComponentData<TransportLine>(m_Line).m_VehicleInterval);

            var now = (uint)(math.frac(m_Time.normalizedTime) * TimeSystem.kTicksPerDay);
            if (m_Timetabled) {
                foreach (var d in m_Planner.Departures(m_Line)) {
                    if (d >= now) { m_NextDeparture = (int)d; break; }
                }
            }
            if (m_Kind == "line") ProcessLine(now);
            else if (m_Kind == "vehicle") ProcessVehicle(e);
            else ProcessStop(e);
        }

        private void ProcessLine(uint now) {
            var em     = EntityManager;
            var line   = m_Line;
            var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
            var data   = em.GetComponentData<TransportLineData>(prefab);
            var tl     = em.GetComponentData<TransportLine>(line);
            var vehicles = em.GetBuffer<RouteVehicle>(line, true);
            m_FleetNow    = vehicles.Length;
            m_FleetTarget = m_Planner.TargetFleet(line, data);
            m_Short       = (tl.m_Flags & TransportLineFlags.NotEnoughVehicles) != 0;

            // The band in force and the next one.
            if (m_Scheduled && em.HasBuffer<TP_ScheduleBand>(line)) {
                var bands = em.GetBuffer<TP_ScheduleBand>(line, true);
                var next = -1;
                for (var i = 0; i < bands.Length; i++) {
                    var b = bands[i];
                    if (b.m_Start <= now && now < b.m_End) m_Band = $"{BandText(b)} until {Clock(b.m_End)}";
                    if (b.m_Start > now && (next < 0 || b.m_Start < bands[next].m_Start)) next = i;
                }
                if (next >= 0) m_NextBand = $"{Clock(bands[next].m_Start)} · {BandText(bands[next])}";
            }

            var hour = (int)(now * 24L / TimeSystem.kTicksPerDay) % 24;
            if (m_Timetabled && em.HasBuffer<TP_Punctuality>(line)) {
                var p = em.GetBuffer<TP_Punctuality>(line, true);
                if (hour < p.Length && p[hour].m_Samples > 0) { m_OnTime = p[hour].m_OnTime; m_LateMinutes = Minutes(p[hour].m_Late); }
            }

            var riders = 0; var capacity = 0;
            foreach (var rv in vehicles) {
                m_Planner.CountRiders(rv.m_Vehicle, out var r, out var c);
                riders += r; capacity += c;
            }
            if (capacity > 0) m_LoadNow = (float)riders / capacity;
            if (em.HasBuffer<TP_LoadSample>(line)) {
                var s = em.GetBuffer<TP_LoadSample>(line, true);
                if (hour < s.Length && s[hour].m_Samples > 0) m_LoadUsual = s[hour].m_Load;
            }

            // The rule that last changed this line (the log is newest last).
            var log  = m_Rules.Log;
            var name = m_Rules.LineName(line);
            for (var i = log.Length - 1; i >= 0; i--) {
                if (log[i].line != name) continue;
                m_LastRule = $"{(string.IsNullOrEmpty(log[i].ruleName) ? log[i].rule : log[i].ruleName)} · {Clock((uint)log[i].time)}";
                break;
            }

            // The worst problem, first match wins.
            if (m_Short) m_Problem = $"Short of vehicles: {m_FleetNow} of {m_FleetTarget} running. The depots have none spare.";
            else if (m_OnTime >= 0f && m_OnTime < 0.7f) { m_Problem = $"Often late this hour: {math.round(m_OnTime * 100f)}% on time."; m_Fix = "margin"; }
            else if (m_LoadUsual > 0.9f) m_Problem = $"Crowded this hour: usually {math.round(m_LoadUsual * 100f)}% full.";
        }

        private void ProcessStop(Entity e) {
            var em   = EntityManager;
            var line = m_Line;
            var stop = m_Planner.FindStop(e);
            if (stop == Entity.Null) return;
            var data = em.GetComponentData<TransportLineData>(em.GetComponentData<PrefabRef>(line).m_Prefab);
            m_Cargo = data.m_CargoTransport && !data.m_PassengerTransport;

            // This line's waypoint at the stop (or at another platform of the same station).
            var wps = em.GetBuffer<RouteWaypoint>(line, true);
            var station = TopOwner(stop);
            for (var i = 0; i < wps.Length && m_Waypoint < 0; i++) {
                var s = SkipStops.StopOf(em, wps[i].m_Waypoint);
                if (s != Entity.Null && (s == stop || TopOwner(s) == station)) m_Waypoint = i;
            }
            if (m_Waypoint < 0) return;
            var wp = wps[m_Waypoint].m_Waypoint;
            if (em.HasComponent<WaitingPassengers>(wp)) {
                var w = em.GetComponentData<WaitingPassengers>(wp);
                m_Waiting = w.m_Count;
                m_AvgWaitMinutes = Minutes(w.m_AverageWaitingTime);
            }
            m_Mode  = m_Planner.StopModeOf(line, m_Waypoint);
            m_Times = m_Mode == "departure" || m_Mode == "timed" ? m_Planner.NextTimesAt(line, m_Waypoint, new Dictionary<Entity, uint[]>()) : System.Array.Empty<uint>();

            // The other lines at this stop.
            if (em.HasBuffer<ConnectedRoute>(stop)) {
                foreach (var cr in em.GetBuffer<ConnectedRoute>(stop, true)) {
                    if (!em.HasComponent<Owner>(cr.m_Waypoint)) continue;
                    var other = em.GetComponentData<Owner>(cr.m_Waypoint).m_Owner;
                    if (other != line && !m_Others.Contains(other) && em.HasComponent<TransportLine>(other)) m_Others.Add(other);
                }
            }
        }

        private void ProcessVehicle(Entity e) {
            var em = EntityManager;
            var v  = em.HasComponent<Controller>(e) ? em.GetComponentData<Controller>(e).m_Controller : e;
            m_Vehicle = v;
            var frame = m_Simulation.frameIndex;
            if (em.HasComponent<Game.Vehicles.PublicTransport>(v)) {
                var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(v);
                m_Boarding = (pt.m_State & PublicTransportFlags.Boarding) != 0;
                if (m_Boarding && pt.m_DepartureFrame > frame) m_HeldMinutes = FrameMinutes(pt.m_DepartureFrame - frame);
            } else if (em.HasComponent<Game.Vehicles.CargoTransport>(v)) {
                var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(v);
                m_Boarding = (ct.m_State & CargoTransportFlags.Boarding) != 0;
                if (m_Boarding && ct.m_DepartureFrame > frame) m_HeldMinutes = FrameMinutes(ct.m_DepartureFrame - frame);
            }
            m_DispatchHeld = em.HasComponent<TP_DispatchHold>(v) && !em.GetComponentData<TP_DispatchHold>(v).m_Release;
            // Why it is held, the way Improved Public Transport says "unbunching in progress".
            if (m_HeldMinutes > 0f) {
                if (m_DispatchHeld) m_HoldReason = "your hold";
                else if (em.HasComponent<TP_LoadHold>(v) && em.GetComponentData<TP_LoadHold>(v).m_Waypoint >= 0) m_HoldReason = "spacing / wait at this stop";
                else if (em.HasComponent<TP_TripSlot>(v) && em.GetComponentData<TP_TripSlot>(v).m_Handled >= 0) m_HoldReason = "timetable";
                else m_HoldReason = "the game's unbunching";
            }
            m_Planner.CountRiders(v, out m_Riders, out m_Capacity);

            // Next stop: the target waypoint, walked forward past corners. ETA ≈ the leg's time × the
            // straight-line share of it still to go — a diagram's accuracy, like the line map.
            var line = m_Line;
            var wps  = em.GetBuffer<RouteWaypoint>(line, true);
            var segs = em.GetBuffer<RouteSegment>(line, true);
            var n    = wps.Length;
            if (n == 0 || !em.HasComponent<Target>(v)) return;
            var target = em.GetComponentData<Target>(v).m_Target;
            if (!em.HasComponent<Waypoint>(target)) return;
            var ti = em.GetComponentData<Waypoint>(target).m_Index;
            m_Waypoint = ti;
            var frac = LegLeft(v, ti, wps, segs);
            var eta  = frac * LegSeconds(segs, (ti - 1 + n) % n);
            for (var k = 0; k < n; k++) {
                var idx  = (ti + k) % n;
                var stop = SkipStops.StopOf(em, wps[idx].m_Waypoint);
                if (stop != Entity.Null) { m_NextStop = m_Planner.StopName(stop); m_HasNextStop = true; break; }
                eta += LegSeconds(segs, idx);
            }
            if (m_HasNextStop && !m_Boarding) m_EtaMinutes = Minutes(eta);

            // Gap to the vehicle ahead: positions along the loop in waypoints, the gap as a share of
            // the loop's time.
            var pos = ti - frac;
            var best = float.MaxValue;
            foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                var o = rv.m_Vehicle;
                if (o == v || !em.HasComponent<Target>(o)) continue;
                var ot = em.GetComponentData<Target>(o).m_Target;
                if (!em.HasComponent<Waypoint>(ot)) continue;
                var oi = em.GetComponentData<Waypoint>(ot).m_Index;
                var d  = oi - LegLeft(o, oi, wps, segs) - pos;
                while (d <= 0f) d += n;
                best = math.min(best, d);
            }
            if (best < float.MaxValue) {
                var loop = 0f;
                for (var i = 0; i < segs.Length; i++) loop += LegSeconds(segs, i);
                m_AheadMinutes = Minutes(loop * best / n);
            }
        }

        /// <summary>Share of the leg into waypoint <paramref name="ti"/> still ahead of the vehicle, by straight-line distance.</summary>
        private float LegLeft(Entity v, int ti, DynamicBuffer<RouteWaypoint> wps, DynamicBuffer<RouteSegment> segs) {
            var em = EntityManager;
            var n  = wps.Length;
            var seg = segs.Length > 0 ? segs[(ti - 1 + n) % n % segs.Length].m_Segment : Entity.Null;
            var len = seg != Entity.Null && em.HasComponent<RouteInfo>(seg) ? em.GetComponentData<RouteInfo>(seg).m_Distance : 0f;
            var wp  = wps[ti].m_Waypoint;
            if (len <= 0f || !em.HasComponent<Game.Objects.Transform>(v) || !em.HasComponent<Position>(wp)) return 0f;
            var d = math.distance(em.GetComponentData<Game.Objects.Transform>(v).m_Position, em.GetComponentData<Position>(wp).m_Position);
            return math.saturate(d / len);
        }

        /// <summary>Leg <paramref name="i"/>'s time, simulation seconds: measured, else planned.</summary>
        private float LegSeconds(DynamicBuffer<RouteSegment> segs, int i) {
            var em = EntityManager;
            if (segs.Length == 0) return 0f;
            var seg = segs[i % segs.Length].m_Segment;
            var s = em.HasComponent<RouteInfo>(seg) ? em.GetComponentData<RouteInfo>(seg).m_Duration : 0f;
            if (s <= 0f && em.HasComponent<Game.Pathfind.PathInformation>(seg)) s = em.GetComponentData<Game.Pathfind.PathInformation>(seg).m_Duration;
            return s;
        }

        private Entity TopOwner(Entity e) {
            var em = EntityManager;
            for (var k = 0; k < 8 && em.HasComponent<Owner>(e); k++) e = em.GetComponentData<Owner>(e).m_Owner;
            return e;
        }

        private static string Clock(uint frameOfDay) {
            var m = (int)(frameOfDay % TimeSystem.kTicksPerDay * 1440L / TimeSystem.kTicksPerDay);
            return $"{m / 60:00}:{m % 60:00}";
        }

        private static string BandText(TP_ScheduleBand b) {
            switch (b.m_Mode) {
                case BandMode.Default:   return "Game's own";
                case BandMode.Headway:   return $"Every {math.max(1, math.round(Minutes(b.m_Headway)))} min";
                case BandMode.Fleet:     return $"{b.m_Fleet} vehicles";
                case BandMode.Off:       return "No service";
                case BandMode.TargetLoad: return $"Keep {math.round(b.m_LoadMin * 100f)}–{math.round(b.m_LoadMax * 100f)}% full";
                default:                 return b.m_Mode.ToString();
            }
        }

        public override void OnWriteProperties(IJsonWriter writer) {
            writer.PropertyName("line");          writer.Write(m_Line);
            writer.PropertyName("kind");          writer.Write(m_Kind);
            writer.PropertyName("timetabled");    writer.Write(m_Timetabled);
            writer.PropertyName("scheduled");     writer.Write(m_Scheduled);
            writer.PropertyName("nextDeparture"); writer.Write(m_NextDeparture);
            writer.PropertyName("heldMinutes");   writer.Write(m_HeldMinutes);
            writer.PropertyName("gapMinutes");    writer.Write(m_GapMinutes);
            writer.PropertyName("holdReason");    writer.Write(m_HoldReason);

            writer.PropertyName("fleetNow");      writer.Write(m_FleetNow);
            writer.PropertyName("fleetTarget");   writer.Write(m_FleetTarget);
            writer.PropertyName("short");         writer.Write(m_Short);
            writer.PropertyName("band");          writer.Write(m_Band);
            writer.PropertyName("nextBand");      writer.Write(m_NextBand);
            writer.PropertyName("onTime");        writer.Write(m_OnTime);
            writer.PropertyName("lateMinutes");   writer.Write(m_LateMinutes);
            writer.PropertyName("loadNow");       writer.Write(m_LoadNow);
            writer.PropertyName("loadUsual");     writer.Write(m_LoadUsual);
            writer.PropertyName("lastRule");      writer.Write(m_LastRule);
            writer.PropertyName("problem");       writer.Write(m_Problem);
            writer.PropertyName("fix");           writer.Write(m_Fix);

            writer.PropertyName("waypoint");      writer.Write(m_Waypoint);
            writer.PropertyName("waiting");       writer.Write(m_Waiting);
            writer.PropertyName("avgWaitMinutes"); writer.Write(m_AvgWaitMinutes);
            writer.PropertyName("mode");          writer.Write(m_Mode);
            writer.PropertyName("cargo");         writer.Write(m_Cargo);
            writer.PropertyName("times");
            writer.ArrayBegin(m_Times.Length);
            foreach (var t in m_Times) writer.Write(t);
            writer.ArrayEnd();
            writer.PropertyName("others");
            writer.ArrayBegin(m_Others.Count);
            foreach (var o in m_Others) {
                writer.TypeBegin("TransitPlanner.InfoOtherLine");
                writer.PropertyName("entity"); writer.Write(o);
                var c = EntityManager.HasComponent<Game.Routes.Color>(o) ? (UnityEngine.Color)EntityManager.GetComponentData<Game.Routes.Color>(o).m_Color : UnityEngine.Color.white;
                writer.PropertyName("color");  writer.Write(c);
                writer.TypeEnd();
            }
            writer.ArrayEnd();

            writer.PropertyName("vehicle");       writer.Write(m_Vehicle);
            writer.PropertyName("riders");        writer.Write(m_Riders);
            writer.PropertyName("capacity");      writer.Write(m_Capacity);
            writer.PropertyName("nextStop");
            if (m_HasNextStop) writer.Write(m_NextStop); else writer.WriteNull();
            writer.PropertyName("etaMinutes");    writer.Write(m_EtaMinutes);
            writer.PropertyName("aheadMinutes");  writer.Write(m_AheadMinutes);
            writer.PropertyName("boarding");      writer.Write(m_Boarding);
            writer.PropertyName("dispatchHeld");  writer.Write(m_DispatchHeld);
        }
    }
}
