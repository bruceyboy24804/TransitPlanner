namespace TransitPlanner.Domain {
    #region Using Statements

    using Game.Pathfind;
    using Game.Prefabs;
    using Game.Routes;
    using Game.Simulation;

    using Unity.Entities;

    #endregion

    /// <summary>
    /// The handful of numbers vanilla derives per line, reproduced so the mod's targets never
    /// drift from what <see cref="TransportLineSystem"/> will actually do with them.
    /// </summary>
    public static class LineMath {
        /// <summary>The loop's length in metres: every segment's <c>RouteInfo.m_Distance</c>.</summary>
        public static float Length(DynamicBuffer<RouteSegment> segments, ComponentLookup<RouteInfo> routeInfo) {
            var metres = 0f;
            for (var i = 0; i < segments.Length; i++) {
                if (routeInfo.TryGetComponent(segments[i].m_Segment, out var info)) metres += info.m_Distance;
            }
            return metres;
        }

        /// <summary><see cref="Length(DynamicBuffer{RouteSegment}, ComponentLookup{RouteInfo})"/> for main-thread callers.</summary>
        public static float Length(EntityManager em, Entity line) {
            if (!em.HasBuffer<RouteSegment>(line)) return 0f;
            var metres = 0f;
            foreach (var s in em.GetBuffer<RouteSegment>(line, true)) {
                if (em.HasComponent<RouteInfo>(s.m_Segment)) metres += em.GetComponentData<RouteInfo>(s.m_Segment).m_Distance;
            }
            return metres;
        }

        /// <summary>The real loop in effect for a line (entered, estimated on Auto, or 0), main thread.</summary>
        public static float EffectiveRealLoop(EntityManager em, Entity line, float realLoop) {
            if (realLoop >= 0f) return realLoop;
            var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
            var type   = em.HasComponent<TransportLineData>(prefab) ? em.GetComponentData<TransportLineData>(prefab).m_TransportType : TransportType.Bus;
            return BandMath.EffectiveRealLoop(realLoop, type, Length(em, line));
        }
        /// <summary>
        /// One loop's duration, stops included: vanilla's <c>stableDuration</c> from
        /// <c>TransportLineSystem.RefreshLineSegments</c> — the pathfinder's duration of every
        /// segment plus the prefab stop time at every timed waypoint. This is what the fleet size
        /// is computed against.
        /// </summary>
        public static float StableDuration(DynamicBuffer<RouteWaypoint> waypoints, DynamicBuffer<RouteSegment> segments,
                                           TransportLineData prefab, ComponentLookup<PathInformation> pathInfo,
                                           ComponentLookup<VehicleTiming> timing) {
            if (waypoints.Length == 0 || segments.Length == 0) return 0f;

            var total = 0f;
            for (var i = 0; i < segments.Length; i++) {
                if (pathInfo.TryGetComponent(segments[i].m_Segment, out var info)) {
                    total += info.m_Duration;
                }
            }
            for (var i = 0; i < waypoints.Length; i++) {
                if (timing.HasComponent(waypoints[i].m_Waypoint)) {
                    total += prefab.m_StopDuration;
                }
            }
            return total;
        }

        /// <summary>The headway vanilla will settle on for <paramref name="interval"/>, given the fleet it implies.</summary>
        public static int FleetFor(float interval, float stableDuration) =>
            TransportLineSystem.CalculateVehicleCount(interval, stableDuration);

        /// <summary>The headway that makes vanilla run exactly <paramref name="fleet"/> vehicles.</summary>
        public static float HeadwayFor(int fleet, float stableDuration) =>
            TransportLineSystem.CalculateVehicleInterval(stableDuration, fleet);
    }
}
