namespace TransitPlanner.Components {
    #region Using Statements

    using Colossal.Serialization.Entities;

    using Unity.Entities;

    #endregion

    /// <summary>
    /// A rail line whose trains claim the track ahead of them earlier than vanilla, so other trains
    /// yield at junctions (see <c>TP_LinePrioritySystem</c>). Present only on prioritised lines.
    /// </summary>
    public struct TP_LinePriority : IComponentData, IQueryTypeParameter, ISerializable {
        private const int kVersion = 1;

        /// <summary>Higher looks further ahead. Reserved for ranking; the test uses any value above 0.</summary>
        public int m_Priority;

        public void Serialize<TWriter>(TWriter writer) where TWriter : IWriter {
            writer.Write(kVersion);
            writer.Write(m_Priority);
        }

        public void Deserialize<TReader>(TReader reader) where TReader : IReader {
            reader.Read(out int version);
            reader.Read(out m_Priority);
        }
    }
}
