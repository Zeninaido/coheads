# Coheads

[日本語](README.md)

> **Work in progress.** We plan the official release at milestone M3; until then the design will change. **Please do not use it for real work yet.** To try it, use the demo data or documents made for testing.

Coheads turns your decisions and their history into one shared head that any AI can use. You can share it with your team too.

![Before the AI writes, give it the decisions that are current. Documents keep old values, but from decisions with an approval date and validity the AI receives the current value and a "not current" note](docs/images/how-it-works.en.png)

## The problem it solves

Ask an AI to write a quote email and it may use a price from an old proposal or email. Old documents stay around, and nothing in them tells you which decision is current.

Coheads records decisions **with the date they were approved and the period they apply to**, and gives the AI the decisions that are current before it writes. Old values in your documents get a "not current" note, and pending or open items are not treated as settled. Ideas, lessons and the gist of documents can be jotted down in one line, with no approval, and found later by meaning, even in different words. Anything a later decision has made out of date comes back marked "old".

## Technical highlights

- **An MCP server that installs without a terminal.** The server is written in TypeScript ([MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk)) and shipped as a single Claude Desktop extension (`.mcpb`). A plugin with skills and hooks covers Cowork and Claude Code.
- **A decision ledger that never deletes.** Decisions move from candidate to approved to expired, and a replaced decision stays with the date it expired. So it can answer "what was it before?" and "when did it change?". The AI only proposes candidates; a person approves them on an approval page served on their own computer.
- **Search that runs entirely on your computer.** The database is PostgreSQL running in WebAssembly ([PGlite](https://github.com/electric-sql/pglite)). The model for search by meaning (multilingual-e5-small) runs on onnxruntime's WebAssembly build, so the package has no native binaries and is the same for Mac and Windows. On 30 Japanese questions that mostly paraphrase the documents, adding meaning to word search raised correct first hits from 13 to 19 and top-3 hits from 24 to 28 ([eval/search](eval/search/README.md), Japanese).
- **AI behavior is measured over repeated runs.** 18 scenes (for example, "does it write with an old price?") are run a fixed number of times each, with realistic decoys in place (old emails, drive files, past chats), and each version gets a pass or fail ([eval/behavior](eval/behavior/README.md), results per version in `eval/behavior/results/`, Japanese).
- **Compared with other tools, including where it is not needed.** Asked the same questions as AI memory and CLAUDE.md, only Coheads could say what an overturned decision used to be and when it changed; for code procedures, a plain file was enough, and that is written down too ([comparison](docs/verification/memory-comparison/README.md), Japanese).
- **Design changes are recorded.** Every change to the spec gets an SC number with what changed, why, and what it was based on ([docs/spec-changes.md](docs/spec-changes.md), Japanese). CI runs on Ubuntu and Windows.

## Overview

- Works with: Claude Desktop (chat, Cowork) and Claude Code. ChatGPT (local folder threads), Cursor and Gemini CLI connect with one button on the approval page; for a regular ChatGPT chat, paste a summary from the approval page.
- Setup: install one Claude Desktop extension, then choose a documents folder and your name. No terminal needed.
- Data: stays on your computer. The small model used for search by meaning (about 120 MB) is downloaded from Hugging Face the first time it is used (nothing is sent). For a team, the decision records live in a shared folder (Google Drive and the like).
- Made by Hiroto Koshikoku (WalkOn, 株式会社銭内堂). Licensed under Apache-2.0.

## What it does today

- **Jot it down, find it by meaning.** Save an idea, a lesson or the gist of a document in one line, with no approval. Ask "did I write something about this?" and it searches by meaning, even in different words. Notes made out of date by a later decision come back marked "old", together with the current decision.
- **Checks your decisions before the AI writes.** When you ask for a quote or an email, the AI first looks up the prices and other decisions your team approved and writes with them. It does not present old values or open items as settled.
- **Tells you the history.** Ask "how did things go with Company A so far?" and it answers with decisions and documents in date order. Useful for hand-overs.
- **Points out documents that disagree.** When documents disagree on an amount (price, maintenance fee, setup fee and expenses, each on its own) or on a delivery date or working days, the AI asks which one to use before writing to a client.
- **People approve decisions.** The AI only proposes candidates, one decision each. A newer document whose value differs from the approved one also becomes a candidate. People approve or reject them on an approval page that opens on your own computer, one by one or all at once.
- **The approval page also lets you** see pending and current decisions (and end one from a chosen date without replacing it), keep and search notes without going through the AI (and raise one as a candidate decision), choose who may approve, copy a ready-to-paste summary for other AIs (ChatGPT and so on), connect other AIs on this computer (ChatGPT, Cursor, Gemini CLI) with one button, see what was recently given to the AI, check for a new version, and find how to stop using it and delete its data from this computer.
- **Use it as a team.** When everyone chooses the same shared folder, a decision one person approves reaches everyone's AI.

## What it cannot do yet

- Connect directly from a regular ChatGPT chat (desktop app or web). For now, paste the summary from "Paste into other AIs" on the approval page. It does work in the ChatGPT app's local threads (Codex), connected from "Use from other AIs" on the approval page ([#21](../../issues/21)).
- Update itself. The approval page tells you when a new version is out; open the new file to reinstall.
- Connect to an in-house RAG or a server.

## What we have not checked

- **Windows on a real machine.** We test on Mac. On Windows we have only checked, in CI (GitHub Actions), that the package starts, reads documents and serves the approval page ([#7](../../issues/7)).
- That team decisions arrive over a real sync service such as Google Drive (checked on the same folder only).
- That Cowork can reach the approval page on your computer ([#6](../../issues/6)).
- AI behavior is checked a fixed number of times per scene ([eval/behavior](eval/behavior/README.md)). We cannot promise it behaves the same every time.

## Try it

1. Download `coheads.mcpb` from [Releases](../../releases), double-click it and press "Install".
2. In the settings, choose a documents folder. Each folder inside it becomes one project (for example `A社/`, `B社/`). Leave it empty to try the fictional demo data.
3. For a team, create one Claude project and paste the [project instructions](docs/setup/project-instructions.md) (Japanese). Chats in that project are where the AI is connected to the team's decisions.
4. To use it in Cowork or Claude Code too, also install the plugin `coheads-plugin.zip`.

The AI can propose decisions during a conversation. People approve them on the approval page (http://127.0.0.1:4319/), which only opens on your own computer.

## Development

Principles and workflow are in [CLAUDE.md](CLAUDE.md) and [docs/development.md](docs/development.md) (Japanese).

```bash
cd core && bun install
bun run test            # automated tests
bun run build           # builds the extension and plugin into dist/
bun run eval --dry      # checks the behavior-eval files (no cost)
```
