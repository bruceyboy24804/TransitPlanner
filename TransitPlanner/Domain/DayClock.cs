namespace TransitPlanner.Domain {
    /// <summary>
    /// How many simulation frames one unit of the day clock currently takes. Timetable times,
    /// intervals, tolerances and waits are in units of the day (<c>TimeSystem.kTicksPerDay</c>
    /// per day: what the clock shows, what the player types); vehicles live in simulation frames
    /// (departure frames, leg durations, the game's headways). In vanilla one day-unit is one
    /// frame, so the two mix freely — but mods that lengthen the day (Realistic Time and Traffic,
    /// RealisticTrips, …) make a day take more frames, and every mix then runs fast or drifts
    /// (GitHub issue #1). Convert with <see cref="ToFrames"/> / <see cref="ToDay"/> wherever a
    /// day-unit meets a frame.
    /// </summary>
    /// <remarks>
    /// Measured, not read from any one mod: <see cref="Systems.TP_DayClockSystem"/> watches how far
    /// <c>TimeSystem.normalizedTime</c> moves over a stretch of simulation frames, so any mod that
    /// slows or speeds the clock is covered without a dependency on it. 1 until measured.
    /// </remarks>
    public static class DayClock {
        /// <summary>Simulation frames per day-unit (1 in vanilla).</summary>
        public static float Scale { get; internal set; } = 1f;

        /// <summary>A span in day-units as simulation frames.</summary>
        public static uint ToFrames(uint dayUnits) => (uint)System.Math.Min(uint.MaxValue, System.Math.Round(dayUnits * (double)Scale));

        /// <summary>A span in simulation frames as day-units.</summary>
        public static uint ToDay(uint frames) => (uint)System.Math.Round(frames / (double)Scale);

        /// <summary>A span in simulation frames as day-units (float).</summary>
        public static float ToDay(float frames) => frames / Scale;
    }
}
