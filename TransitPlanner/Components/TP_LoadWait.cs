namespace TransitPlanner.Components {
    #region Using Statements

    using Colossal.Serialization.Entities;

    using Unity.Entities;

    #endregion

    /// <summary>
    /// A "wait for load" stop on a line (freight or passenger): a vehicle loading here leaves only
    /// once it has waited at least <see cref="m_MinWait"/> frames, and then as soon as it is at
    /// least <see cref="m_MinLoad"/> full or has waited <see cref="m_MaxWait"/> frames. Keyed by
    /// waypoint index, like the timetable's anchor.
    /// </summary>
    [InternalBufferCapacity(0)]
    public struct TP_LoadWait : IBufferElementData, ISerializable {
        // v2: m_MinWait. v3: m_Start / m_End (older saves read as all day). v4: m_MinGap / m_LastLeave.
        // v5: m_Alpha / m_Slack (smart spacing). v6: m_KeepTime.
        private const int kVersion = 6;

        /// <summary>Index into the line's <c>RouteWaypoint</c> buffer.</summary>
        public int m_Waypoint;

        /// <summary>Load share to wait for, 0..1.</summary>
        public float m_MinLoad;

        /// <summary>The longest hold, frames (after which the vehicle leaves however full).</summary>
        public uint m_MaxWait;

        /// <summary>The shortest hold, frames (a vehicle full sooner still waits this long).</summary>
        public uint m_MinWait;

        /// <summary>
        /// When the stop waits, frames of the day, <c>[m_Start, m_End)</c>; equal = all day,
        /// <c>m_Start &gt; m_End</c> runs over midnight (as <see cref="TP_SkipStop"/>).
        /// </summary>
        public uint m_Start;
        public uint m_End;

        /// <summary>
        /// "Space out": the shortest time between two vehicles leaving this stop, frames (0 = off).
        /// A vehicle boarding here waits until <see cref="m_LastLeave"/> + this.
        /// </summary>
        public uint m_MinGap;

        /// <summary>Simulation frame the last vehicle left this stop (0 = none seen yet).</summary>
        public uint m_LastLeave;

        /// <summary>
        /// "Smart spacing" (Daganzo 2009, headway-based holding), 0 = off: an arriving vehicle holds
        /// <c>max(0, m_Slack + m_Alpha · (H − h))</c>, h = time since the vehicle in front left, H = the
        /// line's target headway. A close follower waits longer; a late one behind a gap barely waits.
        /// </summary>
        public float m_Alpha;

        /// <summary>The planned average hold d̄ for smart spacing, clock frames (day-units).</summary>
        public uint m_Slack;

        /// <summary>
        /// "Leave on time": on a timetabled line, the hold ends at the vehicle's time at this stop
        /// (its trip slot plus the planned time from the anchor) however full, so a late vehicle
        /// does not wait at all. Players expected this; without it a late vehicle stays late.
        /// </summary>
        public bool m_KeepTime;

        /// <summary>Whether the stop waits at <paramref name="frameOfDay"/>.</summary>
        public bool ActiveAt(uint frameOfDay) =>
            m_Start == m_End ||
            (m_Start < m_End ? frameOfDay >= m_Start && frameOfDay < m_End : frameOfDay >= m_Start || frameOfDay < m_End);

        public void Serialize<TWriter>(TWriter writer) where TWriter : IWriter {
            writer.Write(kVersion);
            writer.Write(m_Waypoint);
            writer.Write(m_MinLoad);
            writer.Write(m_MaxWait);
            writer.Write(m_MinWait);
            writer.Write(m_Start);
            writer.Write(m_End);
            writer.Write(m_MinGap);
            writer.Write(m_LastLeave);
            writer.Write(m_Alpha);
            writer.Write(m_Slack);
            writer.Write(m_KeepTime);
        }

        public void Deserialize<TReader>(TReader reader) where TReader : IReader {
            reader.Read(out int version);
            reader.Read(out m_Waypoint);
            reader.Read(out m_MinLoad);
            reader.Read(out m_MaxWait);
            if (version >= 2) reader.Read(out m_MinWait);
            if (version >= 3) {
                reader.Read(out m_Start);
                reader.Read(out m_End);
            }
            if (version >= 4) {
                reader.Read(out m_MinGap);
                reader.Read(out m_LastLeave);
            }
            if (version >= 5) {
                reader.Read(out m_Alpha);
                reader.Read(out m_Slack);
            }
            if (version >= 6) reader.Read(out m_KeepTime);
        }
    }

    /// <summary>On a vehicle held by <see cref="TP_LoadWait"/>: where the hold started and when.</summary>
    public struct TP_LoadHold : IComponentData, IQueryTypeParameter, ISerializable {
        private const int kVersion = 1;

        /// <summary>Waypoint index the vehicle is being held at; −1 when not held.</summary>
        public int m_Waypoint;

        /// <summary>Simulation frame the hold started.</summary>
        public uint m_Since;

        public void Serialize<TWriter>(TWriter writer) where TWriter : IWriter {
            writer.Write(kVersion);
            writer.Write(m_Waypoint);
            writer.Write(m_Since);
        }

        public void Deserialize<TReader>(TReader reader) where TReader : IReader {
            reader.Read(out int version);
            reader.Read(out m_Waypoint);
            reader.Read(out m_Since);
            _ = version;
        }
    }
}
