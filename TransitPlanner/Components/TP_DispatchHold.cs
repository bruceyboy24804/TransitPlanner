namespace TransitPlanner.Components {
    #region Using Statements

    using Colossal.Serialization.Entities;

    using Unity.Entities;

    #endregion

    /// <summary>
    /// A dispatcher's instruction on one vehicle, from the Departures view: hold it at one stop
    /// until a given frame, or (with <see cref="m_Release"/>) let it leave that stop at once, ahead
    /// of any timetable slot or load wait. Consumed by <c>TP_DispatchHoldSystem</c> when the vehicle
    /// has boarded there and moved on, or when it has gone stale.
    /// </summary>
    public struct TP_DispatchHold : IComponentData, IQueryTypeParameter, ISerializable {
        private const int kVersion = 1;

        /// <summary>Index into the line's <c>RouteWaypoint</c> buffer of the stop the instruction is for.</summary>
        public int m_Waypoint;

        /// <summary>Absolute simulation frame the vehicle may not leave before (hold).</summary>
        public uint m_Until;

        /// <summary>Leave now instead: clears the stop's other holds for this visit.</summary>
        public bool m_Release;

        /// <summary>Runtime bookkeeping: the vehicle has been seen boarding at the stop.</summary>
        public bool m_Seen;

        /// <summary>Absolute frame the instruction was given, to drop one the vehicle never reaches.</summary>
        public uint m_Given;

        public void Serialize<TWriter>(TWriter writer) where TWriter : IWriter {
            writer.Write(kVersion);
            writer.Write(m_Waypoint);
            writer.Write(m_Until);
            writer.Write(m_Release);
            writer.Write(m_Seen);
            writer.Write(m_Given);
        }

        public void Deserialize<TReader>(TReader reader) where TReader : IReader {
            reader.Read(out int version);
            reader.Read(out m_Waypoint);
            reader.Read(out m_Until);
            reader.Read(out m_Release);
            reader.Read(out m_Seen);
            reader.Read(out m_Given);
            _ = version;
        }
    }
}
