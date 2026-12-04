namespace TransitPlanner.Domain {
    #region Using Statements

    using Game.UI;

    using Unity.Entities;

    #endregion

    // The Departures tab: where every vehicle of a line is, why it is standing, and when it will
    // leave each stop, next to when the timetable says it should. Times are frames relative to
    // now (the UI adds them to its clock), so a board never goes stale between reads.

    /// <summary>What a vehicle is doing right now.</summary>
    public enum DepartureStatus {
        Running         = 0,
        Boarding        = 1,
        /// <summary>Held at the timetable's anchor for its slot.</summary>
        HeldTimetable   = 2,
        /// <summary>Held at a timing point for its trip's slot + offset.</summary>
        HeldTimingPoint = 3,
        /// <summary>Held at a wait-for-load stop (or a Convoy anchor) until full enough.</summary>
        WaitingForLoad  = 4,
        /// <summary>Held for another reason: vanilla's unbunching hold, or boarding a crowd.</summary>
        Held            = 5,
        /// <summary>Leaving the line: returning to the depot or abandoning the route.</summary>
        Returning       = 6,
        /// <summary>Held at its stop by the dispatcher (a hold set from the Departures view).</summary>
        HeldByDispatcher = 7,
    }

    public struct DepartureVehicle {
        public Entity entity;
        public NameSystem.Name name;
        /// <summary>Index into <see cref="DepartureBoard.stops"/> of the stop it is at or heading to; −1 unknown.</summary>
        public int stop;
        /// <summary><see cref="DepartureStatus"/> as int.</summary>
        public int status;
        /// <summary>Frames until it leaves (boarding) or reaches (running) <see cref="stop"/>.</summary>
        public int eta;
        /// <summary>Frames late (negative = early) at its next timetabled call; valid with <see cref="hasLate"/>.</summary>
        public int late;
        public bool hasLate;
        public int riders;
        public int capacity;
        /// <summary>Waypoint index of the dispatcher's instruction on this vehicle, −1 none.</summary>
        public int dispatchWaypoint;
        /// <summary>The instruction is "leave now" rather than a hold.</summary>
        public bool dispatchRelease;
        /// <summary>Position along the line in stop units (stop k = k; between stops by time along the legs).</summary>
        public float progress;
    }

    /// <summary>One vehicle's next call at a stop.</summary>
    public struct DepartureCall {
        /// <summary>Index into <see cref="DepartureBoard.vehicles"/>.</summary>
        public int vehicle;
        /// <summary>Frames until the expected departure (negative never: a vehicle standing there leaves now at the earliest).</summary>
        public int expected;
        /// <summary>Frames until the timetabled departure, valid with <see cref="hasScheduled"/>.</summary>
        public int scheduled;
        public bool hasScheduled;
        /// <summary>The line is skipping this stop (Express): the vehicle passes without stopping.</summary>
        public bool passes;
        /// <summary>The vehicle is at the stop now.</summary>
        public bool here;
        /// <summary>The dispatcher has a hold or release on this call.</summary>
        public bool dispatched;
        /// <summary>Frames until it arrives (negative: arrived that long ago).</summary>
        public int arrive;
        /// <summary>Frames until the fixed part of the stop ends: dwell, or a wait stop's shortest wait.</summary>
        public int minLeave;
        /// <summary>Frames until the latest it could leave: a wait stop's longest wait, else the expected departure.</summary>
        public int maxLeave;
        /// <summary>At the anchor with "leave if late": frames past the slot it may still take it.</summary>
        public int tolerance;
        /// <summary>At a timing point: frames of recovery margin built into its offset.</summary>
        public int slack;
    }

    public struct DepartureStop {
        public Entity entity;
        public NameSystem.Name name;
        /// <summary>Index into the line's <c>RouteWaypoint</c> buffer.</summary>
        public int waypoint;
        public bool anchor;
        public bool timingPoint;
        public bool loadWait;
        public bool skipped;
        public int waiting;
        /// <summary>Sorted by <see cref="DepartureCall.expected"/>.</summary>
        public DepartureCall[] calls;
    }

    public class DepartureBoard {
        public bool valid;
        public Entity entity;
        /// <summary>Frame of the day the board was read at; add a call's frames to it for a clock time.</summary>
        public int now;
        public bool timetabled;
        /// <summary>Current headway, simulation seconds.</summary>
        public float headway;
        public DepartureVehicle[] vehicles = System.Array.Empty<DepartureVehicle>();
        public DepartureStop[] stops = System.Array.Empty<DepartureStop>();
    }
}
