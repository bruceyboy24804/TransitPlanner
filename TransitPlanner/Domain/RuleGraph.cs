namespace TransitPlanner.Domain {
    #region Using Statements

    using System.Collections.Generic;

    #endregion

    // The rules node graph as the rules system evaluates it. The UI saves it as JSON in
    // RuleSet.graph (layout included); TP_RulesSystem parses it and runs it per line, one rule per
    // gate node. Value nodes produce numbers (in display units: load in %, waits in clock minutes),
    // logic nodes produce yes/no, gates fire actions. Keep the kind / port / metric names in step
    // with UI/src/components/rules-graph.tsx.

    /// <summary>The whole graph: nodes and the wires between their ports.</summary>
    public class RuleGraph {
        public List<RuleGraphNode> nodes = new List<RuleGraphNode>();
        public List<RuleGraphEdge> edges = new List<RuleGraphEdge>();
    }

    /// <summary>
    /// One node. <see cref="kind"/> says what it is: <c>scope</c>, <c>cond</c> (a classic trigger),
    /// <c>measure</c>, <c>flag</c>, <c>window</c>, <c>compare</c>, <c>and</c>, <c>or</c>, <c>not</c>,
    /// <c>for</c>, <c>hyst</c>, <c>math</c>, <c>clamp</c>, <c>gate</c>, and the actions <c>models</c>,
    /// <c>schedule</c>, <c>hours</c>, <c>timetable</c>, <c>options</c>, <c>setFleet</c>,
    /// <c>addVehicles</c>, <c>setHeadway</c>, <c>switchPlan</c>, <c>alert</c>.
    /// </summary>
    public class RuleGraphNode {
        public string id = "";
        public string kind = "";
        public double x, y;
        /// <summary>Rule-shaped fields (scope, classic condition, gate name/enabled/auto/any, the five classic actions).</summary>
        public Rule d = new Rule();
        /// <summary>Classic condition nodes: passes when the trigger does NOT.</summary>
        public bool not;
        /// <summary>Everything the newer nodes need.</summary>
        public RuleNodeParams p = new RuleNodeParams();
    }

    /// <summary>A wire, output port → input port. Missing ports mean the node's default ones.</summary>
    public class RuleGraphEdge {
        public string from = "";
        public string fromPort = "out";
        public string to = "";
        public string toPort = "in";
    }

    /// <summary>The newer nodes' settings, one flat bag (each node reads what it needs).</summary>
    public class RuleNodeParams {
        /// <summary>measure: what to read (see <see cref="RuleMetrics"/>).</summary>
        public string metric = "peakLoad";
        /// <summary>measure loadAtHour, window: hours of the day.</summary>
        public int hour = 8;
        public int from = 7;
        public int to = 10;
        /// <summary>flag: newLine / shortOfVehicles / always.</summary>
        public string flag = "shortOfVehicles";
        /// <summary>compare: gt lt ge le eq between; math: add sub mul div min max.</summary>
        public string op = "gt";
        /// <summary>The constant used when the matching input is not wired (compare b, math b, action value).</summary>
        public double value;
        /// <summary>compare between: the upper bound; clamp: min / max; hysteresis: on above / off below.</summary>
        public double value2;
        public double min, max = 100;
        public double onAbove = 85, offBelow = 60;
        /// <summary>for: game hours the input must have held; gate: cooldown hours (0 = none).</summary>
        public double hours = 1;
        /// <summary>gate: "when" (sticky) or "while" (undone when it stops firing).</summary>
        public string mode = "when";
        public double cooldown;
        /// <summary>switchPlan: the plan's name; alert: the message.</summary>
        public string text = "";
        /// <summary>scope: only lines in this Schedule-tab group (empty = any).</summary>
        public string group = "";
    }

    /// <summary>The measures a measure node can read, by name (units in the comments).</summary>
    public static class RuleMetrics {
        public const string PeakLoad = "peakLoad";          // % — busiest sampled hour
        public const string QuietLoad = "quietLoad";        // % — quietest sampled hour
        public const string LoadNow = "loadNow";            // % — riders / seats right now
        public const string LoadThisHour = "loadThisHour";  // % — this hour's sampled average
        public const string LoadAtHour = "loadAtHour";      // % — the sampled average at p.hour
        public const string LoadTrend = "loadTrend";        // %-points — this hour against three hours ago
        public const string LoadVsType = "loadVsType";      // % — this line's load now against its type's average (100 = average)
        public const string MaxWait = "maxWait";            // min — the longest hourly average wait
        public const string WorstStopWait = "worstStopWait";// min — the longest wait at any stop now
        public const string WorstStopCrowd = "worstStopCrowd"; // people — the most waiting at one stop now
        public const string Waiting = "waiting";            // people — waiting at all the line's stops now
        public const string Late = "late";                  // min — average timetable lateness
        public const string OnTime = "onTime";              // % — timetabled departures on time
        public const string Fleet = "fleet";                // vehicles running
        public const string Target = "target";              // vehicles vanilla is steering toward
        public const string Headway = "headway";            // min — the current headway
        public const string TypeVehicles = "typeVehicles";  // vehicles running on every line of the type
        public const string DepotSpare = "depotSpare";      // vehicles ready in the type's depots
        public const string Hour = "hour";                  // 0..24 — the time of day
        public const string Money = "money";                // the city's money
    }

    /// <summary>One entry of the rules log: a rule changed a line, or raised an alert.</summary>
    public class RuleLogEntry {
        /// <summary>Monotonic, so the UI can tell new entries (and new alerts) from seen ones.</summary>
        public int seq;
        /// <summary>Frame of the day, for the clock time.</summary>
        public int time;
        public string rule = "";
        public string ruleName = "";
        public string line = "";
        public string text = "";
        public bool alert;
    }

    /// <summary>A node's live output over this tick: how many lines it was true for, and its value range / the focused line's value.</summary>
    public class RuleNodeLive {
        public string id = "";
        public int trueCount;
        public int count;
        public double min, max;
        /// <summary>The value for the line selected in the Planner, when it is in scope.</summary>
        public bool hasFocus;
        public double focus;
    }

    /// <summary>The rule library on disk, as the UI sees it: folders of rule files (raw JSON, the UI's format).</summary>
    public class RuleLibraryDto {
        public string root = "";
        /// <summary>Bumps on every read, so the UI can tell a rescan from an echo.</summary>
        public int version;
        /// <summary>The Rules folder exists (false before the first write: migrate from the settings).</summary>
        public bool exists;
        /// <summary>Nodes not wired to any rule yet.</summary>
        public string scratch = "";
        public RuleFolderDto[] folders = System.Array.Empty<RuleFolderDto>();
    }

    public class RuleFolderDto {
        public string name = "";
        /// <summary>folder.json: the folder's frame on the canvas.</summary>
        public string meta = "";
        public RuleFileDto[] files = System.Array.Empty<RuleFileDto>();
    }

    public class RuleFileDto {
        /// <summary>File name without .json.</summary>
        public string name = "";
        public string json = "";
    }

}
