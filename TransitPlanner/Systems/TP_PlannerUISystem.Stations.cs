namespace TransitPlanner.Systems {
    #region Using Statements

    using System.Collections.Generic;

    using Game.Common;
    using Game.Prefabs;
    using Game.Routes;

    using Unity.Collections;
    using Unity.Entities;

    using TransitPlanner.Components;
    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// The Stations tab (TPF's Timetables recipe): every station any line calls at, deduplicated â€”
    /// a stop that belongs to a building is filed under its top owner, so one station with several
    /// platforms is one row â€” with the lines through it and what each does there (departure stop,
    /// timed, space out, wait, wait for load, skip).
    /// </summary>
    /// <remarks>Read only while the tab is open (<c>watchStations</c>), every 60 UI frames.</remarks>
    public partial class TP_PlannerUISystem {
        private StationRow[] m_Stations = System.Array.Empty<StationRow>();
        private int          m_StationsFrame = -1;
        private bool         m_StationsOn;
        private const int    kStationsEveryFrames = 60;

        private void CreateStationBindings() {
            CreateBinding("stations", ReadStations);
            CreateTrigger<bool>("watchStations", on => { m_StationsOn = on; m_StationsFrame = -1; });
            CreateTrigger<Entity, int, string>("setStationMode", SetStationMode);
            CreateTrigger<Entity>("addTimetableMargin", AddTimetableMargin);
        }

        /// <summary>The info panel's "often late" fix: 10 points more extra time, timing points re-measured from the anchor.</summary>
        private void AddTimetableMargin(Entity line) {
            if (!IsLine(line)) return;
            var dto = ReadScheduleOf(line);
            dto.timetableSlack += 0.1f;
            foreach (var p in dto.timingPoints) p.offset = OffsetFromAnchor(line, dto.timetableStop, p.waypoint, dto.timetableSlack);
            WriteSchedule(dto);
        }

        /// <summary>
        /// Sets what <paramref name="line"/> does at its waypoint <paramref name="index"/>, with the
        /// timetable editor's defaults (<c>setMode</c> in timetable-editor.tsx â€” keep in step):
        /// "" normal, "timed", "load", "wait", "skip", or "departure" (moves the timetable's anchor here,
        /// switching the timetable on; the timing points are dropped, their offsets were from the old anchor).
        /// </summary>
        internal void SetStationMode(Entity line, int index, string mode) {
            if (!IsLine(line)) return;
            var dto   = ReadScheduleOf(line);
            var frame = (System.Func<float, uint>)(minutes => (uint)(minutes * Game.Simulation.TimeSystem.kTicksPerDay / 1440f));
            if (mode == "departure") {
                dto.timetable     = true;
                dto.timetableStop = index;
                dto.timingPoints  = System.Array.Empty<TimingPointDto>();
                if (dto.timetableInterval == 0) dto.timetableInterval = frame(15f);
            } else {
                var tps = new List<TimingPointDto>();
                foreach (var p in dto.timingPoints) if (p.waypoint != index) tps.Add(p);
                var lws = new List<LoadWaitDto>();
                foreach (var w in dto.loadWaits) if (w.waypoint != index) lws.Add(w);
                var sks = new List<SkipStopDto>();
                foreach (var k in dto.skipStops) if (k.waypoint != index) sks.Add(k);
                switch (mode) {
                    case "timed":
                        if (dto.timetableSlack <= 0f) dto.timetableSlack = 0.12f;
                        tps.Add(new TimingPointDto { waypoint = index, offset = OffsetFromAnchor(line, dto.timetableStop, index, dto.timetableSlack) });
                        break;
                    case "load": lws.Add(new LoadWaitDto { waypoint = index, minLoad = 0.8f, minWait = 0, maxWait = frame(10f), keepTime = true }); break;
                    case "wait": lws.Add(new LoadWaitDto { waypoint = index, minLoad = 0f, minWait = frame(2f), maxWait = frame(2f) }); break;
                    case "skip": sks.Add(new SkipStopDto { waypoint = index, start = 0, end = 0 }); break;
                }
                dto.timingPoints = tps.ToArray();
                dto.loadWaits    = lws.ToArray();
                dto.skipStops    = sks.ToArray();
            }
            WriteSchedule(dto);
            m_StationsFrame = -1;
        }

        /// <summary>Frames from the anchor's departure to waypoint <paramref name="index"/>: leg times (measured, else planned) Ã— (1 + slack), as <c>offsetsFromAnchor</c> in timetable.ts.</summary>
        internal uint OffsetFromAnchor(Entity line, int anchor, int index, float slack) {
            var em   = EntityManager;
            var segs = em.GetBuffer<RouteSegment>(line, true);
            var n    = segs.Length;
            if (n == 0 || anchor < 0) return 0;
            var acc = 0f;
            for (var k = 0; k < n && (anchor + k) % n != index; k++) {
                var seg = segs[(anchor + k) % n].m_Segment;
                var s   = em.HasComponent<RouteInfo>(seg) ? em.GetComponentData<RouteInfo>(seg).m_Duration : 0f;
                if (s <= 0f && em.HasComponent<Game.Pathfind.PathInformation>(seg)) s = em.GetComponentData<Game.Pathfind.PathInformation>(seg).m_Duration;
                acc += DayClock.ToDay(s * 60f);
            }
            return (uint)UnityEngine.Mathf.Round(acc * (1f + slack));
        }

        private StationRow[] ReadStations() {
            if (!m_StationsOn) return m_Stations;
            var frame = UnityEngine.Time.frameCount;
            if (m_StationsFrame >= 0 && frame - m_StationsFrame < kStationsEveryFrames) return m_Stations;
            m_StationsFrame = frame;

            var em      = EntityManager;
            var departures = new Dictionary<Entity, uint[]>(); // per line, read once per pass
            var rows    = new Dictionary<Entity, StationRow>();
            var lines   = new Dictionary<Entity, List<StationLine>>();
            var waiting = new Dictionary<Entity, int>();
            var entities = m_LineQuery.ToEntityArray(Allocator.Temp);
            foreach (var line in entities) {
                var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
                if (!em.HasComponent<TransportLineData>(prefab)) continue;
                var data  = em.GetComponentData<TransportLineData>(prefab);
                var name  = m_Names.GetName(line);
                var color = em.HasComponent<Color>(line) ? (UnityEngine.Color)em.GetComponentData<Color>(line).m_Color : UnityEngine.Color.white;
                var wps   = em.GetBuffer<RouteWaypoint>(line, true);
                var seen  = new HashSet<Entity>();
                for (var i = 0; i < wps.Length; i++) {
                    var wp = wps[i].m_Waypoint;
                    var stop = SkipStops.StopOf(em, wp);
                    if (stop == Entity.Null) continue;
                    var station = StationOf(stop);
                    if (!rows.ContainsKey(station)) {
                        var district = DistrictOf(station);
                        rows[station] = new StationRow {
                            entity = station, name = StopName(stop),
                            hasDistrict = district != Entity.Null, district = district != Entity.Null ? m_Names.GetName(district) : default,
                        };
                        lines[station] = new List<StationLine>();
                        waiting[station] = 0;
                    }
                    if (em.HasComponent<WaitingPassengers>(wp)) waiting[station] += em.GetComponentData<WaitingPassengers>(wp).m_Count;
                    // One entry per line per station (the first stop it calls at there).
                    if (!seen.Add(station)) continue;
                    var mode = StopModeOf(line, i);
                    lines[station].Add(new StationLine {
                        entity = line, name = name, color = color,
                        type = (int)data.m_TransportType, cargo = data.m_CargoTransport && !data.m_PassengerTransport,
                        stop = stop, waypoint = i, mode = mode, timetable = em.HasComponent<TP_Timetable>(line),
                        times = mode == "departure" || mode == "timed" ? NextTimesAt(line, i, departures) : System.Array.Empty<uint>(),
                        // The live headway: simulation seconds â†’ clock minutes (DayClock under a slower-time mod).
                        everyMinutes = DayClock.ToDay(em.GetComponentData<TransportLine>(line).m_VehicleInterval * 60f) * 1440f / Game.Simulation.TimeSystem.kTicksPerDay,
                    });
                }
            }
            entities.Dispose();

            var list = new List<StationRow>(rows.Count);
            foreach (var kv in rows) {
                kv.Value.lines = lines[kv.Key].ToArray();
                kv.Value.waiting = waiting[kv.Key];
                list.Add(kv.Value);
            }
            return m_Stations = list.ToArray();
        }

        /// <summary>
        /// The next four times a timetabled line leaves its waypoint <paramref name="index"/>: the
        /// departure stop's own times, or those plus the timing point's offset (clock time).
        /// </summary>
        internal uint[] NextTimesAt(Entity line, int index, Dictionary<Entity, uint[]> cache) {
            var em = EntityManager;
            if (!cache.TryGetValue(line, out var deps)) cache[line] = deps = Departures(line);
            if (deps.Length == 0) return deps;
            uint offset = 0;
            if (em.HasComponent<TP_Timetable>(line) && em.GetComponentData<TP_Timetable>(line).m_StopIndex != index && em.HasBuffer<TP_TimingPoint>(line)) {
                foreach (var p in em.GetBuffer<TP_TimingPoint>(line, true)) if (p.m_Waypoint == index) { offset = p.m_Offset; break; }
            }
            var day = (uint)Game.Simulation.TimeSystem.kTicksPerDay;
            var now = (uint)(Unity.Mathematics.math.frac(m_Time.normalizedTime) * day);
            var all = new List<uint>(deps.Length);
            foreach (var d in deps) all.Add((d + offset) % day);
            all.Sort();
            var next = new List<uint>(4);
            foreach (var t in all) if (t >= now && next.Count < 4) next.Add(t);
            foreach (var t in all) if (next.Count < 4) next.Add(t); else break;   // wrap past midnight
            return next.ToArray();
        }

        /// <summary>
        /// The district a station is in: a building's <c>CurrentDistrict</c>, else (a stop on a road)
        /// the district on the left of its road, else on the right. Null when it is in none.
        /// </summary>
        private Entity DistrictOf(Entity station) {
            var em = EntityManager;
            if (em.HasComponent<Game.Areas.CurrentDistrict>(station)) return em.GetComponentData<Game.Areas.CurrentDistrict>(station).m_District;
            if (em.HasComponent<Game.Areas.BorderDistrict>(station)) {
                var b = em.GetComponentData<Game.Areas.BorderDistrict>(station);
                return b.m_Left != Entity.Null ? b.m_Left : b.m_Right;
            }
            return Entity.Null;
        }

        /// <summary>The station a stop belongs to: its top owner when it is part of a building, else the stop.</summary>
        private Entity StationOf(Entity stop) {
            var em = EntityManager;
            var e  = stop;
            for (var k = 0; k < 8 && em.HasComponent<Owner>(e); k++) e = em.GetComponentData<Owner>(e).m_Owner;
            return e;
        }

        /// <summary>What a line does at its waypoint <paramref name="index"/>, as the timetable editor's stop modes name it ("" = normal).</summary>
        internal string StopModeOf(Entity line, int index) {
            var em = EntityManager;
            if (em.HasComponent<TP_Timetable>(line) && em.GetComponentData<TP_Timetable>(line).m_StopIndex == index) return "departure";
            if (em.HasBuffer<TP_SkipStop>(line)) foreach (var s in em.GetBuffer<TP_SkipStop>(line, true)) if (s.m_Waypoint == index) return "skip";
            if (em.HasBuffer<TP_TimingPoint>(line)) foreach (var p in em.GetBuffer<TP_TimingPoint>(line, true)) if (p.m_Waypoint == index) return "timed";
            if (em.HasBuffer<TP_LoadWait>(line)) {
                foreach (var w in em.GetBuffer<TP_LoadWait>(line, true)) {
                    if (w.m_Waypoint != index) continue;
                    return w.m_Alpha > 0f ? "smart" : w.m_MinGap > 0 ? "space" : w.m_MinLoad > 0f ? "load" : "wait";
                }
            }
            return "";
        }
    }
}
