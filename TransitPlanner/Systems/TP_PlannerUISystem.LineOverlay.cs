namespace TransitPlanner.Systems {
    #region Using Statements

    using System.Collections.Generic;

    using Game.Common;
    using Game.Prefabs;
    using Game.Routes;
    using Game.Tools;

    using Unity.Collections;
    using Unity.Entities;

    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// The bold line overlay's controls for the infoview legend (<see cref="TP_LineOverlaySystem"/>):
    /// its settings as one DTO plus the passenger transport types that have lines in this city
    /// (the filter chips), and a trigger that writes them back to <see cref="Setting"/>.
    /// </summary>
    public partial class TP_PlannerUISystem {
        private LineOverlayDto m_LineOverlay = new LineOverlayDto();
        private int            m_LineOverlayFrame = -1;
        private EntityQuery    m_OverlayLineQuery;
        // Kept so the closed-panel path can refresh it while the infoview (its home) is open.
        private Colossal.UI.Binding.GetterValueBinding<LineOverlayDto> m_LineOverlayBinding;
        private const int      kLineOverlayEveryFrames = 60;

        private void CreateLineOverlayBindings() {
            // Plain query (no SystemAPI here: this partial must not change the generated code's usings).
            m_OverlayLineQuery = EntityManager.CreateEntityQuery(
                new EntityQueryDesc {
                    All  = new[] { ComponentType.ReadOnly<Route>(), ComponentType.ReadOnly<TransportLine>(), ComponentType.ReadOnly<PrefabRef>() },
                    None = new[] { ComponentType.ReadOnly<Temp>(), ComponentType.ReadOnly<Deleted>() },
                });
            m_LineOverlayBinding = CreateBinding("lineOverlay", ReadLineOverlay);
            CreateTrigger<LineOverlayDto>("setLineOverlay", WriteLineOverlay);
        }

        private LineOverlayDto ReadLineOverlay() {
            if (m_LineOverlayFrame >= 0 && --m_LineOverlayFrame > 0) return m_LineOverlay;
            m_LineOverlayFrame = kLineOverlayEveryFrames;
            var s = (Setting)Mod.Instance.Settings;
            var em = EntityManager;
            var counts = new Dictionary<int, int>();
            using (var lines = m_OverlayLineQuery.ToEntityArray(Allocator.Temp)) {
                foreach (var line in lines) {
                    var prefab = em.GetComponentData<PrefabRef>(line).m_Prefab;
                    if (!em.HasComponent<TransportLineData>(prefab)) continue;
                    var data = em.GetComponentData<TransportLineData>(prefab);
                    if (!data.m_PassengerTransport) continue;
                    var t = (int)data.m_TransportType;
                    counts[t] = counts.TryGetValue(t, out var n) ? n + 1 : 1;
                }
            }
            var types = new List<LineOverlayType>();
            foreach (var kv in counts) types.Add(new LineOverlayType { type = kv.Key, name = ((TransportType)kv.Key).ToString(), lines = kv.Value });
            types.Sort((a, b) => a.type.CompareTo(b.type));
            m_LineOverlay = new LineOverlayDto {
                mode = (int)s.LineOverlay,
                width = s.LineOverlayWidth,
                schedule = s.LineOverlayFrequencyWidth,
                color = (int)s.LineOverlayColor,
                vehicles = s.LineOverlayVehicles,
                stops = s.LineOverlayStops,
                arrows = s.LineOverlayArrows,
                hiddenTypes = s.LineOverlayHiddenTypes,
                types = types.ToArray(),
            };
            return m_LineOverlay;
        }

        private void WriteLineOverlay(LineOverlayDto dto) {
            if (dto == null) return;
            var s = (Setting)Mod.Instance.Settings;
            s.LineOverlay = (LineOverlayMode)dto.mode;
            s.LineOverlayWidth = System.Math.Max(25, System.Math.Min(300, dto.width));
            s.LineOverlayFrequencyWidth = dto.schedule;
            s.LineOverlayColor = (LineOverlayColorMode)dto.color;
            s.LineOverlayVehicles = dto.vehicles;
            s.LineOverlayStops = dto.stops;
            s.LineOverlayArrows = dto.arrows;
            s.LineOverlayHiddenTypes = dto.hiddenTypes;
            s.ApplyAndSave();
            m_LineOverlayFrame = -1;
        }
    }
}
