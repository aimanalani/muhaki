---
name: on
description: >
  Turn the simulator on for this session's project: a local page that shows the
  files, the changed code, the live result and a plain explanation of each step.
  Use only when the user asks for it: "/muhaki:on", "open the simulator",
  "start the simulator", "شغّل المحاكي", "افتح المحاكي".
---

# Simulator on

The simulator is off unless the user turns it on, and it serves one project at a time.

1. From the project's root folder (the session's working directory) run:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/enable.js" server
   ```

   It starts the local server for this project if it is not running. It changes
   no settings: the hooks that feed the page come with this plugin.
2. If it answers that the simulator is running for another project, tell the
   user which one and ask before turning it off there. Do not stop it yourself.
3. Open `http://localhost:4321` beside the chat when a browser tool is
   available; otherwise give the user the address to open.
4. Tell the user in one line that it is on.

## While it is on

The user watches the page to understand the work, and the page shows the
sentence you write before each step. So:

- Before each file change, write one short plain sentence in the user's
  language: what you are about to change and why, in words a person who cannot
  read code understands.
- Change files in small steps (one part of the page at a time), not one large write.
- The page has a chat panel. When your turn ends, a message that starts with
  `[Simulator chat]` may arrive through the Stop hook: it is the user typing in
  that panel. Answer it as their next message. Your final reply is shown in the
  panel, so keep it short. It may name the place they point at (a file and line,
  a page element, or an entry of one of the page's panels): "this" means that place.
- The user is waiting at that panel, and the reply reaches them only when your
  turn ends. Answer a question at once, from what you know and the code quoted
  in the message, with no tools, plan or recap. Use tools only when the message
  asks for a change or the answer needs facts you do not have.
- After such a reply the session waits at its Stop hook for the next chat
  message. That wait is expected; do not treat it as a hang.
