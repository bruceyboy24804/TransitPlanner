namespace TransitPlanner.Systems {
    #region Using Statements

    using System.Collections.Generic;

    using Colossal.Serialization.Entities;

    using Game;
    using Game.Common;
    using Game.Prefabs;
    using Game.Routes;
    using Game.Simulation;
    using Game.Tools;
    using Game.Vehicles;

    using Unity.Collections;
    using Unity.Entities;
    using Unity.Mathematics;

    using ModsCommon.Systems;

    using TransitPlanner.Components;
    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// The Recorder: what actually happened at every stop. Watches every line's vehicles and, each
    /// time one finishes boarding at a stop, logs when it arrived, when it left, when the timetable
    /// said it should (anchor slot, or the trip's slot + a timing point's offset), how full it was,
    /// and why it left when it did (<see cref="DepartureReason"/>).
    /// </summary>
    /// <remarks>
    /// Every 8 frames, like the hold systems: vanilla's shortest stop is 60 frames, so no boarding
    /// is missed. The reason is pieced together while the vehicle stands there — the hold
    /// components (<see cref="TP_DispatchHold"/>, <see cref="TP_LoadHold"/>, <see cref="TP_TripSlot"/>)
    /// are seen while they apply and may be gone by the time it leaves, so what was seen is kept on
    /// the visit. The departure is the vehicle's last <c>m_DepartureFrame</c> (vanilla leaves on
    /// it), clamped between arrival and the frame the visit ended. Runtime only: a per-line ring of
    /// <see cref="kPerLine"/> records, cleared on load (entities are recycled across saves).
    /// </remarks>
    public partial class TP_DepartureLogSystem : CommonGameSystemBase {
        /// <summary>Records kept per line (oldest dropped).</summary>
        public const int kPerLine = 400;

        /// <summary>Within this of the schedule a departure is on time (two clock minutes, as TP_TimetableSystem).</summary>
        // Clock spans in simulation frames (the log compares against frame differences).
        private static uint kOnTime => DayClock.ToFrames(TP_TimetableSystem.kOnTimeFrames);

        /// <summary>A stop longer than the dwell by this much with nothing of ours holding it was vanilla's unbunching hold (one clock minute).</summary>
        private static uint kHeldBeyond => DayClock.ToFrames(TimeSystem.kTicksPerDay / 1440);

        private struct Visit {
            public Entity line;
            public int    waypoint;
            public uint   arrive;
            public uint   departure;
            public uint   sched;
            public bool   release;
            public bool   dispatchHold;
            public bool   loadWait;
            public float  minLoad;
            public float  minWait;
            public float  maxWait;
            public float  load;
            public float  dwell;
            public uint   lastSeen;
        }

        private readonly Dictionary<Entity, Visit>                  m_Visits = new Dictionary<Entity, Visit>();
        private readonly Dictionary<Entity, List<DepartureRecord>>  m_Log    = new Dictionary<Entity, List<DepartureRecord>>();
        private readonly List<Entity>                               m_Stale  = new List<Entity>();

        private SimulationSystem m_Simulation;
        private TimeSystem       m_Time;
        private EntityQuery      m_Query;

        // Every 16 frames: vanilla's shortest stop is 60, so no visit is missed, at half the cost.
        public override int GetUpdateInterval(SystemUpdatePhase phase) => 16;
        // Explicit, like the other interval-16 systems here: an automatic offset also moves vanilla's automatic ones.
        public override int GetUpdateOffset(SystemUpdatePhase phase) => 13;

        /// <summary>The line selected in the planner: recorded even without a timetable or waits (set by the planner every UI frame).</summary>
        public Entity FocusLine { get; set; }

        protected override void OnCreate() {
            base.OnCreate();
            m_Simulation = World.GetOrCreateSystemManaged<SimulationSystem>();
            m_Time       = World.GetOrCreateSystemManaged<TimeSystem>();
            m_Query = SystemAPI.QueryBuilder()
                               .WithAll<Route, TransportLine, RouteWaypoint, RouteVehicle>()
                               .WithNone<Temp, Deleted>()
                               .Build();
        }

        protected override void OnGameLoaded(Context serializationContext) {
            base.OnGameLoaded(serializationContext);
            m_Visits.Clear();
            m_Log.Clear();
        }

        /// <summary>The current simulation frame, for turning records into times relative to now.</summary>
        public uint Frame => m_Simulation?.frameIndex ?? 0;

        /// <summary>Copies <paramref name="line"/>'s records, oldest first, into <paramref name="into"/>.</summary>
        public void Read(Entity line, List<DepartureRecord> into) {
            into.Clear();
            if (m_Log.TryGetValue(line, out var list)) into.AddRange(list);
        }

        protected override void OnUpdate() {
            if (m_Query.IsEmptyIgnoreFilter) return;
            var em    = EntityManager;
            var frame = m_Simulation.frameIndex;
            var fod   = (uint)(math.frac(m_Time.normalizedTime) * TimeSystem.kTicksPerDay);
            var lines = m_Query.ToEntityArray(Allocator.Temp);

            foreach (var line in lines) {
                // Only lines with something to record (a timetable, wait stops) and the one being looked
                // at: walking every vehicle of every line was too heavy at x3 speed.
                var hasTt = em.HasComponent<TP_Timetable>(line);
                if (!hasTt && line != FocusLine && (!em.HasBuffer<TP_LoadWait>(line) || em.GetBuffer<TP_LoadWait>(line, true).Length == 0)) continue;
                var waypoints = em.GetBuffer<RouteWaypoint>(line, true);
                var n = waypoints.Length;
                var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
                var dwell  = em.HasComponent<TransportLineData>(prefab) ? em.GetComponentData<TransportLineData>(prefab).m_StopDuration * 60f : 60f;
                var scale  = em.HasComponent<TP_LineSchedule>(line) ? em.GetComponentData<TP_LineSchedule>(line).RealScale : 1f;
                var anchor = hasTt ? em.GetComponentData<TP_Timetable>(line).m_StopIndex : -1;
                var points = hasTt && em.HasBuffer<TP_TimingPoint>(line) ? em.GetBuffer<TP_TimingPoint>(line, true) : default;
                var waits  = em.HasBuffer<TP_LoadWait>(line) ? em.GetBuffer<TP_LoadWait>(line, true) : default;

                foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                    var v = rv.m_Vehicle;
                    if (!em.Exists(v) || !em.HasComponent<Target>(v)) continue;
                    var target = em.GetComponentData<Target>(v).m_Target;
                    var t = em.HasComponent<Waypoint>(target) ? em.GetComponentData<Waypoint>(target).m_Index : -1;
                    var boarding = Boarding(em, v, out var departure);
                    var had = m_Visits.TryGetValue(v, out var vis);

                    if (!boarding || t < 0 || t >= n) {
                        if (had) { Finish(vis, v, frame); m_Visits.Remove(v); }
                        continue;
                    }
                    // Boarding somewhere new: the last visit ended (it never stopped boarding in between).
                    if (had && (vis.waypoint != t || vis.line != line)) { Finish(vis, v, frame); had = false; }
                    if (!had) vis = new Visit { line = line, waypoint = t, arrive = frame, dwell = dwell };

                    vis.departure = departure;
                    vis.lastSeen  = frame;

                    // A load hold began on arrival: a better arrival time than our first sight.
                    if (em.HasComponent<TP_LoadHold>(v)) {
                        var lh = em.GetComponentData<TP_LoadHold>(v);
                        if (lh.m_Waypoint == t && lh.m_Since > 0 && lh.m_Since < vis.arrive) vis.arrive = lh.m_Since;
                    }
                    if (em.HasComponent<TP_DispatchHold>(v)) {
                        var dh = em.GetComponentData<TP_DispatchHold>(v);
                        if (dh.m_Waypoint == t) { if (dh.m_Release) vis.release = true; else vis.dispatchHold = true; }
                    }
                    if (em.HasComponent<TP_TripSlot>(v)) {
                        var trip = em.GetComponentData<TP_TripSlot>(v);
                        if (t == anchor && trip.m_Handled == t && trip.m_Slot != 0) vis.sched = trip.m_Slot;
                        else if (points.IsCreated && trip.m_Slot != 0 && trip.m_Handled == t) {
                            for (var i = 0; i < points.Length; i++) {
                                if (points[i].m_Waypoint == t && points[i].ActiveAt(fod)) { vis.sched = trip.m_Slot + DayClock.ToFrames(points[i].m_Offset); break; }
                            }
                        }
                    }
                    if (waits.IsCreated) {
                        for (var i = 0; i < waits.Length; i++) {
                            if (waits[i].m_Waypoint != t || !waits[i].ActiveAt(fod)) continue;
                            vis.loadWait = true;
                            vis.minLoad  = waits[i].m_MinLoad;
                            vis.minWait  = waits[i].m_MinWait * scale * DayClock.Scale;
                            vis.maxWait  = waits[i].m_MaxWait * scale * DayClock.Scale;
                            break;
                        }
                    }
                    m_Visits[v] = vis;
                }
            }
            lines.Dispose();

            // Vehicles that left the line (sent home, deleted) while boarding: close at last sight.
            m_Stale.Clear();
            foreach (var kv in m_Visits) if (frame - kv.Value.lastSeen > 64) m_Stale.Add(kv.Key);
            foreach (var v in m_Stale) { Finish(m_Visits[v], v, m_Visits[v].lastSeen); m_Visits.Remove(v); }
        }

        private void Finish(Visit vis, Entity vehicle, uint frame) {
            // Load as it leaves: measured once here (riders are still aboard), not on every tick.
            vis.load = EntityManager.Exists(vehicle) ? CargoMath.LoadShare(EntityManager, vehicle) : -1f;
            var depart = math.clamp(vis.departure, vis.arrive, math.max(vis.arrive, frame));
            var held   = depart - vis.arrive;
            DepartureReason reason;
            if (vis.release) reason = DepartureReason.Released;
            else if (vis.dispatchHold) reason = DepartureReason.HeldByYou;
            else if (vis.loadWait) {
                var full = vis.load < 0f || vis.load >= vis.minLoad;
                // Not full and well short of the longest wait: "Leave on time" let it go for its time.
                reason = !full && held + kOnTime < vis.maxWait ? DepartureReason.LeftForTime
                       : !full ? DepartureReason.WaitExpired
                       : vis.minWait > 0f && held <= vis.minWait + kOnTime ? DepartureReason.MinHold
                       : DepartureReason.Filled;
            } else if (vis.sched != 0) {
                var late = (long)depart - vis.sched;
                reason = late > kOnTime ? DepartureReason.LeftLate
                       : late < -(long)kOnTime ? DepartureReason.Early
                       : held > vis.dwell + kHeldBeyond ? DepartureReason.HeldForTimetable
                       : DepartureReason.OnTime;
            } else {
                reason = held > vis.dwell + kHeldBeyond ? DepartureReason.Unbunching : DepartureReason.Normal;
            }

            if (!m_Log.TryGetValue(vis.line, out var list)) m_Log[vis.line] = list = new List<DepartureRecord>();
            if (list.Count >= kPerLine) list.RemoveRange(0, list.Count - kPerLine + 1);
            list.Add(new DepartureRecord {
                vehicle  = vehicle,
                waypoint = vis.waypoint,
                arrive   = vis.arrive,
                depart   = depart,
                sched    = vis.sched,
                reason   = reason,
                load     = vis.load,
            });
        }

        private static bool Boarding(EntityManager em, Entity vehicle, out uint departure) {
            departure = 0;
            if (em.HasComponent<Game.Vehicles.PublicTransport>(vehicle)) {
                var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(vehicle);
                departure = pt.m_DepartureFrame;
                return (pt.m_State & PublicTransportFlags.Boarding) != 0;
            }
            if (em.HasComponent<Game.Vehicles.CargoTransport>(vehicle)) {
                var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(vehicle);
                departure = ct.m_DepartureFrame;
                return (ct.m_State & CargoTransportFlags.Boarding) != 0;
            }
            return false;
        }
    }
}
