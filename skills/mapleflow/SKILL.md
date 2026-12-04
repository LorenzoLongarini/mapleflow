---
name: mapleflow
description: Edit videos in MapleFlow through its MCP tools - rough cuts of talking footage, removing dead air, captions, titles, music levels, presets and export. Use when the user asks to cut, edit, caption, restyle or export a video and the mapleflow tools are available.
---

# Editing with MapleFlow

MapleFlow is a Windows video editor. Its MCP tools change the open project and save after every call; `undo` steps back one edit. If the MapleFlow window is open the user watches each edit land, so work in visible, reviewable steps.

## Read cheaply

- Start with `get_timeline` using `detail: "summary"`, and `get_media`. Read full clip rows only for the tracks or the frame window you are about to change (`trackIndexes`, `startFrame`/`endFrame`).
- Do not re-read the timeline after every edit. Tool results already return the new clip IDs and the new total length. Read again when a result lists `createdTrackIds` (tracks were renumbered) or when you have lost track of positions.
- IDs are shortened. Pass them back exactly as you read them.
- Look only when looking answers a question: `inspect_timeline` renders finished frames (framing, text, overlays); `inspect_media` samples a source file. Ask for few frames.

## Time and tracks

- Everything is in project frames: `round(seconds * fps)`. The exceptions say so: transcript rows, `detect_silence` ranges and `ripple_delete_ranges` with `units: "seconds"` use seconds of the source file.
- `trackIndex` 0 is the top layer. Overlays, titles and captions go above the footage they cover; music and voice go on audio tracks.
- To lay music under a voice or a cutaway over footage, call `add_clips` without `trackIndex`: it uses a track with that range free or creates one (audio below, picture on top).
- A video with sound places a linked audio clip. Linked and grouped clips move, trim and delete together.
- "Make it 10% faster" or "at 1.1x" about a finished edit is one `change_speed` call (`factor: 1.1`): cuts, captions and sound stay in step and voices keep their pitch. Music already on the timeline is sped up with the rest: lay it afterwards, or set the music clip back to `speed: 1`. `set_clip_properties` `speed` is for a single clip: the clip keeps its place and length and shows more of its source.

## Cutting talking footage

1. `get_transcript` on the clip or source to learn what is said. Use `format: "text"` if you only need the content.
2. Choose takes from the transcript: when a line is repeated, keep the last complete take unless the user says otherwise.
3. `detect_silence` on each clip, then `ripple_delete_ranges` with the same `clipId` and `units: "seconds"`. A cut of spoken footage includes removing dead air unless the user asks to keep pauses.
4. Remove unwanted takes with `ripple_delete_ranges` as well, working from the end of the timeline towards the start so earlier positions stay valid.
5. Check two or three cut points with `inspect_timeline` and report what you removed and the new duration.

### How tight the cuts are

`detect_silence` only reports ranges; nothing is cut until you pass them on. How tight a cut should feel is the user's taste, so:

- If the user has a preset with silence settings, pass its id as `preset`. Otherwise use the defaults the first time and say what they do: how many pauses, how many seconds out of how many (`silentSeconds` of `ofSeconds`), and the settings from the result.
- Turn what the user says into settings and detect again before cutting:
  - "too choppy", "let it breathe": raise `paddingSeconds` (or only `keepAfterSpeechSeconds`), or raise `minSilenceSeconds` so short pauses stay.
  - "tighter": lower them.
  - "it cut into words" or "it missed pauses": the threshold is wrong for this recording. Try `thresholdDb: "auto"`, or move it by 5 dB (towards 0 cuts more, away from 0 cuts less).
  - "leave the beginning and end alone": `trimEdges: false`.
  - Clicks or breaths left as tiny islands between two cuts: `minSoundSeconds` around 0.2.
- When the user settles on settings they like, offer to save them in their preset (`silence`), so the next video starts from them.

`ripple_delete_ranges` keeps the rest of the edit in step: titles, overlays and sound effects on other tracks move with the cut, one that sat entirely on removed footage is removed and listed in `removedClipIds`, and a long clip spanning the cut, such as a music bed, is left as it is. Pass `otherTracks: "keep"` to touch only the footage. A track with its sync lock off never follows.

## Captions and titles

- Captions: pass `get_transcript` segments straight to `add_captions` as `rows`. If the transcript came from timeline clips, pass its `timelineOffsetSeconds` as `offsetSeconds`. Restyle a caption group by sending it again with its `captionGroupId` and `replaceGroup: true`.
- Titles and lower thirds: `add_texts`. Positions are fractions of the canvas (`transform.centerX`/`centerY`).
- `fontName` is a font installed on the user's Windows, such as "Georgia" or "Arial Bold"; `fonts` with `action: "list"` names them all. A font that is not installed is drawn in Segoe UI.
- When the font is the user's choice, do not ask them to pick from names. Call `fonts` with `action: "preview"`, three to six candidates and a real line of the video as `sample`, then tell the user where the image is and let them choose.
- A text has a soft shadow unless you pass `shadow: false`. `box` puts a solid box behind it that hugs the text: `{ color, opacity, paddingX, paddingY, radius }`, sizes in pixels. `outline` takes a colour. For dark text on a light box, turn the shadow off.
- If the user has a preset, name its text style (`preset` + `style`) instead of repeating fonts and colours.
- A caption you write yourself, such as a note or a comment, follows the tone of the scene. When people are joking, play along or stay out of it: do not correct or fact-check a joke.

## Sound

- `set_clip_properties` `volume` is linear gain: 1 is unchanged, 0.5 is about -6 dB, 0.25 about -12 dB, 2 is +6 dB, 4 is +12 dB (the limit is 8). Under speech, music usually sits well below the voice; follow the preset's rule if there is one.
- Do not set levels by guessing. `measure_loudness` on the speech clips tells how loud each one plays; bring the quiet ones up until the voices sit within about 2 LU of each other, measure again, and keep `peakDb` below -1. For music against a voice, measure both.
- Someone far from the microphone inside a longer clip: `split_clips` around their line and raise only that piece.
- `clean_audio` removes background noise and puts the cleaned track in place of the original.
- Fades: `fadeInFrames`/`fadeOutFrames`; anything more complex: `set_keyframes`.

## Presets

Presets hold the user's standards for a kind of video: format, named text styles, how tight dead-air cuts are, input and output folders, and editing rules in plain language.

- When the user names a preset or asks for "the usual style", call `presets` with `action: "apply"` and follow the returned rules for the rest of the conversation.
- `inputFiles` in the result are the newest recordings of the preset's input folder. If the user has not said which file to edit, show the first few and ask.
- `chooseFontFor` names the text styles whose font is chosen per video. Settle it with a `fonts` preview before adding text, then pass that `fontName` together with `preset` and `style`.
- A preset is a starting point. When the user wants this video different ("bigger captions here", "no music this time"), do it for this video and leave the preset alone. Change the preset only when they ask to.
- When the user states a standard worth keeping ("always put the title top-left in yellow"), offer to save it into a preset with `action: "save"`. Saving replaces the whole preset: read it with `get`, change it, then save.
- Never invent rules. A preset contains what the user decided.

## Speech model

Transcription runs locally and needs a model the user downloads once. If `get_transcript` reports that none is installed, show the user the options it lists and let them choose. Do not start a download they did not ask for. Then `speech_models` `download`, wait for `status` to report it complete, and transcribe again.

## Finishing

- `export_project` with `mode: "video"` renders the timeline and returns the output path when done. Say where the file is. With only a file name as `outputPath`, the video goes to the applied preset's output folder, or to the user's Videos folder.
- Summarise the edit in a few lines: what changed, the final duration, anything you were unsure about.
