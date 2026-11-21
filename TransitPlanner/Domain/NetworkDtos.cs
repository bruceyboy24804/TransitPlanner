namespace TransitPlanner.Domain {
    #region Using Statements

    using Game.UI;

    using Unity.Entities;

    using UnityEngine;

    #endregion

    // The network view: every line of one type, drawn through its stops' world positions.

    public struct NetStop {
        public Entity entity;
        public NameSystem.Name name;
        /// <summary>World x / z, metres.</summary>
        public float x;
        public float y;
        /// <summary>Passengers waiting across every line's queue at this stop.</summary>
        public int waiting;
        /// <summary>How many of the shown lines call here.</summary>
        public int lines;
        /// <summary>Indices into <see cref="Network.lines"/> of the lines calling here, for the interchange ring.</summary>
        public int[] lineIds;
    }

    /// <summary>A depot of the network's type on the map.</summary>
    public struct NetDepot {
        public Entity entity;
        public NameSystem.Name name;
        public float x;
        public float y;
        public int available;
        public int owned;
        /// <summary>A bound line is short of vehicles while this depot has none spare.</summary>
        public bool starved;
        /// <summary>Indices into <see cref="Network.lines"/> of the lines bound to this depot (TP_PreferredDepot).</summary>
        public int[] boundLines;
    }

    public struct NetLine {
        public Entity entity;
        public NameSystem.Name name;
        public Color color;
        /// <summary>Indices into <see cref="Network.stops"/>, in loop order (the loop closes back to the first).</summary>
        public int[] stops;
        /// <summary>
        /// The loop's real geometry: world x, z pairs sampled along every segment's curves, in
        /// loop order, decimated to a few metres. Empty when the line has no segment geometry yet.
        /// </summary>
        public float[] path;
        /// <summary>Per stop (same order as <see cref="stops"/>), the index of the path point where that stop's leg begins.</summary>
        public int[] legStarts;
        /// <summary>Per stop, the planned duration of the leg from it to the next stop, simulation seconds (PathInformation over the segments between).</summary>
        public float[] legDurations;
        /// <summary>Current headway, simulation seconds; half of it is the expected wait when boarding.</summary>
        public float headway;
        /// <summary>24 hourly loads (0..1+) from the line's measured history; -1 where no hour has been sampled yet.</summary>
        public float[] history;
        public int fleet;
        public int riders;
        public int capacity;
        public bool notEnoughVehicles;
        public bool inactive;
        /// <summary>Scheduled headway per hour of the day, simulation seconds; 0 = not running that hour.</summary>
        public float[] hourHeadway;
        /// <summary>Position in <see cref="stops"/> of the timetable anchor, −1 when not timetabled.</summary>
        public int anchorStop;
        /// <summary>Timetabled departures from the anchor, frames of the day.</summary>
        public uint[] departures;
    }

    /// <summary>A vehicle on the network view, at its world position; published more often than the network itself.</summary>
    public struct NetVehicle {
        public Entity entity;
        public Entity line;
        public float x;
        public float y;
        public int riders;
        public int capacity;
        public bool boarding;
        public bool returning;
        /// <summary>Position in the line's stop order of the stop it is heading to (its leg ends there), or -1.</summary>
        public int nextStop;
    }

    /// <summary>A district outline for context: world x, z pairs of its polygon.</summary>
    public struct NetDistrict {
        public Entity entity;
        public NameSystem.Name name;
        public float[] points;
    }

    /// <summary>Every road and track edge, seven floats each (x0 y0, xm ym, x1 y1, width), world x/z.</summary>
    /// <summary>Coverage gaps: people (residents + workers) per 200 m cell with no stop of the shown type within 400 m.</summary>
    public class GapLayer {
        public int version;
        public float cell;
        /// <summary>x, z, people triples (cell centres, world metres).</summary>
        public float[] cells = System.Array.Empty<float>();
    }

    public class RoadLayer {
        /// <summary>Bumps on every rebuild so the UI can cache its path strings.</summary>
        public int version;
        public int roadCount;
        public int trackCount;
        public float[] roads = System.Array.Empty<float>();
        public float[] tracks = System.Array.Empty<float>();
    }

    /// <summary>Zone blocks (8 floats: four corners) and building footprints (5: x z sizeX sizeZ yaw°), world x/z.</summary>
    public class GroundLayer {
        public int version;
        public int blockCount;
        public int buildingCount;
        public float[] blocks = System.Array.Empty<float>();
        public float[] buildings = System.Array.Empty<float>();
    }

    /// <summary>Terrain height bands and water on a coarse grid over the playable area (row-major, origin at the south-west corner).</summary>
    public class TerrainLayer {
        public int version;
        public int cells;
        public int bands;
        public float originX;
        public float originY;
        public float cellX;
        public float cellY;
        /// <summary>Height band 0..bands-1 per cell.</summary>
        public int[] band = System.Array.Empty<int>();
        /// <summary>1 where the cell is under water.</summary>
        public int[] water = System.Array.Empty<int>();
    }

    /// <summary>What the Network tab wants drawn in the world (TP_WorldOverlaySystem).</summary>
    public class WorldOverlayRequest {
        /// <summary>0 none, 1 catchment, 2 reach.</summary>
        public int mode;
        public float radius;
        public float reachMax;
        public Entity[] stops = System.Array.Empty<Entity>();
        public float[] values = System.Array.Empty<float>();
        /// <summary>Draw even when the mod's infoview is not active.</summary>
        public bool force;
    }

    /// <summary>A passenger transport type with lines in the city, for the line overlay's filter.</summary>
    public class LineOverlayType {
        /// <summary><c>TransportType</c> as int; its bit in <see cref="LineOverlayDto.hiddenTypes"/>.</summary>
        public int type;
        public string name;
        public int lines;
    }

    /// <summary>The bold line overlay's settings (Setting.LineOverlay*), both ways.</summary>
    public class LineOverlayDto {
        /// <summary>LineOverlayMode: 0 off, 1 in transport views, 2 always.</summary>
        public int mode;
        public int width = 100;
        public bool schedule;
        /// <summary>LineOverlayColorMode: 0 line, 1 load, 2 lateness.</summary>
        public int color;
        public bool vehicles = true;
        public bool stops = true;
        public bool arrows;
        /// <summary>Bit (1 &lt;&lt; TransportType) set = that type's lines are not drawn.</summary>
        public int hiddenTypes;
        /// <summary>Read-only: types with passenger lines in the city.</summary>
        public LineOverlayType[] types = System.Array.Empty<LineOverlayType>();
    }

    /// <summary>Live figures for the infoview's legend rows.</summary>
    public class InfoviewStats {
        public int stops;
        public int lines;
        public int buildings;
        public int buildingsCovered;
        /// <summary>Departures per game hour, averaged over stops with service.</summary>
        public float avgFrequency;
        public float bestFrequency;
        public int waiting;
        public int worstWaiting;
        public NameSystem.Name worstStopName;
        public NameSystem.Name reachOriginName;
        public int reachStops;
        public float reachMax;
        /// <summary>Vehicle modes: transit vehicles seen, mean load 0..1, and how many are boarding / held / bunched.</summary>
        public int vehicles;
        public float avgLoad;
        public int boarding;
        public int held;
        public int bunched;
        /// <summary>Per passenger transport type, for the infoview's summary table (the Transport infoview's shape).</summary>
        public TypeSummary[] types = System.Array.Empty<TypeSummary>();
    }

    /// <summary>One row of the infoview summary: a passenger transport type's lines, vehicles and load.</summary>
    public class TypeSummary {
        /// <summary><c>TransportType</c> name (matches cs2/bindings transport.passengerTypes$ ids, for the icon).</summary>
        public string id;
        public int lines;
        /// <summary>Vehicles running now / the fleet the schedules ask for.</summary>
        public int vehicles;
        public int riders;
        public int capacity;
        /// <summary>People waiting at this type's stops.</summary>
        public int waiting;
        /// <summary>A cargo type's row (cargo routes; riders / capacity are cargo).</summary>
        public bool cargo;
        /// <summary>Lines short of vehicles (NotEnoughVehicles).</summary>
        public int shortLines;
    }

    public class Network {
        public bool valid;
        public int type;
        public bool cargo;
        public NetStop[] stops = System.Array.Empty<NetStop>();
        /// <summary>Live numbers per line; <see cref="NetLine.path"/> / <see cref="NetLine.legStarts"/> are empty here and come from <see cref="NetShape"/>.</summary>
        public NetLine[] lines = System.Array.Empty<NetLine>();
        public NetDepot[] depots = System.Array.Empty<NetDepot>();
        /// <summary>Empty: districts ride on <see cref="NetShape"/>.</summary>
        public NetDistrict[] districts = System.Array.Empty<NetDistrict>();
    }

    /// <summary>One line's drawn geometry (see <see cref="NetLine.path"/>).</summary>
    public class NetShapeLine {
        public Entity entity;
        public float[] path = System.Array.Empty<float>();
        public int[] legStarts = System.Array.Empty<int>();
    }

    /// <summary>
    /// The network's geometry, split off <see cref="Network"/>: it only changes when a line or a
    /// district is drawn or edited, so it is rebuilt and re-sent only then (<see cref="version"/>
    /// bumps), not with the once-a-second live numbers.
    /// </summary>
    public class NetShape {
        public int version;
        public int type;
        public bool cargo;
        public NetShapeLine[] lines = System.Array.Empty<NetShapeLine>();
        public NetDistrict[] districts = System.Array.Empty<NetDistrict>();
    }
}
