namespace TransitPlanner.Domain {
    #region Using Statements

    using Game.UI;

    using Unity.Entities;

    #endregion

    // The Recorder: what actually happened at the stops of a line (Systems/TP_DepartureLogSystem).

    /// <summary>Why a vehicle left a stop when it did.</summary>
    public enum DepartureReason : byte {
        /// <summary>Vanilla's dwell, nothing held it.</summary>
        Normal           = 0,
        /// <summary>A timetabled stop, left within two minutes of its time without waiting for it.</summary>
        OnTime           = 1,
        /// <summary>Arrived early and was held for its slot (anchor) or its time (timing point).</summary>
        HeldForTimetable = 2,
        /// <summary>Left more than two minutes after its time.</summary>
        LeftLate         = 3,
        /// <summary>You let it go from the Departures view.</summary>
        Released         = 4,
        /// <summary>You held it from the Departures view.</summary>
        HeldByYou        = 5,
        /// <summary>A wait-for-load stop: left once full enough.</summary>
        Filled           = 6,
        /// <summary>A wait-for-load stop: the longest wait ran out before it filled.</summary>
        WaitExpired      = 7,
        /// <summary>A wait-for-load stop: already full, left when the shortest hold was over.</summary>
        MinHold          = 8,
        /// <summary>Stood longer than the dwell with nothing of ours holding it: vanilla's unbunching hold.</summary>
        Unbunching       = 9,
        /// <summary>Left more than two minutes before its time.</summary>
        Early            = 10,
        /// <summary>A wait-for-load stop with "Leave on time": let go, not full, so as not to run late.</summary>
        LeftForTime      = 11,
    }

    /// <summary>One stop visit as logged (absolute simulation frames).</summary>
    public struct DepartureRecord {
        public Entity vehicle;
        public int    waypoint;
        public uint   arrive;
        public uint   depart;
        /// <summary>The scheduled departure; 0 = the stop had none.</summary>
        public uint   sched;
        public DepartureReason reason;
        /// <summary>Load share when it left, −1 unknown.</summary>
        public float  load;
    }

    /// <summary>One logged stop visit for the UI; times are frames relative to <see cref="RecorderBoard.now"/>.</summary>
    public struct RecorderEntry {
        /// <summary>Index into <see cref="RecorderBoard.vehicles"/>.</summary>
        public int vehicle;
        public int waypoint;
        /// <summary>Index into <see cref="RecorderBoard.stops"/>; −1 when the waypoint is not a stop any more.</summary>
        public int stop;
        public int arrive;
        public int depart;
        public int scheduled;
        public bool hasScheduled;
        /// <summary><see cref="DepartureReason"/> as int.</summary>
        public int reason;
        public float load;
    }

    public struct RecorderVehicle {
        public Entity entity;
        public NameSystem.Name name;
        /// <summary>Still on the line.</summary>
        public bool active;
    }

    public struct RecorderStop {
        public Entity entity;
        public NameSystem.Name name;
        public int waypoint;
        public bool anchor;
        public bool timingPoint;
        public bool loadWait;
    }

    public class RecorderBoard {
        public bool valid;
        public Entity entity;
        /// <summary>Frame of the day the board was read at.</summary>
        public int now;
        public RecorderStop[] stops = System.Array.Empty<RecorderStop>();
        public RecorderVehicle[] vehicles = System.Array.Empty<RecorderVehicle>();
        /// <summary>Oldest first.</summary>
        public RecorderEntry[] entries = System.Array.Empty<RecorderEntry>();
    }
}
