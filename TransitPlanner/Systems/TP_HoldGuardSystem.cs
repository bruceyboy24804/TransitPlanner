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

    using ModsCommon.Systems;

    #endregion

    /// <summary>
    /// Lets go of vehicles our holds left stranded. The timetable, load-wait and dispatcher holds
    /// raise a boarding vehicle's <c>m_DepartureFrame</c>, sometimes far ahead (the next slot after a
    /// closed night can be hours away). If the game then takes the vehicle off its line while it
    /// stands there — closed hours, a fleet cut, the line deleted — nothing of ours sees it any more
    /// and vanilla keeps it waiting for that frame: a tram "boarding" on no line until morning.
    /// Any vehicle boarding with no line (no <c>CurrentRoute</c>) or leaving it (Returning /
    /// AbandonRoute) whose departure is more than a few seconds off is released to leave now.
    /// </summary>
    public partial class TP_HoldGuardSystem : CommonGameSystemBase {
        /// <summary>Holds longer than this (frames; vanilla's own dwell is ~60) on a lineless vehicle are ours.</summary>
        private const uint kSlack = 300;

        private SimulationSystem m_Simulation;
        private EntityQuery      m_Query;

        public override int GetUpdateInterval(SystemUpdatePhase phase) => 64;

        protected override void OnCreate() {
            base.OnCreate();
            m_Simulation = World.GetOrCreateSystemManaged<SimulationSystem>();
            m_Query = SystemAPI.QueryBuilder()
                               .WithAny<Game.Vehicles.PublicTransport, Game.Vehicles.CargoTransport>()
                               .WithNone<Temp, Deleted>()
                               .Build();
        }

        protected override void OnUpdate() {
            if (m_Query.IsEmptyIgnoreFilter) return;
            var em = EntityManager;
            var frame = m_Simulation.frameIndex;
            var released = 0;
            var vehicles = m_Query.ToEntityArray(Allocator.Temp);
            foreach (var v in vehicles) {
                var onLine = em.HasComponent<CurrentRoute>(v) && em.Exists(em.GetComponentData<CurrentRoute>(v).m_Route);
                if (em.HasComponent<Game.Vehicles.PublicTransport>(v)) {
                    var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(v);
                    var leaving = (pt.m_State & (PublicTransportFlags.Returning | PublicTransportFlags.AbandonRoute)) != 0;
                    if ((pt.m_State & PublicTransportFlags.Boarding) == 0 || (onLine && !leaving) || pt.m_DepartureFrame <= frame + kSlack) continue;
                    pt.m_DepartureFrame = frame;
                    em.SetComponentData(v, pt);
                    released++;
                } else {
                    var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(v);
                    var leaving = (ct.m_State & (CargoTransportFlags.Returning | CargoTransportFlags.AbandonRoute)) != 0;
                    if ((ct.m_State & CargoTransportFlags.Boarding) == 0 || (onLine && !leaving) || ct.m_DepartureFrame <= frame + kSlack) continue;
                    ct.m_DepartureFrame = frame;
                    em.SetComponentData(v, ct);
                    released++;
                }
                if (em.HasComponent<Components.TP_DispatchHold>(v)) em.RemoveComponent<Components.TP_DispatchHold>(v);
            }
            vehicles.Dispose();
            if (released > 0) m_Log.Info($"released {released} vehicle(s) held at a stop after leaving their line");
        }
    }
}
