#!/usr/bin/env node
// Turns the simulator on or off for the project in the current folder, and only for it:
//   node enable.js          adds the hooks to .claude/settings.local.json and starts the server
//   node enable.js server   starts the server only: installed as a plugin, the hooks come with the plugin
//   node enable.js off      removes those hooks and stops the server it started
const fs = require('fs'), os = require('os'), path = require('path'), { spawn } = require('child_process')

const PORT = +process.env.SIM_PORT || 4321
const project = process.cwd()
const settingsFile = path.join(project, '.claude', 'settings.local.json')
const pidFile = path.join(os.tmpdir(), `claude-simulator-${PORT}.pid`)
const command = `node "${path.join(__dirname, 'hook.js').replace(/\\/g, '/')}"`
const EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']

// Adds or removes this simulator's hooks, leaving every other setting as it was.
function setHooks(on) {
  const had = fs.existsSync(settingsFile)
  const settings = had ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {} // a file that does not parse stops here, unwritten
  const hooks = settings.hooks || {}
  for (const event of EVENTS) {
    const rest = (hooks[event] || []).filter(group => !(group.hooks || []).some(h => h.command === command))
    // Stop may wait for the user's next message from the simulator's chat, hence the long limit.
    if (on) rest.push({ hooks: [{ type: 'command', command, timeout: event === 'Stop' ? 1800 : 5 }] })
    if (rest.length) hooks[event] = rest
    else delete hooks[event]
  }
  if (Object.keys(hooks).length) settings.hooks = hooks
  else delete settings.hooks
  if (!on && !Object.keys(settings).length) return fs.rmSync(settingsFile, { force: true })
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n')
}

// The folder a running simulator watches; '' when another program answers on the port
// (a simulator answers with a folder's full path); null when nothing answers.
const watched = () =>
  fetch(`http://127.0.0.1:${PORT}/api/root`, { signal: AbortSignal.timeout(1000) })
    .then(async r => { const text = await r.text(); return r.ok && path.isAbsolute(text) ? text : '' }, () => null)

const fail = what => {
  console.log(`${what} Set SIM_PORT to a free port and run this again.`)
  process.exitCode = 1
}

async function main() {
  const off = process.argv[2] === 'off', root = await watched()
  // the server names its folder as the disk does (links followed, true letter case)
  const mine = !!root && path.relative(root, fs.realpathSync.native(project)) === ''
  if (root === '' && !off) return fail(`Port ${PORT} is in use by another program.`)
  if (off) {
    setHooks(false)
    if (mine && fs.existsSync(pidFile)) {
      try { process.kill(+fs.readFileSync(pidFile, 'utf8')) } catch {} // already gone
      fs.rmSync(pidFile, { force: true })
    } else if (mine) console.log('The server was started by hand: stop it with Ctrl+C in its terminal.')
    return console.log(`Simulator off for ${project}`)
  }
  if (root && !mine) {
    console.log(`The simulator is already running for another project:\n  ${root}\nTurn it off there first (node enable.js off), then run this again.`)
    return (process.exitCode = 1)
  }
  if (process.argv[2] !== 'server') setHooks(true)
  if (root === null) {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), project], { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    fs.writeFileSync(pidFile, String(child.pid))
    // "On" is said only once the server answers. It ends at once when the port is taken by
    // a program that does not answer; a large project may need a few seconds to be read.
    let ended = false
    child.once('exit', () => (ended = true))
    for (const until = Date.now() + 8000; !(await watched());) {
      if (ended || Date.now() > until) {
        try { process.kill(child.pid) } catch {} // already gone
        fs.rmSync(pidFile, { force: true })
        return fail(`The simulator did not start: port ${PORT} may be in use by another program.`)
      }
      await new Promise(ok => setTimeout(ok, 200))
    }
  }
  console.log(`Simulator on for ${project}\nOpen http://localhost:${PORT}`)
}

main().catch(e => { console.error('Simulator: ' + e.message); process.exitCode = 1 })
