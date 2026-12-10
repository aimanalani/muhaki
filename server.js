// Simulator server: watches a project folder, relays the assistant's hook events,
// and serves the live UI. No dependencies. Usage: node server.js [project-dir]
const http = require('http'), fs = require('fs'), path = require('path')

// A path as the disk names it: links followed and, on Windows and macOS, its true letter
// case. Every path that is compared goes through here, so two spellings of one place are
// equal. A path that does not exist yet takes the real path of its folder.
function real(p) {
  try { return fs.realpathSync.native(p) } catch { const up = path.dirname(p); return up === p ? p : path.join(real(up), path.basename(p)) }
}

const ROOT = real(path.resolve(process.argv[2] || process.cwd()))
const PORT = +process.env.SIM_PORT || 4321 // not PORT: many shells and dev servers set that one for themselves
const LANG = path.join(__dirname, 'lang')
const MAX = 300_000 // bytes; larger files are listed but not snapshotted, diffed or searched
// Never read or written through this server: a write into .git or .claude runs commands on
// this machine, and .env files hold secrets.
const HIDDEN = /(^|[\\/])(node_modules|\.git|\.claude|\.next|\.env(\.[^\\/]*)?)([\\/]|$)/i
// Dependency folders: the preview may load from them, but they are not listed, snapshotted
// or watched. One of them alone would fill the file list.
const BULKY = /(^|[\\/])(\.venv|venv|vendor|__pycache__|target)([\\/]|$)/i
const MAX_FILES = 3000
// Watching its own folder, the simulator also hides its own files: previewing ui.html would nest it in itself.
const OWN = ROOT === real(__dirname) ?/^(server\.js|hook\.js|enable\.js|test\.js|ui\.html)$/ : /$^/
const SKIP = { test: rel => HIDDEN.test(rel) || OWN.test(rel) }
const UNLISTED = { test: rel => SKIP.test(rel) || BULKY.test(rel) }
const TYPES = { html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', woff2: 'font/woff2', txt: 'text/plain', md: 'text/plain' }

// Runs first in every previewed page: sends its console output and errors to the simulator
// page, then removes itself so the page's own tags keep their order. One line, so the
// page's line numbers do not move.
const PROBE = `<script>(function(){
var say=function(kind,args,load){try{parent.postMessage({sim:kind,load:load,text:[].map.call(args,function(x){try{return typeof x==='string'?x:x instanceof Error?(x.stack||x.message):JSON.stringify(x)}catch(e){return String(x)}}).join(' ').slice(0,2000)},location.origin)}catch(e){}};
['log','info','warn','error'].forEach(function(k){var real=console[k];console[k]=function(){say(k,arguments);real.apply(console,arguments)}});
addEventListener('error',function(e){var t=e.target;if(t&&t!==window&&(t.src||t.href))say('error',[t.src||t.href],1);else say('error',[e.message+' ('+String(e.filename||'').split('/').pop()+':'+e.lineno+')'])},true);
addEventListener('unhandledrejection',function(e){say('error',[e.reason])});
document.currentScript.remove()})()</script>`.replace(/\n/g, '')

// Writes on every tag of an HTML source the line it sits on (data-sim-line), so the page
// can say where each of its parts is written even after scripts add or move parts.
// Comments and the insides of script, style, textarea and title are left alone. A tag is
// taken whole, with its quoted values, so a "<b>" written inside an attribute is not one.
function annotate(html) {
  let line = 0, seen = 0
  return html.replace(/<!--[\s\S]*?-->|<(script|style|textarea|title)\b[\s\S]*?<\/\1\s*>|<([a-zA-Z][\w:-]*)(?:"[^"]*"|'[^']*'|[^>"'])*/gi, (found, raw, tag, at) => {
    for (; seen < at; seen++) if (html.charCodeAt(seen) === 10) line++
    const name = raw || tag
    return name ? `<${name} data-sim-line="${line}"${found.slice(name.length + 1)}` : found
  })
}

const clients = new Set(), recent = [], chat = [], queue = [], snap = new Map(), history = new Map(), fromUser = new Set()
let changeId = 0, focus = null, lastSay, lastAnswer
// The chat channel: `waiter` is the session parked at its Stop hook asking for the next
// message; `listening` says whether to keep it parked when there is none yet.
let listening = false, waiter = null, holdTimer

function broadcast(msg) {
  msg.at = Date.now()
  for (const c of clients) c.write(`data: ${JSON.stringify(msg)}\n\n`)
  return msg
}
function send(msg) { recent.push(broadcast(msg)) > 80 && recent.shift() }
// `code` marks a message this server itself writes (lang/*.json, keys srv_<code>): the page says it in its own language.
function post(role, text, via, code) { chat.push(broadcast({ type: 'chat', role, text: String(text).slice(0, 6000), via, code })) > 100 && chat.shift() }
const linkState = () => ({ type: 'link', listening, waiting: !!waiter, queued: queue.length })

// Hands the oldest chat message typed in the simulator to the waiting session.
function deliver() {
  if (!waiter || !queue.length) return
  const res = waiter
  waiter = null
  clearTimeout(holdTimer)
  end(res, 200, `[Simulator chat] The user typed the message below in the simulator's chat panel and is waiting at that panel. Treat it as their next message in this session. Speed matters: if it is a question, answer it straight away from what you already know and the code quoted below, with no tools, plan or recap; use tools only when the message asks for a change or the answer needs facts you do not have. Your final reply is shown in that small panel: a few plain sentences in the user's language.\n\n${queue.shift()}\n\n${focusText()}`)
}

// Lets the waiting session go with nothing to do, so its turn ends normally.
function release() {
  if (!waiter) return
  const res = waiter
  waiter = null
  clearTimeout(holdTimer)
  end(res, 204)
}

// Absolute path for a project-relative one, or null when it escapes the project or is hidden.
// The real path is what is judged: ".GIT" on a disk that ignores case, or a link that leads
// out of the project, is refused like the place it leads to.
function inside(rel) {
  const abs = real(path.resolve(ROOT, rel))
  return (abs === ROOT || abs.startsWith(ROOT + path.sep)) && !SKIP.test(path.relative(ROOT, abs)) ? abs : null
}

// Whether a session's working folder is this project or a folder in it. A session that
// does not say is taken as belonging. A folder above the project does not count: it
// would belong to every project under it.
function sameProject(cwd) {
  if (!cwd) return true
  const rel = path.relative(ROOT, real(path.resolve(cwd)))
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

function walk(dir = '', out = []) {
  let entries = []
  try { entries = fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }) } catch {} // a folder that cannot be read is left out
  for (const d of entries) {
    const rel = dir ? dir + '/' + d.name : d.name
    if (UNLISTED.test(rel) || out.length >= MAX_FILES) continue
    if (d.isDirectory()) walk(rel, out)
    else if (d.isFile()) out.push(rel)
  }
  return out
}

// Line range of `after` that differs from `before` (common head and tail trimmed).
function changed(before, after) {
  const a = before.split('\n'), b = after.split('\n')
  let s = 0, e = 0
  while (s < a.length && s < b.length && a[s] === b[s]) s++
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++
  return { from: s, to: b.length - e, removed: a.slice(s, a.length - e).slice(0, 300), added: b.slice(s, b.length - e).slice(0, 300) }
}

function read(abs) {
  try { return fs.statSync(abs).size > MAX ? null : fs.readFileSync(abs, 'utf8') } catch { return undefined }
}

function onChange(file) {
  const rel = file.split(path.sep).join('/'), abs = path.join(ROOT, file)
  if (fs.existsSync(abs) && !fs.statSync(abs).isFile()) return
  const text = read(abs), before = snap.get(rel)
  if (text === undefined && !snap.has(rel)) return
  if (text !== null && text === before) return // touched, not changed
  const id = ++changeId, known = typeof before === 'string'
  // The content before each change is kept so the UI can undo it.
  if (known) { history.set(id, { path: rel, before }); if (history.size > 50) history.delete(history.keys().next().value) }
  const who = fromUser.delete(rel) ? 'you' : undefined
  if (text === undefined) {
    snap.delete(rel)
    return send({ type: 'change', id, path: rel, gone: true, canRevert: known, who })
  }
  snap.set(rel, text)
  const diff = text === null ? {} : known ? changed(before, text) : { from: 0, to: text.split('\n').length, added: text.split('\n').slice(0, 300) }
  send({ type: 'change', id, path: rel, canRevert: known, who, ...diff })
}

function hookEvent(h) {
  const i = h.tool_input || {}
  const abs = i.file_path || i.notebook_path || i.path
  const rel = abs && path.relative(ROOT, real(path.resolve(h.cwd || ROOT, abs)))
  return {
    type: 'hook', event: h.hook_event_name, tool: h.tool_name,
    path: rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs,
    detail: String(i.command || i.pattern || i.url || i.query || i.description || h.prompt || '').slice(0, 300),
    // what the assistant said before this step, sent once (several steps often follow one
    // sentence). At a turn's end the text is the final answer, which goes to the chat instead.
    say: h.hook_event_name === 'PreToolUse' && typeof h.say === 'string' && h.say !== lastSay ? (lastSay = h.say).slice(0, 600) : undefined,
  }
}

// What the user is pointing at in the UI, as a sentence for the assistant's next prompt.
function focusText() {
  if (!focus || Date.now() - focus.at > 15 * 60_000) return ''
  const s = v => String(v ?? '').slice(0, 600)
  return '[Simulator]'
    + (focus.path ? ` The user is viewing ${s(focus.path)}, line ${(+focus.line || 0) + 1}.` : '')
    + (focus.note ? ` They are pointing at this entry of the simulator's "${s(focus.panel)}" panel: "${s(focus.note)}".` : '')
    + (focus.tag ? ` On the page they selected the <${s(focus.tag)}> element${focus.selector ? ` (CSS path: ${s(focus.selector)})` : ''}`
      + (focus.made ? ', which a script creates at run time inside the element written at that line' : `, written at lines ${(+focus.line || 0) + 1}-${+focus.to || (+focus.line || 0) + 1} of that file`)
      + (focus.text ? `. Its text is "${s(focus.text)}"` : '')
      + (focus.textAt ? `, and that text is written in ${s(focus.textAt)}` : '') + '.' : '')
    + (focus.selection ? ` They selected this code:\n${s(focus.selection)}\n` : '')
    // the code itself, so a question about it needs no file read before the answer
    + (focus.code ? ` The code at that place:\n${String(focus.code).slice(0, 2500)}\n` : '')
    + ' If the request says "this" or "هذا" without naming a target, it means this place.'
}

function search(q) {
  const out = []
  for (const [rel, text] of snap) {
    if (typeof text !== 'string' || text.includes('�')) continue // unreadable as text: an image or other binary
    text.split('\n').forEach((l, i) => { if (out.length < 200 && l.toLowerCase().includes(q)) out.push({ path: rel, line: i, text: l.trim().slice(0, 160) }) })
  }
  return out
}

// ---------- the quick helper ----------
// A second, small Claude Code process for short questions about the code pointed at. It
// stays running between questions, because starting the program takes many seconds and a
// question to a running one is answered in a moment. It reads files but cannot change
// them, loads no hooks, MCP servers or skills, and leaves no session behind. It needs the
// Claude Code program on this machine to be signed in, which only the user can do.
const QUICK_RULES = `You are the quick helper in the side panel of a code simulator. The user points at a piece of a project (usually a web page) and asks a short question about it. Answer in the language the user writes in, in a few plain sentences a beginner can follow: no headings, no tables, no preamble. The message quotes the code and says where it is written; rely on that, and read other files only when the answer needs them. You cannot change files. When the user asks for a change, say what to change and where, and add that the session mode of this chat can make the change for them.`

// The Claude Code program: CLAUDE_BIN, else `claude` on PATH, else the newest one the
// Claude desktop app keeps for itself on Windows.
function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']
  for (const dir of (process.env.PATH || '').split(path.delimiter)) for (const n of names) if (dir && fs.existsSync(path.join(dir, n))) return path.join(dir, n)
  const found = []
  try {
    const base = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data')
    for (const app of fs.readdirSync(base)) {
      const versions = path.join(base, app, 'claude-code')
      if (fs.existsSync(versions)) for (const v of fs.readdirSync(versions)) for (const build of fs.readdirSync(path.join(versions, v))) found.push({ v, bin: path.join(versions, v, build, 'claude.exe') })
    }
  } catch {} // not Windows, or no desktop app
  found.sort((a, b) => a.v.localeCompare(b.v, undefined, { numeric: true }))
  return found.filter(f => fs.existsSync(f.bin)).pop()?.bin || null
}

const quick = { bin: findClaude(), loggedIn: null, child: null, busy: false, text: '', streamed: false, turns: 0 }
const quickState = () => ({ type: 'quickState', available: !!quick.bin, loggedIn: quick.loggedIn })

function runClaude(args, cwd) {
  // Started from inside a Claude session, this server inherits that session's own
  // variables: the helper must not run as if it were that session.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !process.env.CLAUDECODE || !/^(CLAUDE|ANTHROPIC)/i.test(k)))
  const shell = /\.(cmd|bat)$/i.test(quick.bin), q = s => (shell ? `"${s}"` : s) // a .cmd needs a shell; no argument here contains a quote
  return require('child_process').spawn(q(quick.bin), args.map(q), { cwd, env, shell, windowsHide: true })
}

function stopQuick() {
  clearTimeout(quick.idle)
  // Closing its input is what ends the program: under a .cmd wrapper on Windows, kill()
  // reaches only the wrapping shell and would leave the program itself running.
  if (quick.child) { quick.child.stdin.end(); quick.child.kill() }
  quick.child = null
}

// Ends the current question: its answer goes to the chat, or the reason there is none
// (`problem`: 'login' when the program is not signed in, 'failed' or 'stopped').
function finishQuick(problem) {
  if (!quick.busy) return
  clearTimeout(quick.limit)
  quick.busy = false
  const text = quick.text.trim()
  if (problem === 'login') {
    quick.loggedIn = false
    stopQuick()
    const command = /\s/.test(quick.bin) ? `${process.platform === 'win32' ? '& ' : ''}"${quick.bin}" auth login` : `${quick.bin} auth login`
    post('assistant', command, 'quick', 'login')
  } else if (problem) post('assistant', text, 'quick', problem)
  else {
    quick.loggedIn = true
    post('assistant', text, 'quick', text ? undefined : 'empty')
    if (++quick.turns >= 20) { quick.turns = 0; stopQuick() } // a fresh helper now and then keeps its memory small and its answers quick
  }
  broadcast(quickState())
}

// One line of the helper's output: answer text as it is written, then the end of the turn.
function onQuick(j) {
  if (j.type === 'stream_event' && j.event?.delta?.type === 'text_delta') { quick.text += j.event.delta.text; quick.streamed = true }
  else if (j.type === 'assistant' && !quick.streamed) quick.text += j.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
  // A failed turn whose only text is the program's own sign-in notice; an answer that merely mentions a /login page is not one.
  else if (j.type === 'result') return finishQuick(!j.is_error ? null : /^not logged in/i.test(quick.text.trim()) ? 'login' : 'failed')
  else return
  if (quick.busy && !quick.throttle) quick.throttle = setTimeout(() => { quick.throttle = null; if (quick.busy) broadcast({ type: 'quick', text: quick.text }) }, 80)
}

function quickChild() {
  clearTimeout(quick.idle)
  quick.idle = setTimeout(stopQuick, 15 * 60_000) // not left running when nobody is asking
  if (quick.child) return quick.child
  // The helper's two small files live at one fixed place, rewritten at each start: nothing to clean up.
  const dir = path.join(require('os').tmpdir(), 'claude-simulator-quick'), rules = path.join(dir, 'rules.txt'), settings = path.join(dir, 'settings.json')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(rules, QUICK_RULES)
  fs.writeFileSync(settings, '{"disableAllHooks":true}')
  const child = (quick.child = runClaude(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--model', process.env.SIM_MODEL || 'haiku', '--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
    '--settings', settings, '--system-prompt-file', rules], ROOT))
  let buf = ''
  child.stdout.on('data', d => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { try { onQuick(JSON.parse(buf.slice(0, i))) } catch {} } // a line that is not JSON is not for us
  })
  child.stdin.on('error', () => {})
  const gone = () => {
    if (quick.child === child) quick.child = null
    finishQuick('stopped')
  }
  child.on('exit', gone).on('error', gone)
  return child
}

function ask(text) {
  quick.busy = true
  quick.text = ''
  quick.streamed = false
  quick.limit = setTimeout(stopQuick, 120_000)
  quickChild().stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `${text}\n\n${focusText()}` }] } }) + '\n')
}

// Whether the program is signed in, asked once at start so the page knows which chat mode to open in.
if (quick.bin) {
  let out = ''
  const check = runClaude(['auth', 'status'], require('os').tmpdir())
  check.stdout.on('data', d => (out += d))
  check.on('error', () => {}).on('exit', () => { try { quick.loggedIn = !!JSON.parse(out).loggedIn } catch {} ; broadcast(quickState()) })
}

function body(req) {
  return new Promise((ok, fail) => {
    const chunks = []
    let size = 0
    req.on('data', c => (size += c.length) > 5e6 ? fail(new Error('too large')) : chunks.push(c))
    req.on('end', () => ok(Buffer.concat(chunks)))
    req.on('error', fail)
  })
}

function end(res, code, text = '') { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }).end(text) }
function json(res, value) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value)) }
const isFile = abs => !!abs && fs.existsSync(abs) && fs.statSync(abs).isFile()

function file(res, abs, type) {
  if (!isFile(abs)) return end(res, 404, 'not found')
  const ext = path.extname(abs).slice(1).toLowerCase()
  res.writeHead(200, { 'content-type': type || TYPES[ext] || 'application/octet-stream', 'cache-control': 'no-store' })
  fs.createReadStream(abs).pipe(res)
}

// Writes project files only through PUT: a browser never sends PUT across sites without
// asking this server first, so another website cannot change the project.
async function handle(req, res) {
  // Only answer to a loopback Host: stops another site reaching this server by DNS rebinding.
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '')) return end(res, 403, 'bad host')
  const url = new URL(req.url, 'http://x'), p = decodeURIComponent(url.pathname), put = req.method === 'PUT'

  if (p === '/') return file(res, path.join(__dirname, 'ui.html'))
  // The editor's own files (CodeMirror), kept in vendor/ so the page loads nothing from the internet.
  if (p.startsWith('/vendor/')) {
    const abs = path.resolve(__dirname, p.slice(1))
    return file(res, abs.startsWith(path.join(__dirname, 'vendor') + path.sep) ? abs : null)
  }
  // The page's languages: one file each in lang/, so adding a language is adding a file.
  if (p === '/api/langs') return json(res, fs.readdirSync(LANG).filter(f => f.endsWith('.json')).map(f => ({ code: f.slice(0, -5), name: JSON.parse(fs.readFileSync(path.join(LANG, f), 'utf8')).name })))
  if (/^\/lang\/[\w-]+\.json$/.test(p)) return file(res, path.join(LANG, p.slice(6)))
  if (p === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    res.write(`data: ${JSON.stringify({ type: 'hello', root: ROOT, recent, chat, link: linkState(), quick: quickState() })}\n\n`)
    clients.add(res)
    return req.on('close', () => clients.delete(res))
  }
  // The header keeps web pages out, as for /api/listen below: without it any site open in
  // the browser could write lines into the chat in the assistant's name.
  if (p === '/hook' && req.method === 'POST' && req.headers['x-sim'] === 'hook') {
    const h = JSON.parse(await body(req))
    if (!sameProject(h.cwd)) return end(res, 204) // a session working on another project
    // The chat panel mirrors the session: what the user asked there and each final answer.
    if (h.hook_event_name === 'UserPromptSubmit' && h.prompt) post('user', h.prompt, 'main')
    if (h.hook_event_name === 'Stop' && typeof h.say === 'string' && h.say !== lastAnswer) post('assistant', (lastAnswer = h.say))
    send(hookEvent(h))
    return end(res, 204)
  }
  if (p === '/api/chat' && put) {
    const text = String(await body(req)).trim().slice(0, 4000)
    if (!text) return end(res, 400, 'empty')
    queue.push(text)
    listening = true // a conversation started here keeps the session coming back for the next message
    post('user', text, 'sim')
    deliver()
    broadcast(linkState())
    return end(res, 204)
  }
  if (p === '/api/ask' && put) {
    const text = String(await body(req)).trim().slice(0, 4000)
    if (!text) return end(res, 400, 'empty')
    if (quick.busy) return end(res, 409, 'busy')
    post('user', text, 'quick')
    if (quick.bin) ask(text)
    else post('assistant', '', 'quick', 'missing')
    return end(res, 204)
  }
  if (p === '/api/warm' && put) {
    if (quick.bin && quick.loggedIn) quickChild() // started ahead of the first question, which then skips the wait
    return end(res, 204)
  }
  if (p === '/api/listening' && put) {
    listening = String(await body(req)) === 'true'
    if (!listening) release()
    broadcast(linkState())
    return end(res, 204)
  }
  // The session's Stop hook asks here for the next chat message. The header keeps web
  // pages out: a browser cannot send it across sites without asking this server first.
  if (p === '/api/listen' && req.headers['x-sim'] === 'hook') {
    if (!sameProject(url.searchParams.get('cwd'))) return end(res, 204) // chat messages go only to this project's session
    release() // a newer turn end replaces an older one
    waiter = res
    req.on('close', () => { if (waiter === res) waiter = null; broadcast(linkState()) })
    deliver()
    if (waiter && !listening) release()
    else if (waiter) holdTimer = setTimeout(release, 25 * 60_000)
    return broadcast(linkState())
  }
  if (p === '/api/root') return end(res, 200, ROOT)
  if (p === '/api/tree') return json(res, { files: walk(), max: MAX_FILES })
  if (p === '/api/search') return json(res, search((url.searchParams.get('q') || '').toLowerCase()))
  if (p === '/api/focus') {
    if (!put) return end(res, 200, focusText())
    const f = JSON.parse(await body(req))
    focus = f && (f.path || f.note) ? { ...f, at: Date.now() } : null
    return end(res, 204)
  }
  if (p === '/api/revert' && put) {
    const h = history.get(+url.searchParams.get('id')), abs = h && inside(h.path)
    if (!abs) return end(res, 404, 'not found')
    if (h.before !== snap.get(h.path)) fromUser.add(h.path) // as in /api/file below
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, h.before)
    return end(res, 204)
  }
  if (p === '/api/file') {
    const rel = url.searchParams.get('path') || '', abs = inside(rel)
    if (!isFile(abs)) return end(res, 404, 'not found')
    if (!put) return file(res, abs, 'text/plain; charset=utf-8')
    // shortcut: the previewed page shares this origin, so its scripts could also PUT here;
    // serve the preview from a second port if untrusted projects are ever previewed.
    // The mark names the user as the author of the change event this write causes. A write
    // that changes nothing causes none, and its mark would land on the assistant's next change.
    const own = path.relative(ROOT, abs).split(path.sep).join('/'), text = await body(req)
    if (String(text) !== snap.get(own)) fromUser.add(own)
    fs.writeFileSync(abs, text)
    return end(res, 204)
  }
  if (p.startsWith('/preview/')) {
    let abs = inside(p.slice(9))
    if (abs && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) abs = path.join(abs, 'index.html')
    if (!isFile(abs) || !/\.html?$/i.test(abs)) return file(res, abs)
    // The probe goes after the doctype: before it the browser would drop to quirks mode.
    const html = annotate(fs.readFileSync(abs, 'utf8')).replace(/^\s*(<!doctype[^>]*>)?/i, start => start + PROBE)
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html)
  }
  end(res, 404, 'not found')
}

for (const rel of walk()) snap.set(rel, read(path.join(ROOT, rel)))

const timers = new Map()
fs.watch(ROOT, { recursive: true }, (_, f) => {
  if (!f || UNLISTED.test(f)) return
  clearTimeout(timers.get(f)) // editors and Windows fire several events per save
  timers.set(f, setTimeout(() => { timers.delete(f); onChange(f) }, 80))
})

setInterval(() => { for (const c of clients) c.write(': ping\n\n') }, 25_000).unref()

http.createServer((req, res) => handle(req, res).catch(e => end(res, 400, e.message)))
  .listen(PORT, '127.0.0.1', () => console.log(`Simulator: http://127.0.0.1:${PORT}  watching ${ROOT}`))
