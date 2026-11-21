namespace TransitPlanner.Domain {
    #region Using Statements

    using Game.Prefabs;
    using Game.Simulation;

    using Unity.Mathematics;

    using TransitPlanner.Components;

    #endregion

    /// <summary>
    /// Headways the band modes ask for that follow from the band alone (no measurements), shared
    /// by the apply tick and the Network tab's hour-by-hour headways.
    /// </summary>
    public static class BandMath {
        /// <summary>Simulation seconds in one game hour (a day is kTicksPerDay / 60 seconds).</summary>
        public const float kSecondsPerHour = TimeSystem.kTicksPerDay / 60f / 24f;

        /// <summary>Frames in the band, wrap included.</summary>
        public static uint Length(TP_ScheduleBand b) =>
            b.m_End >= b.m_Start ? b.m_End - b.m_Start : (uint)TimeSystem.kTicksPerDay - b.m_Start + b.m_End;

        /// <summary>0..1 through the band at <paramref name="frameOfDay"/>.</summary>
        public static float Progress(TP_ScheduleBand b, uint frameOfDay) {
            var len = Length(b);
            if (len == 0) return 0f;
            var into = frameOfDay >= b.m_Start ? frameOfDay - b.m_Start : (uint)TimeSystem.kTicksPerDay - b.m_Start + frameOfDay;
            return math.saturate(into / (float)len);
        }

        /// <summary>Simulation seconds in one game-clock minute.</summary>
        public const float kSecondsPerClockMinute = kSecondsPerHour / 60f;

        /// <summary>
        /// The stretch a real-world loop time puts on entered headways: in-game loop (clock
        /// minutes) ÷ real loop (minutes), or 1 when unset. The game's clock runs far faster than
        /// its vehicles, so a real 10-minute headway on a 60-minute loop needs 6 vehicles only if
        /// it becomes 35 clock minutes on a 210-minute in-game loop.
        /// </summary>
        public static float RealScale(float realLoopMinutes, float stableDuration) =>
            realLoopMinutes > 0f && stableDuration > 0f
                ? stableDuration / kSecondsPerClockMinute / realLoopMinutes
                : 1f;

        /// <summary>
        /// <c>TP_LineSchedule.m_RealLoop</c> value meaning "estimate it": the real loop is worked
        /// out from the line's length (<see cref="AutoRealLoop"/>), so real minutes work with
        /// nothing to enter.
        /// </summary>
        public const float kRealLoopAuto = -1f;

        /// <summary>
        /// Typical real-world average speed (km/h, stops included) of a line of this type — what
        /// city timetables work out to. Sources (2026): big-city bus cores run under 16 km/h
        /// (transitcosts.com surface-speed survey of 32 GTFS feeds); Bordeaux tram ~18; London
        /// Underground 33, Moscow ~40; Berlin S-Bahn 40, Rhine-Main S1 ~50; conventional ferries
        /// cruise at a 12-knot median (US BTS), less once docking is counted.
        /// </summary>
        public static float RealSpeedKmh(TransportType type) => type switch {
            TransportType.Bus      => 16f,
            TransportType.Tram     => 18f,
            TransportType.Subway   => 33f,
            TransportType.Train    => 50f,
            TransportType.Ferry    => 18f,
            TransportType.Ship     => 25f,
            TransportType.Airplane => 450f,
            _                      => 25f,
        };

        /// <summary>Estimated real loop (minutes) of a line <paramref name="lengthMetres"/> long.</summary>
        public static float AutoRealLoop(TransportType type, float lengthMetres) =>
            lengthMetres > 0f ? math.max(1f, lengthMetres / 1000f / RealSpeedKmh(type) * 60f) : 0f;

        /// <summary>The real loop in effect: the one entered, the estimate on Auto, else 0 (off).</summary>
        public static float EffectiveRealLoop(float realLoop, TransportType type, float lengthMetres) =>
            realLoop > 0f ? realLoop : realLoop < 0f ? AutoRealLoop(type, lengthMetres) : 0f;

        /// <summary>
        /// The headway (simulation seconds) a band sets at a moment, or −1 when it depends on
        /// measurements or another line (the stepping modes, MatchLine, Default).
        /// </summary>
        /// <param name="scale"><see cref="RealScale"/>: stretches entered headways and frequencies; fleet counts are left alone.</param>
        public static float FixedHeadway(TP_ScheduleBand b, uint frameOfDay, float stableDuration, float scale = 1f) {
            switch (b.m_Mode) {
                case BandMode.Headway:   return math.max(1f, b.m_Headway * scale);
                case BandMode.Fleet:     return LineMath.HeadwayFor(b.m_Fleet, stableDuration);
                case BandMode.Ramp:      return math.max(1f, math.lerp(b.m_Headway, b.m_Value, Progress(b, frameOfDay)) * scale);
                case BandMode.Frequency: return math.max(1f, kSecondsPerHour / math.max(0.1f, b.m_Value) * scale);
                case BandMode.Convoy:
                case BandMode.Express:   return math.max(1f, b.m_Headway * scale);
                // Never more than m_Fleet: the longer of the two headways.
                case BandMode.Capped:    return math.max(math.max(1f, b.m_Headway * scale), LineMath.HeadwayFor(math.max(1, b.m_Fleet), stableDuration));
                default:                 return -1f;
            }
        }
    }
}
