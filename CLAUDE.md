# rosetta_wayfinder

Wayfinder is the **knowledge guide** of the Rosetta platform — the UI / query layer that will let
humans and AI ask questions of organizational memory and get evidence-backed answers.

## Status: active development

Wayfinder is the local-first desktop app defined in
[PRD-0010](../rosetta_docs/product/PRD-0010-wayfinder-local-app.md) — the delivery
surface for non-engineers (PMs, product owners, and other stakeholders).

Critical path: app shell → Claude AI → org knowledge query.

The experimental **Local Ready Room** is a separate browser and Node entry
point (`bun run ready-room`, see README). Keep inference on the dedicated
cloud-disabled Ollama process, chat data outside git, and the private
profile out of the client bundle. A normal send opens the next draft
immediately, while the reply is thinking and while it is streaming. Send
that text manually after generation finishes or stops. Nothing is queued.
Stop, an error, and completion keep the draft. Link preflight or
confirmation may keep the submitted message in place until generation
starts. Switching chats discards drafts. The UI accepts up to four PNG,
JPEG, or WebP images by paste, drop, or **Add screenshot** (16 MiB source,
re-encoded to a 1,600px JPEG of at most 3 MiB). Pasted macOS paths attach only after
**Attach** or **Attach all**, and only for a regular, non-hidden,
non-symlink image file under `~/Desktop`, `~/Downloads`, `~/Documents`, or
`~/Pictures`. A path is not a screenshot until it is attached. Arbitrary
files are not attached. A pasted path attaches a local screenshot image
only. The server stores SHA-256 digests of the prepared JPEG, not the
bytes, and does not keep images while a link choice is open. Exact
reattachments match those digests to earlier completed turns in the same
chat. The model is told which 1-based current screenshot repeats, even when
that discussion is omitted. This is not semantic detection, and no exact
match is not proof of new information. No pixels are saved. Other images
require a reattach. **Check up to 3** public HTTPS URLs. Nothing is
fetched until Send. A checked link in the current message is read then.
If none are checked, **Read and send** approves the offered pages and
**Send without fetching** continues with no read. Manual checks use the
same prechecks, and at most three public HTTPS URLs are fetched.
The local model may request `read_page`; that request does not fetch, save,
or open the network until the user chooses **Read and send**. Those reads
are replayed as tool results and count toward history space. Direct and
manual choices stay quoted excerpts. Only URLs from the
current user message, or from the last three completed user messages in
that chat, are eligible. Assistant text, page excerpts, and pinned context
are not. Follow-ups reuse saved excerpts and do not refetch on their own.
Approved URLs may be static HTML or text, including JSON, XML, CSV, and
Markdown. PDFs use PDFKit, and image URLs use the same macOS helper,
`.ready-room/read-document`, with offline Vision OCR for scans and image
text. `build:room` compiles that helper with `/usr/bin/swiftc` from the
Xcode command line tools. HTML and text reads still work when it is
missing. PDF and image reads need macOS and the helper. Redirects, logins,
JavaScript, and arbitrary binary are not read. A PDF or image can be up to
12 MiB. HTML or text can be up to 2 MiB. The excerpt keeps at most 80
pages and 22,000 UTF-8 bytes, less when the remaining budget is
smaller, and OCR covers at most 20 pages. Page markers stay in the excerpt
text. File bytes are not written into the chat. The context window is
24,576 tokens, and older turns are omitted conservatively. While a page is
read, and on the saved excerpt before it is expanded, the UI shows format,
total page count, and truncation, and names any OCR pages. OCR can miss or
misread text. The system message states the actual image and source counts
and which 1-based current screenshots exactly repeat, including when the
Addi profile is off. The profile hash covers the profile text alone. The
room does not open a Chronicle or use the desktop Claude transport.

## What Wayfinder Is

A local-first Tauri desktop app that gives anyone the same knowledge capture, contribution, and query
capabilities engineers get through Chronicle + Claude Code:

- **Bundled git** (libgit2 via the `git2` Rust crate) as an invisible persistence/ledger layer — the
  user never sees git; every note save is a commit, every sync a push.
- **Claude API** — model calls go through Anthropic's Messages API. The API key stays in the native
  process (never in the webview).
- **Org knowledge query** — evidence-backed answers over the org repo (PRDs, artifacts, chronicles).

## Dependency

Wayfinder is a **consumer** of Chronicle. Chronicle is the source of truth; Wayfinder consumes its
structured knowledge (same chronicle format, same queue format) and does not own or duplicate it.

## Architecture & Conventions

- **App shell:** Tauri 2.x — Rust backend (git ops, Claude HTTP, filesystem) + React/TypeScript frontend (UI only).
- Follow the Rosetta architecture on the TypeScript side: Handler / Service / Repository +
  InversifyJS (see workspace architecture rules).
- Follow the standard Rosetta git workflow, Conventional Commits, and code style (workspace root `CLAUDE.md`).
  Default: `f/` / `b/` topic branches + PR — no commits on `main` unless a human authorizes a
  documented exception. Husky enforces Conventional Commits.

> Chronicle is the memory. Wayfinder is the guide.
