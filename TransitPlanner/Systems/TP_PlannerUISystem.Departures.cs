namespace TransitPlanner.Systems {
    #region Using Statements

    using System.Collections.Generic;

    using Colossal.Mathematics;

    using Game.Common;
    using Game.Objects;
    using Game.Pathfind;
    using Game.Prefabs;
    using Game.Routes;
    using Game.Simulation;
    using Game.Vehicles;

    using Unity.Entities;
    using Unity.Mathematics;

    using TransitPlanner.Components;
    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// The Departures tab: the selected line's vehicles and, per stop, when each will next leave
    /// against when the timetable says it should.
    /// </summary>
    /// <remarks>
    /// Expected times are a forward walk round the loop per vehicle, the way the vehicle will
    /// actually be held: from where it is now (a boarding vehicle leaves at its own
    /// <c>m_DepartureFrame</c>; a running one reaches its target after the rest of the leg,
    /// found by projecting its position onto the leg's curves), each leg taking its measured
    /// time (<c>RouteInfo.m_Duration</c>, the plan when unmeasured), each stop the prefab's
    /// dwell, the anchor the next timetable slot after arrival (<c>TimetableMath.WaitFrom</c>),
    /// a timing point the trip's slot + offset, a wait-for-load stop at least its shortest wait,
    /// and a stop being skipped nothing. What it cannot know: crowds that board slowly, a load
    /// that fills late, and a bus driving past a plain stop nobody waits at. Scheduled times
    /// exist only at the anchor and timing points. Read every 15 UI frames while the tab is open.
    /// </remarks>
    public partial class TP_PlannerUISystem {
        private DepartureBoard   m_Departures = new DepartureBoard();
        private int              m_DeparturesFrame = -1;
        private bool             m_DeparturesOn;
        private SimulationSystem m_DepSimulation;
        private const int        kDeparturesEveryFrames = 15;

        private void CreateDepartureBindings() {
            CreateBinding("departures", ReadDepartures);
            CreateTrigger<bool>("watchDepartures", on => { m_DeparturesOn = on; m_DeparturesFrame = -1; });
            // Dispatching from the forecast: hold a vehicle at a stop until `until` frames from now,
            // let it leave a stop at once, or drop the instruction. One instruction per vehicle.
            CreateTrigger<Entity, int, int>("dispatchHold", (v, wp, until) => Dispatch(v, wp, until, false));
            CreateTrigger<Entity, int>("dispatchRelease", (v, wp) => {
                Dispatch(v, wp, 0, true);
                if (TimetableEvents.HasListeners && EntityManager.Exists(v) && EntityManager.HasComponent<Game.Routes.CurrentRoute>(v)) {
                    TimetableEvents.Raise(new TimetableEvent { Kind = TimetableEventKind.Released, Line = EntityManager.GetComponentData<Game.Routes.CurrentRoute>(v).m_Route, Vehicle = v, Waypoint = wp });
                }
            });
            CreateTrigger<Entity>("dispatchClear", v => {
                if (EntityManager.Exists(v) && EntityManager.HasComponent<TP_DispatchHold>(v)) EntityManager.RemoveComponent<TP_DispatchHold>(v);
                m_DeparturesFrame = -1;
            });
        }

        private void Dispatch(Entity vehicle, int waypoint, int untilRel, bool release) {
            var em = EntityManager;
            if (!em.Exists(vehicle) || waypoint < 0) return;
            m_DepSimulation ??= World.GetOrCreateSystemManaged<SimulationSystem>();
            var now = m_DepSimulation.frameIndex;
            var h = new TP_DispatchHold {
                m_Waypoint = waypoint,
                // untilRel is clock time from the board (day-units); the hold is in simulation frames.
                m_Until    = now + DayClock.ToFrames((uint)math.max(0, untilRel)),
                m_Release  = release,
                m_Given    = now,
            };
            if (em.HasComponent<TP_DispatchHold>(vehicle)) em.SetComponentData(vehicle, h);
            else em.AddComponentData(vehicle, h);
            m_DeparturesFrame = -1; // redraw the board at once
        }

        private DepartureBoard ReadDepartures() {
            var line  = m_Selected.Value;
            if (!m_DeparturesOn) return m_Departures;
            var frame = UnityEngine.Time.frameCount;
            if (frame - m_DeparturesFrame < kDeparturesEveryFrames && m_Departures.entity == line) return m_Departures;
            m_DeparturesFrame = frame;
            return m_Departures = BuildDepartures(line);
        }

        private DepartureBoard BuildDepartures(Entity line) {
            var em    = EntityManager;
            var board = new DepartureBoard { entity = line };
            if (!IsLine(line)) return board;
            m_DepSimulation ??= World.GetOrCreateSystemManaged<SimulationSystem>();

            var day    = (uint)TimeSystem.kTicksPerDay;
            var now    = m_DepSimulation.frameIndex;
            var nowFod = (uint)(math.frac(m_Time.normalizedTime) * day);
            board.now  = (int)nowFod;
            board.headway = em.GetComponentData<TransportLine>(line).m_VehicleInterval;

            var waypoints = em.GetBuffer<RouteWaypoint>(line, true);
            var segments  = em.GetBuffer<RouteSegment>(line, true);
            var n = waypoints.Length;
            if (n == 0 || segments.Length < n) return board;

            var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
            var dwell  = em.HasComponent<TransportLineData>(prefab) ? em.GetComponentData<TransportLineData>(prefab).m_StopDuration * 60f : 60f;

            // Legs: waypoint i → i+1 is segment i, frames; measured when vanilla has a figure.
            var leg = new float[n];
            for (var i = 0; i < n; i++) {
                var seg = segments[i].m_Segment;
                var s = em.HasComponent<RouteInfo>(seg) ? em.GetComponentData<RouteInfo>(seg).m_Duration : 0f;
                if (s <= 0f && em.HasComponent<PathInformation>(seg)) s = em.GetComponentData<PathInformation>(seg).m_Duration;
                leg[i] = math.max(0f, s) * 60f;
            }

            // Timetable, timing points, waits: everything that holds a vehicle, by waypoint index.
            var hasTt    = em.HasComponent<TP_Timetable>(line);
            var tt       = hasTt ? em.GetComponentData<TP_Timetable>(line) : default;
            var anchor   = hasTt ? tt.m_StopIndex : -1;
            var schedule = em.HasComponent<TP_LineSchedule>(line) ? em.GetComponentData<TP_LineSchedule>(line) : default;
            var bandsOn  = schedule.Enabled && em.HasBuffer<TP_ScheduleBand>(line);
            var bands    = bandsOn ? em.GetBuffer<TP_ScheduleBand>(line, true) : default;
            var list     = em.HasBuffer<TP_TimetableDeparture>(line) ? em.GetBuffer<TP_TimetableDeparture>(line, true) : default;
            var closed   = em.HasBuffer<TP_ClosedPeriod>(line) ? em.GetBuffer<TP_ClosedPeriod>(line, true) : default;
            // A waypoint may have several timing-point / wait entries with different windows (one per
            // band from the stop matrix): each lookup takes the first entry active at the given time.
            var timingAll = new List<TP_TimingPoint>();
            if (hasTt && em.HasBuffer<TP_TimingPoint>(line)) foreach (var p in em.GetBuffer<TP_TimingPoint>(line, true)) timingAll.Add(p);
            var waitAll = new List<TP_LoadWait>();
            if (em.HasBuffer<TP_LoadWait>(line)) foreach (var w in em.GetBuffer<TP_LoadWait>(line, true)) waitAll.Add(w);
            bool TimingAt(int wp, uint fod, out uint offset) {
                foreach (var p in timingAll) if (p.m_Waypoint == wp && p.ActiveAt(fod)) { offset = DayClock.ToFrames(p.m_Offset); return true; } // clock time → the walk's simulation frames
                offset = 0; return false;
            }
            bool WaitAt(int wp, uint fod, out TP_LoadWait wait) {
                foreach (var w in waitAll) if (w.m_Waypoint == wp && w.ActiveAt(fod)) { wait = w; return true; }
                wait = default; return false;
            }
            var lateTolerance = hasTt && (tt.m_Flags & TimetableFlags.LeaveIfLate) != 0 ? math.max(1f, tt.m_LateTolerance * schedule.RealScale) : 0f;
            var slackShare    = hasTt && tt.m_Slack > 0f ? tt.m_Slack / (1f + tt.m_Slack) : 0f;
            board.timetabled = hasTt && anchor >= 0 && anchor < n;

            // Stops in loop order; waypoint index → position in the stop list.
            var stopAt = new int[n];
            var stops  = new List<DepartureStop>();
            var calls  = new List<List<DepartureCall>>();
            for (var i = 0; i < n; i++) {
                stopAt[i] = -1;
                var wp   = waypoints[i].m_Waypoint;
                var stop = SkipStops.StopOf(em, wp);
                if (stop == Entity.Null) continue;
                stopAt[i] = stops.Count;
                stops.Add(new DepartureStop {
                    entity      = stop,
                    name        = StopName(stop),
                    waypoint    = i,
                    anchor      = i == anchor,
                    timingPoint = TimingAt(i, nowFod, out _),
                    loadWait    = WaitAt(i, nowFod, out _),
                    skipped     = em.HasComponent<TP_SkippedNow>(wp),
                    waiting     = em.HasComponent<WaitingPassengers>(wp) ? em.GetComponentData<WaitingPassengers>(wp).m_Count : 0,
                });
                calls.Add(new List<DepartureCall>());
            }

            // Absolute frame → frames from now, clamped into an int.
            // The board speaks clock time (day-units); the walk runs in simulation frames.
            int Rel(double abs) => (int)math.clamp((abs - now) / DayClock.Scale, -day, day * 2.0);
            uint Fod(double abs) => (uint)(((long)nowFod + (long)math.round(DayClock.ToDay((float)(abs - now)))) % day + day) % day;

            var vehicles = new List<DepartureVehicle>();
            if (em.HasBuffer<RouteVehicle>(line)) {
                foreach (var rv in em.GetBuffer<RouteVehicle>(line, true)) {
                    var v = rv.m_Vehicle;
                    if (!em.Exists(v) || !em.HasComponent<Target>(v)) continue;
                    var target = em.GetComponentData<Target>(v).m_Target;
                    var t = em.HasComponent<Waypoint>(target) ? em.GetComponentData<Waypoint>(target).m_Index : -1;
                    if (t < 0 || t >= n) continue;

                    ReadState(em, v, out var boarding, out var returning, out var departure);
                    CountRiders(v, out var riders, out var capacity);
                    var trip = em.HasComponent<TP_TripSlot>(v) ? em.GetComponentData<TP_TripSlot>(v) : new TP_TripSlot { m_Handled = -1 };
                    // A slot from long ago says nothing about this trip (the timetable system drops it too).
                    var tripSlot = trip.m_Slot != 0 && now <= trip.m_Slot + day ? (double)trip.m_Slot : 0.0;

                    var dv = new DepartureVehicle {
                        entity = v, name = m_Names.GetName(v), riders = riders, capacity = capacity,
                        stop = stopAt[t],
                    };
                    var vi = vehicles.Count;
                    var hasDispatch = em.HasComponent<TP_DispatchHold>(v);
                    var dispatch = hasDispatch ? em.GetComponentData<TP_DispatchHold>(v) : default;
                    dv.dispatchWaypoint = hasDispatch ? dispatch.m_Waypoint : -1;
                    dv.dispatchRelease  = hasDispatch && dispatch.m_Release;

                    if (returning) {
                        dv.status = (int)DepartureStatus.Returning;
                        vehicles.Add(dv);
                        continue;
                    }

                    // Where the walk starts: leaving t (boarding there) or arriving at t (running).
                    double arrive;
                    var atStop = boarding;
                    if (boarding) {
                        arrive = now;
                        var held = departure > now + 120;
                        dv.status = (int)(!held ? DepartureStatus.Boarding
                                  : hasDispatch && !dispatch.m_Release && dispatch.m_Waypoint == t && departure <= dispatch.m_Until ? DepartureStatus.HeldByDispatcher
                                  : t == anchor && board.timetabled ? DepartureStatus.HeldTimetable
                                  : TimingAt(t, nowFod, out _) && tripSlot > 0 ? DepartureStatus.HeldTimingPoint
                                  : WaitAt(t, nowFod, out _) ? DepartureStatus.WaitingForLoad
                                  : DepartureStatus.Held);
                        dv.eta = Rel(math.max((double)departure, now));
                        dv.progress = stopAt[t] >= 0 ? stopAt[t] : 0f;
                    } else {
                        var prev = (t - 1 + n) % n;
                        var frac = LegProgress(em, segments[prev].m_Segment, v);
                        arrive = now + (1f - frac) * leg[prev];
                        dv.status = (int)DepartureStatus.Running;
                        dv.eta = Rel(arrive);
                        dv.progress = LineProgress(stopAt, leg, t, frac, stops.Count);
                    }

                    // A vehicle standing at a wait stop arrived when its hold began.
                    var loadHold = em.HasComponent<TP_LoadHold>(v) ? em.GetComponentData<TP_LoadHold>(v) : new TP_LoadHold { m_Waypoint = -1 };

                    // One loop forward from t.
                    var w = t;
                    for (var step = 0; step < n; step++, w = (w + 1) % n) {
                        double leave = arrive;
                        var si = stopAt[w];
                        if (si >= 0) {
                            var st = stops[si];
                            double sched = -1;
                            // The Ghost's figures: the part of the stop that is fixed (dwell, the
                            // shortest wait) and how far the stop may stretch (the longest wait),
                            // plus the anchor's late tolerance and a timing point's recovery margin.
                            double callArrive = arrive, minLeave = arrive, maxLeave = arrive;
                            double tolerance = 0, slackFrames = 0;
                            var arriveFod = Fod(arrive);
                            if (st.skipped) {
                                leave = arrive;
                            } else if (step == 0 && atStop) {
                                leave = math.max((double)departure, now);
                                if (loadHold.m_Waypoint == w && loadHold.m_Since > 0 && loadHold.m_Since <= now) callArrive = loadHold.m_Since;
                                minLeave = math.max(now, callArrive + dwell);
                                // Released here: it goes on the dispatch system's next tick.
                                if (hasDispatch && dispatch.m_Release && dispatch.m_Waypoint == w) leave = now;
                                if (w == anchor && board.timetabled && trip.m_Handled == w && tripSlot > 0) sched = tripSlot;
                                else if (TimingAt(w, nowFod, out var off0) && tripSlot > 0) { sched = tripSlot + off0; slackFrames = off0 * slackShare; }
                                if (WaitAt(w, nowFod, out var hw0)) {
                                    minLeave = math.max(minLeave, callArrive + hw0.m_MinWait * schedule.RealScale * DayClock.Scale);
                                    maxLeave = callArrive + hw0.m_MaxWait * schedule.RealScale * DayClock.Scale;
                                }
                            } else {
                                leave = arrive + dwell;
                                minLeave = leave;
                                if (w == anchor && board.timetabled) {
                                    var wait = TimetableMath.WaitFrom(tt, bands, bandsOn, list, closed, schedule, arriveFod);
                                    if (wait != uint.MaxValue) { tripSlot = arrive + DayClock.ToFrames(wait); sched = tripSlot; leave = math.max(leave, tripSlot); }
                                } else if (TimingAt(w, arriveFod, out var off) && tripSlot > 0) {
                                    sched = tripSlot + off;
                                    slackFrames = off * slackShare;
                                    leave = math.max(leave, sched);
                                }
                                // A wait stop holds only inside its window (checked at the arrival time).
                                if (WaitAt(w, arriveFod, out var mw)) {
                                    leave = math.max(leave, arrive + mw.m_MinWait * schedule.RealScale * DayClock.Scale);
                                    minLeave = math.max(minLeave, arrive + mw.m_MinWait * schedule.RealScale * DayClock.Scale);
                                    maxLeave = arrive + mw.m_MaxWait * schedule.RealScale * DayClock.Scale;
                                }
                                // The dispatcher's word at this stop overrides: a release leaves after
                                // the dwell only; a hold leaves no earlier than its frame.
                                if (hasDispatch && dispatch.m_Waypoint == w) leave = dispatch.m_Release ? arrive + dwell : math.max(leave, (double)dispatch.m_Until);
                            }
                            if (w == anchor && board.timetabled && sched >= 0) tolerance = lateTolerance;
                            maxLeave = math.max(maxLeave, leave);
                            if (sched >= 0 && !dv.hasLate) { dv.hasLate = true; dv.late = (int)math.round((leave - sched) / DayClock.Scale); }
                            calls[si].Add(new DepartureCall {
                                vehicle      = vi,
                                expected     = Rel(leave),
                                scheduled    = sched >= 0 ? Rel(sched) : 0,
                                hasScheduled = sched >= 0,
                                passes       = st.skipped,
                                here         = step == 0 && atStop,
                                dispatched   = hasDispatch && dispatch.m_Waypoint == w,
                                arrive       = Rel(callArrive),
                                minLeave     = Rel(math.min(minLeave, leave)),
                                maxLeave     = Rel(maxLeave),
                                tolerance    = (int)tolerance,
                                slack        = (int)(slackFrames / DayClock.Scale),
                            });
                        }
                        arrive = leave + leg[w];
                    }
                    vehicles.Add(dv);
                }
            }

            for (var i = 0; i < stops.Count; i++) {
                var c = calls[i];
                c.Sort((a, b) => a.expected.CompareTo(b.expected));
                var s = stops[i];
                s.calls = c.ToArray();
                stops[i] = s;
            }
            board.vehicles = vehicles.ToArray();
            board.stops    = stops.ToArray();
            board.valid    = true;
            return board;
        }

        private static void ReadState(EntityManager em, Entity v, out bool boarding, out bool returning, out uint departure) {
            boarding = returning = false;
            departure = 0;
            if (em.HasComponent<Game.Vehicles.PublicTransport>(v)) {
                var pt = em.GetComponentData<Game.Vehicles.PublicTransport>(v);
                boarding  = (pt.m_State & PublicTransportFlags.Boarding) != 0;
                returning = (pt.m_State & (PublicTransportFlags.Returning | PublicTransportFlags.AbandonRoute)) != 0;
                departure = pt.m_DepartureFrame;
            } else if (em.HasComponent<Game.Vehicles.CargoTransport>(v)) {
                var ct = em.GetComponentData<Game.Vehicles.CargoTransport>(v);
                boarding  = (ct.m_State & CargoTransportFlags.Boarding) != 0;
                returning = (ct.m_State & (CargoTransportFlags.Returning | CargoTransportFlags.AbandonRoute)) != 0;
                departure = ct.m_DepartureFrame;
            }
        }

        /// <summary>
        /// Where a running vehicle is in stop units (stop k = k, halfway to the next = k + 0.5), for
        /// the live strip: from the last stop behind it to the next ahead, by time along the legs
        /// between them (corners included), <paramref name="frac"/> of the way along the leg into
        /// its target <paramref name="t"/>. Past the last stop it runs from count − 1 towards count.
        /// </summary>
        private static float LineProgress(int[] stopAt, float[] leg, int t, float frac, int stopCount) {
            var n = leg.Length;
            if (stopCount == 0) return 0f;
            // The last stop waypoint behind the vehicle, and the next at or after its target.
            var p = (t - 1 + n) % n;
            for (var k = 0; k < n && stopAt[p] < 0; k++) p = (p - 1 + n) % n;
            var q = t;
            for (var k = 0; k < n && stopAt[q] < 0; k++) q = (q + 1) % n;
            if (stopAt[p] < 0) return 0f;
            double done = 0, total = 0;
            for (var w = p; ; w = (w + 1) % n) {
                var legW = leg[w];
                if (w == (t - 1 + n) % n) done = total + frac * legW;
                total += legW;
                if ((w + 1) % n == q) break;
                if (total > 1e12) break;
            }
            var f = total > 0 ? (float)(done / total) : 0f;
            return math.min(stopCount - 0.001f, stopAt[p] + math.saturate(f));
        }

        /// <summary>How far along a leg (0..1) a vehicle is: its position projected onto the leg's curves.</summary>
        private static float LegProgress(EntityManager em, Entity segment, Entity vehicle) {
            if (!em.HasBuffer<CurveElement>(segment) || !em.HasComponent<Transform>(vehicle)) return 0f;
            var pos   = em.GetComponentData<Transform>(vehicle).m_Position;
            var total = 0f;
            var best  = float.MaxValue;
            var at    = 0f;
            foreach (var ce in em.GetBuffer<CurveElement>(segment, true)) {
                var len = MathUtils.Length(ce.m_Curve);
                var d   = MathUtils.Distance(ce.m_Curve, pos, out var t);
                if (d < best) { best = d; at = total + t * len; }
                total += len;
            }
            return total > 0f ? math.saturate(at / total) : 0f;
        }
    }
}
