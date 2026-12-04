namespace TransitPlanner.Systems {
    #region Using Statements

    using Game;
    using Game.Common;
    using Game.Prefabs;
    using Game.Routes;
    using Game.Simulation;
    using Game.Tools;
    using Game.Vehicles;

    using Unity.Collections;
    using Unity.Entities;
    using Unity.Mathematics;

    using ModsCommon.Systems;

    using TransitPlanner.Components;
    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// Wait for load: at a line's <see cref="TP_LoadWait"/> stations, a vehicle that is loading is
    /// held until it is full enough or has waited long enough. The hold is the timetable's: the
    /// vehicle AI waits while <c>simulationFrame &lt; m_DepartureFrame</c>, so this system keeps
    /// that frame a little ahead of now while the conditions hold, and stops once either is met —
    /// vanilla's own departure (or a timetable slot, which may be later) then stands.
    /// </summary>
    /// <remarks>
    /// Every 8 frames, like the timetable (vanilla's shortest hold is 60). A held vehicle occupies
    /// the stop, so the ones behind it queue — expected at a freight terminal. Whether a held
    /// freight vehicle keeps taking on cargo while it waits depends on vanilla's loading, which
    /// is not verified live yet.
    /// </remarks>
    public partial class TP_LoadWaitSystem : CommonGameSystemBase {
        /// <summary>How far ahead of now a held vehicle's departure is kept (frames).</summary>
        private const uint kLead = 30;

        private SimulationSystem m_Simulation;
        private TimeSystem       m_Time;
        private EntityQuery      m_Query;

        public override int GetUpdateInterval(SystemUpdatePhase phase) => 8;

        protected override void OnCreate() {
            base.OnCreate();
            m_Simulation = World.GetOrCreateSystemManaged<SimulationSystem>();
            m_Time       = World.GetOrCreateSystemManaged<TimeSystem>();
            // Lines with wait stops, or with a schedule that may hold a Convoy band.
            m_Query = SystemAPI.QueryBuilder()
                               .WithAll<Route, TransportLine, RouteVehicle>()
                               .WithAny<TP_LoadWait, TP_ScheduleBand>()
                               .WithNone<Temp, Deleted>()
                               .Build();
        }

        protected override void OnUpdate() {
            if (m_Query.IsEmptyIgnoreFilter) return;
            var em    = EntityManager;
            var frame = m_Simulation.frameIndex;
            var frameOfDay = (uint)(math.frac(m_Time.normalizedTime) * TimeSystem.kTicksPerDay);
            var lines = m_Query.ToEntityArray(Allocator.Temp);

            // Each line's active Convoy band (index), if any; lines with neither are skipped below.
            var convoy = new NativeArray<int>(lines.Length, Allocator.Temp);
            for (var l = 0; l < lines.Length; l++) {
                convoy[l] = -1;
                var line = lines[l];
                if (!em.HasBuffer<TP_ScheduleBand>(line) || !em.HasComponent<TP_LineSchedule>(line) || !em.GetComponentData<TP_LineSchedule>(line).Enabled) continue;
                var bands = em.GetBuffer<TP_ScheduleBand>(line, true);
                for (var i = 0; i < bands.Length; i++) {
                    if (!bands[i].Contains(frameOfDay)) continue;
                    if (bands[i].m_Mode == BandMode.Convoy) convoy[l] = i;
                    break;
                }
            }

            // Structural pass first: every buffer read below is invalidated by an add.
            var need = new NativeList<Entity>(Allocator.Temp);
            for (var l = 0; l < lines.Length; l++) {
                var line = lines[l];
                if (convoy[l] < 0 && (!em.HasBuffer<TP_LoadWait>(line) || em.GetBuffer<TP_LoadWait>(line, true).Length == 0)) continue;
                // (Vehicles get a TP_LoadHold whether or not a window is open now: it is cheap and saves an add later.)
                foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                    if (em.Exists(rv.m_Vehicle) && !em.HasComponent<TP_LoadHold>(rv.m_Vehicle)) need.Add(rv.m_Vehicle);
                }
            }
            foreach (var v in need) em.AddComponentData(v, new TP_LoadHold { m_Waypoint = -1 });
            need.Dispose();

            for (var l = 0; l < lines.Length; l++) {
                var line = lines[l];
                var hasWaits = em.HasBuffer<TP_LoadWait>(line);
                // Read-write: a vehicle leaving a stop is stamped into m_LastLeave for "Space out".
                var waits = hasWaits ? em.GetBuffer<TP_LoadWait>(line) : default;
                var convoyBand = convoy[l] >= 0 ? em.GetBuffer<TP_ScheduleBand>(line, true)[convoy[l]] : default;
                // Real-world loop: the slot interval and hold are real minutes, stretched like the
                // apply tick stretches the headway, so slots and fleet agree.
                var scale = em.HasComponent<TP_LineSchedule>(line) ? em.GetComponentData<TP_LineSchedule>(line).RealScale : 1f;
                convoyBand.m_Headway *= scale;
                convoyBand.m_LoadMax *= scale;
                var anchor = convoy[l] >= 0 ? ConvoyAnchor(em, line) : -1;
                if ((!hasWaits || waits.Length == 0) && anchor < 0) continue;
                foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                    var v = rv.m_Vehicle;
                    if (!em.HasComponent<TP_LoadHold>(v) || !em.HasComponent<Target>(v)) continue;
                    var hold   = em.GetComponentData<TP_LoadHold>(v);
                    var target = em.GetComponentData<Target>(v).m_Target;
                    var index  = em.HasComponent<Waypoint>(target) ? em.GetComponentData<Waypoint>(target).m_Index : -1;

                    // Released by the dispatcher (Departures view) at this stop: no load hold this visit.
                    if (em.HasComponent<TP_DispatchHold>(v)) {
                        var dh = em.GetComponentData<TP_DispatchHold>(v);
                        if (dh.m_Release && dh.m_Waypoint == index) continue;
                    }
                    var wait = -1;
                    // Outside its window a wait stop is an ordinary stop (a hold running at the window's end is let go).
                    if (hasWaits) for (var i = 0; i < waits.Length; i++) if (waits[i].m_Waypoint == index && waits[i].ActiveAt(frameOfDay)) { wait = i; break; }
                    var atConvoy = anchor >= 0 && index == anchor;
                    var boarding = IsBoarding(em, v, out var departure);
                    if ((wait < 0 && !atConvoy) || !boarding || (hold.m_Waypoint != -1 && hold.m_Waypoint != index)) {
                        // It was standing at a wait stop and has moved on: that stop's last departure is now.
                        if (hold.m_Waypoint != -1 && (!boarding || hold.m_Waypoint != index) && hasWaits) {
                            for (var i = 0; i < waits.Length; i++) {
                                if (waits[i].m_Waypoint != hold.m_Waypoint) continue;
                                var stamped = waits[i];
                                stamped.m_LastLeave = frame;
                                waits[i] = stamped;
                            }
                        }
                        if ((wait < 0 && !atConvoy) || !boarding) {
                            if (hold.m_Waypoint != -1) { hold.m_Waypoint = -1; em.SetComponentData(v, hold); }
                            continue;
                        }
                    }
                    if (hold.m_Waypoint != index) { hold.m_Waypoint = index; hold.m_Since = frame; em.SetComponentData(v, hold); }

                    // Leave once the shortest wait is over AND the vehicle is full enough or the
                    // longest wait has run out; until then keep the departure just ahead of now.
                    var held = frame - hold.m_Since;
                    var load = CargoMath.LoadShare(em, v);
                    var want = frame + kLead;
                    if (atConvoy) {
                        // Convoy: hold to the next slot after arriving, then until full enough or
                        // the band's longest wait past that slot runs out.
                        var slot = NextSlot(convoyBand, frameOfDay, hold.m_Since, frame);
                        var maxWait = (uint)(math.max(0f, convoyBand.m_LoadMax) * 60f);
                        var ready = frame >= slot && (load < 0f || load >= convoyBand.m_LoadMin || frame >= slot + maxWait);
                        if (ready) continue;
                        if (departure < want) SetDeparture(em, v, want);
                        continue;
                    }
                    var w = waits[wait];
                    var fullEnough = load < 0f || load >= w.m_MinLoad;
                    // Space out: not before the previous vehicle left at least m_MinGap ago. Not
                    // capped by m_MaxWait — the gap is the point — but a stamp from before a stall
                    // (older than a day) is ignored.
                    // The limits are clock time (day-units); held and frame are simulation frames.
                    var k = scale * DayClock.Scale;
                    var spaced = w.m_MinGap == 0 || w.m_LastLeave == 0 || frame - w.m_LastLeave > DayClock.ToFrames(TimeSystem.kTicksPerDay)
                              || frame >= w.m_LastLeave + (uint)(w.m_MinGap * k);
                    // Smart spacing (Daganzo 2009): hold max(0, d̄ + α(H − h)) from arrival, where h is
                    // the gap to the vehicle in front (it left at m_LastLeave, this one arrived at
                    // m_Since) and H the line's target headway (simulation seconds → frames). Capped
                    // at one headway, so a stalled line can never hold a vehicle forever.
                    if (w.m_Alpha > 0f && w.m_LastLeave != 0 && hold.m_Since > w.m_LastLeave) {
                        var headway = em.GetComponentData<TransportLine>(line).m_VehicleInterval * 60f;
                        var h = (float)(hold.m_Since - w.m_LastLeave);
                        var smart = math.clamp(w.m_Slack * k + w.m_Alpha * (headway - h), 0f, headway);
                        spaced &= held >= smart;
                    }
                    if (spaced && held >= w.m_MinWait * k && (fullEnough || held >= w.m_MaxWait * k)) continue;
                    // Leave on time: its time here has come, however full (a late vehicle: at once).
                    if (w.m_KeepTime && DueAt(em, line, v, index, frameOfDay, frame, out var due) && frame >= due) continue;
                    if (departure < want) SetDeparture(em, v, want);
                }
            }
            lines.Dispose();
            convoy.Dispose();
        }

        /// <summary>
        /// The vehicle's scheduled departure at waypoint <paramref name="index"/> on a timetabled
        /// line, as an absolute frame: its trip slot at the anchor, the slot + offset at an active
        /// timing point, else the slot + the measured leg times (and stop time) from the anchor —
        /// the same estimate "All stops" timing points are filled from. False when the vehicle has
        /// no trip slot yet, or the slot is from an earlier trip (over a game hour past).
        /// </summary>
        private static bool DueAt(EntityManager em, Entity line, Entity vehicle, int index, uint frameOfDay, uint frame, out uint due) {
            due = 0;
            if (!em.HasComponent<TP_Timetable>(line) || !em.HasComponent<TP_TripSlot>(vehicle)) return false;
            var anchor = em.GetComponentData<TP_Timetable>(line).m_StopIndex;
            var trip   = em.GetComponentData<TP_TripSlot>(vehicle);
            if (trip.m_Slot == 0) return false;
            if (index == anchor) {
                // The slot is this visit's only once the timetable has handled the vehicle here.
                if (trip.m_Handled != index) return false;
                due = trip.m_Slot;
                return true;
            }
            var found = false;
            if (em.HasBuffer<TP_TimingPoint>(line)) {
                foreach (var p in em.GetBuffer<TP_TimingPoint>(line, true)) {
                    if (p.m_Waypoint != index || !p.ActiveAt(frameOfDay)) continue;
                    due = trip.m_Slot + DayClock.ToFrames(p.m_Offset);
                    found = true;
                    break;
                }
            }
            if (!found) {
                var segments = em.GetBuffer<RouteSegment>(line, true);
                var n = segments.Length;
                if (n == 0 || anchor < 0) return false;
                var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
                var stop = em.HasComponent<TransportLineData>(prefab) ? em.GetComponentData<TransportLineData>(prefab).m_StopDuration : 1f;
                var seconds = 0f;
                // Segment j runs from waypoint j to j + 1.
                for (var j = anchor % n; j != index % n; j = (j + 1) % n) {
                    var seg = segments[j].m_Segment;
                    if (em.HasComponent<RouteInfo>(seg)) seconds += em.GetComponentData<RouteInfo>(seg).m_Duration;
                    seconds += stop;
                }
                due = trip.m_Slot + (uint)(seconds * 60f);
            }
            return frame <= due + DayClock.ToFrames(TimeSystem.kTicksPerDay / 24);
        }

        /// <summary>The convoy's departure stop: the timetable's anchor waypoint, else the first stop.</summary>
        private static int ConvoyAnchor(EntityManager em, Entity line) {
            if (em.HasComponent<TP_Timetable>(line)) return em.GetComponentData<TP_Timetable>(line).m_StopIndex;
            var wps = em.GetBuffer<RouteWaypoint>(line, true);
            for (var i = 0; i < wps.Length; i++) if (em.HasComponent<Connected>(wps[i].m_Waypoint)) return i;
            return -1;
        }

        /// <summary>
        /// The first convoy slot (band start + k·headway) at or after the vehicle's arrival, as an
        /// absolute frame. Slots are frames of the day; the arrival is mapped through "now".
        /// </summary>
        private static uint NextSlot(TP_ScheduleBand band, uint frameOfDay, uint since, uint frame) {
            // Slots are on the clock (day-units); since/frame and the result are simulation frames.
            var interval = (uint)math.max(60f, DayClock.ToDay(band.m_Headway * 60f));
            var arrivedOfDay = (long)frameOfDay - DayClock.ToDay(frame - since);
            var day = (long)TimeSystem.kTicksPerDay;
            var into = ((arrivedOfDay - band.m_Start) % day + day) % day;
            var k = (into + interval - 1) / interval;
            // Arrival + (the slot's offset into the band − the arrival's).
            return since + DayClock.ToFrames((uint)(k * interval - into));
        }

        private static bool IsBoarding(EntityManager em, Entity vehicle, out uint departure) {
            departure = 0;
            if (em.HasComponent<Game.Vehicles.PublicTransport>(vehicle)) {
                var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(vehicle);
                departure = pt.m_DepartureFrame;
                // A vehicle leaving its line (sent home, fleet cut) is never held: it would wait on no line.
                return (pt.m_State & PublicTransportFlags.Boarding) != 0 && (pt.m_State & (PublicTransportFlags.Returning | PublicTransportFlags.AbandonRoute)) == 0;
            }
            if (em.HasComponent<Game.Vehicles.CargoTransport>(vehicle)) {
                var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(vehicle);
                departure = ct.m_DepartureFrame;
                return (ct.m_State & CargoTransportFlags.Boarding) != 0 && (ct.m_State & (CargoTransportFlags.Returning | CargoTransportFlags.AbandonRoute)) == 0;
            }
            return false;
        }

        private static void SetDeparture(EntityManager em, Entity vehicle, uint frame) {
            if (em.HasComponent<Game.Vehicles.PublicTransport>(vehicle)) {
                var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(vehicle);
                pt.m_DepartureFrame = frame;
                em.SetComponentData(vehicle, pt);
            } else if (em.HasComponent<Game.Vehicles.CargoTransport>(vehicle)) {
                var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(vehicle);
                ct.m_DepartureFrame = frame;
                em.SetComponentData(vehicle, ct);
            }
        }
    }
}
