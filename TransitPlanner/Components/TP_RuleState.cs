namespace TransitPlanner.Components {
    #region Using Statements

    using System.Collections.Generic;
    using System.Text;

    using Colossal.Serialization.Entities;

    using Unity.Collections;
    using Unity.Entities;

    #endregion

    /// <summary>What a rule's stateful node remembers about one line.</summary>
    [System.Flags]
    public enum RuleStateFlags : byte {
        None = 0,
        /// <summary>A While gate is holding the line in its state (and has a snapshot to restore).</summary>
        Active = 1,
        /// <summary>A Hysteresis node is on for the line.</summary>
        On = 2,
        /// <summary>A For node's input has been true since <see cref="TP_RuleState.m_Since"/>.</summary>
        Holding = 4,
    }

    /// <summary>
    /// Memory the rules graph keeps per line, one element per stateful node (For, Hysteresis, a
    /// gate's cooldown and While state), keyed by a stable hash of the node's id. Saved with the
    /// line, so timers and While rules carry over a reload.
    /// </summary>
    [InternalBufferCapacity(0)]
    public struct TP_RuleState : IBufferElementData, ISerializable {
        private const int kVersion = 1;

        /// <summary><see cref="Key"/> of the node's id.</summary>
        public int m_Key;
        public RuleStateFlags m_Flags;
        /// <summary>For: the frame the input became true.</summary>
        public uint m_Since;
        /// <summary>Gate: the frame it last changed the line (cooldown).</summary>
        public uint m_LastFired;

        /// <summary>A node id's stable key (FNV-1a; string.GetHashCode is not stable across runs).</summary>
        public static int Key(string id) {
            unchecked {
                var h = (int)2166136261;
                foreach (var c in id ?? "") h = (h ^ c) * 16777619;
                return h;
            }
        }

        public void Serialize<TWriter>(TWriter writer) where TWriter : IWriter {
            writer.Write(kVersion);
            writer.Write(m_Key);
            writer.Write((byte)m_Flags);
            writer.Write(m_Since);
            writer.Write(m_LastFired);
        }

        public void Deserialize<TReader>(TReader reader) where TReader : IReader {
            reader.Read(out int version);
            reader.Read(out m_Key);
            reader.Read(out byte flags);
            m_Flags = (RuleStateFlags)flags;
            reader.Read(out m_Since);
            reader.Read(out m_LastFired);
            _ = version;
        }
    }

    /// <summary>
    /// A While rule's snapshot of a line — what to put back when the rule stops firing — as JSON
    /// in fixed-size chunks (a buffer element cannot hold a managed string), keyed like
    /// <see cref="TP_RuleState"/>. Saved with the line.
    /// </summary>
    [InternalBufferCapacity(0)]
    public struct TP_RuleSnapshot : IBufferElementData, ISerializable {
        private const int kVersion = 1;

        public int m_Key;
        /// <summary>The chunk's place in the snapshot.</summary>
        public int m_Index;
        public FixedString512Bytes m_Chunk;

        /// <summary>Replaces the key's snapshot with <paramref name="json"/>.</summary>
        public static void Write(DynamicBuffer<TP_RuleSnapshot> buffer, int key, string json) {
            Remove(buffer, key);
            var chunk = new FixedString512Bytes();
            var index = 0;
            foreach (var ch in json ?? "") {
                if (chunk.Append(ch) != FormatError.None) {
                    buffer.Add(new TP_RuleSnapshot { m_Key = key, m_Index = index++, m_Chunk = chunk });
                    chunk = new FixedString512Bytes();
                    chunk.Append(ch);
                }
            }
            if (chunk.Length > 0) buffer.Add(new TP_RuleSnapshot { m_Key = key, m_Index = index, m_Chunk = chunk });
        }

        /// <summary>The key's snapshot, or null.</summary>
        public static string Read(DynamicBuffer<TP_RuleSnapshot> buffer, int key) {
            var parts = new List<TP_RuleSnapshot>();
            foreach (var s in buffer) if (s.m_Key == key) parts.Add(s);
            if (parts.Count == 0) return null;
            parts.Sort((a, b) => a.m_Index.CompareTo(b.m_Index));
            var sb = new StringBuilder();
            foreach (var p in parts) sb.Append(p.m_Chunk.ToString());
            return sb.ToString();
        }

        public static void Remove(DynamicBuffer<TP_RuleSnapshot> buffer, int key) {
            for (var i = buffer.Length - 1; i >= 0; i--) if (buffer[i].m_Key == key) buffer.RemoveAt(i);
        }

        public void Serialize<TWriter>(TWriter writer) where TWriter : IWriter {
            writer.Write(kVersion);
            writer.Write(m_Key);
            writer.Write(m_Index);
            writer.Write(m_Chunk.ToString());
        }

        public void Deserialize<TReader>(TReader reader) where TReader : IReader {
            reader.Read(out int version);
            reader.Read(out m_Key);
            reader.Read(out m_Index);
            reader.Read(out string chunk);
            m_Chunk = new FixedString512Bytes();
            foreach (var ch in chunk ?? "") if (m_Chunk.Append(ch) != FormatError.None) break;
            _ = version;
        }
    }
}
