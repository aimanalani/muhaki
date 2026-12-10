# Muhaki · المحاكي

[العربية](README.ar.md)

A live page that runs beside your Claude Code session. It shows the files, the code as it changes, the running result, and a plain explanation of every step, and it lets you step in by hand at any moment.

It is made for two kinds of people: developers who want to follow and steer what the assistant does, and beginners who want to learn from it. Click any part of a page and it tells you what that part is, where it is written, and what shapes it.

No dependencies, no build step, no account. One small Node.js server and one HTML file, running on your own machine. Not affiliated with Anthropic.

## Install

Needs [Node.js](https://nodejs.org) 20 or later.

**As a Claude Code plugin:**

```
/plugin install muhaki --marketplace aimanalani/muhaki
```

Choose the *project* scope when asked if you want it in one project only. Then, in a session:

```
/muhaki:on
```

and open `http://localhost:4321`. `/muhaki:off` stops it. While it is off, the plugin's hooks end at once and change nothing.

**Without the plugin system**, clone this repository and run, from your project's folder:

```bash
node /path/to/muhaki/enable.js        # adds the hooks to .claude/settings.local.json and starts the server
node /path/to/muhaki/enable.js off    # removes them and stops the server
```

**Only the viewer**, with no link to a session (files, changes, preview and inspector still work):

```bash
node /path/to/muhaki/server.js /path/to/your/project
```

`SIM_PORT` changes the port (default 4321).

## What it gives you

**Understand**
- Click any part of the page: the editor jumps to its line, and the inspector says what it is, where it is written, and which style rules shape it. Every part carries its real source line, so the link holds even after scripts add parts.
- The trail (`body › main › section › …`) selects a wider part with one click.
- When a part's text comes from another file (data or script), the inspector points to it.
- Put the cursor on a line of HTML or CSS: the part of the page it makes is highlighted.
- The Activity tab lists each step of the assistant, with the reason it gave before it.

**Analyse**
- The Changes tab shows every change, old (−) and new (+), and who made it.
- The Page messages tab shows what the page logs, its errors and the files that failed to load, with a jump to the failing line.
- Search across all files of the project.

**Develop**
- An editor with highlighting for every language, auto-closing brackets and tags, `Ctrl+F`, `Ctrl+/`, `Ctrl+S` (and auto-save after half a second).
- Preview at phone, tablet or full width.

**Step in**
- "Undo this change" puts a file back to what it was before any step (the last 50 changes).
- The place you are looking at (a part of the page, a line, selected code) goes with your next request, so you can write "change this".

## Chat: two modes

- **Session**: what you type reaches the Claude Code session itself when its turn ends, with all its context, and it can change files. Its answer shows in the panel.
- **Quick**: a light helper (Haiku by default, `SIM_MODEL` changes it) that stays running and answers in seconds, written as you watch. It gets the code you point at and can read the project's files; it cannot change them and does not know what happened in the session. It needs the Claude Code program on this machine to be signed in (`claude auth login`, once), and its questions count against your own Claude usage. The program is looked for in `CLAUDE_BIN`, then on `PATH`, then in the Claude desktop app's folder on Windows.

Seven one-click questions (What is this? Why is it written this way? What is the alternative? …) go to the chosen mode. Right-click anything in the simulator (a part of the page, an error, a change, a file, an activity line) to point at it before you ask.

## Languages

The interface ships in English and Arabic and follows your browser's language; the menu in the top bar switches it. Every word lives in `lang/<code>.json`, including the beginner's glossary of HTML tags and CSS properties.

To add a language, copy `lang/en.json` to `lang/<code>.json`, set `"name"` and `"dir"` (`ltr` or `rtl`), and translate what you can: English fills whatever is left out. `node --test` checks the file.

## Previewing

Static HTML pages are served from `/preview/<path>`. For a project with its own dev server (Vite, Next, Laravel…), type its address in the preview bar, for example `http://localhost:3000`. A typed address survives reloads until you choose a page from the file tree.

## Security

- The server listens on `127.0.0.1` only and answers only to a loopback `Host`.
- Files are written through `PUT` only, which a browser does not send across sites without asking the server first; paths outside the project, and `.git`, `.claude`, `node_modules` and `.env` files, are refused, however their names are spelled.
- Session events and chat messages are accepted only with a header a web page cannot send across sites.
- It serves sessions working inside its own project and ignores the others.
- The page loads no code from the internet: the editor (CodeMirror) ships in `vendor/`.
- The previewed page shares the server's origin. Every script it loads, including third-party ones (analytics, widgets, CDN libraries), can therefore read and write the project's files and send a chat message to your session as if you had typed it. **Do not preview projects or scripts you do not trust.**

## Known limits

- The inspector and page messages work with pages served from `/preview/`, not with an outside dev server.
- A part built by a script at run time has no line in the HTML file: the inspector points to the part it was built inside, and searches the project for its text. When that text is glued together from pieces, the source shown is a guess and says so.
- Files over 300 KB are listed without diff or search. The file list stops at 3000 files, and dependency folders (`vendor`, `.venv`, `venv`, `__pycache__`, `target`) are not listed: the preview can still load from them.
- The undo history is in memory: it is gone when the server restarts.
- The session chat relies on the Stop hook's `block` decision to hand your message to the session. A session waits up to 25 minutes for the next one.

## Tests

```bash
node --test
```

## License

[MIT](LICENSE)
