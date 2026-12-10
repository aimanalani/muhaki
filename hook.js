// Claude Code hook: forwards the event on stdin to the simulator, with the last thing
// Claude said (its reason for the step). Never blocks Claude: if the simulator is not
// running it fails silently within half a second.
const fs = require('fs')

// The newest assistant text in the session transcript, read from the file's tail.
function lastSaid(file) {
  try {
    const fd = fs.openSync(file, 'r'), size = fs.fstatSync(fd).size, len = Math.min(size, 200_000)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, size - len)
    fs.closeSync(fd)
    const lines = buf.toString('utf8').split('\n')
    for (let i = lines.length - 1; i > 0; i--) { // line 0 may be cut in half
      if (!lines[i].includes('"type":"assistant"')) continue
      const text = JSON.parse(lines[i]).message.content.find(b => b.type === 'text' && b.text.trim())
      if (text) return text.text.trim()
    }
  } catch {} // unreadable or unexpected transcript: send the event without the text
}

let body = '', cwd = ''
process.stdin.on('data', d => (body += d)).on('end', () => {
  try {
    const h = JSON.parse(body)
    cwd = h.cwd || ''
    if (h.hook_event_name === 'PreToolUse' || h.hook_event_name === 'Stop') {
      h.say = lastSaid(h.transcript_path)
      body = JSON.stringify(h)
    }
  } catch {}
  const http = require('http'), to = { host: '127.0.0.1', port: process.env.SIM_PORT || 4321, timeout: 500 }
  const quiet = req => req.on('error', () => {}).on('timeout', () => req.destroy())
  quiet(http.request({ ...to, path: '/hook', method: 'POST', headers: { 'x-sim': 'hook' } }, res => {
    res.resume()
    // The turn just ended: ask the simulator's chat for the user's next message. The
    // simulator answers at once when its chat is not in use, and holds the request while
    // it is; a message comes back as a "block" decision, which makes Claude Code continue
    // the same session with that message.
    if (!body.includes('"hook_event_name":"Stop"')) return
    quiet(http.get({ ...to, path: '/api/listen?cwd=' + encodeURIComponent(cwd), headers: { 'x-sim': 'hook' }, timeout: 26 * 60_000 }, wait => {
      let text = ''
      wait.on('data', d => (text += d)).on('end', () => wait.statusCode === 200 && text && process.stdout.write(JSON.stringify({ decision: 'block', reason: text })))
    }))
  })).end(body)
  // A new prompt: what the user is pointing at in the simulator goes to stdout, which
  // Claude Code adds to the prompt's context, so "change this" has a target.
  if (body.includes('"UserPromptSubmit"')) {
    quiet(http.get({ ...to, path: '/api/focus' }, res => {
      let text = ''
      res.on('data', d => (text += d)).on('end', () => res.statusCode === 200 && text && process.stdout.write(text))
    }))
  }
})
