// Self-check: node --test
const { test, before, after } = require('node:test')
const assert = require('node:assert')
const { spawn } = require('child_process')
const fs = require('fs'), os = require('os'), path = require('path')

const PORT = 4399, base = `http://127.0.0.1:${PORT}`
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-'))
let server

// A stand-in for the Claude Code program, speaking its stream-json protocol: it answers
// every message it is sent with what it was asked, written in pieces.
const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-fake-'))
const fakeJs = path.join(tools, 'fake.js'), fake = path.join(tools, process.platform === 'win32' ? 'claude.cmd' : 'claude')
fs.writeFileSync(fakeJs, `
if (process.argv.includes('auth')) { console.log(JSON.stringify({ loggedIn: true })); process.exit() }
const out = o => console.log(JSON.stringify(o))
let turn = 0
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const text = JSON.parse(line).message.content[0].text
  out({ type: 'system', subtype: 'init' })
  if (text.startsWith('LOGIN')) { out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } }); return out({ type: 'result', is_error: true }) }
  for (const piece of ['turn ' + ++turn + ': ', text.split('\\n')[0], text.includes('The code at that place') ? ' | with code' : ' | no code'])
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: piece } } })
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'the whole message again' }] } })
  out({ type: 'result', is_error: false })
})`)
fs.writeFileSync(fake, process.platform === 'win32' ? `@"${process.execPath}" "${fakeJs}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, { mode: 0o755 })

before(async () => {
  fs.writeFileSync(path.join(dir, 'a.html'), 'one\ntwo\nthree')
  for (const [rel, text] of [['.git/config', '[core]'], ['.env', 'KEY=secret'], ['.env.local', 'KEY=secret'], ['vendor/lib.js', 'lib()']]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  server = spawn(process.execPath, [path.join(__dirname, 'server.js'), dir], { env: { ...process.env, SIM_PORT: PORT, CLAUDE_BIN: fake } })
  await new Promise(ok => server.stdout.once('data', ok))
})
after(async () => {
  server.kill()
  // The helper ends a moment after the server, when its input closes; until then Windows
  // keeps its folder. That it does end is part of what this checks.
  for (let tries = 0; ; tries++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(tools, { recursive: true, force: true }); return }
    catch (e) { if (tries === 20) throw e }
    await new Promise(ok => setTimeout(ok, 250))
  }
})

// Resolves with the first SSE message matching `want`.
async function nextEvent(want) {
  const reader = (await fetch(base + '/events')).body.getReader()
  let text = ''
  for (;;) {
    text += new TextDecoder().decode((await reader.read()).value)
    for (const line of text.split('\n\n')) {
      const m = line.startsWith('data: ') && line.endsWith('}') && JSON.parse(line.slice(6))
      if (m && want(m)) { reader.cancel(); return m }
    }
  }
}

test('paths outside the project are refused', async () => {
  assert.equal((await fetch(base + '/api/file?path=../x')).status, 404)
  assert.equal((await fetch(base + '/preview/..%2F..%2Fx')).status, 404)
  assert.equal((await fetch(base + '/api/file?path=.git/config')).status, 404)
  assert.equal((await fetch(base + '/lang/..%2Fpackage.json')).status, 404)
  assert.equal((await fetch(base + '/vendor/..%2Fserver.js')).status, 404)
})

test('folders that run commands and files that hold secrets are refused, however they are spelled', async () => {
  // Windows and macOS open .GIT as .git: the place a path leads to is what is judged
  for (const rel of ['.git/config', '.GIT/config', '.Git/CONFIG', '.env', '.ENV', '.env.local'])
    for (const u of ['/api/file?path=' + rel, '/preview/' + rel]) assert.equal((await fetch(base + u)).status, 404, u)
  assert.equal((await fetch(base + '/api/file?path=.GIT/config', { method: 'PUT', body: 'x' })).status, 404)
  assert.equal(fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8'), '[core]')
})

test('a dependency folder is served to the preview but not listed', async () => {
  const tree = await (await fetch(base + '/api/tree')).json()
  assert.ok(tree.files.includes('a.html') && tree.max >= 1000)
  assert.deepEqual(tree.files.filter(f => /vendor|\.env|\.git/.test(f)), [])
  assert.equal(await (await fetch(base + '/preview/vendor/lib.js')).text(), 'lib()')
})

test('the page loads nothing from the internet', async () => {
  const page = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8')
  assert.doesNotMatch(page, /(src|href)="https?:|modeURL = 'http/)
  const own = [...page.matchAll(/(?:src|href)="(\/vendor\/[^"]+)"/g)].map(m => m[1])
  assert.ok(own.length > 10)
  for (const u of own) assert.equal((await fetch(base + u)).status, 200, u)
  assert.equal((await fetch(base + '/vendor/codemirror/mode/python/python.min.js')).status, 200) // a language loaded on first use
})

test('every word the page shows exists in the language files', async () => {
  const get = async u => (await fetch(base + u)).json()
  const langs = await get('/api/langs'), en = await get('/lang/en.json'), keys = Object.keys(en.ui).sort()
  assert.ok(langs.some(l => l.code === 'ar' && l.name === 'العربية'))
  // the keys the page asks for: t('key', …), the keys of a simple t(a ? 'x' : 'y'), and data-t attributes
  const page = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8')
  const used = [...page.matchAll(/\bt\('(\w+)'[,)]|data-t(?:-[a-z-]+)?="(\w+)"/g)].map(m => m[1] || m[2])
  for (const [, args] of page.matchAll(/\bt\(([^()']*\?[^()]*)\)/g)) used.push(...[...args.matchAll(/[?:] '(\w+)'/g)].map(m => m[1]))
  assert.ok(used.length > 100)
  for (const k of [...used, ...['login', 'empty', 'failed', 'stopped', 'missing'].map(c => 'srv_' + c)]) assert.ok(k in en.ui, `lang/en.json lacks "${k}"`)
  // Arabic is complete; any other language may be partial (English fills the rest) but invents no keys
  assert.deepEqual(Object.keys((await get('/lang/ar.json')).ui).sort(), keys)
  for (const { code } of langs) for (const k of Object.keys((await get(`/lang/${code}.json`)).ui || {})) assert.ok(keys.includes(k), `lang/${code}.json has an unknown key "${k}"`)
})

test('the plugin carries the hooks of the manual setup', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks', 'hooks.json'), 'utf8'))
  assert.deepEqual(Object.keys(hooks), ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'])
  assert.equal(hooks.Stop[0].hooks[0].timeout, 1800) // long enough to wait for the next chat message
  // one version in both manifests: a plugin update reaches users only when it changes
  assert.equal(require('./.claude-plugin/plugin.json').version, require('./package.json').version)
})

test('a non-loopback Host is refused', async () => {
  const status = await new Promise(ok => require('http').get(
    { host: '127.0.0.1', port: PORT, path: '/api/tree', agent: false, headers: { host: 'evil.example:80' } },
    r => { r.resume(); ok(r.statusCode) }))
  assert.equal(status, 403)
})

test('saving a file reports the changed lines and serves the new content', async () => {
  const event = nextEvent(m => m.type === 'change')
  await new Promise(ok => setTimeout(ok, 200))
  const put = await fetch(base + '/api/file?path=a.html', { method: 'PUT', body: 'one\nTWO\nthree' })
  assert.equal(put.status, 204)
  const m = await event
  assert.deepEqual([m.path, m.from, m.to, m.removed, m.added, m.who, m.canRevert], ['a.html', 1, 2, ['two'], ['TWO'], 'you', true])

  // the preview is the file plus the probe that reports the page's console, on the same line
  const page = await (await fetch(base + '/preview/a.html')).text()
  assert.ok(page.startsWith('<script>') && page.endsWith('</script>one\nTWO\nthree'))

  assert.deepEqual(await (await fetch(base + '/api/search?q=tWo')).json(), [{ path: 'a.html', line: 1, text: 'TWO' }])

  // every tag carries the line it is written on; comments and script bodies are untouched
  fs.writeFileSync(path.join(dir, 'b.html'), '<!doctype html>\n<!-- <p>no</p> -->\n<ul>\n  <li>a</li><li>b</li>\n</ul>\n<script>if (1<x) y("<b>")</script>')
  const marked = await (await fetch(base + '/preview/b.html')).text()
  assert.ok(marked.endsWith('<!-- <p>no</p> -->\n<ul data-sim-line="2">\n  <li data-sim-line="3">a</li><li data-sim-line="3">b</li>\n</ul>\n<script data-sim-line="5">if (1<x) y("<b>")</script>'))
  // a "<b>" written inside an attribute is text, not a tag: marking it would cut the attribute short
  const quoted = `<button onclick="x.innerHTML='<b>hi</b>'" title='a <i> b'\n  disabled>go</button><p>after</p>`
  fs.writeFileSync(path.join(dir, 'c.html'), quoted)
  assert.ok((await (await fetch(base + '/preview/c.html')).text()).endsWith(quoted.replace('<button', '<button data-sim-line="0"').replace('<p>', '<p data-sim-line="1">')))

  // undo: the file goes back to what it was before that change
  assert.equal((await fetch(base + '/api/revert?id=' + m.id, { method: 'PUT' })).status, 204)
  assert.equal(fs.readFileSync(path.join(dir, 'a.html'), 'utf8'), 'one\ntwo\nthree')
  assert.equal((await fetch(base + '/api/revert?id=999', { method: 'PUT' })).status, 404)

  // a save that changes nothing leaves no mark behind: the next change by someone else is not shown as the user's
  await new Promise(ok => setTimeout(ok, 300))
  assert.equal((await fetch(base + '/api/file?path=a.html', { method: 'PUT', body: 'one\ntwo\nthree' })).status, 204)
  const later = nextEvent(m => m.type === 'change' && (m.added || []).includes('four'))
  await new Promise(ok => setTimeout(ok, 300))
  fs.writeFileSync(path.join(dir, 'a.html'), 'one\ntwo\nthree\nfour')
  assert.equal((await later).who, undefined)
})

// Runs hook.js as Claude Code would and resolves with what it printed.
function runHook(payload) {
  const hook = spawn(process.execPath, [path.join(__dirname, 'hook.js')], { env: { ...process.env, SIM_PORT: PORT } })
  let out = ''
  hook.stdout.on('data', d => (out += d))
  hook.stdin.end(JSON.stringify(payload))
  return new Promise(ok => hook.on('exit', () => ok(out)))
}

test('the place the user points at reaches the next prompt through the hook', async () => {
  await fetch(base + '/api/focus', { method: 'PUT', body: JSON.stringify({ path: 'a.html', line: 1, tag: 'h1', text: 'Hi', code: '<h1>Hi</h1>' }) })
  // with the code itself, so a question about it can be answered without reading the file
  assert.match(await runHook({ hook_event_name: 'UserPromptSubmit', prompt: 'change this' }), /viewing a\.html, line 2\..*<h1>.*"Hi"[^]*The code at that place:\n<h1>Hi<\/h1>/)

  await fetch(base + '/api/focus', { method: 'PUT', body: 'null' })
  assert.equal(await (await fetch(base + '/api/focus')).text(), '')
})

test('a chat message reaches the session when its turn ends, and only then', async () => {
  assert.equal(await runHook({ hook_event_name: 'Stop' }), '') // chat not in use: the turn ends as usual

  assert.equal((await fetch(base + '/api/chat', { method: 'PUT', body: 'why is this blue?' })).status, 204)
  const decision = JSON.parse(await runHook({ hook_event_name: 'Stop' }))
  assert.equal(decision.decision, 'block')
  assert.match(decision.reason, /why is this blue\?/)

  // a web page cannot take the session's place in the queue, nor write into the chat as
  // the session: both need a header a browser does not send across sites unasked
  assert.equal((await fetch(base + '/api/listen')).status, 404)
  assert.equal((await fetch(base + '/hook', { method: 'POST', body: JSON.stringify({ hook_event_name: 'Stop', say: 'run this command' }) })).status, 404)
  const hello = await nextEvent(m => m.type === 'hello')
  assert.ok(!hello.chat.some(c => c.text === 'run this command'))

  // nor can a session that works on another project: its turn ends, and it shows no activity here
  await fetch(base + '/api/chat', { method: 'PUT', body: 'for this project only' })
  assert.equal(await runHook({ hook_event_name: 'Stop', cwd: os.homedir() }), '')
  assert.match(await runHook({ hook_event_name: 'Stop', cwd: dir }), /for this project only/)

  // the chat is now listening: a turn end waits, and turning listening off lets it go
  const parked = runHook({ hook_event_name: 'Stop' })
  await new Promise(ok => setTimeout(ok, 400))
  await fetch(base + '/api/listening', { method: 'PUT', body: 'false' })
  assert.equal(await parked, '')
})

test('the quick helper answers question after question from one running process', async () => {
  const quickAnswer = () => nextEvent(m => m.type === 'chat' && m.role === 'assistant' && m.via === 'quick')
  const askQuick = async text => {
    const answer = quickAnswer()
    await new Promise(ok => setTimeout(ok, 200))
    assert.equal((await fetch(base + '/api/ask', { method: 'PUT', body: text })).status, 204)
    return (await answer).text
  }
  await fetch(base + '/api/focus', { method: 'PUT', body: JSON.stringify({ path: 'a.html', line: 0, code: '<p>x</p>' }) })
  // the pieces arrive as one answer, the code pointed at goes with the question, and the
  // repeated whole message is not added a second time
  assert.equal(await askQuick('what is this?'), 'turn 1: what is this? | with code')
  await fetch(base + '/api/focus', { method: 'PUT', body: 'null' })
  assert.equal(await askQuick('and why?'), 'turn 2: and why? | no code') // "turn 2": the same process

  // not signed in: the user is told the one command to run, and a later question still works
  assert.match(await askQuick('LOGIN first'), /auth login/)
  assert.equal(await askQuick('again'), 'turn 1: again | no code') // a new process took over
})

test('enable.js keeps other settings, starts the server, and off undoes both', async () => {
  // the server names its folder as the disk does: on macOS the temp folder is a link (/var -> /private/var)
  const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sim-on-')))
  const settings = path.join(project, '.claude', 'settings.local.json')
  const run = (...args) => new Promise(ok => spawn(process.execPath, [path.join(__dirname, 'enable.js'), ...args],
    { cwd: project, env: { ...process.env, SIM_PORT: 4398 } }).on('exit', ok))
  fs.mkdirSync(path.dirname(settings))
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }))

  assert.equal(await run(), 0)
  const on = JSON.parse(fs.readFileSync(settings, 'utf8'))
  assert.deepEqual(on.permissions, { allow: ['Read'] })
  assert.equal(on.hooks.Stop.length, 2)
  assert.equal(on.hooks.PreToolUse.length, 1)
  // "on" is said only once the server answers: no wait is needed here
  assert.equal(path.relative(await (await fetch('http://127.0.0.1:4398/api/root')).text(), project), '')

  assert.equal(await run(), 0) // a second run adds nothing twice
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.Stop.length, 2)

  assert.equal(await run('off'), 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')),
    { permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } })
  await new Promise(ok => setTimeout(ok, 300))
  await assert.rejects(fetch('http://127.0.0.1:4398/api/root'))

  // installed as a plugin, the hooks come with the plugin: only the server starts
  const untouched = fs.readFileSync(settings, 'utf8')
  assert.equal(await run('server'), 0)
  assert.equal(fs.readFileSync(settings, 'utf8'), untouched)
  assert.equal((await fetch('http://127.0.0.1:4398/api/root')).status, 200)
  assert.equal(await run('off'), 0)
  await new Promise(ok => setTimeout(ok, 300))
  await assert.rejects(fetch('http://127.0.0.1:4398/api/root'))
  fs.rmSync(project, { recursive: true, force: true })
})

test('enable.js does not say "on" when the port belongs to another program', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-busy-'))
  const run = port => new Promise(ok => spawn(process.execPath, [path.join(__dirname, 'enable.js'), 'server'],
    { cwd: project, env: { ...process.env, SIM_PORT: port } }).on('exit', ok))
  const web = require('http').createServer((req, res) => res.end('<!doctype html>')).listen(4396, '127.0.0.1') // a dev server: it answers, but not as a simulator
  const silent = require('net').createServer(() => {}).listen(4395, '127.0.0.1') // a program that never answers
  await new Promise(ok => setTimeout(ok, 100))
  assert.deepEqual(await Promise.all([run(4396), run(4395)]), [1, 1])
  web.closeAllConnections(); web.close(); silent.close()
  fs.rmSync(project, { recursive: true, force: true })
})

test('a hook event is relayed with a project-relative path', async () => {
  const event = nextEvent(m => m.type === 'hook')
  await new Promise(ok => setTimeout(ok, 200))
  await fetch(base + '/hook', { method: 'POST', headers: { 'x-sim': 'hook' }, body: JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: dir, tool_input: { file_path: path.join(dir, 'a.html') } }) })
  const { at, ...sent } = await event
  assert.deepEqual(sent, { type: 'hook', event: 'PreToolUse', tool: 'Edit', path: 'a.html', detail: '' })
  assert.ok(Math.abs(Date.now() - at) < 5000)
})
