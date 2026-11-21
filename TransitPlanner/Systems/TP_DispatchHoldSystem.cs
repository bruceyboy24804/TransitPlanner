namespace TransitPlanner.Systems {
    #region Using Statements

    using Game;
    using Game.Common;
    using Game.Routes;
    using Game.Simulation;
    using Game.Vehicles;

    using Unity.Collections;
    using Unity.Entities;

    using ModsCommon.Systems;

    using TransitPlanner.Components;

    #endregion

    /// <summary>
    /// Applies the Departures view's dispatch instructions (<see cref="TP_DispatchHold"/>): while
    /// the vehicle is boarding at the instruction's stop, a hold keeps its <c>m_DepartureFrame</c> at
    /// least at the chosen frame, and a release sets it to now (the load-wait system skips a vehicle
    /// released at that stop). The instruction is removed once the vehicle has boarded there and
    /// moved on, or when it has waited a game day without the vehicle arriving.
    /// </summary>
    /// <remarks>
    /// Every 8 frames and after the timetable and load-wait systems in registration, so a hold wins
    /// over their departure frame and a release is not undone by them in the same tick. The hold is
    /// the timetable's mechanism: every vehicle AI waits while <c>frame &lt; m_DepartureFrame</c>.
    /// </remarks>
    public partial class TP_DispatchHoldSystem : CommonGameSystemBase {
        private SimulationSystem m_Simulation;
        private EntityQuery      m_Query;

        public override int GetUpdateInterval(SystemUpdatePhase phase) => 8;

        protected override void OnCreate() {
            base.OnCreate();
            m_Simulation = World.GetOrCreateSystemManaged<SimulationSystem>();
            m_Query = SystemAPI.QueryBuilder().WithAllRW<TP_DispatchHold>().WithAll<Target>().WithNone<Deleted>().Build();
            RequireForUpdate(m_Query);
        }

        protected override void OnUpdate() {
            var em    = EntityManager;
            var frame = m_Simulation.frameIndex;
            var done  = new NativeList<Entity>(Allocator.Temp);
            var vehicles = m_Query.ToEntityArray(Allocator.Temp);
            foreach (var v in vehicles) {
                var h = em.GetComponentData<TP_DispatchHold>(v);
                var target = em.GetComponentData<Target>(v).m_Target;
                var index = em.HasComponent<Waypoint>(target) ? em.GetComponentData<Waypoint>(target).m_Index : -1;
                var boarding = Boarding(em, v, out var departure);
                if (index == h.m_Waypoint && boarding) {
                    h.m_Seen = true;
                    if (h.m_Release) { if (departure > frame) SetDeparture(em, v, frame); }
                    else if (departure < h.m_Until) SetDeparture(em, v, h.m_Until);
                    em.SetComponentData(v, h);
                } else if (h.m_Seen || frame > h.m_Given + (uint)TimeSystem.kTicksPerDay) {
                    // Boarded there and left, or never came: the instruction is spent.
                    done.Add(v);
                }
            }
            foreach (var v in done) em.RemoveComponent<TP_DispatchHold>(v);
            done.Dispose();
            vehicles.Dispose();
        }

        private static bool Boarding(EntityManager em, Entity v, out uint departure) {
            departure = 0;
            if (em.HasComponent<Game.Vehicles.PublicTransport>(v)) {
                var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(v);
                departure = pt.m_DepartureFrame;
                // A vehicle leaving its line (sent home, fleet cut) is never held: it would wait on no line.
                return (pt.m_State & PublicTransportFlags.Boarding) != 0 && (pt.m_State & (PublicTransportFlags.Returning | PublicTransportFlags.AbandonRoute)) == 0;
            }
            if (em.HasComponent<Game.Vehicles.CargoTransport>(v)) {
                var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(v);
                departure = ct.m_DepartureFrame;
                return (ct.m_State & CargoTransportFlags.Boarding) != 0 && (ct.m_State & (CargoTransportFlags.Returning | CargoTransportFlags.AbandonRoute)) == 0;
            }
            return false;
        }

        private static void SetDeparture(EntityManager em, Entity v, uint frame) {
            if (em.HasComponent<Game.Vehicles.PublicTransport>(v)) {
                var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(v);
                pt.m_DepartureFrame = frame;
                em.SetComponentData(v, pt);
            } else if (em.HasComponent<Game.Vehicles.CargoTransport>(v)) {
                var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(v);
                ct.m_DepartureFrame = frame;
                em.SetComponentData(v, ct);
            }
        }
    }
}
