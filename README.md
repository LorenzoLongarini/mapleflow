<p align="center">
  <img src="assets/MapleFlowIcon.png" width="96" alt="MapleFlow" />
</p>

<h1 align="center">MapleFlow</h1>

<p align="center">
  A video editor for Windows that you can also hand to an AI assistant.
</p>

<p align="center">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows11&logoColor=white" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-42-47848F?logo=electron&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" />
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22-5FA04E?logo=nodedotjs&logoColor=white" />
  <img alt="FFmpeg" src="https://img.shields.io/badge/FFmpeg-render-007808?logo=ffmpeg&logoColor=white" />
  <img alt="MCP" src="https://img.shields.io/badge/MCP-server-D97757" />
  <img alt="whisper.cpp" src="https://img.shields.io/badge/whisper.cpp-local%20speech-444444" />
  <a href="LICENSE"><img alt="License: GPL-3.0" src="https://img.shields.io/badge/License-GPL--3.0-blue" /></a>
</p>

![The MapleFlow editor](docs/images/editor.png)

MapleFlow is my own take, for Windows, on the idea behind [Palmier Pro](https://github.com/palmier-io/palmier-pro): a real timeline editor that an assistant such as Claude or Codex can operate through [MCP](https://modelcontextprotocol.io). You can cut by hand, ask the assistant to do the rough cut, or do both on the same project at once. It is an independent project, written from scratch, and not affiliated with Palmier.

Everything runs on your computer: editing, export, transcription and noise cleanup.

## What it does

- **Timeline editing**: video, audio, image and text tracks, trimming (normal, ripple, roll, slip), splits, groups, fades, transitions, keyframes, crop, blur and colour.
- **Captions and audio**: local speech-to-text with whisper.cpp, captions from the transcript, noise cleanup with DeepFilterNet, automatic detection of pauses.
- **Export**: MP4 through FFmpeg, plus XML and FCPXML for other editors.
- **An assistant in the loop**: 36 MCP tools cover what the window does. If the editor is open, you watch every edit land on your timeline.
- **Presets**: save your standards for a kind of video (format, text styles, how tight the cuts are, editing rules) and have the assistant apply them every time.

![Editing with the inspector](docs/images/inspector.png)

## Install

Download the latest installer from [Releases](https://github.com/LorenzoLongarini/mapleflow/releases) and run it. The installer is not code-signed yet, so Windows SmartScreen asks for confirmation: choose **More info**, then **Run anyway**.

No speech model is bundled. The first time you need a transcript, pick one in the speech model manager, or let your assistant show you the options. The recommended model is about 550 MB.

## Use it with Claude or Codex

With MapleFlow open, connect your assistant to the running editor:

```powershell
claude mcp add --transport http --scope user mapleflow http://127.0.0.1:19789/mcp
```

Then just ask:

> Cut the dead air from the interview clip and add captions.

> Put the title "Chapter one" on the first three seconds, then export.

If you run MapleFlow from source, `npm run mcp:install` registers the server with Claude Code and Codex and installs the MapleFlow skill, which teaches the assistant the editing workflow. That setup also works with the editor closed.

### Presets

A preset stores how you want a kind of video to look and be edited. Create one from the chat:

```text
/mcp__mapleflow__new_preset
```

The assistant asks about format, text styles, how tight you like dead air cut and your editing rules, then saves the preset. Afterwards, "use my tutorial preset" is enough. Presets are plain JSON files in `%LOCALAPPDATA%\MapleFlow\presets`, so you can edit or share them.

## Build from source

You need Windows 10 or 11 and Node.js 22 or newer.

```powershell
git clone https://github.com/LorenzoLongarini/mapleflow.git
cd mapleflow
npm install
npm run vendor   # downloads the whisper.cpp and DeepFilterNet runtimes
npm start        # opens the editor
```

| Command | What it does |
|---|---|
| `npm start` | Build and open the editor |
| `npm test` | Run the test suite |
| `npm run smoke` | Drive the real editor window end to end |
| `npm run mcp:install` | Register the MCP server and the skill with Claude Code and Codex |
| `npm run dist` | Build the Windows installer into `release/` |

## Contributing

If you find a bug or have an idea, please [open an issue](https://github.com/LorenzoLongarini/mapleflow/issues/new/choose). Thank you: every report makes the editor better. Pull requests are welcome too; [CONTRIBUTING.md](CONTRIBUTING.md) explains how the code is organised.

If MapleFlow saves you some editing time and you feel like it:

<a href="https://www.buymeacoffee.com/lollino"><img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-FFDD00?logo=buymeacoffee&logoColor=black" alt="Buy me a coffee" /></a>

## Credits

- [Palmier Pro](https://github.com/palmier-io/palmier-pro), for the idea of an editor built for assistants.
- [FFmpeg](https://ffmpeg.org), [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet) do the heavy lifting.
- Interface sounds by [Kenney](https://kenney.nl) (CC0).

## License

[GPL-3.0](LICENSE)
