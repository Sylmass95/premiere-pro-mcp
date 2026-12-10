import { dirname } from "node:path";
import {
  buildToolScript,
  escapeForExtendScript,
} from "../bridge/script-builder.js";
import { sendCommand, BridgeOptions } from "../bridge/file-bridge.js";
import { applyScratchDisks } from "./scratch-disks.js";

const PROJECT_PANEL_METADATA_MIN_CHARS = 256;
const PROJECT_PANEL_METADATA_MAX_CHARS = 200000;
const PROJECT_PANEL_METADATA_DEFAULT_CHARS = 20000;

export function getProjectTools(bridgeOptions: BridgeOptions) {
  return {
    save_project: {
      description: "Save the current Premiere Pro project",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          var project = app.project;
          if (!project) return __error("No project is open");
          project.save();
          return __result({ saved: true, name: project.name, path: project.path });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    save_project_as: {
      description:
        "Save the current project to a new .prproj path. Premiere then has the NEW copy open and closes the original, so later edits go to the copy; the result reports both paths. Use open_project to return to the original.",
      parameters: {
        type: "object" as const,
        properties: {
          path: {
            type: "string",
            description:
              "Full file path to save the project to (e.g., '/Users/me/projects/MyProject.prproj')",
          },
        },
        required: ["path"],
      },
      handler: async (args: { path: string }) => {
        if (typeof args.path !== "string" || !/\.prproj$/i.test(args.path.trim())) {
          return { success: false, error: "path must be a .prproj file path" };
        }
        const target = escapeForExtendScript(args.path.trim());
        const script = buildToolScript(`
          var project = app.project;
          if (!project) return __error("No project is open");
          var previousPath = String(project.path || "");
          if (__normProjectPath(previousPath) === __normProjectPath("${target}")) {
            return __error("That is the current project's own path; use save_project instead.");
          }
          project.saveAs("${target}");
          if (!(new File("${target}")).exists) return __error("Premiere did not write ${target}; the current project is unchanged.");
          var activePath = app.project ? String(app.project.path || "") : "";
          var switched = __normProjectPath(activePath) === __normProjectPath("${target}");
          return __result({
            saved: true,
            path: "${target}",
            activeProjectPath: activePath,
            previousProjectPath: previousPath,
            previousProjectStillOpen: !!__findOpenProject(previousPath),
            note: switched
              ? "Premiere now has the new copy open and active; later edits change the copy. Reopen the original with open_project to keep working there."
              : "The copy was written; the active project is unchanged."
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    open_project: {
      description:
        "Open a Premiere Pro project file and make it the active project, verifying it is open. Other open projects stay open.",
      parameters: {
        type: "object" as const,
        properties: {
          path: {
            type: "string",
            description: "Full file path to the .prproj file",
          },
          suppress_conversion_dialog: {
            type: "boolean",
            description:
              "Open a project of an older Premiere version without the modal Convert Project dialog (openDocument's suppressConversionDialog). Premiere then opens a converted copy <name>_1.prproj; only pass it once the user agreed to the conversion.",
          },
          relink_from: {
            type: "array",
            items: { type: "string", minLength: 1 },
            maxItems: 16,
            description:
              "Folders the project's media were in before the project folder moved: opened without the Link Media dialog (bypassLocateFileDialog), then every project item whose media path is under one of them is relinked (changeMediaPath) to the same path under relink_to when that file exists. Reports relinked / failed.",
          },
          relink_to: { type: "string", minLength: 1, description: "Folder replacing relink_from in the media paths" },
        },
        required: ["path"],
      },
      handler: async (args: { path: string; suppress_conversion_dialog?: boolean; relink_from?: string[]; relink_to?: string }) => {
        const target = escapeForExtendScript(args.path);
        const suppress = args.suppress_conversion_dialog ? "true" : "false";
        const relinkFrom = args.relink_to ? (args.relink_from ?? []) : [];
        const relinkList = `[${relinkFrom.map((f) => `"${escapeForExtendScript(f)}"`).join(", ")}]`;
        const relinkTo = escapeForExtendScript(args.relink_to ?? "");
        const script = buildToolScript(`
          var relinkFrom = ${relinkList};
          var relinked = null;
          function __relinkMoved(root) {
            var norm = function (p) { return String(p).replace(/\\\\/g, "/").replace(/\\/+$/, ""); };
            var out = { relinked: 0, failed: [] };
            var walk = function (bin) {
              var count = __childCount(bin);
              for (var i = 0; i < count; i++) {
                var item = __childAt(bin, i);
                if (!item) continue;
                if (__isBinItem(item)) { walk(item); continue; }
                var media = "";
                try { media = item.getMediaPath ? norm(item.getMediaPath()) : ""; } catch (eMedia) {}
                for (var f = 0; media && f < relinkFrom.length; f++) {
                  var from = norm(relinkFrom[f]) + "/";
                  if (media.toLowerCase().indexOf(from.toLowerCase()) !== 0) continue;
                  var moved = norm("${relinkTo}") + "/" + media.substring(from.length);
                  var ok = false;
                  try {
                    if ((new File(moved)).exists && item.canChangeMediaPath()) {
                      item.changeMediaPath(moved, true);
                      ok = norm(item.getMediaPath()).toLowerCase() === moved.toLowerCase();
                    }
                  } catch (eChange) {}
                  if (ok) out.relinked++;
                  else out.failed.push(media);
                  break;
                }
              }
            };
            walk(root);
            return out;
          }
          if (!(new File("${target}")).exists) return __error("Project file not found: ${target}");
          var existing = __findOpenProject("${target}");
          var alreadyOpen = !!existing;
          var opened = null;
          var activatedVia = "openDocument";
          if (existing && __normProjectPath(app.project ? app.project.path : "") !== __normProjectPath("${target}")) {
            // openDocument returns false for a project that is already open and leaves
            // it in the background (live 25.2). Opening one of its sequences brings the
            // project to the front; prefer the sequence it already had active.
            var focusSequence = null;
            try { focusSequence = existing.activeSequence; } catch (eActive) {}
            if (!focusSequence && existing.sequences && existing.sequences.numSequences > 0) focusSequence = existing.sequences[0];
            if (!focusSequence) return __error("${target} is already open in the background and has no sequence to bring it to the front with; switch to it in Premiere.");
            opened = existing.openSequence(focusSequence.sequenceID);
            activatedVia = "openSequence:" + focusSequence.name;
            if (__normProjectPath(app.project ? app.project.path : "") !== __normProjectPath("${target}")) {
              // Opening the timeline that already has focus is a no-op (a new empty
              // project keeps the previous project's timeline focused), so open
              // another of its sequences first, then return to the intended one.
              for (var si = 0; si < existing.sequences.numSequences; si++) {
                var otherSeq = existing.sequences[si];
                if (String(otherSeq.sequenceID) !== String(focusSequence.sequenceID)) {
                  existing.openSequence(otherSeq.sequenceID);
                  opened = existing.openSequence(focusSequence.sequenceID);
                  activatedVia = "openSequence:" + otherSeq.name + ">" + focusSequence.name;
                  break;
                }
              }
            }
          } else if (!existing) {
            if (relinkFrom.length) opened = app.openDocument("${target}", ${suppress}, true, true);
            else opened = ${suppress} ? app.openDocument("${target}", true) : app.openDocument("${target}");
          }
          var project = app.project;
          if (!project || __normProjectPath(project.path) !== __normProjectPath("${target}")) {
            return __error("Premiere did not open " + "${target}" + " as the active project" + (opened === false ? " (openDocument returned false)" : "") + "; the active project is " + (project ? project.path : "none") + ".");
          }
          if (relinkFrom.length) relinked = __relinkMoved(project.rootItem);
          var activeSeq = null;
          try { activeSeq = project.activeSequence ? project.activeSequence.name : null; } catch (eSeq) {}
          return __result({ opened: true, verified: true, alreadyOpen: alreadyOpen, activatedVia: activatedVia, name: project.name, path: project.path, activeSequence: activeSeq, openProjects: __openProjectPaths(), relinked: relinked });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_active_sequence: {
      description: "Set the active sequence by name or ID",
      parameters: {
        type: "object" as const,
        properties: {
          sequence_id: {
            type: "string",
            description: "Sequence name or ID to make active",
          },
          open_in_timeline: {
            type: "boolean",
            description: "Also open the sequence in a Timeline panel and bring it to the front (Project.openSequence)",
          },
        },
        required: ["sequence_id"],
      },
      handler: async (args: { sequence_id: string; open_in_timeline?: boolean }) => {
        const script = buildToolScript(`
          var seq = __findSequence("${escapeForExtendScript(args.sequence_id)}");
          if (!seq) return __error("Sequence not found: ${escapeForExtendScript(args.sequence_id)}");
          ${args.open_in_timeline === true ? "try { app.project.openSequence(seq.sequenceID); } catch (eOpen) {}" : ""}
          app.project.activeSequence = seq;
          var active = __getCurrentActiveSequence();
          if (!active || String(active.sequenceID) !== String(seq.sequenceID)) {
            return __error("Premiere did not activate the requested sequence. Re-read the active sequence before making timeline edits.");
          }
          return __result({ active: true, verified: true, name: active.name, id: active.sequenceID });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    undo: {
      description:
        "Unavailable: Premiere exposes no supported, observable undo-stack API, so a scripted undo cannot be performed or verified.",
      parameters: {
        type: "object" as const,
        properties: {
          count: {
            type: "number",
            description: "Number of times to undo (default: 1)",
          },
        },
      },
      handler: async (args: { count?: number }) => {
        const count = args.count ?? 1;
        if (!Number.isInteger(count) || count < 1 || count > 100) {
          return { success: false, error: "count must be an integer from 1 through 100" };
        }
        return {
          success: false,
          error:
            "undo is unavailable because Premiere exposes no supported undo API: app.project.undo is not a function on current Premiere builds, and no undo-stack query exists to verify an undo against. No mutation was attempted. Undo the action from Premiere's Edit menu instead.",
        };
      },
    },

    consolidate_duplicates: {
      description:
        "Consolidate duplicate project items and report success only when duplicate media groups decrease.",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          function __duplicateMediaStats() {
            var pathMap = {};
            function scan(bin) {
              for (var i = 0; i < bin.children.numItems; i++) {
                var item = bin.children[i];
                try {
                  var mediaPath = item.getMediaPath();
                  var nodeId = String(item.nodeId || "");
                  if (mediaPath && nodeId) {
                    if (!pathMap[mediaPath]) pathMap[mediaPath] = { nodeIds: {}, count: 0 };
                    if (!pathMap[mediaPath].nodeIds[nodeId]) {
                      pathMap[mediaPath].nodeIds[nodeId] = true;
                      pathMap[mediaPath].count++;
                    }
                  }
                } catch (e) {}
                if (item.type === 2) scan(item);
              }
            }
            scan(app.project.rootItem);

            var duplicateGroupCount = 0;
            var duplicateItemCount = 0;
            for (var path in pathMap) {
              if (pathMap.hasOwnProperty(path) && pathMap[path].count > 1) {
                duplicateGroupCount++;
                duplicateItemCount += pathMap[path].count - 1;
              }
            }
            return {
              duplicateGroupCount: duplicateGroupCount,
              duplicateItemCount: duplicateItemCount
            };
          }

          var before = __duplicateMediaStats();
          if (before.duplicateGroupCount === 0) {
            return __result({
              consolidated: false,
              changed: false,
              reason: "No duplicate media groups were found before consolidation.",
              before: before,
              after: before
            });
          }
          if (typeof app.project.consolidateDuplicates !== "function") {
            return __error("This Premiere build does not expose project.consolidateDuplicates; no duplicate items were changed.");
          }

          try {
            app.project.consolidateDuplicates();
          } catch (e) {
            return __error("Premiere could not consolidate duplicate project items: " + e.toString());
          }

          var after = __duplicateMediaStats();
          if (after.duplicateGroupCount >= before.duplicateGroupCount && after.duplicateItemCount >= before.duplicateItemCount) {
            return __error("Premiere completed consolidateDuplicates but duplicate media groups did not decrease. No consolidation success is reported; inspect the project and use get_duplicate_media to review the unchanged groups.");
          }
          return __result({ consolidated: true, changed: true, verified: true, before: before, after: after });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    create_project: {
      description: "Create a new Premiere Pro project at the specified path",
      parameters: {
        type: "object" as const,
        properties: {
          path: {
            type: "string",
            description: "Full file path for the new .prproj file",
          },
      },
      required: ["path"],
      },
      handler: async (args: { path: string }) => {
        const requestedPath = args.path.trim();
        if (!/\.prproj$/i.test(requestedPath)) {
          return {
            success: false,
            error:
              "create_project path must be a full .prproj file path; Premiere cannot create a project from a directory path.",
          };
        }
        const script = buildToolScript(`
          var requestedPath = "${escapeForExtendScript(requestedPath)}";
          function __normalizedProjectPath(path) {
            return String(path || "").replace(/\\\\/g, "/").toLowerCase();
          }
          var beforePath = app.project ? String(app.project.path || "") : "";
          if (__normalizedProjectPath(beforePath) === __normalizedProjectPath(requestedPath)) {
            return __error("A project is already open at " + requestedPath + "; choose a new .prproj file path instead.");
          }
          app.newProject(requestedPath);
          var project = app.project;
          var actualPath = project ? String(project.path || "") : "";
          if (!project || !actualPath || __normalizedProjectPath(actualPath) !== __normalizedProjectPath(requestedPath)) {
            return __error(
              "Premiere did not create a project at " + requestedPath +
              "; the active project is still " + (actualPath || beforePath || "unavailable") +
              ". Check that the path is a new .prproj file and its parent directory exists."
            );
          }
          var active = __getCurrentActiveSequence();
          if (project.sequences.numSequences === 0 && active) {
            return __error(
              "Premiere retained an active sequence from the prior project after creating an empty project. " +
              "No timeline operation is reported as ready; reopen the project or create and activate a sequence before editing."
            );
          }
          return __result({ created: true, name: project.name, path: actualPath, activeSequence: active ? { name: active.name, id: active.sequenceID } : null });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    close_project: {
      description:
        "Close an open Premiere Pro project: the active one, or the open project at project_path. Verifies it is no longer open and reports which project is active afterwards.",
      parameters: {
        type: "object" as const,
        properties: {
          save_first: {
            type: "boolean",
            description: "Whether to save before closing (default: true)",
          },
          project_path: {
            type: "string",
            description: "Path of the open project to close (default: the active project)",
          },
        },
      },
      handler: async (args: { save_first?: boolean; project_path?: string }) => {
        const save = args.save_first !== false;
        const lookup = args.project_path
          ? `var project = __findOpenProject("${escapeForExtendScript(args.project_path)}"); if (!project) return __error("No open project at ${escapeForExtendScript(args.project_path)}; open projects: " + __openProjectPaths().join(", "));`
          : `var project = app.project; if (!project) return __error("No project is open");`;
        const script = buildToolScript(`
          ${lookup}
          var name = project.name;
          var path = String(project.path || "");
          var closed = project.closeDocument(${save ? "1" : "0"}, 0);
          if (__findOpenProject(path)) {
            return __error("Premiere did not close " + path + (closed === false ? " (closeDocument returned false)" : "") + ".");
          }
          return __result({
            closed: true,
            verified: true,
            name: name,
            path: path,
            saved: ${save},
            activeProjectPath: app.project ? String(app.project.path || "") : null,
            openProjects: __openProjectPaths()
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    import_ae_comps: {
      description:
        "Import After Effects compositions from an .aep file, failing closed when the file does not exist or when the target bin gains no items.",
      parameters: {
        type: "object" as const,
        properties: {
          ae_project_path: {
            type: "string",
            description: "Full path to the .aep file",
          },
          comp_names: {
            type: "array",
            items: { type: "string" },
            description:
              "Array of composition names to import. If omitted, imports all comps.",
          },
          target_bin: {
            type: "string",
            description: "Target bin name or node ID (optional)",
          },
        },
        required: ["ae_project_path"],
      },
      handler: async (args: {
        ae_project_path: string;
        comp_names?: string[];
        target_bin?: string;
      }) => {
        if (typeof args.ae_project_path !== "string" || !args.ae_project_path.trim()) {
          return { success: false, error: "ae_project_path must be a non-empty path to an After Effects .aep file" };
        }
        const aePath = escapeForExtendScript(args.ae_project_path);
        const binLookup = args.target_bin
          ? `var targetBin = __findProjectItem("${escapeForExtendScript(args.target_bin)}"); if (!targetBin) return __error("Bin not found");`
          : `var targetBin = app.project.rootItem;`;
        // The After Effects import calls report nothing observable, so the file must
        // exist before the call and the target bin must actually gain items after it.
        const preflight = `
            ${binLookup}
            var aeFile = new File("${aePath}");
            if (!aeFile.exists) {
              return __error("After Effects project not found on disk: ${aePath}. No compositions were imported.");
            }
            if (!targetBin.children) {
              return __error("The target bin does not expose a children collection, so an After Effects import cannot be verified.");
            }
            var beforeItems = targetBin.children.numItems;
        `;
        const verify = (importedDescription: string) => `
            var afterItems = targetBin.children.numItems;
            var addedItems = afterItems - beforeItems;
            if (addedItems <= 0) {
              return __error("Premiere reported no error, but the target bin gained no items, so ${importedDescription} were not imported from ${aePath}.");
            }
        `;

        if (args.comp_names && args.comp_names.length > 0) {
          const comps = args.comp_names
            .map((c) => `"${escapeForExtendScript(c)}"`)
            .join(", ");
          const script = buildToolScript(`
            ${preflight}
            try {
              app.project.importAEComps("${aePath}", [${comps}], targetBin);
            } catch (importError) {
              return __error("Premiere could not import the requested After Effects compositions: " + importError.toString());
            }
            ${verify("the requested compositions")}
            return __result({
              imported: true,
              verified: true,
              comps: [${comps}],
              addedItems: addedItems,
              binItemsBefore: beforeItems,
              binItemsAfter: afterItems,
              verification: "Target-bin item-count increase only; composition identity and rendered content are not verified."
            });
          `);
          return sendCommand(script, bridgeOptions);
        } else {
          const script = buildToolScript(`
            ${preflight}
            try {
              app.project.importAllAEComps("${aePath}", targetBin);
            } catch (importError) {
              return __error("Premiere could not import the After Effects compositions: " + importError.toString());
            }
            ${verify("any compositions")}
            return __result({
              imported: true,
              verified: true,
              allComps: true,
              addedItems: addedItems,
              binItemsBefore: beforeItems,
              binItemsAfter: afterItems,
              verification: "Target-bin item-count increase only; composition identity and rendered content are not verified."
            });
          `);
          return sendCommand(script, bridgeOptions);
        }
      },
    },

    place_ae_comps: {
      description:
        "Dynamic Link After Effects compositions from one .aep onto the active sequence: imports the missing comps into a bin (importAEComps), then overwrites each placement on its video track with the given in point / duration, Motion scale and opacity, drops the comps' own audio, and reads every placement back.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          ae_project_path: { type: "string", description: "Full path to the .aep file" },
          bin_name: { type: "string", description: "Root-level bin receiving the comps (created when missing)" },
          placements: {
            type: "array",
            description: "Comps to place, each with its video track, start, in point, duration and scale",
            minItems: 1,
            maxItems: 64,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                comp_name: { type: "string", minLength: 1, maxLength: 256 },
                track_index: { type: "integer", minimum: 0, description: "Video track index (0-based)" },
                start_seconds: { type: "number", minimum: 0 },
                in_seconds: { type: "number", minimum: 0, description: "Source in point inside the comp (default 0)" },
                duration_seconds: { type: "number", exclusiveMinimum: 0 },
                scale_percent: { type: "number", exclusiveMinimum: 0, description: "Motion > Scale (default 100)" },
                opacity_percent: { type: "number", minimum: 0, maximum: 100, description: "Opacity > Opacity (default 100)" },
              },
              required: ["comp_name", "track_index", "start_seconds", "duration_seconds"],
            },
          },
        },
        required: ["ae_project_path", "bin_name", "placements"],
      },
      handler: async (args: {
        ae_project_path: string;
        bin_name: string;
        placements: Array<{
          comp_name: string;
          track_index: number;
          start_seconds: number;
          in_seconds?: number;
          duration_seconds: number;
          scale_percent?: number;
          opacity_percent?: number;
        }>;
      }) => {
        if (typeof args.ae_project_path !== "string" || !/\.aep$/i.test(args.ae_project_path)) {
          return { success: false, error: "ae_project_path must be the path of an .aep file" };
        }
        if (typeof args.bin_name !== "string" || !args.bin_name.trim()) {
          return { success: false, error: "bin_name must be a non-empty string" };
        }
        if (!Array.isArray(args.placements) || args.placements.length < 1 || args.placements.length > 64) {
          return { success: false, error: "placements must contain between 1 and 64 entries" };
        }
        const finite = (v: unknown, min: number) => typeof v === "number" && Number.isFinite(v) && v >= min;
        for (const [i, p] of args.placements.entries()) {
          if (typeof p?.comp_name !== "string" || !p.comp_name || p.comp_name.length > 256) {
            return { success: false, error: `placements[${i}].comp_name must be a non-empty string` };
          }
          if (!Number.isSafeInteger(p.track_index) || p.track_index < 0) {
            return { success: false, error: `placements[${i}].track_index must be a non-negative integer` };
          }
          if (!finite(p.start_seconds, 0) || !finite(p.in_seconds ?? 0, 0) || !finite(p.duration_seconds, 0.001) || !finite(p.scale_percent ?? 100, 0.001)) {
            return { success: false, error: `placements[${i}] needs finite non-negative times, a positive duration and a positive scale` };
          }
          if (p.opacity_percent !== undefined && (!finite(p.opacity_percent, 0) || p.opacity_percent > 100)) {
            return { success: false, error: `placements[${i}].opacity_percent must be between 0 and 100` };
          }
        }
        const aePath = escapeForExtendScript(args.ae_project_path);
        const emitted = args.placements
          .map(
            (p) => `{ comp: "${escapeForExtendScript(p.comp_name)}", track: ${p.track_index}, start: ${p.start_seconds}, inS: ${p.in_seconds ?? 0}, dur: ${p.duration_seconds}, scale: ${p.scale_percent ?? 100}, opacity: ${p.opacity_percent ?? 100} }`,
          )
          .join(",\n");
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __error("No active sequence");
          var aeFile = new File("${aePath}");
          if (!aeFile.exists) return __error("After Effects project not found on disk: ${aePath}");
          var placements = [${emitted}];
          var i, c;
          for (i = 0; i < placements.length; i++) {
            if (placements[i].track >= seq.videoTracks.numTracks) {
              return __error("Video track index " + placements[i].track + " is out of range for placement " + i + ". Nothing was placed.");
            }
          }

          var root = app.project.rootItem;
          var bin = null;
          for (c = 0; c < root.children.numItems; c++) {
            if (root.children[c].type === ProjectItemType.BIN && root.children[c].name === "${escapeForExtendScript(args.bin_name)}") bin = root.children[c];
          }
          if (!bin) bin = root.createBin("${escapeForExtendScript(args.bin_name)}");
          if (!bin) return __error("Could not create the bin ${escapeForExtendScript(args.bin_name)}");

          // Premiere names a Dynamic Link item "<comp>/<project>.aep".
          var aeName = aeFile.name ? decodeURI(aeFile.name) : "";
          function __compItem(comp) {
            for (var k = 0; k < bin.children.numItems; k++) {
              var child = bin.children[k];
              if (child.name === comp || child.name === comp + "/" + aeName) return child;
            }
            return null;
          }
          var missing = [];
          var seen = {};
          for (i = 0; i < placements.length; i++) {
            var name = placements[i].comp;
            if (!seen[name] && !__compItem(name)) missing.push(name);
            seen[name] = true;
          }
          if (missing.length > 0) {
            try {
              app.project.importAEComps("${aePath}", missing, bin);
            } catch (importError) {
              return __error("importAEComps failed: " + importError.toString());
            }
          }
          for (i = 0; i < placements.length; i++) {
            placements[i].item = __compItem(placements[i].comp);
            if (!placements[i].item) return __error("Comp not imported from the .aep: " + placements[i].comp + ". Nothing was placed.");
          }

          var frameTicks = seq.timebase ? parseFloat(seq.timebase) : NaN;
          if (!frameTicks || isNaN(frameTicks)) frameTicks = TICKS_PER_SECOND / 25;
          function __placedOn(track, item, startTicks) {
            for (var k = 0; k < track.clips.numItems; k++) {
              var clip = track.clips[k];
              var id = "";
              try { id = clip.projectItem ? String(clip.projectItem.nodeId) : ""; } catch (e1) {}
              if (id !== String(item.nodeId)) continue;
              if (Math.abs(parseFloat(clip.start.ticks) - startTicks) <= frameTicks) return clip;
            }
            return null;
          }
          var audioIndex = seq.audioTracks.numTracks - 1;
          var results = [];
          for (i = 0; i < placements.length; i++) {
            var p = placements[i];
            var startTicks = __secondsToTicks(p.start);
            try {
              p.item.setInPoint(p.inS, 4);
              p.item.setOutPoint(p.inS + p.dur, 4);
            } catch (pointError) {
              return __error("Could not set the in / out points of " + p.comp + ": " + pointError.toString());
            }
            try {
              seq.overwriteClip(p.item, startTicks.toString(), p.track, audioIndex);
            } catch (overwriteError) {
              return __error("overwriteClip failed for " + p.comp + " after " + results.length + " placement(s): " + overwriteError.toString());
            }
            var placed = __placedOn(seq.videoTracks[p.track], p.item, startTicks);
            if (!placed) return __error("Premiere did not place " + p.comp + " on V" + (p.track + 1) + " at " + p.start + " s, after " + results.length + " placement(s).");
            for (var a = 0; a < seq.audioTracks.numTracks; a++) {
              var audioClip = __placedOn(seq.audioTracks[a], p.item, startTicks);
              if (audioClip) audioClip.remove(false, false);
            }
            var scaled = p.scale === 100;
            if (!scaled) {
              for (var q = 0; q < placed.components.numItems && !scaled; q++) {
                var component = placed.components[q];
                if (component.matchName !== "AE.ADBE Motion") continue;
                // Display names are localised ("Echelle" in French): Scale is the Motion property after Position.
                var scaleProperty = component.properties.numItems > 1 ? component.properties[1] : null;
                if (scaleProperty) {
                  scaleProperty.setValue(p.scale, true);
                  scaled = Math.abs(scaleProperty.getValue() - p.scale) < 0.01;
                }
              }
              if (!scaled) return __error("Could not set the Motion scale of " + p.comp + " to " + p.scale + " %, after " + results.length + " placement(s).");
            }
            var faded = p.opacity === 100;
            for (var o = 0; o < placed.components.numItems && !faded; o++) {
              var opacityComponent = placed.components[o];
              if (opacityComponent.matchName !== "AE.ADBE Opacity") continue;
              // Localised display names again ("Opacité"): Opacity is the component's first property.
              var opacityProperty = opacityComponent.properties.numItems > 0 ? opacityComponent.properties[0] : null;
              if (opacityProperty) {
                opacityProperty.setValue(p.opacity, true);
                faded = Math.abs(opacityProperty.getValue() - p.opacity) < 0.01;
              }
            }
            results.push({
              comp: p.comp,
              track: p.track,
              start: placed.start.seconds,
              end: placed.end.seconds,
              inPoint: placed.inPoint.seconds,
              scaled: scaled,
              opacity: faded ? p.opacity : null
            });
          }
          return __result({ placed: results.length, imported: missing.length, bin: bin.name, placements: results });
        `);
        return sendCommand(script, { ...bridgeOptions, timeoutMs: Math.max(bridgeOptions.timeoutMs ?? 0, 600_000) });
      },
    },

    bts_lumetri: {
      description:
        "Basic Lumetri Color grading of a video track of the active sequence. action 'list': the track's clips (nodeId, start, end, source media path) and the time ranges covered by clips on the tracks above. action 'apply': adds Lumetri Color to each listed clip when missing and sets its Basic Correction temperature, tint, saturation, exposure and contrast (by property index: display names are localised), then reads them back.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          action: { type: "string", enum: ["list", "apply"], description: "list the clips, or apply grades" },
          track_index: { type: "integer", minimum: 0, description: "Video track index (0-based)" },
          grades: {
            type: "array",
            description: "action 'apply': one entry per clip",
            maxItems: 400,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                node_id: { type: "string", minLength: 1 },
                temperature: { type: "number", minimum: -100, maximum: 100 },
                tint: { type: "number", minimum: -100, maximum: 100 },
                saturation: { type: "number", minimum: 0, maximum: 200 },
                exposure: { type: "number", minimum: -4, maximum: 4 },
                contrast: { type: "number", minimum: -100, maximum: 100 },
              },
              required: ["node_id"],
            },
          },
        },
        required: ["action", "track_index"],
      },
      handler: async (args: {
        action: "list" | "apply";
        track_index: number;
        grades?: Array<{ node_id: string; temperature?: number; tint?: number; saturation?: number; exposure?: number; contrast?: number }>;
      }) => {
        if (args.action !== "list" && args.action !== "apply") return { success: false, error: "action must be 'list' or 'apply'" };
        if (!Number.isSafeInteger(args.track_index) || args.track_index < 0) {
          return { success: false, error: "track_index must be a non-negative integer" };
        }
        const grades = args.action === "apply" ? (args.grades ?? []) : [];
        const num = (v: unknown, min: number, max: number) => v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max);
        for (const [i, g] of grades.entries()) {
          if (typeof g?.node_id !== "string" || !g.node_id) return { success: false, error: `grades[${i}].node_id must be a non-empty string` };
          if (!num(g.temperature, -100, 100) || !num(g.tint, -100, 100) || !num(g.saturation, 0, 200) || !num(g.exposure, -4, 4) || !num(g.contrast, -100, 100)) {
            return { success: false, error: `grades[${i}] has an out-of-range value` };
          }
        }
        const value = (v: number | undefined) => (v === undefined ? "null" : String(v));
        const emitted = grades
          .map((g) => `{ id: "${escapeForExtendScript(g.node_id)}", v: [${value(g.temperature)}, ${value(g.tint)}, ${value(g.saturation)}, ${value(g.exposure)}, ${value(g.contrast)}] }`)
          .join(",\n");
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __error("No active sequence");
          if (${args.track_index} >= seq.videoTracks.numTracks) return __error("Video track index ${args.track_index} is out of range");
          var track = seq.videoTracks[${args.track_index}];
          var i, k;
          if ("${args.action}" === "list") {
            var clips = [];
            for (i = 0; i < track.clips.numItems; i++) {
              var c = track.clips[i];
              var media = "";
              try { media = c.projectItem ? String(c.projectItem.getMediaPath()) : ""; } catch (eMedia) {}
              clips.push({ nodeId: String(c.nodeId), start: c.start.seconds, end: c.end.seconds, mediaPath: media });
            }
            var covered = [];
            for (var t = ${args.track_index} + 1; t < seq.videoTracks.numTracks; t++) {
              var above = seq.videoTracks[t];
              for (i = 0; i < above.clips.numItems; i++) covered.push([above.clips[i].start.seconds, above.clips[i].end.seconds]);
            }
            return __result({ clips: clips, covered: covered });
          }

          var grades = [${emitted}];
          var byId = {};
          for (i = 0; i < track.clips.numItems; i++) byId[String(track.clips[i].nodeId)] = track.clips[i];
          for (i = 0; i < grades.length; i++) {
            if (!byId[grades[i].id]) return __error("Clip " + grades[i].id + " is not on V${args.track_index + 1}. Nothing was changed.");
          }
          app.enableQE();
          var qeSeq = qe.project.getActiveSequence();
          if (!qeSeq) return __error("No active sequence (QE)");
          var qeTrack = qeSeq.getVideoTrackAt(${args.track_index});
          var effect = null;
          var list = qe.project.getVideoEffectList();
          for (i = 0; i < list.length && !effect; i++) {
            if (/lumetri/i.test(String(list[i]))) effect = qe.project.getVideoEffectByName(String(list[i]));
          }
          if (!effect) return __error("Lumetri Color is not in Premiere's video effect list");
          function __lumetri(clip) {
            for (var q = 0; q < clip.components.numItems; q++) {
              if (clip.components[q].matchName === "AE.ADBE Lumetri") return clip.components[q];
            }
            return null;
          }
          // Basic Correction > Temperature, Tint, Saturation, Exposure, Contrast (Premiere 25 / 26 order).
          var INDEX = [14, 15, 16, 19, 20];
          var results = [];
          for (i = 0; i < grades.length; i++) {
            var clip = byId[grades[i].id];
            var lumetri = __lumetri(clip);
            if (!lumetri) {
              var qeClip = __findQeClipByDomClip(qeTrack, clip);
              if (!qeClip) return __error("Could not match the QE clip of " + grades[i].id + ", after " + results.length + " clip(s).");
              qeClip.addVideoEffect(effect);
              lumetri = __lumetri(clip);
              if (!lumetri) return __error("Premiere did not add Lumetri Color to " + grades[i].id + ", after " + results.length + " clip(s).");
            }
            if (lumetri.properties.numItems <= INDEX[INDEX.length - 1]) return __error("Unexpected Lumetri Color layout (" + lumetri.properties.numItems + " properties)");
            var read = [];
            for (k = 0; k < INDEX.length; k++) {
              var prop = lumetri.properties[INDEX[k]];
              var want = grades[i].v[k];
              if (want !== null) prop.setValue(want, true);
              var got = prop.getValue();
              if (want !== null && Math.abs(got - want) > 0.01) return __error("Lumetri property " + INDEX[k] + " of " + grades[i].id + " reads " + got + " instead of " + want);
              read.push(got);
            }
            results.push({ nodeId: grades[i].id, temperature: read[0], tint: read[1], saturation: read[2], exposure: read[3], contrast: read[4] });
          }
          return __result({ graded: results.length, clips: results });
        `);
        return sendCommand(script, { ...bridgeOptions, timeoutMs: Math.max(bridgeOptions.timeoutMs ?? 0, 600_000) });
      },
    },

    bts_place_clips: {
      description:
        "Overwrite ranges of media files onto tracks of the active sequence without touching the other tracks: optionally opens gaps first (every clip of every track starting at or after a gap moves later by its length), imports the missing files into a bin, then for each placement sets the item's in / out, overwrites it at its start (video placements on their video track, audio ones on their audio track; the counterpart lands on the given empty scratch track and is removed), sets the Motion scale or the Volume level (each constant, or keyframed at media times), and reads every placement back.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          bin_name: { type: "string", description: "Root-level bin receiving the files (created when missing)" },
          scratch_video_track: { type: "integer", minimum: 0, description: "Empty video track taking the video of audio placements" },
          scratch_audio_track: { type: "integer", minimum: 0, description: "Empty audio track taking the audio of video placements" },
          gaps: {
            type: "array",
            description: "Room to open before placing: at each time, every clip starting there or later moves by the duration",
            maxItems: 200,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                at_seconds: { type: "number", minimum: 0, description: "Sequence time of the gap" },
                duration_seconds: { type: "number", exclusiveMinimum: 0, description: "Length of the gap" },
              },
              required: ["at_seconds", "duration_seconds"],
            },
          },
          placements: {
            type: "array",
            description: "Ranges to place, each with its kind, track, start, source in point and duration",
            minItems: 1,
            maxItems: 64,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                path: { type: "string", minLength: 1, maxLength: 2048 },
                kind: { type: "string", enum: ["video", "audio"] },
                track_index: { type: "integer", minimum: 0, description: "0-based track of that kind" },
                start_seconds: { type: "number", minimum: 0 },
                in_seconds: { type: "number", minimum: 0 },
                duration_seconds: { type: "number", exclusiveMinimum: 0 },
                scale_percent: { type: "number", exclusiveMinimum: 0, description: "video: Motion > Scale" },
                level_db: { type: "number", minimum: -96, maximum: 15, description: "audio: Volume > Level" },
                level_keys: {
                  type: "array",
                  description: "audio: Volume > Level keyframes, [media time in seconds, dB] (media time = in point + offset in the clip)",
                  maxItems: 2000,
                  items: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } },
                },
                scale_keys: {
                  type: "array",
                  description: "video: Motion > Scale keyframes, [media time in seconds, percent] (media time = in point + offset in the clip)",
                  maxItems: 2000,
                  items: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } },
                },
              },
              required: ["path", "kind", "track_index", "start_seconds", "duration_seconds"],
            },
          },
        },
        required: ["bin_name", "scratch_video_track", "scratch_audio_track", "placements"],
      },
      handler: async (args: {
        bin_name: string;
        scratch_video_track: number;
        scratch_audio_track: number;
        gaps?: Array<{ at_seconds: number; duration_seconds: number }>;
        placements: Array<{
          path: string;
          kind: "video" | "audio";
          track_index: number;
          start_seconds: number;
          in_seconds?: number;
          duration_seconds: number;
          scale_percent?: number;
          level_db?: number;
          level_keys?: Array<[number, number]>;
          scale_keys?: Array<[number, number]>;
        }>;
      }) => {
        if (typeof args.bin_name !== "string" || !args.bin_name.trim()) return { success: false, error: "bin_name must be a non-empty string" };
        if (!Number.isSafeInteger(args.scratch_video_track) || args.scratch_video_track < 0 || !Number.isSafeInteger(args.scratch_audio_track) || args.scratch_audio_track < 0) {
          return { success: false, error: "scratch tracks must be non-negative integers" };
        }
        if (!Array.isArray(args.placements) || args.placements.length < 1 || args.placements.length > 64) {
          return { success: false, error: "placements must contain between 1 and 64 entries" };
        }
        const finite = (v: unknown, min: number) => typeof v === "number" && Number.isFinite(v) && v >= min;
        for (const [i, p] of args.placements.entries()) {
          if (typeof p?.path !== "string" || !p.path) return { success: false, error: `placements[${i}].path must be a non-empty string` };
          if (p.kind !== "video" && p.kind !== "audio") return { success: false, error: `placements[${i}].kind must be video or audio` };
          if (!Number.isSafeInteger(p.track_index) || p.track_index < 0) return { success: false, error: `placements[${i}].track_index must be a non-negative integer` };
          if (p.kind === "video" ? p.track_index === args.scratch_video_track : p.track_index === args.scratch_audio_track) {
            return { success: false, error: `placements[${i}] targets the scratch track` };
          }
          if (!finite(p.start_seconds, 0) || !finite(p.in_seconds ?? 0, 0) || !finite(p.duration_seconds, 0.001) || !finite(p.scale_percent ?? 100, 0.001)) {
            return { success: false, error: `placements[${i}] needs finite non-negative times, a positive duration and a positive scale` };
          }
          if (p.level_db !== undefined && (!finite(p.level_db, -96) || p.level_db > 15)) return { success: false, error: `placements[${i}].level_db must be between -96 and 15` };
          for (const k of p.level_keys ?? []) {
            if (!Array.isArray(k) || !finite(k[0], 0) || !finite(k[1], -96) || k[1] > 15) return { success: false, error: `placements[${i}].level_keys must be [seconds >= 0, dB in -96..15] pairs` };
          }
          for (const k of p.scale_keys ?? []) {
            if (!Array.isArray(k) || !finite(k[0], 0) || !finite(k[1], 0.001)) return { success: false, error: `placements[${i}].scale_keys must be [seconds >= 0, percent > 0] pairs` };
          }
        }
        const gaps = args.gaps ?? [];
        for (const [i, g] of gaps.entries()) {
          if (!finite(g?.at_seconds, 0) || !finite(g?.duration_seconds, 0.001)) return { success: false, error: `gaps[${i}] needs a time >= 0 and a positive duration` };
        }
        const emitted = args.placements
          .map(
            (p) =>
              `{ path: "${escapeForExtendScript(p.path)}", video: ${p.kind === "video"}, track: ${p.track_index}, start: ${p.start_seconds}, inS: ${p.in_seconds ?? 0}, dur: ${p.duration_seconds}, scale: ${p.scale_percent ?? 100}, level: ${p.level_db ?? "null"}, keys: ${JSON.stringify(p.level_keys ?? [])}, scaleKeys: ${JSON.stringify(p.scale_keys ?? [])} }`,
          )
          .join(",\n");
        const binName = escapeForExtendScript(args.bin_name);
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __error("No active sequence");
          var placements = [${emitted}];
          var gaps = ${JSON.stringify([...gaps].sort((a, b) => b.at_seconds - a.at_seconds))};
          var scratchV = ${args.scratch_video_track};
          var scratchA = ${args.scratch_audio_track};
          var i, c, k;
          if (scratchV >= seq.videoTracks.numTracks || scratchA >= seq.audioTracks.numTracks) return __error("Scratch track out of range. Nothing was placed.");
          if (seq.videoTracks[scratchV].clips.numItems > 0 || seq.audioTracks[scratchA].clips.numItems > 0) return __error("Scratch tracks must be empty. Nothing was placed.");
          for (i = 0; i < placements.length; i++) {
            var count = placements[i].video ? seq.videoTracks.numTracks : seq.audioTracks.numTracks;
            if (placements[i].track >= count) return __error("Track " + placements[i].track + " out of range for placement " + i + ". Nothing was placed.");
            if (!new File(placements[i].path).exists) return __error("File not found: " + placements[i].path + ". Nothing was placed.");
          }

          var root = app.project.rootItem;
          var bin = null;
          for (c = 0; c < root.children.numItems; c++) {
            if (root.children[c].type === ProjectItemType.BIN && root.children[c].name === "${binName}") bin = root.children[c];
          }
          if (!bin) bin = root.createBin("${binName}");
          if (!bin) return __error("Could not create the bin ${binName}");
          function __same(a, b) { return String(a).replace(/\\\\/g, "/").toLowerCase() === String(b).replace(/\\\\/g, "/").toLowerCase(); }
          function __itemFor(path) {
            for (var n = 0; n < bin.children.numItems; n++) {
              var child = bin.children[n];
              var media = "";
              try { media = child.getMediaPath(); } catch (e0) {}
              if (media && __same(media, path)) return child;
            }
            return null;
          }
          var missing = [];
          var seen = {};
          for (i = 0; i < placements.length; i++) {
            var p0 = placements[i].path;
            if (!seen[p0] && !__itemFor(p0)) missing.push(p0);
            seen[p0] = true;
          }
          if (missing.length > 0) {
            try { app.project.importFiles(missing, true, bin, false); } catch (importError) { return __error("importFiles failed: " + importError.toString()); }
          }
          // A video file can show up in the bin a moment after importFiles returns.
          for (var wait = 0; wait < 100; wait++) {
            var all = true;
            for (i = 0; i < placements.length; i++) if (!placements[i].item && !(placements[i].item = __itemFor(placements[i].path))) all = false;
            if (all) break;
            $.sleep(100);
          }
          for (i = 0; i < placements.length; i++) {
            if (!placements[i].item) return __error("File not imported: " + placements[i].path + ". Nothing was placed.");
          }

          var frameTicks = seq.timebase ? parseFloat(seq.timebase) : NaN;
          if (!frameTicks || isNaN(frameTicks)) frameTicks = TICKS_PER_SECOND / 25;

          // Latest gap first, each track's clips from the last one: nothing moves onto a clip not moved yet.
          var moved = 0;
          var half = frameTicks / 2 / TICKS_PER_SECOND;
          function __rippleTrack(track, g) {
            for (var r = track.clips.numItems - 1; r >= 0; r--) {
              var item = track.clips[r];
              if (item.start.seconds < g.at_seconds - half) break;
              var shift = new Time();
              shift.seconds = g.duration_seconds;
              item.move(shift);
              moved++;
            }
          }
          for (var gi = 0; gi < gaps.length; gi++) {
            for (var tv = 0; tv < seq.videoTracks.numTracks; tv++) __rippleTrack(seq.videoTracks[tv], gaps[gi]);
            for (var ta = 0; ta < seq.audioTracks.numTracks; ta++) __rippleTrack(seq.audioTracks[ta], gaps[gi]);
          }
          function __placedOn(track, item, startTicks) {
            for (var m = 0; m < track.clips.numItems; m++) {
              var clip = track.clips[m];
              var id = "";
              try { id = clip.projectItem ? String(clip.projectItem.nodeId) : ""; } catch (e1) {}
              if (id === String(item.nodeId) && Math.abs(parseFloat(clip.start.ticks) - startTicks) <= frameTicks) return clip;
            }
            return null;
          }
          function __component(clip, re) {
            for (var q = 0; q < clip.components.numItems; q++) if (re.test(clip.components[q].matchName)) return clip.components[q];
            return null;
          }
          var results = [];
          for (i = 0; i < placements.length; i++) {
            var p = placements[i];
            var startTicks = __secondsToTicks(p.start);
            try {
              p.item.setInPoint(p.inS, 4);
              p.item.setOutPoint(p.inS + p.dur, 4);
            } catch (pointError) {
              return __error("Could not set the in / out points of " + p.path + ": " + pointError.toString());
            }
            try {
              seq.overwriteClip(p.item, startTicks.toString(), p.video ? p.track : scratchV, p.video ? scratchA : p.track);
            } catch (overwriteError) {
              return __error("overwriteClip failed for " + p.path + " after " + results.length + " placement(s): " + overwriteError.toString());
            }
            var placed = __placedOn(p.video ? seq.videoTracks[p.track] : seq.audioTracks[p.track], p.item, startTicks);
            if (!placed) return __error("Premiere did not place " + p.path + " at " + p.start + " s, after " + results.length + " placement(s).");
            var scratch = __placedOn(p.video ? seq.audioTracks[scratchA] : seq.videoTracks[scratchV], p.item, startTicks);
            if (scratch) scratch.remove(false, false);
            var applied = null;
            if (p.video && (p.scale !== 100 || p.scaleKeys.length > 0)) {
              var motion = __component(placed, /^AE\\.ADBE Motion$/);
              // Display names are localised: Scale is the Motion property after Position.
              var scaleProperty = motion && motion.properties.numItems > 1 ? motion.properties[1] : null;
              if (!scaleProperty) return __error("No Motion scale on " + p.path + ", after " + results.length + " placement(s).");
              if (p.scaleKeys.length > 0) {
                // A still's media time starts at 1 h, not at its in point: keys follow the placed clip's own in point.
                var keyBase = placed.inPoint.seconds - p.inS;
                scaleProperty.setTimeVarying(true);
                for (var sk = 0; sk < p.scaleKeys.length; sk++) {
                  scaleProperty.addKey(keyBase + p.scaleKeys[sk][0]);
                  scaleProperty.setValueAtKey(keyBase + p.scaleKeys[sk][0], p.scaleKeys[sk][1], true);
                }
                applied = scaleProperty.getKeys().length;
              } else {
                scaleProperty.setValue(p.scale, true);
                applied = scaleProperty.getValue();
              }
            }
            if (!p.video && (p.level !== null || p.keys.length > 0)) {
              var volume = __component(placed, /^Internal Volume/) || __component(placed, /volume/i);
              // Bypass, then Level, stored as 10^((dB - 15) / 20).
              var levelProperty = volume && volume.properties.numItems > 1 ? volume.properties[1] : null;
              if (!levelProperty) return __error("No Volume level on " + p.path + ", after " + results.length + " placement(s).");
              var gain = function (db) { return Math.pow(10, (db - 15) / 20); };
              if (p.keys.length > 0) {
                levelProperty.setTimeVarying(true);
                for (var lk = 0; lk < p.keys.length; lk++) {
                  levelProperty.addKey(p.keys[lk][0]);
                  levelProperty.setValueAtKey(p.keys[lk][0], gain(p.keys[lk][1]), true);
                }
                applied = levelProperty.getKeys().length;
              } else {
                levelProperty.setValue(gain(p.level), true);
                applied = 20 * Math.log(levelProperty.getValue()) / Math.LN10 + 15;
              }
            }
            results.push({ path: p.path, video: p.video, track: p.track, start: placed.start.seconds, end: placed.end.seconds, inPoint: placed.inPoint.seconds, applied: applied });
          }
          return __result({ placed: results.length, imported: missing.length, moved: moved, placements: results });
        `);
        return sendCommand(script, { ...bridgeOptions, timeoutMs: Math.max(bridgeOptions.timeoutMs ?? 0, 600_000) });
      },
    },

    delete_bin: {
      description: "Delete a bin (folder) from the project panel",
      parameters: {
        type: "object" as const,
        properties: {
          bin_id: {
            type: "string",
            description: "Name or node ID of the bin to delete",
          },
        },
        required: ["bin_id"],
      },
      handler: async (args: { bin_id: string }) => {
        const script = buildToolScript(`
          var bin = __findProjectItem("${escapeForExtendScript(args.bin_id)}");
          if (!bin) return __error("Bin not found: ${escapeForExtendScript(args.bin_id)}");
          if (bin.type !== 2) return __error("Item is not a bin");
          var nodeId = String(bin.nodeId);
          var name = bin.name;
          bin.deleteBin();
          if (__findProjectItem(nodeId)) {
            return __error("Premiere did not remove bin: " + name + ". The deletion is not reported as successful.");
          }
          return __result({ deleted: true, verified: true, name: name, nodeId: nodeId });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    rename_bin: {
      description: "Rename a bin (folder) in the project panel",
      parameters: {
        type: "object" as const,
        properties: {
          bin_id: {
            type: "string",
            description: "Name or node ID of the bin to rename",
          },
          new_name: {
            type: "string",
            description: "New name for the bin",
          },
        },
        required: ["bin_id", "new_name"],
      },
      handler: async (args: { bin_id: string; new_name: string }) => {
        const script = buildToolScript(`
          var bin = __findProjectItem("${escapeForExtendScript(args.bin_id)}");
          if (!bin) return __error("Bin not found: ${escapeForExtendScript(args.bin_id)}");
          if (bin.type !== 2) return __error("Item is not a bin");
          var oldName = bin.name;
          bin.renameBin("${escapeForExtendScript(args.new_name)}");
          return __result({ renamed: true, oldName: oldName, newName: "${escapeForExtendScript(args.new_name)}" });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    create_smart_bin: {
      description: "Create a smart bin (search bin) in the project panel",
      parameters: {
        type: "object" as const,
        properties: {
          name: {
            type: "string",
            description: "Name for the smart bin",
          },
          query: {
            type: "string",
            description: "Search query for the smart bin",
          },
        },
        required: ["name", "query"],
      },
      handler: async (args: { name: string; query: string }) => {
        const script = buildToolScript(`
          app.project.rootItem.createSmartBin("${escapeForExtendScript(args.name)}", "${escapeForExtendScript(args.query)}");
          return __result({ created: true, name: "${escapeForExtendScript(args.name)}", query: "${escapeForExtendScript(args.query)}" });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    find_items_by_media_path: {
      description:
        "Find project items whose media path contains the given search string",
      parameters: {
        type: "object" as const,
        properties: {
          path_search: {
            type: "string",
            description: "Partial file path to search for",
          },
        },
        required: ["path_search"],
      },
      handler: async (args: { path_search: string }) => {
        const script = buildToolScript(`
          var root = app.project.rootItem;
          var matches = root.findItemsMatchingMediaPath("${escapeForExtendScript(args.path_search)}");
          var items = [];
          if (matches) {
            for (var i = 0; i < matches.length; i++) {
              items.push({
                nodeId: matches[i].nodeId,
                name: matches[i].name,
                type: __projectItemKind(matches[i])
              });
            }
          }
          return __result({ count: items.length, items: items });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    start_batch_encode: {
      description:
        "Request Adobe Media Encoder to start the render queue; reports only accepted handoff, not queue progress or output-file creation.",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          if (!app.encoder || typeof app.encoder.startBatch !== "function") return __error("Adobe Media Encoder is not available");
          try {
            var startResult = app.encoder.startBatch();
            // Premiere reports an accepted batch-start request as 1/true.
            if (startResult !== 1 && startResult !== true) return __error("Adobe Media Encoder did not accept the start request.");
          } catch (e) {
            return __error("Adobe Media Encoder rejected the start request: " + e.message);
          }
          return __result({
            requested: true,
            verified: false,
            outcome: "committed_unverified",
            verificationScope: "Premiere accepted a start request; queue presence, progress, and output-file creation are not verified by this tool."
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    add_custom_metadata_field: {
      description:
        "Add a custom metadata field to the project's metadata schema. This creates a schema/column definition only; it does not set a per-item value. Use set_metadata field_name/value or complete Project Metadata XML with readback to update a value.",
      parameters: {
        type: "object" as const,
        properties: {
          field_name: {
            type: "string",
            description: "Internal name for the metadata field",
          },
          field_label: {
            type: "string",
            description: "Display label for the field",
          },
          field_type: {
            type: "number",
            description:
              "Type of the field: 0 = Integer, 1 = Real, 2 = String, 3 = Boolean",
          },
        },
        required: ["field_name", "field_label", "field_type"],
      },
      handler: async (args: {
        field_name: string;
        field_label: string;
        field_type: number;
      }) => {
        const script = buildToolScript(`
          var accepted = app.project.addPropertyToProjectMetadataSchema("${escapeForExtendScript(args.field_name)}", "${escapeForExtendScript(args.field_label)}", ${args.field_type});
          if (accepted === false) return __error("Premiere rejected the custom metadata schema field");
          return __result({
            added: true,
            name: "${escapeForExtendScript(args.field_name)}",
            label: "${escapeForExtendScript(args.field_label)}",
            outcome: "committed_unverified",
            verificationBoundary: "Premiere does not expose a schema-field enumeration readback through the legacy CEP API",
            perItemValue: "Use set_metadata with field_name/value or complete Project Metadata XML and updated_fields."
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },
    import_sequences: {
      description: "Import sequences from another Premiere Pro project file",
      parameters: {
        type: "object" as const,
        properties: {
          project_path: {
            type: "string",
            description: "Full path to the source .prproj file",
          },
          sequence_ids: {
            type: "array",
            items: { type: "string" },
            description:
              "Non-empty array of sequence IDs to import from the source project.",
          },
        },
        required: ["project_path", "sequence_ids"],
      },
      handler: async (args: {
        project_path: string;
        sequence_ids: string[];
      }) => {
        if (!Array.isArray(args.sequence_ids) || args.sequence_ids.length === 0
          || args.sequence_ids.some((id) => typeof id !== "string" || !id.trim())) {
          return { success: false, error: "sequence_ids must be a non-empty array of source sequence IDs." };
        }
        const ids = args.sequence_ids
          .map((id) => `"${escapeForExtendScript(id)}"`)
          .join(", ");
        const script = buildToolScript(`
          var sourceProject = new File("${escapeForExtendScript(args.project_path)}");
          if (!sourceProject.exists) return __error("Source Premiere project does not exist: " + sourceProject.fsName);
          var beforeIds = {};
          for (var beforeIndex = 0; beforeIndex < app.project.sequences.numSequences; beforeIndex++) {
            beforeIds[String(app.project.sequences[beforeIndex].sequenceID)] = true;
          }
          app.project.importSequences(sourceProject.fsName, [${ids}]);
          var imported = [];
          for (var afterIndex = 0; afterIndex < app.project.sequences.numSequences; afterIndex++) {
            var candidate = app.project.sequences[afterIndex];
            if (!beforeIds[String(candidate.sequenceID)]) {
              imported.push({ id: String(candidate.sequenceID), name: candidate.name });
            }
          }
          if (!imported.length) {
            return __error("Premiere did not add any of the requested sequences from the source project.");
          }
          return __result({ imported: true, requestedSequenceIds: [${ids}], sequences: imported, verified: true });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    create_bars_and_tone: {
      description:
        "Create a Bars and Tone synthetic media item in the project (useful for leader/calibration). Returns the created item's name, nodeId, and treePath, found by reading the project back.",
      parameters: {
        type: "object" as const,
        properties: {
          width: {
            type: "number",
            description: "Frame width in pixels (default: 1920)",
          },
          height: {
            type: "number",
            description: "Frame height in pixels (default: 1080)",
          },
          timebase: {
            type: "string",
            description:
              "Timebase as ticks-per-second string (default uses sequence timebase)",
          },
          pixel_aspect_numerator: {
            type: "number",
            description: "Pixel aspect ratio numerator (default: 1)",
          },
          pixel_aspect_denominator: {
            type: "number",
            description: "Pixel aspect ratio denominator (default: 1)",
          },
          audio_sample_rate: {
            type: "number",
            description: "Audio sample rate in Hz (default: 48000)",
          },
          name: {
            type: "string",
            description:
              "Name for the bars and tone item (default: 'Bars and Tone')",
          },
          bin_id: {
            type: "string",
            description:
              "Optional destination bin: node ID, slash-separated bin path from the project root, or bin name. The bin is resolved before anything is created; the item is moved there and its location read back.",
          },
        },
      },
      handler: async (args: {
        bin_id?: string;
        width?: number;
        height?: number;
        timebase?: string;
        pixel_aspect_numerator?: number;
        pixel_aspect_denominator?: number;
        audio_sample_rate?: number;
        name?: string;
      }) => {
        const w = args.width ?? 1920;
        const h = args.height ?? 1080;
        const parNum = args.pixel_aspect_numerator ?? 1;
        const parDen = args.pixel_aspect_denominator ?? 1;
        const audioSampleRate = args.audio_sample_rate ?? 48000;
        const name = args.name ?? "Bars and Tone";
        if (![w, h, parNum, parDen, audioSampleRate].every(Number.isFinite)
          || ![w, h, parNum, parDen, audioSampleRate].every(Number.isInteger)
          || w < 1 || h < 1 || parNum < 1 || parDen < 1 || audioSampleRate < 1) {
          return { success: false, error: "Bars and tone dimensions, pixel-aspect values, and audio_sample_rate must be positive integers." };
        }
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          var timebase = parseFloat(${args.timebase ? `"${escapeForExtendScript(args.timebase)}"` : `seq ? seq.timebase : "254016000000"`});
          if (!isFinite(timebase) || timebase <= 0) return __error("A positive sequence timebase is required to create bars and tone.");
          var requestedName = "${escapeForExtendScript(name)}";
          var targetBin = null;
          ${args.bin_id !== undefined ? `targetBin = __findBin("${escapeForExtendScript(String(args.bin_id))}");
          if (!targetBin) return __error("Bin not found: ${escapeForExtendScript(String(args.bin_id))}. Nothing was created.");` : ""}
          // newBarsAndTone does not reliably return a ProjectItem with name and
          // nodeId (issue #588), so diff the project tree to find what it made.
          var beforeIds = __collectNodeIds(app.project.rootItem, {});
          var returned = app.project.newBarsAndTone(
            ${w},
            ${h},
            timebase,
            ${parNum},
            ${parDen},
            ${audioSampleRate},
            requestedName
          );
          var item = null;
          var returnedId = returned ? __nodeIdOf(returned) : "";
          if (returnedId) item = __findProjectItemByNodeId(returnedId);
          if (!item) item = __findNewProjectItem(beforeIds, requestedName);
          if (!item) {
            return __error(returned
              ? "Premiere reported Bars and Tone creation, but readback found no new project item."
              : "Premiere did not create the Bars and Tone project item.");
          }
          var itemName = requestedName;
          try { itemName = item.name; } catch (eName) {}
          var binPlacement = null;
          if (targetBin) {
            try { item.moveBin(targetBin); } catch (eMove) {}
            var inBin = false;
            try { inBin = String(item.treePath).indexOf(String(targetBin.treePath) + "\\\\") === 0; } catch (eInBin) {}
            binPlacement = { bin: targetBin.name, moved: inBin };
          }
          var treePath = null;
          try { treePath = item.treePath; } catch (eTreePath) {}
          var placedOk = !binPlacement || binPlacement.moved;
          return __result({
            created: true,
            verified: placedOk,
            outcome: placedOk ? "verified" : "committed_unverified",
            bin: binPlacement,
            note: placedOk ? null : "The item was created but could not be confirmed in the requested bin; move it with move_item_to_bin.",
            name: itemName,
            nodeId: __nodeIdOf(item),
            treePath: treePath,
            width: ${w},
            height: ${h},
            pixelAspectRatio: "${parNum}:${parDen}",
            audioSampleRate: ${audioSampleRate}
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    import_fcp_xml: {
      description:
        "Open a Final Cut Pro XML file as a new Premiere project. app.openFCPXML(path, projPath) requires a destination project path; it does not merge the XML into the currently open project. verified is true only when that destination exists as a file and Premiere has that exact path open.",
      parameters: {
        type: "object" as const,
        properties: {
          path: {
            type: "string",
            description: "Full path to the FCP XML file to read",
          },
          project_path: {
            type: "string",
            description:
              "Full path of the new .prproj file Premiere should create for the imported timeline. Required: app.openFCPXML takes both a source and a destination path.",
          },
        },
        required: ["path", "project_path"],
      },
      handler: async (args: { path: string; project_path: string }) => {
        if (typeof args.path !== "string" || !args.path.trim()) {
          return { success: false, error: "path must be a non-empty path to an FCP XML file" };
        }
        if (typeof args.project_path !== "string" || !args.project_path.trim()) {
          return {
            success: false,
            error:
              "project_path must be a non-empty destination .prproj path. app.openFCPXML(path, projPath) needs both arguments; passing only path fails with \"Not Enough Parameters\".",
          };
        }
        const xmlPath = escapeForExtendScript(args.path);
        const projectPath = escapeForExtendScript(args.project_path);
        const projectFolder = escapeForExtendScript(dirname(args.project_path));
        const script = buildToolScript(`
          var xmlFile = new File("${xmlPath}");
          if (!xmlFile.exists) return __error("FCP XML file not found on disk: ${xmlPath}");
          var destinationFile = new File("${projectPath}");
          if (__isDirectory("${projectPath}")) {
            return __error("project_path exists as a directory, not a .prproj file: ${projectPath}. Choose a destination file path that does not already exist as a folder.");
          }
          if (destinationFile.exists) {
            return __error("A project already exists at ${projectPath}. Choose a destination project_path that does not exist so an existing project is not overwritten.");
          }

          if (typeof app.openFCPXML !== "function") {
            return __error("This Premiere build does not expose app.openFCPXML, so FCP XML cannot be imported.");
          }
          var before = __openProjectPaths();
          try {
            // The second argument behaves as a folder prefix (live 25.2: "<project_path>cut.1.prproj"),
            // so hand Premiere the destination folder and save the result to project_path below.
            app.openFCPXML("${xmlPath}", "${projectFolder}/");
          } catch (importError) {
            return __error("Premiere could not open the FCP XML file: " + importError.toString());
          }

          // Live 25.2: Premiere imports into a new project in the system temp folder
          // named after the XML, and creates an empty FOLDER at project_path. Find the
          // newly opened project and save it to the requested path.
          var imported = null;
          var opened = __openProjects();
          for (var i = 0; i < opened.length; i++) {
            var known = false;
            for (var j = 0; j < before.length; j++) if (__normProjectPath(before[j]) === __normProjectPath(opened[i].path)) known = true;
            if (!known) { imported = opened[i]; break; }
          }
          if (!imported) return __error("Premiere returned without an error but opened no new project for ${xmlPath}; nothing was imported.");
          var importedAt = String(imported.path);
          var intermediateRemoved = false;
          if (__normProjectPath(importedAt) !== __normProjectPath("${projectPath}")) {
            if (__isDirectory("${projectPath}") && Folder("${projectPath}").getFiles().length === 0) Folder("${projectPath}").remove();
            try { imported.saveAs("${projectPath}"); } catch (saveError) {}
            // saveAs swaps the open project; look it up again rather than trusting the old object.
            imported = __findOpenProject("${projectPath}") || imported;
            if (!__findOpenProject(importedAt)) {
              var intermediate = new File(importedAt);
              if (intermediate.exists) intermediateRemoved = intermediate.remove();
            }
          }
          var saved = new File("${projectPath}");
          var savedIsFile = saved.exists && !__isDirectory("${projectPath}");
          if (!savedIsFile || !__findOpenProject("${projectPath}")) {
            return __jsonStringify({ success: false,
              error: "Premiere imported the XML into " + importedAt + " but it could not be saved to ${projectPath}.",
              data: { importedProjectPath: importedAt, openProjects: __openProjectPaths() } });
          }
          var sequences = [];
          for (var s = 0; s < imported.sequences.numSequences && s < 50; s++) {
            var seq = imported.sequences[s];
            var clipCount = 0;
            for (var v = 0; v < seq.videoTracks.numTracks; v++) clipCount += seq.videoTracks[v].clips.numItems;
            for (var a = 0; a < seq.audioTracks.numTracks; a++) clipCount += seq.audioTracks[a].clips.numItems;
            sequences.push({ name: seq.name, id: seq.sequenceID, clipCount: clipCount });
          }
          return __result({
            imported: true,
            verified: true,
            path: "${xmlPath}",
            projectPath: String(imported.path),
            premiereImportPath: importedAt,
            intermediateRemoved: intermediateRemoved,
            sequences: sequences,
            activeProjectPath: app.project ? String(app.project.path) : null,
            openProjects: __openProjectPaths(),
            note: "The XML opened as its own project; switch between projects with open_project. Timeline, media links and effects are not compared with the source."
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_transcode_on_ingest: {
      description: "Enable or disable transcoding on ingest for the project",
      parameters: {
        type: "object" as const,
        properties: {
          enabled: {
            type: "boolean",
            description: "True to enable transcode on ingest, false to disable",
          },
        },
        required: ["enabled"],
      },
      handler: async (args: { enabled: boolean }) => {
        const script = buildToolScript(`
          app.project.setEnableTranscodeOnIngest(${args.enabled ? 1 : 0});
          return __result({ set: true, transcodeOnIngest: ${args.enabled} });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_insertion_bin: {
      description:
        "Get the current target bin for new imports (the bin that is currently focused in the Project panel)",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          var bin = app.project.getInsertionBin();
          if (!bin) return __error("No insertion bin found");
          return __result({ name: bin.name, nodeId: bin.nodeId, treePath: bin.treePath });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_project_panel_metadata: {
      description:
        "Get the current Project-panel column layout as XML. This is schema/layout configuration, not per-item Scene/Shot/Take values; use inspect_project_panel_metadata_uxp item_columns or get_metadata for those. Output is capped by max_chars (default 20000); when truncated is true the XML is incomplete and must not be passed to set_project_panel_metadata.",
      parameters: {
        type: "object" as const,
        properties: {
          max_chars: {
            type: "integer",
            minimum: PROJECT_PANEL_METADATA_MIN_CHARS,
            maximum: PROJECT_PANEL_METADATA_MAX_CHARS,
            description: `Maximum characters of metadata XML to return (${PROJECT_PANEL_METADATA_MIN_CHARS}-${PROJECT_PANEL_METADATA_MAX_CHARS}, default ${PROJECT_PANEL_METADATA_DEFAULT_CHARS}). Longer XML is cut at this length and reported with truncated: true and totalChars.`,
          },
        },
      },
      handler: async (args: { max_chars?: number } = {}) => {
        const maxChars = args?.max_chars ?? PROJECT_PANEL_METADATA_DEFAULT_CHARS;
        if (
          typeof maxChars !== "number" ||
          !Number.isInteger(maxChars) ||
          maxChars < PROJECT_PANEL_METADATA_MIN_CHARS ||
          maxChars > PROJECT_PANEL_METADATA_MAX_CHARS
        ) {
          return {
            success: false,
            error: `max_chars must be an integer between ${PROJECT_PANEL_METADATA_MIN_CHARS} and ${PROJECT_PANEL_METADATA_MAX_CHARS}`,
          };
        }
        const script = buildToolScript(`
          var meta = app.project.getProjectPanelMetadata();
          if (!meta) return __error("Could not retrieve project panel metadata");
          var text = String(meta);
          var maxChars = ${maxChars};
          var totalChars = text.length;
          if (totalChars > maxChars) {
            return __result({
              metadata: text.substring(0, maxChars),
              truncated: true,
              totalChars: totalChars,
              returnedChars: maxChars,
              maxChars: maxChars,
              note: "Metadata XML was truncated and is not well-formed. Raise max_chars (up to ${PROJECT_PANEL_METADATA_MAX_CHARS}) to read more; do not pass truncated XML to set_project_panel_metadata."
            });
          }
          return __result({ metadata: text, truncated: false, totalChars: totalChars, returnedChars: totalChars, maxChars: maxChars });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_project_panel_metadata: {
      description:
        "Set the project panel metadata/column configuration from XML and verify that Premiere reads back the exact XML",
      parameters: {
        type: "object" as const,
        properties: {
          metadata_xml: {
            type: "string",
            description:
              "XML string containing the project panel metadata configuration",
          },
        },
        required: ["metadata_xml"],
      },
      handler: async (args: { metadata_xml: string }) => {
        const script = buildToolScript(`
          var requestedMetadata = "${escapeForExtendScript(args.metadata_xml)}";
          var accepted = app.project.setProjectPanelMetadata(requestedMetadata);
          if (accepted === false) return __error("Premiere rejected the Project panel metadata update");
          var readback = app.project.getProjectPanelMetadata();
          if (String(readback) !== requestedMetadata) {
            return __error(
              "Premiere did not return the requested Project panel metadata XML after the write. " +
              "The update is not reported as successful; inspect get_project_panel_metadata before retrying."
            );
          }
          return __result({ set: true, verified: true });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_graphics_white_luminance: {
      description:
        "Get the graphics white luminance value (HDR setting) for the project",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          var val = app.project.getGraphicsWhiteLuminance();
          return __result({ graphicsWhiteLuminance: val });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_graphics_white_luminance: {
      description:
        "Set the graphics white luminance value (HDR setting) for the project",
      parameters: {
        type: "object" as const,
        properties: {
          luminance: {
            type: "number",
            description: "White luminance value in nits",
          },
        },
        required: ["luminance"],
      },
      handler: async (args: { luminance: number }) => {
        const script = buildToolScript(`
          app.project.setGraphicsWhiteLuminance(${args.luminance});
          return __result({ set: true, graphicsWhiteLuminance: ${args.luminance} });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_scratch_disk_path: {
      description:
        "Set one project scratch disk (captured media, previews, auto-save, CC Libraries or Motion Graphics template media) to an existing folder or \"SameAsProject\", using Premiere's ScratchDiskType constants.",
      parameters: {
        type: "object" as const,
        properties: {
          scratch_disk_type: {
            type: "string",
            enum: ["capturedVideo", "capturedAudio", "videoPreview", "audioPreview", "autoSave", "ccLibraries", "motionGraphicsTemplateMedia"],
            description: "Which scratch disk to set",
          },
          path: {
            type: "string",
            description: "Absolute path of an existing folder, or \"SameAsProject\"",
          },
          save_and_verify: {
            type: "boolean",
            description:
              "Save the project afterwards and confirm the saved scratch-disk settings (default: false). Premiere has no scratch-disk getter, so without this the result is unverified.",
          },
        },
        required: ["scratch_disk_type", "path"],
      },
      handler: async (args: { scratch_disk_type: string; path: string; save_and_verify?: boolean }) => {
        const key = ({ videoPreview: "videoPreviews", audioPreview: "audioPreviews" } as Record<string, string>)[args.scratch_disk_type] ?? args.scratch_disk_type;
        return applyScratchDisks(bridgeOptions, [{ key, path: args.path }], args.save_and_verify === true);
      },
    },
  };
}
