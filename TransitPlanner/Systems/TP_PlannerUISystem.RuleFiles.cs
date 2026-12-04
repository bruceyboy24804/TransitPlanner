namespace TransitPlanner.Systems {
    #region Using Statements

    using System;
    using System.Collections.Generic;
    using System.IO;
    using System.Linq;

    using TransitPlanner.Domain;

    #endregion

    /// <summary>
    /// The rule library on disk: <c>ModsData/TransitPlanner/Rules/&lt;Folder&gt;/&lt;Rule&gt;.json</c>, one
    /// file per rule (its whole subgraph, so a file can be shared on its own), a <c>folder.json</c>
    /// per folder (its frame on the canvas), and <c>_scratch.json</c> at the root for nodes not yet
    /// wired to any rule. The UI owns the format: it splits the graph into files and joins them
    /// back; this side only reads the tree (<c>ruleLibrary</c>) and makes the disk match what the
    /// UI sends (<c>writeRuleLibrary</c>) — files and folders not in it are deleted, but only
    /// <c>.json</c> files and folders that hold nothing else, so nothing the player put there by hand
    /// is lost. The rules still run from <c>Setting.RulesJson</c>, which the UI keeps in step.
    /// </summary>
    public partial class TP_PlannerUISystem {
        private const string kFolderMeta = "folder.json";
        private const string kScratch    = "_scratch.json";
        private RuleLibraryDto m_Library;
        private int            m_LibraryVersion;

        /// <summary>Where the library lives (created on first use).</summary>
        internal static string RulesRoot => Path.Combine(UnityEngine.Application.persistentDataPath, "ModsData", "TransitPlanner", "Rules");

        private void CreateRuleFileBindings() {
            CreateBinding("ruleLibrary", () => m_Library ??= ReadLibrary());
            CreateTrigger<RuleLibraryDto>("writeRuleLibrary", WriteLibrary);
            CreateTrigger("rescanRules", () => { m_Library = null; });
            CreateTrigger("openRuleFolder", () => {
                try { Directory.CreateDirectory(RulesRoot); System.Diagnostics.Process.Start(RulesRoot); }
                catch (Exception e) { m_Log.Warn($"openRuleFolder: {e.Message}"); }
            });
        }

        private RuleLibraryDto ReadLibrary() {
            var lib = new RuleLibraryDto { root = RulesRoot, version = ++m_LibraryVersion };
            try {
                if (!Directory.Exists(RulesRoot)) return lib;
                var scratch = Path.Combine(RulesRoot, kScratch);
                if (File.Exists(scratch)) lib.scratch = File.ReadAllText(scratch);
                var folders = new List<RuleFolderDto>();
                foreach (var dir in Directory.GetDirectories(RulesRoot).OrderBy(d => d, StringComparer.OrdinalIgnoreCase)) {
                    var folder = new RuleFolderDto { name = Path.GetFileName(dir) };
                    var meta = Path.Combine(dir, kFolderMeta);
                    if (File.Exists(meta)) folder.meta = File.ReadAllText(meta);
                    var files = new List<RuleFileDto>();
                    foreach (var f in Directory.GetFiles(dir, "*.json").OrderBy(f => f, StringComparer.OrdinalIgnoreCase)) {
                        if (string.Equals(Path.GetFileName(f), kFolderMeta, StringComparison.OrdinalIgnoreCase)) continue;
                        files.Add(new RuleFileDto { name = Path.GetFileNameWithoutExtension(f), json = File.ReadAllText(f) });
                    }
                    folder.files = files.ToArray();
                    folders.Add(folder);
                }
                lib.folders = folders.ToArray();
                lib.exists = true;
            } catch (Exception e) {
                m_Log.Warn($"Reading the rule library failed: {e.Message}");
            }
            return lib;
        }

        /// <summary>Makes the disk match <paramref name="want"/>: writes what changed, deletes what is gone.</summary>
        private void WriteLibrary(RuleLibraryDto want) {
            if (want == null) return;
            try {
                Directory.CreateDirectory(RulesRoot);
                WriteIfChanged(Path.Combine(RulesRoot, kScratch), want.scratch);
                var keepDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var folder in want.folders ?? Array.Empty<RuleFolderDto>()) {
                    var name = Safe(folder?.name);
                    if (name == null || !keepDirs.Add(name)) continue;
                    var dir = Path.Combine(RulesRoot, name);
                    Directory.CreateDirectory(dir);
                    WriteIfChanged(Path.Combine(dir, kFolderMeta), folder.meta);
                    var keep = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { kFolderMeta };
                    foreach (var file in folder.files ?? Array.Empty<RuleFileDto>()) {
                        var fn = Safe(file?.name);
                        if (fn == null) continue;
                        // Two rules of one name: the second gets a number.
                        var unique = fn;
                        for (var k = 2; keep.Contains(unique + ".json"); k++) unique = $"{fn} ({k})";
                        keep.Add(unique + ".json");
                        WriteIfChanged(Path.Combine(dir, unique + ".json"), file.json);
                    }
                    foreach (var f in Directory.GetFiles(dir, "*.json")) if (!keep.Contains(Path.GetFileName(f))) Trash(f);
                }
                // Folders the player deleted in the planner: removed when nothing but our files is left in them.
                foreach (var dir in Directory.GetDirectories(RulesRoot)) {
                    if (keepDirs.Contains(Path.GetFileName(dir))) continue;
                    foreach (var f in Directory.GetFiles(dir, "*.json")) Trash(f);
                    if (Directory.GetFileSystemEntries(dir).Length == 0) Directory.Delete(dir);
                }
            } catch (Exception e) {
                m_Log.Warn($"Writing the rule library failed: {e.Message}");
            }
            m_Library = null; // re-read on the next binding update
        }

        /// <summary>
        /// Moves a rule file the planner no longer has into <c>ModsData/TransitPlanner/RulesTrash/&lt;date-time&gt;/&lt;folder&gt;/</c>
        /// instead of deleting it: a wrong write (an empty graph) once wiped a whole library with no way back.
        /// </summary>
        private static void Trash(string file) {
            try {
                var folder = Path.GetFileName(Path.GetDirectoryName(file));
                var to = Path.Combine(Path.GetDirectoryName(RulesRoot), "RulesTrash", System.DateTime.Now.ToString("yyyy-MM-dd HH-mm"), folder);
                Directory.CreateDirectory(to);
                var dest = Path.Combine(to, Path.GetFileName(file));
                if (File.Exists(dest)) File.Delete(dest);
                File.Move(file, dest);
            } catch { File.Delete(file); }
        }

        private static void WriteIfChanged(string path, string text) {
            if (string.IsNullOrEmpty(text)) { if (File.Exists(path)) File.Delete(path); return; }
            if (File.Exists(path) && File.ReadAllText(path) == text) return;
            File.WriteAllText(path, text);
        }

        /// <summary>A file or folder name the file system accepts; null when nothing is left.</summary>
        private static string Safe(string name) {
            if (string.IsNullOrWhiteSpace(name)) return null;
            var bad = Path.GetInvalidFileNameChars();
            var s = new string(name.Trim().Select(c => Array.IndexOf(bad, c) >= 0 ? '_' : c).ToArray()).Trim('.', ' ');
            if (s.Length > 80) s = s.Substring(0, 80);
            return s.Length == 0 || s == "." || s == ".." ? null : s;
        }
    }
}
