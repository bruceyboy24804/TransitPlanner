namespace TransitPlanner.Systems {
    #region Using Statements

    using System.Collections.Generic;

    using Game.Routes;
    using Game.Simulation;

    using Unity.Entities;
    using Unity.Mathematics;

    using TransitPlanner.Components;
    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// The Recorder view: the selected line's logged stop visits (<see cref="TP_DepartureLogSystem"/>),
    /// with its stops and vehicles, times relative to now. Read every 30 UI frames while the view is
    /// open (<c>watchRecorder</c>).
    /// </summary>
    public partial class TP_PlannerUISystem {
        private RecorderBoard         m_Recorder = new RecorderBoard();
        private int                   m_RecorderFrame = -1;
        // A count, not a flag: the Live view and the wait settings' summary can both watch the log.
        private int                   m_RecorderOn;
        private TP_DepartureLogSystem m_DepartureLog;
        private readonly List<DepartureRecord> m_RecorderScratch = new List<DepartureRecord>();
        private const int             kRecorderEveryFrames = 30;

        private void CreateRecorderBindings() {
            CreateBinding("recorder", ReadRecorder);
            CreateTrigger<bool>("watchRecorder", on => { m_RecorderOn = System.Math.Max(0, m_RecorderOn + (on ? 1 : -1)); m_RecorderFrame = -1; });
        }

        private RecorderBoard ReadRecorder() {
            var line = m_Selected.Value;
            if (m_RecorderOn == 0) return m_Recorder;
            var frame = UnityEngine.Time.frameCount;
            if (frame - m_RecorderFrame < kRecorderEveryFrames && m_Recorder.entity == line) return m_Recorder;
            m_RecorderFrame = frame;
            return m_Recorder = BuildRecorder(line);
        }

        private RecorderBoard BuildRecorder(Entity line) {
            var em    = EntityManager;
            var board = new RecorderBoard { entity = line };
            if (!IsLine(line)) return board;
            m_DepartureLog ??= World.GetOrCreateSystemManaged<TP_DepartureLogSystem>();
            var now = m_DepartureLog.Frame;
            board.now = (int)(math.frac(m_Time.normalizedTime) * TimeSystem.kTicksPerDay);

            // Stops in loop order, with what holds there (now).
            var waypoints = em.GetBuffer<RouteWaypoint>(line, true);
            var anchor = em.HasComponent<TP_Timetable>(line) ? em.GetComponentData<TP_Timetable>(line).m_StopIndex : -1;
            var points = new HashSet<int>();
            if (anchor >= 0 && em.HasBuffer<TP_TimingPoint>(line)) foreach (var p in em.GetBuffer<TP_TimingPoint>(line, true)) points.Add(p.m_Waypoint);
            var waits = new HashSet<int>();
            if (em.HasBuffer<TP_LoadWait>(line)) foreach (var w in em.GetBuffer<TP_LoadWait>(line, true)) waits.Add(w.m_Waypoint);
            var stopAt = new Dictionary<int, int>();
            var stops  = new List<RecorderStop>();
            for (var i = 0; i < waypoints.Length; i++) {
                var stop = SkipStops.StopOf(em, waypoints[i].m_Waypoint);
                if (stop == Entity.Null) continue;
                stopAt[i] = stops.Count;
                stops.Add(new RecorderStop {
                    entity = stop, name = StopName(stop), waypoint = i,
                    anchor = i == anchor, timingPoint = points.Contains(i), loadWait = waits.Contains(i),
                });
            }

            // Vehicles in order of first appearance; the line's current ones are "active".
            var current = new HashSet<Entity>();
            if (em.HasBuffer<RouteVehicle>(line)) foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) current.Add(rv.m_Vehicle);
            var vehicleAt = new Dictionary<Entity, int>();
            var vehicles  = new List<RecorderVehicle>();

            m_DepartureLog.Read(line, m_RecorderScratch);
            var entries = new RecorderEntry[m_RecorderScratch.Count];
            int Rel(uint abs) => (int)math.clamp((long)abs - now, -TimeSystem.kTicksPerDay * 4L, TimeSystem.kTicksPerDay);
            for (var k = 0; k < m_RecorderScratch.Count; k++) {
                var r = m_RecorderScratch[k];
                if (!vehicleAt.TryGetValue(r.vehicle, out var vi)) {
                    vi = vehicles.Count;
                    vehicleAt[r.vehicle] = vi;
                    var alive = em.Exists(r.vehicle);
                    vehicles.Add(new RecorderVehicle { entity = r.vehicle, name = alive ? m_Names.GetName(r.vehicle) : default, active = alive && current.Contains(r.vehicle) });
                }
                entries[k] = new RecorderEntry {
                    vehicle = vi, waypoint = r.waypoint, stop = stopAt.TryGetValue(r.waypoint, out var si) ? si : -1,
                    arrive = Rel(r.arrive), depart = Rel(r.depart),
                    scheduled = r.sched != 0 ? Rel(r.sched) : 0, hasScheduled = r.sched != 0,
                    reason = (int)r.reason, load = r.load,
                };
            }
            board.stops    = stops.ToArray();
            board.vehicles = vehicles.ToArray();
            board.entries  = entries;
            board.valid    = true;
            return board;
        }
    }
}
