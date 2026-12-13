# Agent Office

A cute 8-bit office inside VS Code where every Claude, ChatGPT, Gemini or Grok terminal is a little person.

- **Hire** someone (Claude, ChatGPT, Gemini or Grok), pick a room, and give them a task. They get their own VS Code terminal.
- They sit at a desk and type while they work.
- When they need you, they walk to their room's pink **NEED YOU** corner and VS Code pops a notification.
- When they finish, they hop over to the **DONE** lane. Click them to read what they did.
- The **Library** has a book for every `.md` file in your workspace and room folders (plus your CLAUDE.md and Claude memory), labeled with its kind, title and a short summary. Click one to read it or open it in the editor.
- The **Secret Library** shelf holds your `.env` files. It shows the key names only; values stay hidden until you press REVEAL. MCP connections are a small pill next to the search box.

Open it with the status bar button or **Agent Office: Open the Office** in the command palette.

## Editing offices and rooms

- **✎ EDIT ROOMS** (top bar) edits the office you're looking at: office name, background, project folders and keywords, and every room's name, color, background, start folder, keywords and instructions. Reorder rooms with ▲▼, remove with ✕, add with **+ ADD ROOM**.
- Or edit the file: every office has `~/agent-offices/<office>/office.json`. Save it and the office redraws within ~2 seconds. A bad edit is ignored (you get a warning) and the last good version stays. A new folder `~/agent-offices/<id>/` with an `office.json` becomes a new office.
- Backgrounds: `sherwood`, `home`, `toybox`, `cafe`, `neon`, `lab`, `terminal`, `blueprint`, `monument`. A room's `background` overrides the office `style`.
- Room instructions go into the system prompt of people hired *after* the change. Tick **Tell agents already working** when saving to also send the new instructions to people already in that room.

## Announcements

**📣 ANNOUNCE** sends one prompt to everyone in a room, the whole office, or every office. People waiting on a permission prompt get it right after you answer them. Saved prompts (like "Save context to .md") are one click; they live in `~/agent-offices/prompts.json`. Fill-ins replaced per agent: `{name}` `{office}` `{room}` `{notes}` `{officeMd}` `{journal}` `{today}`.
