namespace TransitPlanner.Systems {
    #region Using Statements

    using Game.Common;
    using Game.Prefabs;
    using Game.Routes;
    using Game.Tools;

    using Unity.Collections;
    using Unity.Entities;
    using Unity.Jobs;
    using Unity.Mathematics;

    #endregion

    /// <summary>
    /// A small tool for picking the Reach origin: while it is active the stop under (or nearest to)
    /// the cursor is ringed in the world, a click makes it the origin, and the tool stays on so the
    /// player can try another; right-click or Esc hands back the default tool. Started from the
    /// infoview legend's Reach rows ("Pick a stop"). Better Transit View's map picker
    /// (kurupted/CS2TransitView, MIT) is the shape: a ToolBaseSystem with no prefab whose
    /// apply / cancel actions are the mouse buttons.
    /// </summary>
    /// <remarks>
    /// Before this the only way was to select a stop like any other object while the infoview was
    /// open, which nobody found and which opened the stop's info panel every time. The infoview
    /// stays up: ToolSystem only swaps infoviews when the new tool names one, and this one names none.
    /// </remarks>
    public partial class TP_ReachPickerToolSystem : ToolBaseSystem {
        public override string toolID => "TransitPlanner.ReachPicker";

        /// <summary>A click this close (metres) to a stop picks it even when the ray hit the road.</summary>
        private const float kSnap = 150f;

        private TP_PlannerUISystem    m_Planner;
        private TP_WorldOverlaySystem m_Overlay;
        private EntityQuery           m_Stops;

        /// <summary>Whether the picker is the active tool (for the legend's button state).</summary>
        public bool Picking => m_ToolSystem != null && m_ToolSystem.activeTool == this;

        protected override void OnCreate() {
            base.OnCreate();
            m_Planner = World.GetOrCreateSystemManaged<TP_PlannerUISystem>();
            m_Overlay = World.GetOrCreateSystemManaged<TP_WorldOverlaySystem>();
            m_Stops = EntityManager.CreateEntityQuery(new EntityQueryDesc {
                All  = new[] { ComponentType.ReadOnly<Game.Routes.TransportStop>(), ComponentType.ReadOnly<Game.Objects.Transform>() },
                None = new[] { ComponentType.ReadOnly<Temp>(), ComponentType.ReadOnly<Deleted>() },
            });
        }

        public override PrefabBase GetPrefab() => null;
        public override bool TrySetPrefab(PrefabBase prefab) => false;

        /// <summary>Turns the picker on, or off when it already is.</summary>
        public void Toggle() {
            m_ToolSystem.activeTool = Picking ? World.GetOrCreateSystemManaged<DefaultToolSystem>() : (ToolBaseSystem)this;
        }

        public override void InitializeRaycast() {
            base.InitializeRaycast();
            // Stops are objects; the ground and roads give a position to snap from when the ray misses one.
            m_ToolRaycastSystem.typeMask = TypeMask.Terrain | TypeMask.Net | TypeMask.StaticObjects;
            m_ToolRaycastSystem.collisionMask = CollisionMask.OnGround | CollisionMask.Overground;
        }

        protected override void OnStopRunning() {
            m_Overlay.SetPickHover(Entity.Null);
            base.OnStopRunning();
        }

        protected override JobHandle OnUpdate(JobHandle inputDeps) {
            if (m_ToolSystem.activeTool != this) return inputDeps;
            applyAction.shouldBeEnabled = true;
            cancelAction.shouldBeEnabled = true;

            // Reach switched off (or the infoview closed): nothing to pick for, so the picker ends itself.
            if (cancelAction.WasPressedThisFrame() || !World.GetOrCreateSystemManaged<TP_InfoviewSystem>().ReachShown) {
                m_ToolSystem.activeTool = World.GetOrCreateSystemManaged<DefaultToolSystem>();
                return inputDeps;
            }

            var stop = Entity.Null;
            if ((m_ToolRaycastSystem.raycastFlags & RaycastFlags.UIDisable) == 0 && GetRaycastResult(out Entity hit, out RaycastHit info)) {
                stop = hit != Entity.Null ? m_Planner.FindStop(hit) : Entity.Null;
                if (stop == Entity.Null) stop = Nearest(info.m_HitPosition);
            }
            m_Overlay.SetPickHover(stop);
            if (stop != Entity.Null && applyAction.WasReleasedThisFrame()) m_Planner.ReachFromStop(stop);
            return inputDeps;
        }

        /// <summary>The stop nearest to <paramref name="pos"/> within <see cref="kSnap"/> metres.</summary>
        private Entity Nearest(float3 pos) {
            var best = Entity.Null;
            var bestD = kSnap * kSnap;
            using (var stops = m_Stops.ToEntityArray(Allocator.Temp)) {
                foreach (var s in stops) {
                    var p = EntityManager.GetComponentData<Game.Objects.Transform>(s).m_Position;
                    var d = math.distancesq(p.xz, pos.xz);
                    if (d < bestD) { bestD = d; best = s; }
                }
            }
            return best;
        }
    }
}
