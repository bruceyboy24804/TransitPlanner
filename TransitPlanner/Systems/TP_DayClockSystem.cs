namespace TransitPlanner.Systems {
    #region Using Statements

    using Colossal.Serialization.Entities;

    using Game;
    using Game.Simulation;

    using Unity.Mathematics;

    using ModsCommon.Systems;

    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// Measures <see cref="DayClock.Scale"/>: simulation frames per day-unit, from how far the day
    /// clock moves over a stretch of frames. 1 in vanilla; larger under a mod that lengthens the day.
    /// </summary>
    /// <remarks>
    /// A sample spans at least <see cref="kSpan"/> frames (vanilla moves the clock 4096 units over
    /// it — plenty of float precision). A sample is only taken when two in a row agree within 5 %,
    /// so a time jump (the player setting the clock, a load) never lands as a wild scale; the
    /// result is clamped to a sane range. Reset to 1 on every load.
    /// </remarks>
    public partial class TP_DayClockSystem : CommonGameSystemBase {
        private const uint  kSpan = 4096;
        private const float kMin = 0.05f, kMax = 100f;

        private SimulationSystem m_Simulation;
        private TimeSystem       m_Time;
        private uint  m_LastFrame;
        private float m_LastTime;
        private float m_Pending;
        private bool  m_Have;

        public override int GetUpdateInterval(SystemUpdatePhase phase) => 256;

        protected override void OnCreate() {
            base.OnCreate();
            m_Simulation = World.GetOrCreateSystemManaged<SimulationSystem>();
            m_Time       = World.GetOrCreateSystemManaged<TimeSystem>();
        }

        protected override void OnGameLoaded(Context serializationContext) {
            base.OnGameLoaded(serializationContext);
            DayClock.Scale = 1f;
            m_Have = false;
            m_Pending = 0f;
        }

        protected override void OnUpdate() {
            var frame = m_Simulation.frameIndex;
            var time  = m_Time.normalizedTime;
            if (!m_Have) { m_LastFrame = frame; m_LastTime = time; m_Have = true; return; }
            var frames = frame - m_LastFrame;
            if (frames < kSpan) return;

            // Day fraction moved, across midnight too.
            var moved = time - m_LastTime;
            if (moved < 0f) moved += 1f;
            m_LastFrame = frame;
            m_LastTime  = time;
            if (moved <= 1e-6f || moved > 0.5f) { m_Pending = 0f; return; }

            var scale = math.clamp(frames / (moved * TimeSystem.kTicksPerDay), kMin, kMax);
            // Accept only when it agrees with the previous sample (no one-off jumps).
            if (m_Pending > 0f && math.abs(scale - m_Pending) <= m_Pending * 0.05f) {
                // Snap to 1 when within half a percent: vanilla stays exactly vanilla.
                var accepted = (m_Pending + scale) * 0.5f;
                DayClock.Scale = math.abs(accepted - 1f) < 0.005f ? 1f : accepted;
            }
            m_Pending = scale;
        }
    }
}
