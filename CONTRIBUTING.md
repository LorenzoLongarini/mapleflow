# Contributing

Bug reports, ideas and pull requests are all welcome. Thank you for taking the time.

## Reporting a bug

Open an [issue](https://github.com/LorenzoLongarini/mapleflow/issues/new/choose) and say what you did, what you expected and what happened. For anything about preview or export, the kind of media matters: codec, resolution and frame rate.

## Working on the code

You need Windows 10 or 11 and Node.js 22 or newer.

```powershell
git clone https://github.com/LorenzoLongarini/mapleflow.git
cd mapleflow
npm install
npm run vendor   # downloads the whisper.cpp and DeepFilterNet runtimes
npm start        # builds and opens the editor
```

Before opening a pull request:

```powershell
npm run lint
npm test
```

`npm test` compiles the TypeScript and runs every test; several of them render real video with FFmpeg, so the run takes about a minute. If you touched the front end, also run `npm run smoke`: it opens the editor in a hidden Electron window and drives it through a full editing session.

## How the code is laid out

| Folder | What lives there |
|---|---|
| `src/core` | Project format, timeline maths and paths. No I/O beyond reading and writing a project. |
| `src/app` | The editor session (every edit goes through it), settings, credentials and presets. |
| `src/media` | FFmpeg preview and export, transcription, noise cleanup, silence detection. |
| `src/mcp` | The MCP server: tools, prompts and the stdio and HTTP transports. |
| `src/ui` | The local HTTP server and the editor front end (plain ES modules, no bundler). |
| `src/desktop` | The Electron shell. |
| `skills/mapleflow` | The skill that teaches an assistant how to edit with the tools. |
| `test` | `node:test` suites, one per area. |

An edit made in the window and an edit made by an assistant run the same `EditorSession` method. A new editing feature therefore starts there, gets a test, and is then exposed in the UI, as an MCP tool, or both.

## Releasing

Releases are built by GitHub Actions when a version tag is pushed:

```powershell
npm version patch   # or minor / major: bumps package.json and creates the tag
git push --follow-tags
```

The workflow runs the tests, builds the installer and publishes it with checksums on the Releases page.
