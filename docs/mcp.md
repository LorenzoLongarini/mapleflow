# MCP reference

MapleFlow exposes its editor as an [MCP](https://modelcontextprotocol.io) server. This page lists what an assistant can do with it. For getting connected, see the [README](../README.md#use-it-with-claude-or-codex).

## Two ways to connect

| | Command | When to use it |
|---|---|---|
| Live editor | `http://127.0.0.1:19789/mcp` (Streamable HTTP) | MapleFlow is open. The assistant edits the project on screen. |
| stdio | `node dist/src/cli.js --stdio` | Running from source. Works with the editor closed; when the editor is open it attaches to it automatically. |

A stdio server that is not attached to a window picks its project in this order: `--project <path>`, the `MAPLEFLOW_PROJECT` environment variable, the most recently opened project, then `%LOCALAPPDATA%\MapleFlow\Untitled.mapleflow`.

| Option | Meaning |
|---|---|
| `--project <path>` | Project package to open. |
| `--create` | Create the package if it does not exist. |
| `--no-attach` | Never attach to a running window (or set `MAPLEFLOW_MCP_ATTACH=0`). |
| `--attach-url <url>` | Where to look for a running window (or set `MAPLEFLOW_MCP_URL`). |
| `--http`, `--port`, `--host` | Serve Streamable HTTP instead of stdio. |

## Conventions

- **Frames.** Positions and durations are whole project frames: `round(seconds * fps)`. Transcripts, `detect_silence` and `ripple_delete_ranges` with `units: "seconds"` are the documented exceptions.
- **Short IDs.** Results abbreviate IDs to a unique prefix, as `git` does with commit hashes. Tools accept the short or the full form.
- **Rows.** `get_timeline` returns each clip as `[id, mediaRef, startFrame, durationFrames, props]`. `props` appears only when a clip differs from the defaults.
- **Tracks.** `trackIndex` 0 is the top layer.
- **Saving.** Every editing tool saves the project. `undo` reverts the latest edit of the session.

## Tools

### Reading

| Tool | Purpose |
|---|---|
| `get_timeline` | Format and tracks. `detail: "summary"` for an overview; `startFrame`/`endFrame` and `trackIndexes` to read part of it. |
| `get_media` | The media library, optionally filtered by `type`, `folderId` or `query`. |
| `inspect_timeline` | Renders the composited picture at given frames, returned as images. |
| `inspect_media` | Sampled frames and waveform of a source file, returned as images. |
| `get_transcript` | Local speech-to-text for a media file or for timeline clips. Results are cached. |
| `detect_silence` | Pauses in a clip or media file, ready for `ripple_delete_ranges`. Changes nothing by itself. |

### Clips

| Tool | Purpose |
|---|---|
| `add_clips`, `insert_clips` | Place media on the timeline; `insert_clips` pushes later clips right. |
| `move_clips`, `remove_clips`, `split_clips` | Move, delete (leaving a gap) and cut. |
| `ripple_delete_ranges` | Remove ranges and close the gaps. Linked audio is cut with its video; other sync-locked tracks follow. |
| `set_clip_properties` | Duration, trims, speed, volume, opacity, fades, transform, crop, text. |
| `set_keyframes` | Animate volume, opacity, rotation, position, scale or crop. |
| `apply_effect`, `apply_color` | Blur; brightness, contrast and saturation. |
| `group_clips`, `ungroup_clips`, `remove_tracks` | Grouping and track removal. |

### Text

| Tool | Purpose |
|---|---|
| `add_texts` | Titles and other text clips. |
| `add_captions` | Subtitles as one caption group, from transcript rows or frame entries. |

### Media library

`import_media`, `relink_media`, `rename_media`, `delete_media`, `create_folder`, `rename_folder`, `move_to_folder`, `delete_folder`, and `generate_image` (Gemini; needs an API key).

### Project and audio

| Tool | Purpose |
|---|---|
| `set_project_settings` | Frame rate, canvas size, background colour. |
| `export_project` | Render a video, or write XML, FCPXML or a project copy. |
| `undo` | Revert the latest edit. |
| `clean_audio` | Noise removal with DeepFilterNet. |
| `speech_models` | List, download and select the local speech model. |
| `presets` | List, read, save, delete and apply presets. |

## Prompts

Prompts appear as commands in clients that support them. In Claude Code they are `/mcp__mapleflow__new_preset` and `/mcp__mapleflow__use_preset`.

| Prompt | Purpose |
|---|---|
| `new_preset` | Interviews you and saves a preset. |
| `use_preset` | Applies a preset and edits by its rules. |

## Presets

A preset is one JSON file in `%LOCALAPPDATA%\MapleFlow\presets`. The file name without `.json` is its id.

```json
{
  "name": "Tutorial",
  "description": "Screen-recording tutorials with voice-over",
  "project": { "fps": 30, "width": 1920, "height": 1080 },
  "textStyles": {
    "title": {
      "fontName": "Montserrat",
      "fontSize": 110,
      "color": "#FFFFFF",
      "alignment": "center",
      "transform": { "centerX": 0.5, "centerY": 0.18 }
    },
    "caption": { "fontSize": 54, "color": "#FFCC00", "transform": { "centerY": 0.86 } }
  },
  "silence": { "minSilenceSeconds": 0.5, "paddingSeconds": 0.15 },
  "rules": [
    "Open every chapter with a title card of two seconds.",
    "Keep background music well under the voice."
  ]
}
```

- `project` is applied to the open project by `presets` with `action: "apply"`.
- `textStyles` are used by name: `add_texts` and `add_captions` accept `preset` and `style`, and any field you pass explicitly overrides the style.
- `silence` is how tight dead-air cuts are: `detect_silence` starts from it when given the preset id. See below.
- `rules` are plain sentences. The assistant receives them when the preset is applied and follows them while editing.

Sessions are told only the id and description of each preset; the content is loaded when a preset is used.

## Speech models

Transcription runs on your machine with [whisper.cpp](https://github.com/ggml-org/whisper.cpp). No model is bundled. The first transcription lists the available models, from 75 MB to 2.9 GB, and the assistant asks which one you want before downloading it. Models are stored in `%LOCALAPPDATA%\MapleFlow\models`; the same choice is available in the editor's speech model manager.

## Cutting dead air

`detect_silence` finds pauses and returns them; `ripple_delete_ranges` removes them. Between the two you can look at what would go: the result reports how many seconds would be removed, out of how many, and the settings it used.

| Setting | Default | Meaning |
|---|---|---|
| `thresholdDb` | `-35` | Audio quieter than this is silence. `"auto"` measures the recording and places the threshold between its background noise and the voice; use it for noisy or very quiet recordings. |
| `minSilenceSeconds` | `0.6` | Shorter pauses are left alone. |
| `paddingSeconds` | `0.12` | Silence left on each side of a cut, so words are not clipped. |
| `keepAfterSpeechSeconds`, `keepBeforeSpeechSeconds` | padding | The two sides separately, for example more air after a sentence than before the next. |
| `minSoundSeconds` | `0` | A sound shorter than this between two pauses, such as a click or a breath, is cut with them. |
| `trimEdges` | `true` | `false` keeps the silence at the very start and end. |

Pass them to `detect_silence`, or store them under `silence` in a preset and pass the preset id. A value given in the call overrides the preset.

When ranges are removed, clips on the other tracks stay in step with the footage: they move earlier by what was removed before them, and a clip that sat entirely on removed footage is removed with it. A clip that spans a cut, such as a music bed, is neither cut nor moved. Turn off a track's sync lock, or pass `otherTracks: "keep"`, to leave tracks untouched.
