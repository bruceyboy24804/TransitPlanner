namespace TransitPlanner.Domain {
    #region Using Statements

    using System;

    using Unity.Entities;

    #endregion

    /// <summary>What happened to a vehicle at a timetabled stop.</summary>
    public enum TimetableEventKind {
        /// <summary>A vehicle at the departure stop was given its departure slot.</summary>
        SlotAssigned,
        /// <summary>A vehicle at a timed stop was held until its time there.</summary>
        HeldAtTimingPoint,
        /// <summary>The player released a held vehicle (Depart now, or a dispatcher release).</summary>
        Released,
    }

    /// <summary>One timetable event, for other mods (station announcements, statistics, displays).</summary>
    public struct TimetableEvent {
        public TimetableEventKind Kind;
        public Entity Line;
        public Entity Vehicle;
        /// <summary>Index into the line's <c>RouteWaypoint</c> buffer.</summary>
        public int Waypoint;
        /// <summary>Absolute simulation frame the vehicle is due to leave (0 when not known).</summary>
        public uint Due;
        /// <summary>Frames late against the timetable (0 = on time or early).</summary>
        public uint Late;
    }

    /// <summary>
    /// Public timetable events for other mods (TPF's Timetables recipe: a small, stable surface others
    /// can react to without a hard dependency). Subscribe with
    /// <c>TransitPlanner.Domain.TimetableEvents.Raised += e =&gt; …</c> from a mod that references
    /// this one. Raised on the main thread, from the simulation systems that make the decision; a
    /// handler must be quick and must not throw (exceptions are caught and dropped).
    /// </summary>
    /// <remarks>This is a public contract: fields are only ever added, never renamed or removed.</remarks>
    public static class TimetableEvents {
        public static event Action<TimetableEvent> Raised;

        /// <summary>Whether anyone listens — callers skip building the event when not.</summary>
        public static bool HasListeners => Raised != null;

        internal static void Raise(TimetableEvent e) {
            var handlers = Raised;
            if (handlers == null) return;
            try { handlers(e); } catch { /* another mod's handler must never break the simulation */ }
        }
    }
}
