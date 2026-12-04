namespace TransitPlanner {
    #region Using Statements

    using System.Collections.Generic;

    using Colossal;
    using Colossal.IO.AssetDatabase;

    using Game.Modding;
    using Game.Settings;

    #endregion

    /// <summary>
    /// Mod options. Kept deliberately small: the schedule itself lives on each line (saved with
    /// the city), so the options screen only holds behaviour that is global to the player.
    /// </summary>
    [FileLocation(nameof(TransitPlanner))]
    [SettingsUIGroupOrder(kGeneralGroup, kLinesGroup)]
    [SettingsUIShowGroupName(kGeneralGroup, kLinesGroup)]
    public class Setting : ModSetting {
        public const string kSection      = "Main";
        public const string kGeneralGroup = "General";
        public const string kLinesGroup   = "Lines";

        public Setting(IMod mod) : base(mod) { }

        /// <summary>
        /// Apply the per-type default schedule to lines the mod has not seen before (new lines and
        /// lines created before the mod was installed). Off, such lines keep vanilla behaviour until
        /// the player opens them in the planner.
        /// </summary>
        [SettingsUISection(kSection, kGeneralGroup)]
        public bool ApplyDefaultsToNewLines { get; set; } = true;

        /// <summary>
        /// The rule set (Domain/RuleSet) as JSON: a player preference edited in the Rules tab, not
        /// city state, so it lives in the settings file. Hidden from the options screen.
        /// </summary>
        /// <summary>When to draw every passenger line boldly over the world (Systems/TP_LineOverlaySystem).</summary>
        [SettingsUISection(kSection, kLinesGroup)]
        public LineOverlayMode LineOverlay { get; set; } = LineOverlayMode.TransitViews;

        /// <summary>Line width as a percentage of the default (which already grows as the camera zooms out).</summary>
        [SettingsUISection(kSection, kLinesGroup)]
        [SettingsUISlider(min = 25, max = 300, step = 25, unit = global::Game.UI.Unit.kPercentage)]
        public int LineOverlayWidth { get; set; } = 100;

        /// <summary>The planner's schedule layer over the lines: width by frequency, dashed when not running, wait glow, timetable marks, vehicle states.</summary>
        [SettingsUISection(kSection, kLinesGroup)]
        public bool LineOverlayFrequencyWidth { get; set; } = false;

        /// <summary>What the line colour shows: the line's own colour, load per leg, or lateness per leg.</summary>
        [SettingsUISection(kSection, kLinesGroup)]
        public LineOverlayColorMode LineOverlayColor { get; set; } = LineOverlayColorMode.Line;

        /// <summary>Vehicles as capsules on their line (hollow boarding, amber held).</summary>
        [SettingsUISection(kSection, kLinesGroup)]
        public bool LineOverlayVehicles { get; set; } = true;

        /// <summary>Direction arrows along the bold lines.</summary>
        [SettingsUISection(kSection, kLinesGroup)]
        public bool LineOverlayArrows { get; set; } = false;

        /// <summary>Stops as rings in the colours of the lines calling there.</summary>
        [SettingsUISection(kSection, kLinesGroup)]
        public bool LineOverlayStops { get; set; } = true;

        /// <summary>Transport types the line overlay leaves out: bit (1 &lt;&lt; TransportType). Set from the infoview legend.</summary>
        [SettingsUIHidden]
        public int LineOverlayHiddenTypes { get; set; } = 0;

        [SettingsUIHidden]
        public string RulesJson { get; set; } = "";

        /// <summary>
        /// The player's own schedule presets, as JSON (<c>{ version, presets: [{ name, bands }] }</c>),
        /// edited whole by the UI. A player preference like the rules: the same presets in every city.
        /// </summary>
        [SettingsUIHidden]
        public string PresetsJson { get; set; } = "";

        public override void SetDefaults() {
            ApplyDefaultsToNewLines = true;
            LineOverlay = LineOverlayMode.TransitViews;
            LineOverlayWidth = 100;
            LineOverlayFrequencyWidth = false;
            LineOverlayColor = LineOverlayColorMode.Line;
            LineOverlayVehicles = true;
            LineOverlayArrows = false;
            LineOverlayHiddenTypes = 0;
            LineOverlayStops = true;
            RulesJson = "";
            PresetsJson = "";
        }
    }

    /// <summary>When the bold line overlay is drawn.</summary>
    public enum LineOverlayMode {
        /// <summary>Never; the game's own thin route lines only.</summary>
        Off = 0,
        /// <summary>While the Transportation or Transit Planner infoview is open.</summary>
        TransitViews = 1,
        /// <summary>All the time.</summary>
        Always = 2,
    }

    /// <summary>What the bold lines' colour shows.</summary>
    public enum LineOverlayColorMode {
        /// <summary>The line's own colour.</summary>
        Line = 0,
        /// <summary>How full the vehicles on each leg are: green, amber, red.</summary>
        Load = 1,
        /// <summary>Each leg's measured time against the plan: green, amber (20 % slower), red (50 %).</summary>
        Lateness = 2,
    }

    /// <summary>English strings for the options screen.</summary>
    public class LocaleEN : IDictionarySource {
        private readonly Setting m_Setting;

        public LocaleEN(Setting setting) {
            m_Setting = setting;
        }

        public IEnumerable<KeyValuePair<string, string>> ReadEntries(IList<IDictionaryEntryError> errors,
                                                                     Dictionary<string, int> indexCounts) {
            return new Dictionary<string, string> {
                { m_Setting.GetSettingsLocaleID(), "Transit Planner" },
                { m_Setting.GetOptionTabLocaleID(Setting.kSection), "Main" },
                { m_Setting.GetOptionGroupLocaleID(Setting.kGeneralGroup), "General" },

                { m_Setting.GetOptionLabelLocaleID(nameof(Setting.ApplyDefaultsToNewLines)), "Apply default schedule to new lines" },
                {
                    m_Setting.GetOptionDescLocaleID(nameof(Setting.ApplyDefaultsToNewLines)),
                    "Lines the planner has not seen yet get the default schedule for their transport type. When off, they keep vanilla behaviour until you open them in the planner."
                },

                { m_Setting.GetOptionGroupLocaleID(Setting.kLinesGroup), "Transit lines in the world" },
                { m_Setting.GetOptionLabelLocaleID(nameof(Setting.LineOverlay)), "Bold transit lines" },
                { m_Setting.GetOptionDescLocaleID(nameof(Setting.LineOverlay)), "Draws every passenger line boldly over the roads and tracks it uses, in its own colour, so lines are easy to see from any height. Lines that share a road sit side by side." },
                { m_Setting.GetEnumValueLocaleID(LineOverlayMode.Off), "Off" },
                { m_Setting.GetEnumValueLocaleID(LineOverlayMode.TransitViews), "In transport views" },
                { m_Setting.GetEnumValueLocaleID(LineOverlayMode.Always), "Always" },
                { m_Setting.GetOptionLabelLocaleID(nameof(Setting.LineOverlayWidth)), "Line width" },
                { m_Setting.GetOptionDescLocaleID(nameof(Setting.LineOverlayWidth)), "How thick the bold lines are. They already get thicker as you zoom out." },
                { m_Setting.GetOptionLabelLocaleID(nameof(Setting.LineOverlayFrequencyWidth)), "Show the schedule" },
                { m_Setting.GetOptionDescLocaleID(nameof(Setting.LineOverlayFrequencyWidth)), "Adds the planner's layer: frequent lines thicker and infrequent ones thinner (from how often each runs right now), lines not running now faint and dashed, stops larger with the crowd and glowing when people wait long, timetable marks on departure and timed stops, held vehicles amber and boarding ones hollow." },
                { m_Setting.GetOptionLabelLocaleID(nameof(Setting.LineOverlayColor)), "Line colour shows" },
                { m_Setting.GetOptionDescLocaleID(nameof(Setting.LineOverlayColor)), "The line's own colour, how full the vehicles on each stretch are, or how late each stretch runs against its plan (green, amber, red)." },
                { m_Setting.GetEnumValueLocaleID(LineOverlayColorMode.Line), "Line colour" },
                { m_Setting.GetEnumValueLocaleID(LineOverlayColorMode.Load), "Load" },
                { m_Setting.GetEnumValueLocaleID(LineOverlayColorMode.Lateness), "Lateness" },
                { m_Setting.GetOptionLabelLocaleID(nameof(Setting.LineOverlayVehicles)), "Vehicles" },
                { m_Setting.GetOptionDescLocaleID(nameof(Setting.LineOverlayVehicles)), "Each vehicle as a capsule on its line: filled while running, hollow while boarding, amber while held at a stop." },
                { m_Setting.GetOptionLabelLocaleID(nameof(Setting.LineOverlayArrows)), "Direction arrows" },
                { m_Setting.GetOptionDescLocaleID(nameof(Setting.LineOverlayArrows)), "Small arrows along each line showing which way its vehicles run." },
                { m_Setting.GetOptionLabelLocaleID(nameof(Setting.LineOverlayStops)), "Stops" },
                { m_Setting.GetOptionDescLocaleID(nameof(Setting.LineOverlayStops)), "Stops as rings in the colours of the lines that call there, larger with more people waiting, with a warm halo when they wait long. The timetable's departure stop has a square mark, timed stops a ring; a stop every line skips now is hollow." },

                // The mod's infoview (Systems/TP_InfoviewSystem): the game's own key shapes.
                { "Infoviews.INFOVIEW[TransitPlanner]", "Transit Planner" },
                { "Infoviews.INFOVIEW_TOOLTIP[TransitPlanner]", "Transit lines with the planner's heatmaps: coverage, service frequency, waiting passengers, reach." },
                { "Infoviews.INFOMODE[TransitPlannerCoverage]", "Transit coverage" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerCoverage]", "How close the ground is to a transit stop; green within a short walk, red beyond 800 m." },
                { "Infoviews.INFOMODE[TransitPlannerFrequency]", "Service frequency" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerFrequency]", "Departures per hour over every line calling nearby; blue where service is frequent." },
                { "Infoviews.INFOMODE[TransitPlannerWaiting]", "Waiting passengers" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerWaiting]", "Passengers queued at nearby stops; red where they pile up." },
                { "Infoviews.INFOMODE[TransitPlannerReach]", "Reach from origin" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerReach]", "Travel time from the reach origin. Press Pick a stop on this row and click stops in the city (right-click to finish), or use Reach on the planner's Network tab. Green is near, red is at the limit." },
                { "Infoviews.INFOMODE[TransitPlannerWait]", "Average wait" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerWait]", "How long riders wait at nearby stops on average; red where the wait is long." },
                { "Infoviews.INFOMODE[TransitPlannerUnserved]", "Unserved demand" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerUnserved]", "Where people live and work with no stop within 400 m — the places a new stop would serve." },
                { "Infoviews.INFOMODE[TransitPlannerBuildingCoverage]", "Buildings: distance to a stop" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerBuildingCoverage]", "Each building coloured by how far it is from the nearest transit stop." },
                { "Infoviews.INFOMODE[TransitPlannerBuildingReach]", "Buildings: reach from origin" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerBuildingReach]", "Each building coloured by travel time from the reach origin via its nearest stops." },
                { "Infoviews.INFOMODE[TransitPlannerBuildingFrequency]", "Buildings: service frequency" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerBuildingFrequency]", "Each building coloured by the departures per hour at stops within a short walk." },
                { "Infoviews.INFOMODE[TransitPlannerVehicleLoad]", "Line & vehicle load" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerVehicleLoad]", "Vehicles tinted by how full they are, and the roads and tracks under each line coloured by the load of the vehicle that last ran that stretch. Red is full." },
                { "Infoviews.INFOMODE[TransitPlannerVehicleState]", "Vehicle state" },
                { "Infoviews.INFOMODE_TOOLTIP[TransitPlannerVehicleState]", "Blue running, yellow boarding, orange held at a stop (timetable or unbunching), red bunched up behind the vehicle ahead." },
            };
        }

        public void Unload() { }
    }
}
