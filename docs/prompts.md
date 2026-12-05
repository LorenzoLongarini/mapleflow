# Example prompts

MapleFlow is edited by asking. A short request is enough for a small job; for a whole video, a request with the same few parts every time gives steadier results. This page has a template you can copy and four filled-in examples.

The examples assume a [preset](mcp.md#presets) for each kind of video. A preset holds your style and your editing rules, so the prompt only has to say what is different about this video. Without a preset, add your rules to the prompt in plain sentences.

## Short requests

For one change, say what you want and where:

> Cut the dead air from the interview clip and add captions.

> Put the title "Chapter one" on the first three seconds, then export.

> The music is too loud under the voice between 0:40 and 1:10. Lower it there.

> Make the whole edit 10% faster, but keep the music at its normal speed.

## A template for a whole video

Replace the parts in `<…>`. Where a field offers values separated by `|`, keep one. Leave "you choose" on anything you do not care about.

```text
Edit this video with MapleFlow, following the preset below. Where a field says
"you choose" or is empty, decide and tell me what you chose.

KIND: <what sort of video this is>
PRESET: <preset name | none>
SUBJECT: <what the video is about>

MATERIAL
- Footage: <path to a file or a folder>
- Music: <path to a file | suggest some | none>
- References: <a finished video to take as a model | none>

CONTEXT
- Who is in it: <names and who they are | nobody in particular>
- What happens: <the day, the route, the topic>
- Good to know: <running jokes, nicknames, things not meant seriously>
- Must stay: <scenes that have to be in | nothing in particular>
- Must be hidden: <names or words to mute | nothing>

CHOICES
- Length: <as in the preset | a value>
- Episodes: <one | propose a split | you choose>
- Font: <a name | show me 3-4 with a preview | you choose>
- Mood of the music: <calm, upbeat, tied to the place…>
- Ending: <a closing line | the last shot alone | you choose>

MODE: <ask me | on your own>

DELIVERY
- Folder: <path>
- Files: <video | video + .srt | video + .srt + title and description>

Before you deliver, check the exported file yourself: a frame every ten
seconds, every text at full size, the first and last shot, and the loudness.
Fix what you find and export again. Then tell me the length, the font, the
music with its credits, what you removed and why, and what you could not check.
```

### What the fields are for

| Field | Why it helps |
|---|---|
| Footage | A file or a folder. MapleFlow reads the footage where it is; it is not copied or changed. |
| Music | If you ask for suggestions, say where you publish, so the assistant looks for music you are allowed to use there. |
| Who is in it, Good to know | The assistant only has the transcript. Two lines here keep it from taking a joke for a fact. |
| Must stay | The moments you remember and want, so they are not cut for length. |
| Must be hidden | Words to mute in the sound. Ask for them to be left out of titles and descriptions too. If you want a beep instead of silence, give the assistant a short tone file to lay over the word. |
| Font | "Show me 3-4" gets you a picture of one of your own lines in each font. |
| Mode | `ask me`: the assistant proposes the split, the font, the music and the ending before it cuts, and asks when unsure. `on your own`: it decides, marks every choice as provisional, and puts its questions at the end. |

## Examples

### A talking-head short

```text
Edit this video with MapleFlow, following the preset below. Where a field says
"you choose" or is empty, decide and tell me what you chose.

KIND: vertical short, one person talking to the camera
PRESET: shorts
SUBJECT: three mistakes people make when repotting a plant

MATERIAL
- Footage: C:\Users\me\Videos\Recordings\repotting.mp4
- Music: C:\Users\me\Music\soft-loop.mp3
- References: none

CONTEXT
- Who is in it: me
- What happens: one take with several restarts
- Good to know: when I repeat a sentence, the last take is not always the best
- Must stay: the line about drainage holes
- Must be hidden: nothing

CHOICES
- Length: under 60 seconds
- Episodes: one
- Font: as in the preset
- Mood of the music: the file above, low under the voice
- Ending: the last sentence, no card

MODE: on your own

DELIVERY
- Folder: C:\Users\me\Videos\Finished
- Files: video

Before you deliver, check the exported file yourself: a frame every ten
seconds, every text at full size, the first and last shot, and the loudness.
Fix what you find and export again. Then tell me the length, the font, the
music with its credits, what you removed and why, and what you could not check.
```

### A travel vlog with speech

```text
Edit this video with MapleFlow, following the preset below. Where a field says
"you choose" or is empty, decide and tell me what you chose.

KIND: travel vlog, horizontal, people talking
PRESET: travel-vlog
SUBJECT: a long weekend in Lisbon

MATERIAL
- Footage: C:\Users\me\Videos\Lisbon
- Music: suggest some; it must be free to publish on YouTube
- References: none

CONTEXT
- Who is in it: me, Anna and Tom (old friends)
- What happens: day 1 Alfama and the castle, day 2 Belém, day 3 Sintra
- Good to know: Tom pretends to be a tour guide and makes facts up
- Must stay: the tram ride, the pastry tasting
- Must be hidden: nothing

CHOICES
- Length: 3 to 5 minutes per episode
- Episodes: propose a split
- Font: show me 3-4 with a preview
- Mood of the music: warm, acoustic, tied to the place
- Ending: you choose

MODE: ask me

DELIVERY
- Folder: C:\Users\me\Videos\Finished\Lisbon
- Files: video + title and description

Before you deliver, check the exported file yourself: a frame every ten
seconds, every text at full size, the first and last shot, and the loudness.
Fix what you find and export again. Then tell me the length, the font, the
music with its credits, what you removed and why, and what you could not check.

Finish and check episode 1 completely before you start the others.
```

### A vlog without speech

```text
Edit this video with MapleFlow, following the preset below. Where a field says
"you choose" or is empty, decide and tell me what you chose.

KIND: silent vlog: ambient sound, music and short captions, nobody talking
PRESET: silent-vlog
SUBJECT: two days hiking in the Dolomites

MATERIAL
- Footage: C:\Users\me\Videos\Dolomites
- Music: suggest some; it must be free to publish on YouTube
- References: C:\Users\me\Videos\Finished\Norway - Silent Vlog.mp4

CONTEXT
- Who is in it: me and two friends, seen from behind or far away
- What happens: day 1 the lake and the hut, day 2 the ridge and the way down
- Good to know: if you are not sure what a place is called, leave the name out
- Must stay: the sunrise at the hut
- Must be hidden: nothing

CHOICES
- Length: 3 to 5 minutes
- Episodes: one
- Font: you choose
- Mood of the music: calm, wide, no vocals
- Ending: the last shot alone

MODE: on your own

DELIVERY
- Folder: C:\Users\me\Videos\Finished\Dolomites
- Files: video + .srt + title and description

Before you deliver, check the exported file yourself: a frame every ten
seconds, every text at full size, the first and last shot, and the loudness.
Fix what you find and export again. Then tell me the length, the font, the
music with its credits, what you removed and why, and what you could not check.

Do not show the same view twice, and give every cut a reason.
```

### Corrections after watching a render

Write them in the same conversation that made the video, so the assistant still has the transcript and the project.

```text
I watched the video. Make it again with these corrections.

VIDEO: Lisbon - Day 1.mp4

AT A GIVEN TIME
- 0:42: the cut comes before the punchline → keep the clip until the laugh
- 1:55: the voice is hard to hear → clean that stretch and bring it up
- 2:30: the caption explains the joke → remove it

IN GENERAL
- The first minute is slow: fewer views, more people and action
- The music is too lively for the evening scenes

EXAMPLES, NOT FAULTS
- nothing

MAKE IT A RULE
- Never cut an action before it ends: update the travel-vlog preset

DELIVERY
- Name: add "v2", do not replace the first file

Do not start again from the same selection of shots. Tell me what you changed,
point by point, with the time in the new render, and what you could not improve.
```

A time for each correction matters most: "some cuts feel wrong" leaves the assistant guessing which ones, while two or three exact times show it what you mean.

## Things worth adding when they apply

```text
Captions one word at a time.
```

```text
Also export a version 10% faster, with the music at its normal speed.
```
