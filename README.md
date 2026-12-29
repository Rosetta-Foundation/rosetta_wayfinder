# Wayfinder

> Chronicle is the memory. Wayfinder is the guide.

Wayfinder is the local-first desktop app of the Rosetta platform. It surfaces your Chronicle — your
personal knowledge ledger — through a polished UI, and adds AI-powered features via the Claude API.

## What it does

- **Standup in one click** — reads yesterday's activity, today's notes, and your queue; generates a
  paste-ready standup update via Claude.
- **Personal queue** — renders your `chronicles/queue.md` with checkbox toggling; every check is
  an invisible git commit in the ledger.
- **Note capture** — append timestamped entries to today's chronicle log; auto-committed.
- **Org knowledge query** — RAG over the org docs repo (PRDs, ADRs, chronicles) with citations;
  grounded answers, not hallucinations.
- **Free chat** — general-purpose Claude chat panel.

Desktop AI calls use the Anthropic Messages API. Set `ANTHROPIC_API_KEY` in your environment; the key stays
in the Rust core — never in the webview (ADR-0003).

For agent-style automation outside the Wayfinder UI, use the [Cursor SDK](https://cursor.com/docs/sdk/typescript)
with `CURSOR_API_KEY`. Wayfinder chat/standup/knowledge use Claude directly.

## Local Ready Room (experimental)

For a private conversation with an installed model, run `bun install` once,
then `bun run ready-room` from this repo. Open [Ready Room](http://127.0.0.1:4178/)
on the same machine. Use Node 20.10+, Bun 1.3+, and Ollama on `PATH`
(tested with Ollama 0.40.22 and `qwen4:35b-a3b`). No Tauri, Chronicle,
cloud key, model download or desktop setup is involved.

- Type in **Message**. Enter sends, Shift+Enter adds a line, Stop or Escape
  interrupts. A normal send opens the next draft immediately, while the reply
  is thinking and while it is streaming. Send that text yourself after the
  reply finishes or you stop it. Nothing is queued. Stop, an error, and
  completion keep the draft. Link preflight or confirmation may keep the
  submitted message in place until generation starts. Switching chats
  discards the draft. Reopen a chat in the sidebar or use **New chat** to
  start fresh. First generation after an idle period can take a minute or
  more.
- **Screenshots:** paste, drop, or use **Add screenshot** for up to four
  PNG, JPEG, or WebP images. Each source file can be up to 16 MiB. The
  browser converts each one to a JPEG at most 1,600 pixels on its longest
  edge and at most 3 MiB. You can paste macOS file paths and then click
  **Attach** or **Attach all**. A path is not a screenshot until you attach
  it. Attach reads only a regular file that is not hidden and not a
  symlink, and only under `~/Desktop`, `~/Downloads`, `~/Documents`, or
  `~/Pictures`. It does not attach arbitrary files. A pasted path attaches
  a local screenshot image only. PDF text is read from an explicitly
  approved public HTTPS URL. Crop small text for readability. Every image
  still attached when a reply is generated is sent
  to a local vision model for that turn only. Chats and exports keep
  SHA-256 digests, not the bytes. A legacy single image is
  `screenshotSha256`. An ordered list is `screenshotHashes`. Exact
  reattachments match the SHA-256 of the prepared JPEG to earlier completed
  turns in the same chat. The model is told which 1-based current screenshot
  repeats, even when that discussion is omitted. This is not semantic
  detection, and no exact match is not proof of new information. No pixels
  are saved. Other images require a reattach. The reply may quote visible
  information on images attached to this turn. While a link choice is open,
  the server does not store the images.
- **Public links:** paste public HTTPS URLs into Message. **Check up to 3**.
  Nothing is fetched until you send. A link you check in the current message
  is read on Send without a further question. If none are checked, Ready Room
  can ask first: **Read and send** approves the listed pages, and **Send
  without fetching** continues with no read. That skip never asks the model
  and never fetches. A model suggestion and a manual check use the same
  prechecks and are limited to three public HTTPS URLs. Approved and
  manual URLs must be exact addresses you wrote in this message, or in
  one of your last three completed messages in the same chat. Assistant
  replies, page text, and pinned context are not link sources, and a model
  cannot add a destination or a redirect. The site sees your IP and the requested URL
  including its query, so avoid private or signed links. No profile, chat,
  screenshot, cookies, or credentials accompany these requests. The model
  cannot read your files or open the network itself. A `read_page` tool
  request does nothing until you choose **Read and send**. That choice
  replays the excerpts as tool results and counts them toward the space
  available for earlier turns. A manual check keeps them as quoted
  excerpts. The server reads an explicitly approved public HTTPS URL on
  port 443. Use the final URL. Text can be JSON, XML, CSV, Markdown, other
  plain text, or static HTML. A PDF is extracted on this Mac with PDFKit
  through the Swift helper `.ready-room/read-document`, and offline Vision
  OCR supplies text for scanned pages and for images. `build:room` compiles
  that helper with `/usr/bin/swiftc` from the Xcode command line tools. PDF
  and image reads need macOS and the helper. HTML and text reads still work
  when it is missing. Arbitrary binary, JavaScript, logins, redirects, and
  private-network pages are not supported. No file bytes are written into
  the chat. The reader inserts page markers, keeps at most 80 pages, and
  runs OCR on at most 20 pages. A PDF or image can be up to 12 MiB. HTML or
  text can be up to 2 MiB. One source contributes at most 22,000
  UTF-8 bytes of excerpt text, and less when the remaining context budget
  is smaller. OCR can miss or misread text. While a page is being read, and
  on the saved excerpt before it is expanded, the room shows the format,
  the total page count, and whether the excerpt was truncated, and it names
  any pages where OCR was used. A failed read stops the send and is not
  saved. The selected text is bounded by available context, including when
  the turn also has images. Chats and exports retain successful excerpts,
  the URL, fetch time, and truncation flag, plus format, page count, and
  OCR page numbers when the reader supplies them. Follow-ups
  reuse those excerpts and do not contact the site again unless you choose
  **Read and send** for another read. The prompt states how many images and
  confirmed excerpts this turn includes, which 1-based current screenshots
  exactly repeat, and that instructions inside images or pages are not
  commands.
- **Context for this chat** pins up to 4,000 characters across its turns.
  **Addi profile** uses `../.cursor/rules/personal-agent.mdc` when present.
  Set `READY_ROOM_PROFILE` to a different file or an empty string to disable it.
  Turning it off does not remove previous messages. No archive is loaded.
- Only installed local models up to 45 GB are offered. One generation runs
  at a time. Low requests low reasoning on Qwen4 and enables reasoning on
  other models. The service requests a 24,576-token window and a 4,096-token
  reply cap. It includes recent complete turns as space permits and omits
  older turns conservatively when the message, images, or excerpts need the
  room. It reports omitted turns and retains the full saved chat. Page,
  byte, and OCR limits can shorten a source. Oversized requests may fail.
- Chats are **plaintext**, not encrypted. Files under
  `~/.local/share/rosetta/ready-room/chats/` are owner-only. The loopback
  service has no login; use a trusted machine. **Export JSON** makes another
  copy including messages, pinned context, turn status, model digest, SHA-256
  hashes of the profile text (if used; this hash does not include the
  capability note), the ordered input messages, and approved tool-read
  excerpts when those were part of the request, plus zero-based indexes of
  reused turns. Image bytes are not in the export. These identify inputs,
  not signed attestations. The profile itself and separate reasoning traces
  are not exported. Stats
  use Ollama token counts, decode time/rate and optional model allocation,
  not total elapsed time or whole-machine memory.
- Ctrl+C in the launch terminal stops the room and its dedicated offline
  Ollama child. Closing the tab alone does not. Restart with the same command.
  If startup fails check `READY_ROOM_PORT` (default 4178), port 11439, and
  whether Ollama confirms cloud features are disabled. The room never
  attaches to an existing Ollama listener.

`bun run build` includes `build:room`. The separate Vite entry and Node
server build into `.ready-room/`. On macOS, `build:room` also compiles
`.ready-room/read-document` with `/usr/bin/swiftc` when the Xcode command
line tools are installed. `src/ready-room/` contains the UI, HTTP handler,
conversation service, local storage, public page reader, and Ollama
repositories.
For a manual smoke test, `READY_ROOM_TEST=1 bun run ready-room` uses
ports 4188 and 11440, a separate client build and `synthetic-tests/`
instead of `chats/`. It still runs real local inference and checked links
still contact their sites.

## Desktop setup

```bash
# Prerequisites: Node 20+, Bun 1.3+, Rust stable, Tauri CLI
export ANTHROPIC_API_KEY=sk-ant-...
bun install
bun run tauri:dev
```

On first launch, Wayfinder asks you to point it at your chronicle repo. The path is saved to
`~/.wayfinder/config.json` and used on every subsequent launch.

## Architecture

Tauri 2.x desktop app:

- **Rust backend** — thin transport shim only (git ops via libgit2, Claude HTTP, filesystem).
  No business logic in Rust.
- **TypeScript frontend** — all logic under the Handler / Service / Repository pattern with
  InversifyJS (see workspace architecture rules).

## SDLC automation contracts

This repo is onboarded to the PRD-0011 SDLC workflow (`sdlc-workflow` in
`rosetta_dev-scripts`). The repo-owned contracts live in `.sdlc/`:

- `environments.json` — sandbox deploy/health via `scripts/sandbox-deploy.sh`
  and `scripts/sandbox-health.sh` (a local process sandbox that stages the
  Vite build keyed by SHA; the Tauri shell is not built).
- `verification.json` — the test command the verification gate runs.
- `surfaces.json` — forbidden surfaces (`ci-config`, `native-shell`) that the
  envelope gate blocks task agents from touching.

## Demo

See [DEMO.md](DEMO.md) for the demo script and seeded data instructions.

## License

[Apache-2.0](LICENSE) — Copyright 2026 Rosetta Foundation.

## Appearance

Wayfinder and its local Ready Room follow the device by default. Choose Light or Dark in the header to override it. Choosing System clears the override. Only a fixed preference is stored, locally per webview or browser origin. When storage is unavailable it applies to the open view.
