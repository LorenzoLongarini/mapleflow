export interface InstructionContext {
  projectPath?: string | null;
  /** "live" when the session is shared with an open MapleFlow window. */
  attachment?: "live" | "standalone";
  presets?: Array<{ id: string; name: string; description?: string }>;
}

/**
 * The instructions block is the one piece of guidance every session pays for,
 * whether or not it edits anything. It therefore holds only what a model gets
 * wrong without being told - frame units, short IDs, track order - and leaves
 * workflow advice to the tool descriptions and the MapleFlow skill.
 */
export function buildServerInstructions(context: InstructionContext = {}): string {
  const lines = [
    "MapleFlow is a local Windows video editor. These tools edit the open project and save after every change; `undo` steps back.",
    "- Time is in project FRAMES (whole numbers): frames = round(seconds * fps), with fps from get_timeline. Tools that take seconds say so.",
    "- Read before you edit: get_timeline for tracks and clips, get_media for assets. IDs are shortened; pass them back exactly as you read them and never make one up.",
    "- trackIndex is the position in get_timeline's tracks, and 0 is the top layer. When a result lists createdTrackIds the tracks were renumbered: read get_timeline again.",
    "- A video with sound also places a linked audio clip; linked clips move, trim and delete together."
  ];

  if (context.presets && context.presets.length > 0) {
    const names = context.presets
      .map((preset) => (preset.description ? `${preset.id} (${preset.description})` : preset.id))
      .join("; ");
    lines.push(
      `- The user's presets hold their standards (format, text styles, rules): ${names}. When they name one or ask for their usual style, apply it with the presets tool and follow its rules.`
    );
  }

  if (context.projectPath) {
    lines.push("", `Open project: ${context.projectPath}`);
  } else if (context.projectPath === null) {
    lines.push("", "No project package is open: edits stay in memory and are not saved.");
  }
  if (context.attachment === "live") {
    lines.push("The MapleFlow window is open on this project: the user sees each edit as you make it.");
  }
  return lines.join("\n");
}
