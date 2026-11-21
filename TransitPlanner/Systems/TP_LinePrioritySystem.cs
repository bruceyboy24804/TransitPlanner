namespace TransitPlanner.Systems {
    #region Using Statements

    using Game;
    using Game.Common;
    using Game.Net;
    using Game.Routes;
    using Game.Tools;
    using Game.Vehicles;

    using Unity.Collections;
    using Unity.Entities;
    using Unity.Mathematics;

    using ModsCommon.Systems;

    using TransitPlanner.Components;

    #endregion

    /// <summary>
    /// Spike: trains of a <see cref="TP_LinePriority"/> line reserve their track further ahead, so
    /// other trains yield at junctions. Logs how often each rail line's trains are stopped by another.
    /// </summary>
    /// <remarks>
    /// Every train and subway has priority 110 (<c>VehicleUtils.GetPriority</c>, inlined into Burst
    /// jobs, so it cannot be changed), and a train brakes for an overlapping exclusive lane reserved
    /// at <c>&gt;= 110</c> (<c>TrainLaneSpeedIterator</c>): whoever reserves first wins, and vanilla
    /// reserves only about a braking distance ahead. So the priority line just reserves earlier.
    /// <para>
    /// No reservation is written here. Writing <c>LaneReservation</c> directly would stop the train
    /// itself, since <c>CanReserveLane</c> refuses any reserved lane the train is not on. Instead this
    /// raises vanilla's own <c>TryReserve</c> flag on the next lane: <c>UpdateLaneReservationsJob</c>
    /// then checks and reserves it as usual. <c>FillNavigationPaths</c> only extends the lane buffer
    /// past reserved lanes, so raising one lane a tick walks the claim forward.
    /// </para>
    /// <para>
    /// Offset 11 sits in the gap after the navigation tick (16 frames, offset 3), as
    /// <c>TP_ForceStopSystem</c> does: the flag waits there for the next tick to consume it.
    /// A stopped train extends nothing, and track another train holds is never claimed.
    /// </para>
    /// </remarks>
    public partial class TP_LinePrioritySystem : CommonGameSystemBase {
        /// <summary>How far ahead a priority train claims, metres.</summary>
        private const float kLookAhead = 300f;
        /// <summary>Below this a train counts as stopped, m/s.</summary>
        private const float kStopped = 1f;
        /// <summary>Ticks between log lines: 256 × 16 frames.</summary>
        private const int kLogTicks = 256;

        private struct Sample { public int m_Moving; public int m_Stopped; public int m_Blocked; public int m_Claims; }

        private EntityQuery m_Query;
        private NativeHashMap<Entity, Sample> m_Stats;
        private int m_Ticks;

        public override int GetUpdateInterval(SystemUpdatePhase phase) => 16;
        public override int GetUpdateOffset(SystemUpdatePhase phase) => 11;

        protected override void OnCreate() {
            base.OnCreate();
            m_Query = SystemAPI.QueryBuilder()
                               .WithAll<Route, TransportLine, RouteVehicle>()
                               .WithNone<Temp, Deleted>()
                               .Build();
            m_Stats = new NativeHashMap<Entity, Sample>(32, Allocator.Persistent);
            RequireForUpdate(m_Query);
        }

        protected override void OnDestroy() {
            m_Stats.Dispose();
            base.OnDestroy();
        }

        protected override void OnUpdate() {
            var em    = EntityManager;
            var lines = m_Query.ToEntityArray(Allocator.Temp);
            foreach (var line in lines) {
                var priority = em.HasComponent<TP_LinePriority>(line);
                foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                    var train = rv.m_Vehicle;
                    if (!em.HasBuffer<TrainNavigationLane>(train) || !em.HasComponent<TrainNavigation>(train)) continue;
                    var speed = em.GetComponentData<TrainNavigation>(train).m_Speed;
                    m_Stats.TryGetValue(line, out var s);
                    if (speed < kStopped) {
                        s.m_Stopped++;
                        if (StoppedByTrain(train)) s.m_Blocked++;
                    } else {
                        s.m_Moving++;
                        if (priority && Claim(train)) s.m_Claims++;
                    }
                    m_Stats[line] = s;
                }
            }
            if (++m_Ticks >= kLogTicks) WriteLog();
        }

        private bool StoppedByTrain(Entity train) {
            if (!EntityManager.HasComponent<Blocker>(train)) return false;
            var b = EntityManager.GetComponentData<Blocker>(train);
            return b.m_Blocker != Entity.Null && (b.m_Type == BlockerType.Crossing || b.m_Type == BlockerType.Continuing);
        }

        /// <summary>Raises TryReserve on the first unclaimed lane within reach. True if it did.</summary>
        private bool Claim(Entity train) {
            var em    = EntityManager;
            var lanes = em.GetBuffer<TrainNavigationLane>(train);
            var reach = 0f;
            for (var i = 0; i < lanes.Length; i++) {
                var lane = lanes[i];
                if (!em.HasComponent<Curve>(lane.m_Lane)) return false;
                reach += em.GetComponentData<Curve>(lane.m_Lane).m_Length * math.abs(lane.m_CurvePosition.y - lane.m_CurvePosition.x);
                if ((lane.m_Flags & (TrainLaneFlags.Reserved | TrainLaneFlags.Connection | TrainLaneFlags.TryReserve)) != 0) continue;
                if (reach > kLookAhead || (lane.m_Flags & TrainLaneFlags.ParkingSpace) != 0) return false;
                if (!em.HasComponent<TrackLane>(lane.m_Lane) || HeldByAnother(lane.m_Lane, train)) return false;
                lane.m_Flags |= TrainLaneFlags.TryReserve;
                lanes[i] = lane;
                return true;
            }
            return false;
        }

        /// <summary>Another train already holds this lane or one crossing it: it stays first.</summary>
        private bool HeldByAnother(Entity lane, Entity train) {
            var em = EntityManager;
            if (Held(lane, train)) return true;
            if (!em.HasBuffer<LaneOverlap>(lane)) return false;
            foreach (var overlap in em.GetBuffer<LaneOverlap>(lane, true)) if (Held(overlap.m_Other, train)) return true;
            return false;
        }

        private bool Held(Entity lane, Entity train) {
            var em = EntityManager;
            if (!em.HasComponent<LaneReservation>(lane)) return false;
            var r = em.GetComponentData<LaneReservation>(lane);
            if (r.GetPriority() == 0 || r.m_Blocker == train || r.m_Blocker == Entity.Null) return false;
            return !(em.HasComponent<Controller>(r.m_Blocker) && em.GetComponentData<Controller>(r.m_Blocker).m_Controller == train);
        }

        private void WriteLog() {
            m_Ticks = 0;
            var pairs = m_Stats.GetKeyValueArrays(Allocator.Temp);
            for (var i = 0; i < pairs.Length; i++) {
                var s     = pairs.Values[i];
                var total = math.max(1, s.m_Moving + s.m_Stopped);
                var mark  = EntityManager.HasComponent<TP_LinePriority>(pairs.Keys[i]) ? "PRIORITY" : "normal";
                m_Log.Info($"LinePriority {pairs.Keys[i].Index} {mark}: stopped {100 * s.m_Stopped / total}% stopped-by-train {100 * s.m_Blocked / total}% claims {s.m_Claims} samples {total}");
            }
            m_Stats.Clear();
        }
    }
}
