import { WebSocket } from 'ws'

function ask(text) {
  return new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:8788/ws')
    let out = '', tools = []
    const start = Date.now()
    let done = false
    const finish = (tag) => {
      if (done) return
      done = true
      console.log(`"${text}" | ${tag} ${Date.now() - start}ms tools=${tools.join(',') || '-'} urdu=${/[\u0600-\u06FF]/.test(out)} | ${JSON.stringify(out.replace(/\s+/g, ' ').trim().slice(0, 160))}`)
      ws.close(); resolve()
    }
    ws.on('open', () => ws.send(JSON.stringify({ type: 'ask', id: `o-${Date.now()}`, text })))
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'text') out += m.delta ?? ''
      if (m.type === 'tool') tools.push(m.name)
      if (m.type === 'error') out += ` [ERROR: ${m.message}]`
      if (m.type === 'done') finish('done')
    })
    setTimeout(() => finish('TIMEOUT'), 60000)
  })
}

await ask('youtube pe koi song 150 second se bajao')
await ask('10 second aage karo')

const targets = await (await fetch('http://127.0.0.1:9222/json/list')).json()
const page = targets.find((t) => t.type === 'page' && /youtube\.com\/watch/.test(t.url))
if (!page) { console.log('no watch tab'); process.exit(0) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r) => ws.once('open', r))
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `(()=>{const v=document.querySelector('video');return v?JSON.stringify({t:Math.round(v.currentTime),dur:Math.round(v.duration||0),paused:v.paused}):'no video'})()`, returnByValue: true } }))
ws.once('message', (raw) => {
  const m = JSON.parse(raw.toString())
  console.log('video state:', m.result?.result?.value ?? JSON.stringify(m))
  ws.close()
})
