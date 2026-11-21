namespace TransitPlanner.Systems {
    #region Using Statements

    using Game;
    using Game.Common;
    using Game.Routes;
    using Game.Simulation;
    using Game.Tools;
    using Game.Vehicles;

    using Unity.Collections;
    using Unity.Entities;
    using Unity.Mathematics;

    using ModsCommon.Systems;

    using TransitPlanner.Components;

    #endregion

    /// <summary>
    /// Makes buses stop at the stops where the mod holds them — the timetable anchor, timing
    /// points and wait-for-load stops — even when nobody boards or alights there.
    /// </summary>
    /// <remarks>
    /// Vanilla (1.6.2, <c>TransportCarAISystem.CheckNavigationLanes</c>) "tests" a stop that is not
    /// part of a station: <c>BeginTesting</c> sets <c>Testing</c> and clears <c>RequireStop</c>, and
    /// on the car AI's next pass <c>EndTesting</c> drives past unless something set
    /// <c>RequireStop</c> in between (a waiting passenger or a rider who wants off, through
    /// <c>ResidentAISystem</c>'s boarding queue). A skipped stop never reaches <c>Boarding</c>, so
    /// the timetable / load-wait holds never saw the bus. The car AI runs every 16 frames at
    /// offset 1; this system runs at offset 9, in the middle of that gap, and sets the flag on a
    /// testing vehicle whose target is one of our hold stops. Only the car AI tests (passenger
    /// and cargo road vehicles alike, so both flag sets are handled); the train, watercraft and
    /// aircraft AIs always stop, and stations are never tested.
    /// A stop an Express band is skipping (<see cref="TP_SkippedNow"/>) is left alone.
    /// </remarks>
    public partial class TP_ForceStopSystem : CommonGameSystemBase {
        private EntityQuery m_Query;
        private TimeSystem  m_Time;

        public override int GetUpdateInterval(SystemUpdatePhase phase) => 16;
        public override int GetUpdateOffset(SystemUpdatePhase phase) => 9;

        protected override void OnCreate() {
            base.OnCreate();
            m_Query = SystemAPI.QueryBuilder()
                               .WithAll<Route, TransportLine, RouteWaypoint, RouteVehicle>()
                               .WithAny<TP_Timetable, TP_LoadWait>()
                               .WithNone<Temp, Deleted>()
                               .Build();
            RequireForUpdate(m_Query);
        }

        protected override void OnUpdate() {
            var em    = EntityManager;
            m_Time ??= World.GetOrCreateSystemManaged<TimeSystem>();
            var frameOfDay = (uint)(math.frac(m_Time.normalizedTime) * TimeSystem.kTicksPerDay);
            var lines = m_Query.ToEntityArray(Allocator.Temp);
            var holds = new NativeHashSet<int>(8, Allocator.Temp);
            foreach (var line in lines) {
                holds.Clear();
                if (em.HasComponent<TP_Timetable>(line)) {
                    var anchor = em.GetComponentData<TP_Timetable>(line).m_StopIndex;
                    if (anchor >= 0) {
                        holds.Add(anchor);
                        if (em.HasBuffer<TP_TimingPoint>(line)) foreach (var p in em.GetBuffer<TP_TimingPoint>(line, true)) if (p.ActiveAt(frameOfDay)) holds.Add(p.m_Waypoint);
                    }
                }
                if (em.HasBuffer<TP_LoadWait>(line)) foreach (var w in em.GetBuffer<TP_LoadWait>(line, true)) if (w.ActiveAt(frameOfDay)) holds.Add(w.m_Waypoint);
                if (holds.IsEmpty) continue;

                foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                    var v = rv.m_Vehicle;
                    if (!em.HasComponent<Target>(v)) continue;
                    var target = em.GetComponentData<Target>(v).m_Target;
                    if (!em.HasComponent<Waypoint>(target) || em.HasComponent<TP_SkippedNow>(target)) continue;
                    if (!holds.Contains(em.GetComponentData<Waypoint>(target).m_Index)) continue;
                    // The two flag sets diverge in bits, so each is set on its own component.
                    if (em.HasComponent<Game.Vehicles.PublicTransport>(v)) {
                        var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(v);
                        if ((pt.m_State & (PublicTransportFlags.Testing | PublicTransportFlags.RequireStop)) == PublicTransportFlags.Testing) {
                            pt.m_State |= PublicTransportFlags.RequireStop;
                            em.SetComponentData(v, pt);
                        }
                    }
                    if (em.HasComponent<Game.Vehicles.CargoTransport>(v)) {
                        var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(v);
                        if ((ct.m_State & (CargoTransportFlags.Testing | CargoTransportFlags.RequireStop)) == CargoTransportFlags.Testing) {
                            ct.m_State |= CargoTransportFlags.RequireStop;
                            em.SetComponentData(v, ct);
                        }
                    }
                }
            }
            holds.Dispose();
            lines.Dispose();
        }
    }
}
