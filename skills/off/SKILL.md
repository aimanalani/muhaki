---
name: off
description: >
  Turn the simulator off for this session's project. Use only when the user asks
  for it: "/muhaki:off", "stop the simulator", "أوقف المحاكي", "أطفئ المحاكي".
---

# Simulator off

From the project's root folder (the session's working directory) run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/enable.js" off
```

It stops the server it started for this project, and removes the simulator's
hooks from `.claude/settings.local.json` if an earlier manual setup put them
there. Tell the user in one line that it is off. A server the user started by
hand is theirs to stop: say so when the command reports it.
