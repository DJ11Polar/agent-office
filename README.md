# Agent Office

A cute 8-bit office where every AI terminal is a little person.

- **Hire** a person (Claude, ChatGPT, Gemini or Grok), pick a **room**, give them a task.
- They sit at a desk and type while they **work**.
- When they need you (a permission prompt, a question, a trust/login prompt) they walk to their room's red **NEED YOU** line.
- When they finish they walk to the green **DONE** lane. Click them to read what they did and give them more work.
- **Slash commands** work from the reply box: type `/` for an autocomplete list, or press **/ COMMANDS** to browse and pick. Shorthands: `/remote` = `/remote-control`, `/clear` on ChatGPT = `/new`. **/CLEAR** and **/REMOTE** are one-click buttons.
- **To-do list** to the right of the office, one per office (`~/agent-offices/<office>/todo.json`, mirrored to `TODO.md`). Add, check off, edit (double-click), delete, comment, and **assign a bot**: the bot gets the item pasted in as context, and your later comments are passed to it. Bots use `~/agent-offices/bin/todo` (`list`, `mine`, `show <id>`, `note <id> "…"`, `done <id>`).
- **Screenshots**: paste (or drop) images into the reply box, the hire task, or a to-do. They're saved to `~/agent-offices/<office>/screenshots/` and the path goes along so the bot opens it.
- **CLOSE AGENT ✕** (click twice) ends their terminal with a happy confetti pop.
- The **Library** has a book for every `.md` file in your workspace and room folders (plus your CLAUDE.md and Claude memory), labeled with its kind, title and a short summary. Click one to read it or open it in the editor.
- The **Secret Library** shelf holds your `.env` files. It shows the key names only; values stay hidden until you press REVEAL. MCP connections are a small pill next to the search box.

Each person is the real `claude` or `codex` CLI in its own terminal, so it uses your normal login, settings, MCP servers and full computer access.

## Run

```bash
npm install
npm start          # http://localhost:4777
```

## How it knows what each person is doing

- **Claude**: hooks passed with `--settings` (UserPromptSubmit / PreToolUse = working, Notification = needs you, Stop = done) call `bin/hook.js`, which reports to the server.
- **ChatGPT (Codex)**: `notify` reports when a turn finishes; pressing Enter marks them working; approval and trust prompts are spotted on screen.

## Gemini and Grok

Gemini and Grok people run their own CLI in a terminal: `gemini` ([Gemini CLI](https://github.com/google-gemini/gemini-cli), `npm install -g @google/gemini-cli`) and any Grok CLI that puts a `grok` command on your PATH. If yours lives somewhere else, set `AGENT_OFFICE_GEMINI_BIN` or `AGENT_OFFICE_GROK_BIN`.

These CLIs don't have Claude-style hooks, so their first message tells them to report their status themselves with a one-line `curl` to Agent Office (working / needs you / done). If one forgets, click them and read the terminal.

## Rooms

Rooms live in `data/rooms.json`: name, color, the folder people work in, and extra instructions added to every person in that room. Add more with **+ NEW ROOM**.

## Install the VS Code extension

```bash
cd extension
npx @vscode/vsce package        # builds agent-office-<version>.vsix
code --install-extension agent-office-*.vsix
```

Then open the command palette and run **Agent Office: Open**. Not sure what any of that means? Paste this repo's link into Claude Code and ask it to set this up and explain each step first.

## The folder setup (the part that matters)

Agent Office keeps one folder per part of your life in `~/agent-offices/`:

```
~/agent-offices/
  <office>/
    OFFICE.md        front door: what this office is and how work gets done here
    office.json      rooms, colors, project folders, instructions
    notes/           one topic per file; agents update these as they learn
    journal/         YYYY-MM-DD.md, written each time an agent finishes a task
    todo.json        your to-do list for this office
```

Every agent reads `OFFICE.md` and today's journal before it starts, and saves what it learned to `notes/` when it's done, so the next agent starts smarter than the last one.

**Secrets:** keep API keys in `.env` files inside your project folders. The Secret Library shows key names only. Never commit `.env` files.

Your name in agent prompts comes from your computer's username. Set `AGENT_OFFICE_OWNER` to change it.
