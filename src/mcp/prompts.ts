import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

/**
 * Prompts show up in MCP clients as commands the user runs on purpose (in
 * Claude Code: /mcp__mapleflow__new_preset). They are the "from chat" way to
 * manage presets without remembering the tool calls behind them.
 */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "new_preset",
    {
      title: "New preset",
      description: "Create a MapleFlow preset - format, text styles and editing rules - through a short interview.",
      argsSchema: { name: z.string().optional().describe("Name for the preset, e.g. 'Tutorial'.") }
    },
    ({ name }) =>
      userMessage(
        `Help me create a MapleFlow preset${name ? ` called "${name}"` : ""}. A preset stores my standards for one `
          + "kind of video so you can apply them every time.\n\n"
          + "Interview me, one question at a time, proposing a sensible default I can simply accept:\n"
          + "1. What kind of video is it for? (becomes the one-line description)\n"
          + "2. Format: resolution or aspect ratio, and frame rate.\n"
          + "3. Text styles I reuse - title, caption, lower third, anything else: font, size, colour, box or "
          + "outline, alignment and position on screen. Ask whether the font is always the same or chosen for each "
          + "video; if it changes, leave fontName out of the style. To settle on a font, show me a sheet with the "
          + "fonts tool (action 'preview') and tell me where the image is, instead of asking me to pick from names.\n"
          + "4. Dead air: how tight cuts should be - the shortest pause worth cutting and how much silence to leave "
          + "around speech (the silence settings of detect_silence).\n"
          + "5. Folders: where the raw recordings for these videos are, and where exports should go. Both are "
          + "optional.\n"
          + "6. Rules you should follow when editing with it: pacing, music level, things to always or never do.\n\n"
          + "If the open project already looks the way I want, offer to read it with get_timeline and start from its "
          + "format and text clips instead of asking.\n\n"
          + "When we are done, show me a short summary of the preset. Save it with the presets tool (action 'save') "
          + "only after I confirm. Answer in the language I write in."
      )
  );

  server.registerPrompt(
    "use_preset",
    {
      title: "Use preset",
      description: "Apply one of my presets to the open project and edit by its rules.",
      argsSchema: { preset: z.string().optional().describe("Preset name or id.") }
    },
    ({ preset }) =>
      userMessage(
        (preset
          ? `Use my MapleFlow preset "${preset}" for this project.`
          : "List my MapleFlow presets and ask me which one to use for this project.")
          + " Apply it with the presets tool (action 'apply'), then follow its rules and use its named text styles "
          + "for every edit in this conversation. Tell me in one or two lines what the preset sets up. If it has an "
          + "input folder, list the newest files and ask which one this video is made from. If a text style has no "
          + "font, propose three or four installed fonts that suit this video, show them with the fonts tool (action "
          + "'preview') and let me choose. The preset is my starting point: when I ask for something different in "
          + "this video, do it for this video only and leave the preset as it is unless I ask you to update it."
      )
  );

  server.registerPrompt(
    "edit_preset",
    {
      title: "Edit preset",
      description: "Change one of my presets: a text style, the folders, how tight the cuts are, or a rule.",
      argsSchema: {
        preset: z.string().optional().describe("Preset name or id."),
        change: z.string().optional().describe("What to change, in your own words.")
      }
    },
    ({ preset, change }) =>
      userMessage(
        (preset
          ? `I want to change my MapleFlow preset "${preset}".`
          : "I want to change one of my MapleFlow presets. List them and ask me which one.")
          + (change ? ` The change: ${change}.` : " Ask me what to change.")
          + " Read the preset with the presets tool (action 'get'), show me in a few lines what would change, and "
          + "save the whole preset again (action 'save' with its id) only after I confirm. Keep everything I did "
          + "not mention exactly as it is."
      )
  );
}

function userMessage(text: string) {
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}
