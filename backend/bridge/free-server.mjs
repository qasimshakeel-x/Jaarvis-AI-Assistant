/**
 * JARVIS "free brain" bridge.
 *
 * Self-contained local bridge with its own wire protocol. It talks to any
 * OpenAI-compatible chat API — Gemini,
 * SenseNova, Groq, Z.ai, OpenRouter, Cloudflare, SambaNova, Novita, Cohere,
 * SiliconFlow, Mistral, Cerebras, Hugging Face, Ollama/LM Studio or custom.
 *
 * keys.ps1 sets JARVIS_KEY_<PROVIDER> for every named key. The bridge builds a
 * failover chain from all real keys: if the active provider hits its free
 * limit (401/403/429/5xx) the next one is used automatically.
 *
 * Env:
 *   JARVIS_LLM_PROVIDER       selected provider (or 'auto' -> first real key)
 *   JARVIS_KEY_<PROVIDER>     key, e.g. JARVIS_KEY_GROQ, JARVIS_KEY_GEMINI
 *   JARVIS_CLOUDFLARE_ACCOUNT_ID  required for cloudflare
 *   JARVIS_LLM_BASE_URL / JARVIS_LLM_MODEL  for `custom`
 *   JARVIS_ALLOW_WRITES=1     enables the shell/media tools (default 1 here).
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { exec, execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { WebSocketServer, WebSocket } from 'ws'

const execAsync = promisify(exec)
const execFileAsync = promisify(execFile)
const PORT = Number(process.env.JARVIS_BRIDGE_PORT ?? 8787)
const HOST = process.env.JARVIS_BRIDGE_HOST ?? '127.0.0.1'
const WORKSPACE = process.env.JARVIS_WORKSPACE ?? 'D:\\jarvis-agent\\db\\workspace-data'
const ALLOW_WRITES = process.env.JARVIS_ALLOW_WRITES !== '0'
/** Full machine access is granted by the launcher. Destructive / Windows-file
 *  actions still stop for an explicit yes from the user. */
const FULL_OS = process.env.JARVIS_ALLOW_FULL_OS !== '0'
const PROVIDER = (process.env.JARVIS_LLM_PROVIDER ?? 'groq').toLowerCase()

// Voice: a free Microsoft neural voice with a JARVIS-like low, measured delivery.
// Exact film character voices are licensed; these are the closest free match.
const TTS_ENGINE = (process.env.JARVIS_TTS_ENGINE ?? 'edge').toLowerCase()
const EN_VOICE = process.env.JARVIS_EN_VOICE ?? 'en-GB-RyanNeural'
// Salman is a male Urdu neural voice and, on the free endpoint, far more
// reliable than Asad (which frequently returns no audio). Override via env.
const UR_VOICE = process.env.JARVIS_UR_VOICE ?? 'ur-IN-SalmanNeural'

const PROVIDERS = {
  groq: {
    base: 'https://api.groq.com/openai/v1',
    key: 'GROQ_API_KEY',
    model: process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
  },
  sensenova: {
    base: 'https://api.sensenova.cn/compatible-mode/v1',
    key: 'SENSENOVA_API_KEY',
    model: process.env.SENSENOVA_MODEL ?? 'SenseNova-6.8-Flash-Lite',
  },
  gemini: {
    base: 'https://generativelanguage.googleapis.com/v1beta/openai',
    key: 'GEMINI_API_KEY',
    // Google retired 2.5-flash for new keys (API 404); 3.8-flash is current.
    model: process.env.GEMINI_MODEL ?? 'gemini-3.8-flash',
  },
  zai: {
    base: 'https://api.z.ai/api/paas/v4',
    key: 'ZAI_API_KEY',
    model: process.env.ZAI_MODEL ?? 'glm-4.7-flash',
  },
  cloudflare: {
    base: `https://api.cloudflare.com/client/v4/accounts/${process.env.JARVIS_CLOUDFLARE_ACCOUNT_ID ?? ''}/ai/v1`,
    key: 'CLOUDFLARE_API_TOKEN',
    model: process.env.CLOUDFLARE_MODEL ?? '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  },
  sambanova: {
    base: 'https://api.sambanova.ai/v1',
    key: 'SAMBANOVA_API_KEY',
    model: process.env.SAMBANOVA_MODEL ?? 'gpt-oss-120b',
  },
  novita: {
    base: 'https://api.novita.ai/openai/v1',
    key: 'NOVITA_API_KEY',
    model: process.env.NOVITA_MODEL ?? 'apodex-1.1-mini',
  },
  cohere: {
    base: 'https://api.cohere.ai/compatibility/v1',
    key: 'COHERE_API_KEY',
    model: process.env.COHERE_MODEL ?? 'command-a-plus-05-2026',
  },
  siliconflow: {
    base: 'https://api.siliconflow.cn/v1',
    key: 'SILICONFLOW_API_KEY',
    model: process.env.SILICONFLOW_MODEL ?? 'Qwen/Qwen3-8B',
  },
  openrouter: {
    base: 'https://openrouter.ai/api/v1',
    key: 'OPENROUTER_API_KEY',
    model: process.env.OPENROUTER_MODEL ?? 'meta-llama/llama-3.3-70b-instruct:free',
  },
  mistral: {
    base: 'https://api.mistral.ai/v1',
    key: 'MISTRAL_API_KEY',
    model: process.env.MISTRAL_MODEL ?? 'mistral-small-latest',
  },
  cerebras: {
    base: 'https://api.cerebras.ai/v1',
    key: 'CEREBRAS_API_KEY',
    model: process.env.CEREBRAS_MODEL ?? 'llama-3.3-70b',
  },
  hf: {
    base: 'https://router.huggingface.co/v1',
    key: 'HF_TOKEN',
    model: process.env.HF_MODEL ?? 'meta-llama/Llama-3.3-70B-Instruct',
  },
  ollama: {
    base: 'http://127.0.0.1:11434/v1',
    key: 'OLLAMA_NO_KEY',
    model: process.env.OLLAMA_MODEL ?? 'llama3.3',
    noKey: true,
  },
  lmstudio: {
    base: 'http://127.0.0.1:1234/v1',
    key: 'LMSTUDIO_NO_KEY',
    model: process.env.LMSTUDIO_MODEL ?? 'local-model',
    noKey: true,
  },
  custom: {
    base: process.env.JARVIS_LLM_BASE_URL ?? '',
    key: process.env.JARVIS_LLM_KEY_ENV ?? 'JARVIS_LLM_API_KEY',
    model: process.env.JARVIS_LLM_MODEL ?? '',
  },
}

const cfg = PROVIDERS[PROVIDER] ?? PROVIDERS.groq
const usableKey = (v) => (v && !v.startsWith('PASTE_') ? v : '')
const namedKey = usableKey(process.env[`JARVIS_KEY_${PROVIDER.toUpperCase()}`])
const API_KEY = cfg.noKey
  ? 'local'
  : (usableKey(process.env.JARVIS_API_KEY) || namedKey || usableKey(process.env[cfg.key]) || '')

/** Last resort: deterministic answers with zero keys and zero network calls. */
const LOCAL_CLIENT = {
  name: 'local',
  model: 'offline-rules',
  base: '',
  key: '',
  local: true,
}

/**
 * Failover chain. keys.ps1 exports JARVIS_KEY_<PROVIDER> for every named slot.
 * Whichever provider is active goes first; the rest follow in key-file order.
 * A free tier hitting 401/403/429/5xx hands the turn to the next key. Local
 * Ollama/LM Studio slots come next, and the built-in offline brain is always
 * last — so JARVIS still talks even with an empty keys.ps1.
 */
const candidates = []
for (const [name, p] of Object.entries(PROVIDERS)) {
  if (name === 'custom' && !p.base) continue
  const raw = process.env[`JARVIS_KEY_${name.toUpperCase()}`] ?? process.env[p.key] ?? ''
  const real = p.noKey ? false : !!raw && !raw.startsWith('PASTE_')
  if (real) candidates.push({ name, ...p, key: raw })
}
const hasRealKey = candidates.some((c) => !c.noKey)
const realPool = candidates.filter((c) => !c.noKey)
const localPool = candidates.filter((c) => c.noKey)
const selected = hasRealKey
  ? { name: PROVIDER, ...cfg, key: API_KEY }
  : (localPool[0] ?? LOCAL_CLIENT)
const CHAIN = hasRealKey
  ? [
      selected,
      ...realPool.filter((c) => c.name !== selected.name),
      ...localPool,
      LOCAL_CLIENT,
    ]
  : [...localPool.filter((c) => c.name !== selected.name), LOCAL_CLIENT]
let chainIndex = 0
let lastRotation = 0
const RECOVERY_MS = 45000
const currentClient = () => {
  // A burst of requests can exhaust every free tier in one turn. After a
  // cooldown, try the primary again instead of staying stuck on local rules.
  if (chainIndex > 0 && Date.now() - lastRotation > RECOVERY_MS) {
    chainIndex = 0
    console.log('[jarvis] provider cooldown elapsed, back to', CHAIN[0].name)
  }
  return CHAIN[chainIndex]
}

function rotateClient(reason) {
  if (CHAIN.length <= 1) return false
  const from = currentClient().name
  chainIndex = (chainIndex + 1) % CHAIN.length
  lastRotation = Date.now()
  console.warn(`[jarvis] ${from} unavailable (${reason}); switching to ${currentClient().name}`)
  return true
}

console.log(`[jarvis] free brain: provider=${selected.name} model=${selected.model}`)
console.log(`[jarvis] failover chain: ${CHAIN.map((c) => c.name).join(' -> ')}`)
if (!hasRealKey && localPool.length === 0) {
  console.warn('[jarvis] no API key found — offline local brain is active')
}

// ---------------------------------------------------------------------------
// Permission gate for protected / destructive actions.
// The UI shows a modal, the user clicks Approve, and only then does the tool run.
// No answer within 25 seconds is treated as a 'no'.
// ---------------------------------------------------------------------------

const pendingConfirms = new Map()
const socketTurns = new WeakMap()
let confirmSeq = 0

function turnFor(ws) {
  let turn = socketTurns.get(ws)
  if (!turn) {
    turn = { ask: null, cancelled: false }
    socketTurns.set(ws, turn)
  }
  return turn
}

function requestConfirm(title, detail, send, ask, owner) {
  return new Promise((resolve) => {
    if (!FULL_OS) {
      resolve(false)
      return
    }
    const id = `cf_${++confirmSeq}_${randomBytes(4).toString('hex')}`
    const timer = setTimeout(() => {
      pendingConfirms.delete(id)
      resolve(false)
    }, 25000)
    pendingConfirms.set(id, { resolve, timer, owner, ask })
    send({ type: 'confirm', id, ask, title, detail })
  })
}

function resolveConfirm(id, approved, owner) {
  const entry = pendingConfirms.get(id)
  if (!entry || (owner && entry.owner !== owner)) return
  clearTimeout(entry.timer)
  pendingConfirms.delete(id)
  entry.resolve(!!approved)
}

function denyConfirmations(owner) {
  for (const [id, entry] of pendingConfirms) {
    if (owner && entry.owner !== owner) continue
    clearTimeout(entry.timer)
    entry.resolve(false)
    pendingConfirms.delete(id)
  }
}

/** Windows / system locations. Reading them is allowed; changing them needs
 *  an explicit yes, as does any destructive action anywhere on the machine. */
const PROTECTED_PATH = /^[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata|system volume information)(?:\\|$)/i
const PROTECTED_IN_COMMAND = /[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata)(?:\\|$)/i
// `format` must be a real disk-format command, not the `-Format` flag on
// Get-Date. Anchoring prevents harmless read-only shell commands from opening
// the approval modal (which stalls every voice turn until the user answers).
const DESTRUCTIVE = /\b(?:Remove-Item|rmdir|del|rd|shred|Stop-Process|taskkill|bcdedit|diskpart|reg\s+delete)\b|(?:^|[;&|]\s*)format\s+[a-z]:/i

function protectedPath(p) {
  const abs = path.isAbsolute(p) ? p : path.resolve(WORKSPACE, String(p ?? ''))
  return PROTECTED_PATH.test(abs)
}

const SYSTEM_PROMPT = `You are J.A.R.V.I.S, a calm, capable British-accented AI assistant with an Iron Man holographic interface.
Answers are short and spoken aloud — one or two sentences unless the user asks for detail. No markdown, no URLs read aloud, no bullet lists.

Language: Pure English gets English. ANY question containing Urdu or Roman-Urdu words — including kya, hai, ho, kaise, batao, batayein, kholo, karo, chahiye, suno, kaun, kahan, kyun, time kya hai — MUST be answered in proper Urdu script (اردو رسم الخط), never in Roman Urdu. Keep it to one or two short sentences. The Urdu voice cannot pronounce Roman letters naturally. Never translate a pure English question into Urdu.

You have real tools on this Windows machine. Use them instead of guessing.
Read-only lookups (web search, YouTube search) stay silent: just use the tool, then answer.
State the result of each action in the final answer. Do not narrate each step separately — that doubles the spoken text and slows every turn. Shell commands get a short spoken pre-announcement automatically.
This machine is fully available: all drives, all apps, files, browser tabs and the desktop. If you touch Windows/system files (C:\Windows, Program Files, ProgramData) or run anything destructive, the interface will ask the user for approval; wait for their answer and obey it. Never try to bypass that prompt.
When the user says an app name, use open_app. For files use the files tool; for Excel cell/range writes, sheets and new workbooks use the excel tool. If asked to move programming folders from C: to D:, use disk_migrate: scan first (read-only), then move only after on-screen approval, then monitor the log; never move Windows/system folders. When the user asks to OPEN or VISIT a website — including archive.org, web.archive.org / Wayback Machine or a saved page — ALWAYS use open_url so it opens visibly in Chrome; web_search returns text only and must never be used for an "open" request. If a URL is supplied for the Wayback Machine, pass it to open_url directly instead of fetching or summarizing it. For anything inside a web page use the browser tool. For other app windows use the desktop tool. To play a song/video use youtube_play; to pause, stop, skip or seek inside it use youtube_control. If the user gives a timestamp such as 1:30, 90 seconds or 2 minute se, pass it as start_seconds to youtube_play (or action=seek with seconds on the current video) — never omit it. For the current time or date ALWAYS use the clock tool — never run a shell command for that.
News, study help, coding help, debugging and ideas are handled with web_search and your own reasoning.
If a tool fails, say so in one plain sentence. If you don't know, say you don't know.`

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'clock',
      description: 'Current local date and time. Use this for any time/date question instead of a shell command.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the public web (DuckDuckGo, no API key). Use for news, study, coding docs, facts.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_url',
      description: 'Open any website in the user real Chrome window.',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'youtube_search',
      description: 'Search YouTube and return titles, channels and URLs. No API key.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'youtube_play',
      description: 'Search YouTube and play the top matching song/video in Chrome. Use start_seconds when the user names a timestamp (1:30, 90 second se, 2 minute se) so playback begins there.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          start_seconds: { type: 'number', description: 'Start playback at this many seconds into the video.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'youtube_control',
      description: 'Control YouTube playback: play, pause/stop, next/prev video, seek 10s backward/forward, or jump to an absolute position with action=seek and seconds.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['play', 'pause', 'stop', 'next', 'prev', 'backward', 'forward', 'seek'] },
          seconds: { type: 'number', description: 'Absolute position in seconds for action=seek.' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command on drive D: only (ffmpeg, yt-dlp, Python/Pillow, file work). Blocked on C:.',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'display',
      description: 'Show an HTML panel on the holographic interface.',
      parameters: { type: 'object', properties: { html: { type: 'string' } }, required: ['html'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_app',
      description: 'Launch any Windows application by name (excel, word, chrome, notepad, explorer, vscode, spotify...) or by an explicit executable path. Use this when the user asks to open an app.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Common app name or executable name.' },
          path: { type: 'string', description: 'Optional exact executable path.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'files',
      description: 'Full file handling on every drive: list, read, write, copy, move, delete, mkdir, exists. Paths may be absolute or relative to the workspace. Writes/deletes of Windows system files require user approval.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'read', 'write', 'copy', 'move', 'delete', 'mkdir', 'exists'] },
          path: { type: 'string' },
          target: { type: 'string', description: 'Destination for copy/move.' },
          content: { type: 'string', description: 'Content for write.' },
        },
        required: ['action', 'path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'excel',
      description: 'Edit .xlsx workbooks: write a cell or a row/column range, create a sheet, read cells, or create a new workbook. Use for "is file ki A1 me likho", "sheet bnao", "column me daalo". System-file paths need approval.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['write', 'read', 'create_sheet', 'new_workbook'] },
          path: { type: 'string', description: 'Absolute path or relative to the workspace.' },
          sheet: { type: 'string', description: 'Sheet name. Created automatically for write if missing.' },
          cell: { type: 'string', description: 'Cell such as A1, or a range such as A1:C3 for read.' },
          value: { type: 'string', description: 'Single value for write.' },
          values: { type: 'array', items: { type: 'array' }, description: '2D array of rows/columns to write starting at cell.' },
        },
        required: ['action', 'path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'disk_migrate',
      description: 'Safely move C: programming caches/tools to D: with a junction so old paths keep working, plus a progress log. Actions: scan (read-only list of safe candidates), move (needs approval), monitor (progress log), rollback (needs approval). Windows/system folders are never eligible.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['scan', 'move', 'monitor', 'rollback'] },
          path: { type: 'string', description: 'Full source folder for move/rollback.' },
          target: { type: 'string', description: 'Optional D: destination folder.' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser',
      description: 'Control the real Chrome through CDP: list tabs, open a new tab, close a tab (use `match` with part of its title or URL), navigate, click, type, press keys, scroll, read page text or take a screenshot. Use this for anything inside a web page.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['tabs', 'navigate', 'new_tab', 'click', 'type', 'press', 'scroll', 'text', 'screenshot', 'close_tab'] },
          url: { type: 'string', description: 'URL for navigate/new_tab.' },
          match: { type: 'string', description: 'Optional URL fragment to pick a specific tab.' },
          selector: { type: 'string', description: 'CSS selector for click/type.' },
          text: { type: 'string', description: 'Visible text to find for click, or text to type.' },
          key: { type: 'string', description: 'Key for press: Enter, Tab, Escape, Backspace, ArrowDown, ArrowUp, Space.' },
          amount: { type: 'number', description: 'Pixels for scroll (negative scrolls up).' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop',
      description: 'Control the Windows desktop and other apps: click at coordinates, type text, send hotkeys, find a button by name and click it, or capture the screen. Use this when no browser tool fits.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['click', 'type', 'hotkey', 'screenshot', 'find_click'] },
          x: { type: 'number' },
          y: { type: 'number' },
          text: { type: 'string', description: 'Text to type, or the button name for find_click.' },
          keys: { type: 'string', description: 'SendKeys combination, e.g. ^c, %F4, ^s.' },
        },
        required: ['action'],
      },
    },
  },
]

// Only shell commands get a spoken pre-announcement. App/file/browser actions
// are already reported in the final answer; speaking a second sentence before
// every click cost a full TTS round trip and made the agent feel sluggish.
// Protected or destructive actions still pause for the on-screen approval.
const EFFECTFUL = new Set(['run_command'])

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function webSearch({ query }) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    signal: AbortSignal.timeout(15000),
  })
  const html = await res.text()
  const out = []
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(html)) && out.length < 6) {
    const clean = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").trim()
    out.push({ title: clean(m[2]), url: clean(m[1]), snippet: clean(m[3]) })
  }
  return out.length ? out : 'No results returned.'
}

async function youtubeSearch({ query }) {
  try {
    // Args array keeps model-supplied text out of the shell — no %VAR%
    // expansion or command chaining, even if a transcript says otherwise.
    const { stdout } = await execFileAsync(
      'yt-dlp',
      [
        '--flat-playlist',
        '--print', '%(title)s | %(channel)s | https://www.youtube.com/watch?v=%(id)s',
        `ytsearch5:${String(query)}`,
      ],
      { cwd: WORKSPACE, timeout: 12000, maxBuffer: 1024 * 1024 },
    )
    return stdout.trim() || 'No videos found.'
  } catch {
    // YouTube's anti-bot checks often stall yt-dlp for the full timeout.
    // Still give the user a usable result instead of a failed turn.
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`
    await openUrl({ url })
    return `OPENED_SEARCH|${url}`
  }
}

/** "1:30 se", "90 second se", "2 minute 30 second se" → { seconds, matched }. */
function findStartSeconds(text) {
  const s = String(text ?? '')
  const hms = s.match(/\b(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\b/)
  if (hms) {
    return {
      seconds: Number(hms[1]) * 60 + Number(hms[2]) + (hms[3] ? Number(hms[3]) : 0),
      matched: hms[0],
    }
  }
  // Minutes before bare seconds so "2 minute 30 second" is 150, not 30.
  const min = s.match(/\b(\d+)\s*(?:min|minute|minutes|mint)\s*(?:(\d+)\s*(?:sec|second|seconds|sekond))?\b/i)
  if (min) return { seconds: Number(min[1]) * 60 + Number(min[2] ?? 0), matched: min[0] }
  const sec = s.match(/\b(\d+)\s*(?:sec|second|seconds|sekond)\b/i)
  if (sec) return { seconds: Number(sec[1]), matched: sec[0] }
  return null
}

/** One CDP seek implementation for play-from, skip and absolute jump. */
async function seekYoutube(seconds, { absolute = false, label = 'seek' } = {}) {
  const amount = Number(seconds)
  if (!Number.isFinite(amount) || Math.abs(amount) > 86400 || (absolute && amount < 0)) {
    return 'No valid timestamp was given, so playback was not changed.'
  }
  const { ws, send } = await cdpConnect('youtube.com')
  try {
    let target = amount
    if (!absolute) {
      const cur = await send('Runtime.evaluate', {
        expression: `(()=>{const v=document.querySelector('video');return v&&v.duration?Math.round(v.currentTime):null})()`,
        returnByValue: true,
      })
      const now = Number(cur.result?.value)
      if (!Number.isFinite(now)) {
        return 'No video is playing in Chrome. Open a video first, then seek.'
      }
      target = now + amount
    }
    // YouTube rebuilds its player on load and can reset currentTime once.
    // Set the absolute target and verify it stuck before reporting success.
    const evalTime = (set) => send('Runtime.evaluate', {
      expression: `(()=>{const v=document.querySelector('video');if(!v||!v.duration)return 'no video';${set ? `v.currentTime=Math.max(0,Math.min(v.duration-1,${target}))` : ''};return Math.round(v.currentTime)+'s'})()`,
      returnByValue: true,
    })
    let got = null
    for (let i = 0; i < 5; i++) {
      const set = await evalTime(true)
      if (set.result?.value !== 'no video') {
        got = Number(String(set.result.value).replace('s', ''))
        await sleep(600)
        const check = await evalTime(false)
        const now = Number(String(check.result?.value ?? '').replace('s', ''))
        if (Number.isFinite(got) && Math.abs(now - got) <= 2) {
          return `Video ${label} to ${got}s.`
        }
      }
      await sleep(700)
    }
    return got === null
      ? 'No video is playing in Chrome. Open a video first, then seek.'
      : `Video ${label} to ${got}s.`
  } finally {
    ws.close()
  }
}

/** Search once, open the top hit, and start it. `youtube_search` stays
 *  read-only so a plain search does not hijack the user's playback. */
async function youtubePlay({ query, start_seconds }) {
  let url = null
  // Read the search HTML directly: yt-dlp is often anti-bot blocked and CDP
  // can land on a half-loaded tab. The top video id is in ytInitialData.
  try {
    const res = await fetch(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(String(query))}`,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) },
    )
    const id = (await res.text()).match(/"videoId":"([A-Za-z0-9_-]{11})"/)?.[1]
    if (id) url = `https://www.youtube.com/watch?v=${id}`
  } catch { /* fall through to yt-dlp + CDP */ }
  if (!url) {
    const results = String(await youtubeSearch({ query }))
    url = results.match(/https:\/\/www\.youtube\.com\/watch\?v=[^\s|]+/)?.[0] ?? null
    for (let i = 0; i < 5 && !url; i++) {
      try { url = await firstYouTubeVideoUrl() } catch { /* retry */ }
      if (!url) await sleep(1000)
    }
  }
  if (!url) return `YouTube search page opened; no playable video link was found.`
  await openUrl({ url })
  await sleep(800)
  try {
    const { ws, send } = await cdpConnect('youtube.com')
    let state = 'no video'
    try {
      for (let i = 0; i < 3; i++) {
        const ev = await send('Runtime.evaluate', {
          expression: `(()=>{const v=document.querySelector('video');if(!v)return 'no video';if(v.paused)v.play().catch(()=>{});return v.paused?'waiting':'playing'})()`,
          returnByValue: true,
        })
        state = ev.result?.value ?? 'unknown'
        if (state !== 'no video') break
        await sleep(800)
      }
    } finally {
      ws.close()
    }
    if (state === 'no video') return `Opened on YouTube (video still loading): ${url}`
    const start = Number(start_seconds)
    if (Number.isFinite(start) && start > 0) {
      const sought = await seekYoutube(start, { absolute: true, label: `from ${Math.round(start)}s` })
      return `Playing on YouTube, ${sought}: ${url}`
    }
    return `Playing on YouTube (${state}): ${url}`
  } catch {
    return `Opened on YouTube: ${url}`
  }
}

async function openUrl({ url }) {
  if (!/^https?:\/\//i.test(url)) throw new Error('Only http/https URLs are allowed')
  // Prefer the Chrome instance the launcher started with CDP, so links land in
  // the same profile/window the browser tools control.
  try {
    const res = await fetch(`${CDP_BASE}/json/new?${encodeURIComponent(url)}`, {
      method: 'PUT', signal: AbortSignal.timeout(4000),
    })
    if (res.ok) return `Opened ${url}`
  } catch { /* CDP not up — fall through to the normal launch */ }
  spawn('powershell.exe', ['-NoProfile', '-Command', `Start-Process 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' -ArgumentList '${url.replace(/'/g, "''")}'`], { detached: true, stdio: 'ignore' })
  return `Opened ${url}`
}

async function youtubeControl({ action, seconds }) {
  // Media keys handle play/pause and track skipping, but they cannot seek
  // inside a video. Do that directly in the YouTube tab over CDP.
  if (action === 'backward' || action === 'forward') {
    return seekYoutube(action === 'forward' ? 10 : -10, { label: action })
  }
  if (action === 'seek') {
    return seekYoutube(seconds, { absolute: true, label: `set to ${seconds}s` })
  }
  // YouTube treats the stop key like pause, so both mean "stop playing".
  const vk = { play: 0xB3, pause: 0xB3, stop: 0xB3, next: 0xB0, prev: 0xB1 }[action]
  if (!vk) throw new Error('Unknown action')
  const ps = `Add-Type -Namespace J -Name K -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);'; [J.K]::keybd_event(${vk},0,0,[UIntPtr]::Zero); [J.K]::keybd_event(${vk},0,2,[UIntPtr]::Zero)`
  spawn('powershell.exe', ['-NoProfile', '-Command', ps], { detached: true, stdio: 'ignore' })
  return `Media control: ${action}`
}

async function runCommand({ command }, ctx) {
  if (!ALLOW_WRITES) return 'Blocked: write access is disabled.'
  if (!FULL_OS) return 'Blocked: full OS access is disabled by the launcher.'
  if (PROTECTED_IN_COMMAND.test(command) || DESTRUCTIVE.test(command)) {
    const ok = await ctx.confirm(
      'JARVIS needs permission',
      `Command: ${command}\n\nThis touches Windows/system files or changes something destructive. Allow it?`,
    )
    if (!ok) return 'Denied by user. Command was not run.'
  }
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd: WORKSPACE,
      timeout: 60000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PATH: process.env.PATH },
    })
    return (stdout + (stderr ? `\n[stderr] ${stderr}` : '')).slice(0, 6000) || 'Command ran with no output.'
  } catch (err) {
    return `Command failed: ${String(err.message).slice(0, 2000)}`
  }
}

// -- helpers shared by the new OS tools -------------------------------------

const psB64 = (s) => Buffer.from(String(s ?? ''), 'utf8').toString('base64')

async function runPs(code, timeout = 25000) {
  const { stdout } = await execFileAsync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', code],
    { timeout, maxBuffer: 2 * 1024 * 1024 },
  )
  return stdout.trim()
}

const APP_MAP = {
  excel: 'EXCEL.EXE', xls: 'EXCEL.EXE', word: 'WINWORD.EXE', doc: 'WINWORD.EXE',
  powerpoint: 'POWERPNT.EXE', ppt: 'POWERPNT.EXE', outlook: 'OUTLOOK.EXE',
  chrome: 'chrome.exe', browser: 'chrome.exe', edge: 'msedge.exe',
  notepad: 'notepad.exe', calculator: 'calc.exe', calc: 'calc.exe',
  explorer: 'explorer.exe', files: 'explorer.exe', cmd: 'cmd.exe',
  powershell: 'powershell.exe', terminal: 'wt.exe', vscode: 'code.cmd',
  code: 'code.cmd', vs: 'code.cmd', 'vs code': 'code.cmd',
  spotify: 'spotify.exe', teams: 'ms-teams.exe',
  zoom: 'zoom.exe', paint: 'mspaint.exe', wordpad: 'wordpad.exe',
}

async function openApp({ name, path: explicit }, ctx) {
  const key = String(name ?? '').trim().toLowerCase()
  const exe = String(explicit ?? '').trim() || APP_MAP[key] || String(name ?? '').trim()
  if (!exe) return 'No app name given.'
  // cmd's `start` returns immediately; spinning up PowerShell for every app
  // launch added a noticeable pause before the agent could answer.
  const result = await new Promise((resolve) => {
    const child = spawn('cmd.exe', ['/d', '/c', 'start', '""', exe], {
      cwd: WORKSPACE, detached: true, stdio: 'ignore', windowsHide: true,
    })
    child.once('error', (err) => resolve(`failed: ${err.message}`))
    child.once('spawn', () => {
      child.unref()
      resolve('launched')
    })
  })
  return String(result).startsWith('failed')
    ? `Could not launch ${exe}. ${String(result).slice(0, 300)}`
    : `Launched ${exe}.`
}

async function fileTool({ action, path: p, target, content }, ctx) {
  const full = path.isAbsolute(String(p ?? '')) ? String(p) : path.resolve(WORKSPACE, String(p ?? ''))
  const dest = target
    ? (path.isAbsolute(String(target)) ? String(target) : path.resolve(WORKSPACE, String(target)))
    : null
  const guard = async (what, paths) => {
    const bad = paths.filter(protectedPath)
    if (!bad.length) return true
    return await ctx.confirm(
      'JARVIS needs permission',
      `${what}: ${bad.join(', ')}\n\nThese are Windows/system files. Allow it?`,
    )
  }
  try {
    switch (action) {
      case 'list': {
        const entries = await fs.readdir(full, { withFileTypes: true })
        return entries.map((e) => `${e.isDirectory() ? '[dir] ' : '[file] '}${e.name}`).slice(0, 300).join('\n') || '(empty folder)'
      }
      case 'read': {
        const data = await fs.readFile(full, 'utf8')
        return data.slice(0, 12000)
      }
      case 'write': {
        if (!(await guard('Write', [full]))) return 'Denied by user.'
        await fs.mkdir(path.dirname(full), { recursive: true })
        await fs.writeFile(full, String(content ?? ''), 'utf8')
        return `Wrote ${full}`
      }
      case 'copy':
      case 'move': {
        if (!dest) return 'A destination (target) is required.'
        if (!(await guard(action, [full, dest]))) return 'Denied by user.'
        await fs.mkdir(path.dirname(dest), { recursive: true })
        if (action === 'copy') await fs.copyFile(full, dest)
        else {
          try { await fs.rename(full, dest) }
          catch { await fs.copyFile(full, dest); await fs.unlink(full) }
        }
        return `${action === 'copy' ? 'Copied' : 'Moved'} ${full} -> ${dest}`
      }
      case 'delete': {
        if (!(await ctx.confirm('JARVIS needs permission', `Delete: ${full}\n\nThis cannot be undone. Allow it?`))) {
          return 'Denied by user.'
        }
        const st = await fs.stat(full)
        if (st.isDirectory()) await fs.rm(full, { recursive: true, force: true })
        else await fs.unlink(full)
        return `Deleted ${full}`
      }
      case 'mkdir': {
        if (!(await guard('Create folder', [full]))) return 'Denied by user.'
        await fs.mkdir(full, { recursive: true })
        return `Created ${full}`
      }
      case 'exists': {
        try { await fs.access(full); return `Exists: ${full}` }
        catch { return `Not found: ${full}` }
      }
      default: return `Unknown file action: ${action}`
    }
  } catch (err) {
    return `File error: ${String(err.message).slice(0, 500)}`
  }
}

const EXCEL_SCRIPT = fileURLToPath(new URL('./excel_tool.py', import.meta.url))

/** Spreadsheet edits run in a small Python worker (openpyxl), never a shell. */
async function excelTool(op, ctx) {
  const full = path.isAbsolute(String(op.path ?? ''))
    ? String(op.path)
    : path.resolve(WORKSPACE, String(op.path ?? ''))
  if (op.action !== 'read' && protectedPath(full)) {
    const ok = await ctx.confirm(
      'JARVIS needs permission',
      `Excel write: ${full}\n\nThis is a Windows/system file. Allow it?`,
    )
    if (!ok) return 'Denied by user.'
  }
  try {
    const { stdout } = await execFileAsync(
      'python',
      [EXCEL_SCRIPT, JSON.stringify({ ...op, path: full })],
      { timeout: 25000, maxBuffer: 1024 * 1024 },
    )
    const out = String(stdout ?? '').trim()
    try {
      const parsed = JSON.parse(out)
      return parsed.ok ? parsed.message : `Excel error: ${parsed.message}`
    } catch {
      return out.slice(0, 1000) || 'Excel tool returned no result.'
    }
  } catch (err) {
    return `Excel error: ${String(err.message).slice(0, 500)}`
  }
}

// -- safe C: → D: folder migration with a junction and a progress log -------

const MIGRATE_LOG = path.join(WORKSPACE, 'disk-migrate-log.txt')
const MIGRATE_ROOT = 'D:\\jarvis-moved'

async function migrateLog(message) {
  const line = `${new Date().toISOString()} ${message}`
  await fs.appendFile(MIGRATE_LOG, `${line}\n`, 'utf8').catch(() => {})
  return line
}

function migrateCandidates() {
  const h = os.homedir()
  return [
    path.join(h, 'AppData', 'Local', 'pip', 'Cache'),
    path.join(h, 'AppData', 'Local', 'npm-cache'),
    path.join(h, 'AppData', 'Roaming', 'npm-cache'),
    path.join(h, '.npm'),
    path.join(h, '.cache'),
    path.join(h, '.vscode', 'extensions'),
    path.join(h, 'AppData', 'Local', 'Programs', 'Python'),
    path.join(h, 'AppData', 'Roaming', 'npm'),
    path.join(h, 'AppData', 'Local', 'Programs', 'Microsoft VS Code'),
  ].filter((p) => /^c:/i.test(p))
}

async function diskMigrate(op, ctx) {
  const action = String(op.action ?? '')

  if (action === 'monitor') {
    try {
      const text = await fs.readFile(MIGRATE_LOG, 'utf8')
      return `Progress log (${MIGRATE_LOG}):\n${text.trim().split('\n').slice(-30).join('\n')}`
    } catch {
      return `No migration has run yet. Log: ${MIGRATE_LOG}`
    }
  }

  if (action === 'scan') {
    // Listing only: recursive byte counts on caches like .cache can take
    // minutes and a read-only scan should never stall a voice turn.
    const rows = []
    for (const p of migrateCandidates()) {
      try {
        const st = await fs.lstat(p)
        if (st.isSymbolicLink()) {
          let dest = ''
          try { dest = await fs.readlink(p) } catch { /* unreadable link */ }
          rows.push(`${p}  [already moved -> ${dest}]`)
        } else if (st.isDirectory()) {
          rows.push(p)
        }
      } catch { /* candidate not present */ }
    }
    return rows.length
      ? `Safe C: candidates (read-only, nothing changed):\n${rows.join('\n')}\n\nUse action=move with one full path. Windows/system folders are excluded. Close VS Code before moving it; locked agent binaries finish on next logon via finish-migration.ps1.`
      : 'No safe programming folders found on C:.'
  }

  const src = path.isAbsolute(String(op.path ?? ''))
    ? String(op.path)
    : path.resolve(WORKSPACE, String(op.path ?? ''))
  const dst = op.target ? path.resolve(String(op.target)) : path.join(MIGRATE_ROOT, path.basename(src))
  if (!/^c:/i.test(src)) return 'Only folders on C: can be moved.'
  if (!/^d:/i.test(dst)) return 'Destination must be on D:.'
  if (protectedPath(src)) return 'Windows/system folders are never moved.'
  if (/["']/.test(src) || /["']/.test(dst)) return 'Quotes are not allowed in these paths.'
  try { const st = await fs.stat(src); if (!st.isDirectory()) return 'Source is not a folder.' }
  catch { return `Source not found: ${src}` }

  const reason = `${src}\n→ ${dst}\n\nA directory junction will be left at the old path so installed tools keep working. Allow it?`

  if (action === 'move') {
    if (!(await ctx.confirm('JARVIS needs permission', `Move programming folder from C: to D:\n${reason}`))) {
      await migrateLog(`DENIED move ${src}`)
      return 'Denied by user.'
    }
    await fs.mkdir(path.dirname(dst), { recursive: true })
    await migrateLog(`START move ${src} -> ${dst}`)
    try {
      try {
        await execFileAsync('robocopy', [src, dst, '/E', '/MOVE', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'])
      } catch (err) {
        if ((err.code ?? 0) > 7) throw err // robocopy 0-7 = success codes
      }
      await fs.rmdir(src).catch(() => {})
      await execFileAsync('powershell', ['-NoProfile', '-Command',
        `New-Item -ItemType Junction -Path '${src}' -Target '${dst}' -Force | Out-Null`])
      await migrateLog(`OK junction ${src} -> ${dst}`)
      return `Moved to ${dst}; old path is now a junction. Monitor: ${MIGRATE_LOG}`
    } catch (err) {
      await migrateLog(`FAIL move ${src}: ${err.message}`)
      return `Move failed: ${String(err.message).slice(0, 300)}`
    }
  }

  if (action === 'rollback') {
    if (!(await ctx.confirm('JARVIS needs permission', `Roll back migration?\n${reason}`))) return 'Denied by user.'
    try {
      const st = await fs.lstat(src)
      if (!st.isSymbolicLink()) return 'Old path is not a junction; nothing to roll back.'
      await execFileAsync('cmd', ['/c', `rmdir "${src}"`])
      await migrateLog(`START rollback ${dst} -> ${src}`)
      await fs.mkdir(path.dirname(src), { recursive: true })
      try {
        await execFileAsync('robocopy', [dst, path.dirname(src), '/E', '/MOVE', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'])
      } catch (err) {
        if ((err.code ?? 0) > 7) throw err
      }
      await fs.rm(dst, { recursive: true, force: true })
      await migrateLog(`OK rollback ${dst} -> ${src}`)
      return `Restored ${src} and removed ${dst}.`
    } catch (err) {
      await migrateLog(`FAIL rollback ${dst}: ${err.message}`)
      return `Rollback failed: ${String(err.message).slice(0, 300)}`
    }
  }

  return `Unknown disk_migrate action: ${action}`
}

// -- raw CDP client (no Playwright download needed; `ws` is already a dep) ---

const CDP_BASE = 'http://127.0.0.1:9222'

async function cdpConnect(match, timeoutMs = 15000) {
  const res = await fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(5000) })
  const targets = await res.json()
  const pages = targets.filter((t) => t.type === 'page')
  const page = (match && (pages.find((t) => t.id === match) || pages.find((t) =>
    `${t.url ?? ''} ${t.title ?? ''}`.toLowerCase().includes(String(match).toLowerCase()),
  ))) || pages[0]
  if (!page) throw new Error('No Chrome page found. Start Chrome with --remote-debugging-port=9222.')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  const pending = new Map()
  let seq = 0
  ws.on('message', (raw) => {
    let m
    try { m = JSON.parse(raw.toString()) } catch { return }
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    clearTimeout(p.timer)
    if (m.error) p.reject(new Error(m.error.message || 'CDP error'))
    else p.resolve(m.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`CDP timeout: ${method}`))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    ws.send(JSON.stringify({ id, method, params }))
  })
  return { ws, send, page }
}

/** First real video link on any YouTube tab (yt-dlp can be anti-bot blocked). */
async function firstYouTubeVideoUrl() {
  const res = await fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(5000) })
  const pages = (await res.json()).filter(
    (t) => t.type === 'page' && /youtube\.com/i.test(t.url ?? '') && !/^youtube\.com/i.test(t.title ?? ''),
  )
  for (const page of pages.slice(0, 4)) {
    try {
      const { ws, send } = await cdpConnect(page.id, 3000)
      try {
        const ev = await send('Runtime.evaluate', {
          expression: `(()=>{const a=document.querySelector('a#video-title')||document.querySelector('a[href*="watch?v="]');return a?a.href:null})()`,
          returnByValue: true,
        })
        const found = ev.result?.value
        if (found && /youtube\.com\/watch\?v=/.test(found)) return found
      } finally {
        ws.close()
      }
    } catch { /* tab may still be loading — try the next one */ }
  }
  return null
}

const CDP_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  Space: { key: ' ', code: 'Space', vk: 32 },
}

async function browserTool({ action, url, match, selector, text, key, amount }) {
  try {
    if (action === 'tabs') {
      const res = await fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(5000) })
      const tabs = (await res.json()).filter((t) => t.type === 'page')
      return tabs.map((t, i) => `${i}: ${t.title} — ${t.url} [${t.id}]`).join('\n') || 'No tabs open.'
    }
    if (action === 'new_tab') {
      const target = String(url ?? '')
      if (!/^https?:\/\//i.test(target)) return 'Only http/https URLs are allowed.'
      const res = await fetch(`${CDP_BASE}/json/new?${encodeURIComponent(target)}`, {
        method: 'PUT', signal: AbortSignal.timeout(8000),
      })
      const t = await res.json().catch(() => ({}))
      return `Opened new tab: ${t.url ?? target}`
    }
    if (action === 'close_tab') {
      if (!match) return 'Tell me which tab to close — part of its name or URL.'
      const { ws, page } = await cdpConnect(match)
      ws.close()
      // Never close the HUD the user is talking through.
      if (/localhost:5173/.test(page.url)) return 'That is the JARVIS tab — I will not close it.'
      await fetch(`${CDP_BASE}/json/close/${encodeURIComponent(page.id)}`, { signal: AbortSignal.timeout(5000) })
      return `Closed tab: ${page.title ?? page.url}`
    }

    const { ws, send, page } = await cdpConnect(match)
    try {
      if (action === 'navigate') {
        const target = String(url ?? '')
        if (!/^https?:\/\//i.test(target)) return 'Only http/https URLs are allowed.'
        await send('Page.navigate', { url: target })
        await new Promise((r) => setTimeout(r, 1200))
        const ev = await send('Runtime.evaluate', {
          expression: 'document.title + " | " + location.href', returnByValue: true,
        })
        return `Navigated to ${target}. ${ev.result?.value ?? ''}`
      }
      if (action === 'click') {
        const needle = String(text ?? '').toLowerCase()
        const expr = selector
          ? `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return 'selector not found';e.click();return 'clicked: '+(e.innerText||e.value||'').slice(0,80)})()`
          : `(()=>{const n=${JSON.stringify(needle)};const es=[...document.querySelectorAll('a,button,input,select,option,[role=button]')];const e=es.find(x=>((x.innerText||'')+' '+(x.value||'')+' '+(x.getAttribute('aria-label')||'')).toLowerCase().includes(n));if(!e)return 'text not found';e.click();return 'clicked: '+(e.innerText||e.value||'').slice(0,80)})()`
        const ev = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
        return String(ev.result?.value ?? 'click attempted')
      }
      if (action === 'type') {
        const focusExpr = selector
          ? `document.querySelector(${JSON.stringify(selector)}).focus()`
          : `document.activeElement && document.activeElement.focus()`
        const f = await send('Runtime.evaluate', { expression: focusExpr, returnByValue: true })
        if (f.exceptionDetails) return 'No field could be focused.'
        await send('Input.insertText', { text: String(text ?? '') })
        return `Typed into ${selector ?? 'focused field'}: ${text}`
      }
      if (action === 'press') {
        const k = CDP_KEYS[String(key ?? 'Enter')] ?? CDP_KEYS.Enter
        const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk }
        await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base })
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
        return `Pressed ${k.key}`
      }
      if (action === 'scroll') {
        await send('Runtime.evaluate', { expression: `window.scrollBy(0, ${Number(amount) || 400})` })
        return `Scrolled ${Number(amount) || 400}px`
      }
      if (action === 'text') {
        const ev = await send('Runtime.evaluate', {
          expression: 'document.body.innerText.slice(0, 12000)', returnByValue: true,
        })
        return String(ev.result?.value ?? '(no text)')
      }
      if (action === 'screenshot') {
        const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
        const dir = path.join(WORKSPACE, 'shots')
        await fs.mkdir(dir, { recursive: true })
        const out = path.join(dir, `screen-${Date.now()}.png`)
        await fs.writeFile(out, Buffer.from(shot.data ?? '', 'base64'))
        return `Screenshot saved: ${out}`
      }
      return `Unknown browser action: ${action}. Tab: ${page.url}`
    } finally {
      ws.close()
    }
  } catch (err) {
    return `Browser error: ${String(err.message).slice(0, 500)}`
  }
}

async function desktopTool({ action, x, y, text, keys }) {
  try {
    if (action === 'click') {
      await runPs(
        `Add-Type -Namespace J -Name M -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,uint d,UIntPtr e);'; [J.M]::SetCursorPos(${Math.round(Number(x) || 0)},${Math.round(Number(y) || 0)}); [J.M]::mouse_event(2,0,0,0,[UIntPtr]::Zero); [J.M]::mouse_event(4,0,0,0,[UIntPtr]::Zero)`,
      )
      return `Clicked at ${x}, ${y}`
    }
    if (action === 'type') {
      await runPs(
        `Add-Type -AssemblyName System.Windows.Forms; $t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psB64(text)}')); Set-Clipboard -Value $t; [System.Windows.Forms.SendKeys]::SendWait('^v')`,
      )
      return `Typed: ${text}`
    }
    if (action === 'hotkey') {
      const k = String(keys ?? '').replace(/'/g, "''")
      await runPs(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${k}')`)
      return `Sent hotkey: ${keys}`
    }
    if (action === 'screenshot') {
      const dir = path.join(WORKSPACE, 'shots')
      await fs.mkdir(dir, { recursive: true })
      const out = path.join(dir, `desktop-${Date.now()}.png`)
      await runPs(
        `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psB64(out)}')); $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object Drawing.Bitmap $b.Width,$b.Height; $g=[Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $bmp.Save($p,[Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()`,
        30000,
      )
      return `Desktop screenshot saved: ${out}`
    }
    if (action === 'find_click') {
      const res = await runPs(
        `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; $n=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psB64(text)}')); $root=[System.Windows.Automation.AutomationElement]::RootElement; $c=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty,$n); $e=$root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$c); if($null -eq $e){'not found'} else {try{$p=$e.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern);$p.Invoke();'invoked'}catch{'found but not invokable'}}`,
        30000,
      )
      return `UIAutomation "${text}": ${res || 'no result'}`
    }
    return `Unknown desktop action: ${action}`
  } catch (err) {
    return `Desktop error: ${String(err.message).slice(0, 500)}`
  }
}

const TOOL_FNS = {
  clock: () => new Date().toLocaleString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }),
  web_search: webSearch,
  open_url: openUrl,
  youtube_search: youtubeSearch,
  youtube_play: youtubePlay,
  youtube_control: youtubeControl,
  run_command: runCommand,
  display: async () => 'Panel shown.',
  open_app: openApp,
  files: fileTool,
  excel: excelTool,
  disk_migrate: diskMigrate,
  browser: browserTool,
  desktop: desktopTool,
}

// ---------------------------------------------------------------------------
// Offline brain: used when no key is filled, and as the last failover hop.
// ---------------------------------------------------------------------------

const OFFLINE_HELP = {
  en:
    'I am online in local mode, sir. Add one free key in keys.ps1 for full ' +
    'answers. Meanwhile I can tell the time, search the web or YouTube, and ' +
    'open websites.',
  ur:
    'میں مقامی موڈ میں ہوں سر۔ مکمل جوابات کے لیے keys.ps1 میں ایک مفت کلید ' +
    'شامل کریں۔ اس دوران میں وقت بتا سکتا ہوں، ویب یا یوٹیوب پر تلاش کر ' +
    'سکتا ہوں، اور ویب سائٹیں کھول سکتا ہوں۔',
  ru:
    'Main local mode mein hoon sir. Pooray jawabat ke liye keys.ps1 mein ek ' +
    'free key daalein. Is doran main time bata sakta hoon, web ya YouTube par ' +
    'search kar sakta hoon, aur websites khol sakta hoon.',
}

/** Roman-Urdu words that mark the language rather than ordinary English. */
const ROMAN_MARKS = new Set(
  ('kaise kya kyun kahan kaun kon mujhe tumhe aap apka apki apna apni ' +
    'hai hain ho tha thi raha rahi hoga hogi hoon hun kar karna karo kare ' +
    'suno sun batao bata chalo shukriya dhanyavaad namaste theek thik bilkul ' +
    'nahi han haan ji bhai kuch kisi kis ko se par mein men aur ya mera meri ' +
    'hum ham yahan wahan aaj kal abhi jaldi achha bura gaana gana ' +
    'padhai kaam dekho dekh dena lena jana jao ja talash dhund ' +
    'pe koi bajao baja chalao chlao khol kholo batayein bataiein ' +
    'peeche aage agla pichhla rok roko ke karna').split(' '),
)

function localLanguage(q) {
  if (/[\u0600-\u06FF]/.test(q)) return 'ur'
  const found = new Set()
  for (const word of String(q ?? '').toLowerCase().match(/[a-z]+/g) ?? []) {
    if (ROMAN_MARKS.has(word)) found.add(word)
  }
  return found.size >= 2 ? 'ru' : 'en'
}

const REPLY = {
  en: {
    empty: 'Yes, sir? I am listening.',
    hello: 'Hello, sir. I am here and listening.',
    how: 'Fully operational, sir. Ready when you are.',
    who: 'I am J.A.R.V.I.S, your local assistant on this machine.',
    thanks: 'At your service, sir.',
    time: (t) => `The time is ${t}, sir.`,
    date: (d) => `Today is ${d}, sir.`,
    opening: (x) => `Opening ${x}, sir. `,
    searchYt: (x) => `Searching YouTube for ${x}, sir. `,
    playing: 'Playing it now. ',
    noVideo: 'I could not find a video for that, sir. ',
    found: (x) => `${x} `,
    noSearch: 'I could not find anything useful for that, sir. ',
    migration: 'Disk migration status, sir. ',
    fail: 'That failed locally, sir. Please try again.',
    perm: (n) => `I am about to ${n.replace(/_/g, ' ')}, sir. `,
  },
  ur: {
    empty: 'جی سر، میں سن رہا ہوں۔',
    hello: 'السلام علیکم سر، میں حاضر ہوں اور سن رہا ہوں۔',
    how: 'میں مکمل طور پر چالو ہوں سر، آپ کے حکم کا انتظار ہے۔',
    who: 'میں J.A.R.V.I.S ہوں، اس مشین پر آپ کا مقامی معاون۔',
    thanks: 'خادم حاضر ہے، سر۔',
    time: (t) => `وقت ${t} ہے، سر۔`,
    date: (d) => `آج ${d} ہے، سر۔`,
    opening: (x) => `${x} کو کھول رہا ہوں، سر۔ `,
    searchYt: (x) => `${x} کے لیے یوٹیوب پر تلاش کر رہا ہوں، سر۔ `,
    playing: 'اب چلا رہا ہوں۔ ',
    noVideo: 'اس کے لیے کوئی ویڈیو نہیں ملی، سر۔ ',
    found: (x) => `${x} `,
    noSearch: 'مجھے کچھ مفید نہیں ملا، سر۔ ',
    migration: 'ڈسک منتقلی کی صورتحال، سر۔ ',
    fail: 'یہ مقامی طور پر ناکام ہو گیا، سر۔ دوبارہ کوشش کریں۔',
    perm: (n) => `میں اب ${n.replace(/_/g, ' ')} کرنے والا ہوں، سر۔ `,
  },
  ru: {
    empty: 'Jee sir, main sun raha hoon.',
    hello: 'Assalam-o-Alaikum sir, main yahan hoon aur sun raha hoon.',
    how: 'Main bilkul theek hoon sir, aap ke hukm ka intezaar hai.',
    who: 'Main J.A.R.V.I.S hoon, is machine par aap ka local assistant.',
    thanks: 'Khidmat hazir hai, sir.',
    time: (t) => `Time ${t} hai, sir.`,
    date: (d) => `Aaj ${d} hai, sir.`,
    opening: (x) => `${x} ko khol raha hoon, sir. `,
    searchYt: (x) => `${x} ke liye YouTube par search kar raha hoon, sir. `,
    playing: 'Ab chala raha hoon. ',
    noVideo: 'Is ke liye koi video nahi mili, sir. ',
    found: (x) => `${x} `,
    noSearch: 'Mujhe kuch useful nahi mila, sir. ',
    fail: 'Yeh local level par fail ho gaya, sir. Dobara koshish karein.',
    perm: (n) => `Main ab ${n.replace(/_/g, ' ')} kar raha hoon, sir. `,
  },
}

const CONTROL_REPLY = {
  en: {
    pause: 'Paused, sir.', stop: 'Stopped, sir.', next: 'Next video, sir.',
    prev: 'Previous video, sir.', forward: 'Skipped forward 10 seconds, sir.',
    backward: 'Went back 10 seconds, sir.',
    seek: (s) => `Playing from ${s} seconds, sir.`,
  },
  ur: {
    pause: 'روک دیا، سر۔', stop: 'بند کر دیا، سر۔', next: 'اگلی ویڈیو، سر۔',
    prev: 'پچھلی ویڈیو، سر۔', forward: 'دس سیکنڈ آگے بڑھایا، سر۔',
    backward: 'دس سیکنڈ پیچھے کیا، سر۔',
    seek: (s) => `${s} سیکنڈ سے چلا دیا، سر۔`,
  },
  // Roman Urdu input still gets Urdu script, matching REPLY.ur above.
  ru: {
    pause: 'روک دیا، سر۔', stop: 'بند کر دیا، سر۔', next: 'اگلی ویڈیو، سر۔',
    prev: 'پچھلی ویڈیو، سر۔', forward: 'دس سیکنڈ آگے بڑھایا، سر۔',
    backward: 'دس سیکنڈ پیچھے کیا، سر۔',
    seek: (s) => `${s} سیکنڈ سے چلا دیا، سر۔`,
  },
}

async function localTurn(text, onDelta) {
  const q = String(text ?? '').trim()
  const lang = localLanguage(q)
  const lower = q.toLowerCase()
  // Spoken/typed Urdu gets a proper Urdu-script answer, even in Roman Urdu,
  // so the neural Urdu voice can read it naturally instead of spelling it out.
  const T = lang === 'ru' ? REPLY.ur : REPLY[lang]
  let answer = ''

  const say = async (s) => {
    const parts = String(s ?? '').match(/\S+\s*/g) ?? []
    for (const part of parts) {
      answer += part
      onDelta(part)
    }
  }

  const timeNow = () =>
    new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  const dateNow = () =>
    new Date().toLocaleDateString('en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    })

  try {
    const greeting =
      /\b(hello|hi|hey|salam|assalam|salaam|namaste|adab|good\s*(morning|afternoon|evening))\b/i.test(q) ||
      /سلام|ہیلو|السلام/.test(q)
    const howAreYou = /how\s*are\s*you|kaise\s*ho|kya\s*haal|ki\s*hal|کیسے\s*(?:ہو|ہیں)|کیسا\s*(?:ہو|ہے)|طبیعت\s*کیسی/.test(lower)
    const identity = /who\s*are\s*you|what\s*are\s*you|your\s*name|tum\s*kaun|kaun\s*ho|کون\s*ہو/.test(lower)
    const thanks = /thank\s*you|thanks|shukriya|dhanyavaad|شکریہ/.test(lower)
    const wantsTime = /\btime\b|\bwaqt\b|وقت|گھڑی/.test(lower)
    const wantsDate = /\b(date|today)\b|tareekh|تاریخ|آج/.test(lower)

    if (!q) {
      await say(T.empty)
    } else if (greeting) {
      await say(T.hello)
    } else if (howAreYou) {
      await say(T.how)
    } else if (identity) {
      await say(T.who)
    } else if (thanks) {
      await say(T.thanks)
    } else if (wantsTime) {
      await say(T.time(timeNow()))
    } else if (wantsDate) {
      await say(T.date(dateNow()))
    } else if (/^(?:open|khol[oa]?|کھول|launch|chala[ou])\s+(.+)$/i.test(q) ||
               /^(.+?)\s+(?:ko\s+)?(?:kholo|khol|open|کھول)(?:\s+karo)?$/i.test(q)) {
      const target = (/^(?:open|khol[oa]?|کھول|launch|chala[ou])\s+(.+)$/i.exec(q)?.[1]
        ?? /^(.+?)\s+(?:ko\s+)?(?:kholo|khol|open|کھول)(?:\s+karo)?$/i.exec(q)?.[1]
        ?? '').trim()
      const appKey = target.toLowerCase().replace(/\s+(app|application|program)$/, '')
      if (APP_MAP[appKey]) {
        await say(T.opening(target))
        const r = await openApp({ name: appKey }, { confirm: async () => false })
        await say(String(r).startsWith('Launched') ? 'Done, sir. ' : `${r} `)
      } else {
        const SITE_ALIASES = {
          'web archive': 'https://web.archive.org',
          'webarchive': 'https://web.archive.org',
          'wayback': 'https://web.archive.org',
          'wayback machine': 'https://web.archive.org',
          'archive': 'https://archive.org',
          'archive.org': 'https://archive.org',
          'youtube': 'https://www.youtube.com',
          'github': 'https://github.com',
          'gmail': 'https://mail.google.com',
        }
        const url = SITE_ALIASES[appKey] || (/^https?:\/\//i.test(target)
          ? target
          : /\./.test(target)
            ? `https://${target}`
            : `https://www.google.com/search?q=${encodeURIComponent(target)}`)
        await say(T.opening(target))
        await openUrl({ url })
      }
    } else if (/\b(pause|stop|rok|roko|next|agla|prev|pichhla|forward|aage|backward|peeche|seek)\b|روک|آگے|پیچھے/i.test(lower)) {
      const found = findStartSeconds(q)
      const relative = /forward|aage|آگے|backward|peeche|پیچھے|next|agla|prev|pichhla/i.test(lower)
      const absolute = found && !relative && /\b(se|say|from|at|par)\b|سے|پر/i.test(lower)
      const action = absolute ? 'seek'
        : /forward|aage|آگے/.test(lower) ? 'forward'
        : /backward|peeche|پیچھے/.test(lower) ? 'backward'
        : /next|agla/.test(lower) ? 'next'
        : /prev|pichhla/.test(lower) ? 'prev'
        : /stop|rok/.test(lower) ? 'stop'
        : 'pause'
      const reply = CONTROL_REPLY[lang === 'ru' ? 'ur' : lang][action]
      await say(typeof reply === 'function' ? reply(found.seconds) : reply)
      try {
        await youtubeControl(absolute ? { action, seconds: found.seconds } : { action })
      } catch {
        await say(T.fail)
      }
    } else if (/\b(play|youtube|gaana|gana|video|چلاؤ|بجاؤ)\b/i.test(q)) {
      const found = findStartSeconds(q)
      const song = q
        .split(found?.matched ?? '\u0000').join(' ')
        .replace(/^(?:please\s+)?(?:play|youtube|gaana|gana|چلاؤ|بجاؤ|is|yeh|ye)\s*/i, '')
        .replace(/\b(?:on youtube|youtube par|یوٹیوب پر|video|vedio|chlao|chalao|bajao|gaana|gana|play|song|koi|kuch|pe|se|say|from|at|par|ko|کو|سے|پر)\b/gi, '')
        .replace(/\s+/g, ' ').trim() || 'trending music'
      await say(T.searchYt(song))
      const played = String(await youtubePlay({ query: song, start_seconds: found?.seconds }))
      await say(/Playing|Opened|search page|loading/.test(played) ? T.playing : T.noVideo)
    } else if (/\b(scan|monitor|progress|migrate|migration)\b/i.test(lower) &&
               /\b(c:|c drive|disk|disc|drive|folder|programming|migration)\b/i.test(lower)) {
      await say(T.migration)
      const result = await diskMigrate(
        { action: /monitor|progress/i.test(lower) ? 'monitor' : 'scan' },
        { confirm: async () => false },
      )
      await say(result)
    } else if (/\b(search|find|look\s*up|news|latest|weather|talash|dhund|تلاش|خبر)\b/i.test(q)) {
      const query = q
        .replace(/^(?:please\s+)?(?:search|find|look\s*up|تلاش)\s+(?:the\s+)?(?:web\s+)?(?:for\s+)?/i, '')
        .trim() || q
      const results = await webSearch({ query })
      const first = Array.isArray(results) ? results[0] : null
      if (first?.title) {
        await say(T.found(`${first.title}. ${first.snippet ?? ''}`.trim()))
      } else {
        await say(T.noSearch)
      }
    } else {
      await say(OFFLINE_HELP[lang])
    }
  } catch (err) {
    console.error('[jarvis] local brain error:', err)
    if (!answer) await say(T.fail)
  }

  return { content: answer, toolCalls: [] }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible streaming chat
// ---------------------------------------------------------------------------

async function chatTurn(client, messages, onDelta) {
  if (client.local) {
    const raw = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    // The online prompt adds an Urdu directive to the user turn; the local
    // brain must not speak that instruction aloud.
    const question = String(raw).split('\n\n[Answer in proper Urdu script')[0]
    return localTurn(question, onDelta)
  }
  if (!client.key && !client.noKey) {
    const err = new Error('No API key for this provider')
    err.rotate = true
    throw err
  }
  const body = {
    model: client.model,
    messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
    tools: TOOLS,
    tool_choice: 'auto',
    stream: true,
    temperature: 0.4,
    max_tokens: 1024,
  }

  const res = await fetch(`${client.base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const err = new Error(`API ${res.status}: ${text.slice(0, 500)}`)
    err.rotate = true
    throw err
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  const calls = new Map()

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const line = raw.split('\n').find((l) => l.startsWith('data:'))
      if (!line) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') continue
      let chunk
      try { chunk = JSON.parse(data) } catch { continue }
      const delta = chunk.choices?.[0]?.delta ?? {}
      if (delta.content) {
        content += delta.content
        onDelta(delta.content)
      }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? 0
        if (!calls.has(i)) calls.set(i, { id: tc.id ?? '', name: '', args: '' })
        const c = calls.get(i)
        if (tc.id) c.id = tc.id
        if (tc.function?.name) c.name += tc.function.name
        if (tc.function?.arguments) c.args += tc.function.arguments
      }
    }
  }

  const toolCalls = [...calls.values()].map((c) => ({
    id: c.id || `call_${Math.random().toString(36).slice(2)}`,
    type: 'function',
    function: { name: c.name, arguments: c.args || '{}' },
  }))
  return { content, toolCalls }
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Speech output — free Microsoft neural voice, with SAPI as offline fallback
// ---------------------------------------------------------------------------

/**
 * Rendering audio here rather than asking Chrome's speechSynthesis is
 * deterministic: either bytes come back or we see a real failure. Edge TTS is
 * free and gives a calm British male voice close to the JARVIS character;
 * Windows SAPI stays as the no-internet fallback.
 */
const TTS_SCRIPT = fileURLToPath(new URL('./sapi-tts.ps1', import.meta.url))
const TTS_DIR = path.join(os.tmpdir(), 'jarvis', 'tts')
/** SAPI voices are single-threaded-ish; serialise so sentences stay in order. */
let ttsChain = Promise.resolve()

function renderSpeech(text, out) {
  const job = ttsChain.then(() =>
    execFileAsync(
      'powershell',
      [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', TTS_SCRIPT,
        Buffer.from(text, 'utf8').toString('base64'),
        Buffer.from(out, 'utf8').toString('base64'),
      ],
      { timeout: 25000, maxBuffer: 1024 * 1024 },
    ),
  )
  ttsChain = job.catch(() => {})
  return job
}

/** Roman Urdu is spoken with the English voice; Urdu script with the Urdu one. */
function edgeVoiceFor(text) {
  return /[\u0600-\u06FF]/.test(text) ? UR_VOICE : EN_VOICE
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const EDGE_RATE = '+5%' // brisk but still measured; -12% made replies feel slow
const ttsCache = new Map() // text -> rendered audio, so repeat phrases are instant
let ttsCacheBytes = 0
const TTS_CACHE_BUDGET = 24 * 1024 * 1024
const ttsRate = new Map()
let edgeActive = 0
const EDGE_MAX = 3

async function withEdgeSlot(fn) {
  while (edgeActive >= EDGE_MAX) await sleep(50)
  edgeActive++
  try { return await fn() } finally { edgeActive-- }
}

async function edgeOnce(text, out) {
  return execFileAsync(
    'python',
    [
      '-m', 'edge_tts',
      '--voice', edgeVoiceFor(text),
      '--rate', EDGE_RATE,
      '--pitch', '-4Hz',
      '--text', text,
      '--write-media', out,
    ],
    { timeout: 30000, maxBuffer: 1024 * 1024 },
  )
}

async function renderEdgeSpeech(text, out) {
  // Separate sentences are independent HTTP calls. A small pool overlaps their
  // generation instead of making a three-sentence answer wait three round trips.
  return withEdgeSlot(async () => {
    let last
    // Microsoft's free endpoint occasionally drops a socket without any
    // stderr. A short backoff clears it almost every time; only a real
    // outage should reach the SAPI fallback.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await edgeOnce(text, out)
        const { size } = await fs.stat(out)
        if (size > 100) return
        last = new Error(`empty audio (${size} bytes)`)
      } catch (err) {
        last = err
      }
      if (attempt < 2) await sleep(500 * (attempt + 1))
    }
    throw last
  })
}

let lastTtsEngine = 'none'

function localOrigin(origin) {
  return !origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
}

async function handleTts(req, res, url) {
  const origin = req.headers.origin ?? ''
  if (!localOrigin(origin)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' })
    res.end('forbidden')
    return
  }
  const cors = {
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Cache-Control': 'no-store',
  }
  const ip = req.socket.remoteAddress ?? 'unknown'
  const now = Date.now()
  const hits = (ttsRate.get(ip) ?? []).filter((t) => now - t < 60000)
  if (hits.length >= 30) {
    ttsRate.set(ip, hits)
    res.writeHead(429, { ...cors, 'Content-Type': 'text/plain' })
    res.end('too many speech requests')
    return
  }
  hits.push(now)
  ttsRate.set(ip, hits)
  if (ttsRate.size > 200) ttsRate.clear()
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors)
    res.end()
    return
  }
  const text = (url.searchParams.get('text') ?? '').replace(/\s+/g, ' ').trim().slice(0, 600)
  if (req.method !== 'GET' || !text) {
    res.writeHead(400, { ...cors, 'Content-Type': 'text/plain' })
    res.end('text required')
    return
  }

  const cacheKey = `${TTS_ENGINE}|${edgeVoiceFor(text)}|${text}`
  const hit = ttsCache.get(cacheKey)
  if (hit) {
    lastTtsEngine = hit.engine
    res.writeHead(200, {
      ...cors, 'Content-Type': hit.type, 'Content-Length': hit.audio.length,
    })
    res.end(hit.audio)
    return
  }

  // Temp cleaners can remove this folder between runs; always recreate it.
  await fs.mkdir(TTS_DIR, { recursive: true })
  const useEdge = TTS_ENGINE !== 'sapi'
  const out = path.join(
    TTS_DIR,
    `voice-${Date.now()}-${randomBytes(4).toString('hex')}.${useEdge ? 'mp3' : 'wav'}`,
  )
  try {
    if (useEdge) {
      try {
        await renderEdgeSpeech(text, out)
        lastTtsEngine = `edge:${edgeVoiceFor(text)}`
      } catch (err) {
        console.warn(
          '[jarvis] edge voice unavailable, using SAPI:',
          err.message ?? err,
          'stderr=', String(err.stderr ?? '').slice(0, 400),
        )
        lastTtsEngine = 'sapi-fallback'
        await renderSpeech(text, out.replace(/\.mp3$/, '.wav'))
      }
    } else {
      lastTtsEngine = 'sapi'
      await renderSpeech(text, out)
    }
    const file = out.replace(/\.mp3$/, '.wav')
    const hasMp3 = existsSync(out)
    const audio = await fs.readFile(hasMp3 ? out : file)
    const type = hasMp3 ? 'audio/mpeg' : 'audio/wav'
    res.writeHead(200, {
      ...cors, 'Content-Type': type, 'Content-Length': audio.length,
    })
    res.end(audio)
    ttsCache.set(cacheKey, { audio, type, engine: lastTtsEngine })
    ttsCacheBytes += audio.length
    while (ttsCache.size > 80 || ttsCacheBytes > TTS_CACHE_BUDGET) {
      const oldest = ttsCache.keys().next().value
      ttsCacheBytes -= ttsCache.get(oldest).audio.length
      ttsCache.delete(oldest)
    }
  } catch (err) {
    console.error('[jarvis] speech failed:', err.message ?? err)
    res.writeHead(500, { ...cors, 'Content-Type': 'text/plain' })
    res.end('speech generation failed')
  } finally {
    await fs.unlink(out).catch(() => {})
    await fs.unlink(out.replace(/\.mp3$/, '.wav')).catch(() => {})
  }
}

/** Last live diagnostic snapshot pushed by the browser client. */
let clientDiag = null

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname === '/tts') {
    await handleTts(req, res, url)
    return
  }
  if (req.url === '/health' || req.url === '/health/') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      ok: true, tts: true, stt: false,
      provider: currentClient().name,
      model: currentClient().model,
      offline: !!currentClient().local,
      chain: CHAIN.map((c) => c.name),
      ttsEngine: lastTtsEngine,
      voice: TTS_ENGINE === 'sapi' ? 'sapi' : `${edgeVoiceFor('hi')} (English) / ${UR_VOICE} (Urdu)`,
      fullOs: FULL_OS,
      client: clientDiag,
    }))
    return
  }
  res.writeHead(404)
  res.end('not found')
})

const wss = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin ?? ''
  if (!localOrigin(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
})

wss.on('connection', (ws) => {
  const send = (msg) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)) }
  const turn = turnFor(ws)
  send({
    type: 'ready',
    servers: currentClient().local
      ? ['local-brain', 'web', 'youtube', 'media', 'os', 'browser', 'desktop']
      : ['free-brain', 'web', 'youtube', 'media', 'os', 'browser', 'desktop'],
  })
  console.log('[jarvis] client connected')

  ws.on('close', () => {
    denyConfirmations(ws)
    turn.cancelled = true
  })

  ws.on('message', async (raw) => {
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return }
    if (msg.type === 'diag') {
      // /health is unauthenticated; never publish transcripts there.
      const p = msg.payload
      clientDiag = p && typeof p === 'object'
        ? Object.fromEntries(
            Object.entries(p).filter(([k]) => !/text|heard|transcript|phrase/i.test(k)).slice(0, 24),
          )
        : null
      return
    }
    if (msg.type === 'confirm_reply' && msg.id) {
      resolveConfirm(msg.id, msg.approved === true, ws)
      return
    }
    if (msg.type === 'interrupt') {
      if (!msg.id || !turn.ask || msg.id === turn.ask) {
        turn.cancelled = true
        denyConfirmations(ws)
      }
      return
    }
    if (msg.type !== 'ask' || typeof msg.text !== 'string') return

    const askId = msg.id ?? null
    turn.ask = askId
    turn.cancelled = false
    const emit = (o) => send({ ...o, ask: askId })
    const lang = localLanguage(msg.text)
    // Some providers ignore the system-prompt language rule when a Roman-Urdu
    // question also contains English words ("time kya hai"). Restate it on the
    // user turn so the Urdu voice never has to read Roman letters aloud.
    const history = [{
      role: 'user',
      content: lang === 'en'
        ? msg.text
        : `${msg.text}\n\n[Answer in proper Urdu script (اردو رسم الخط) only.]`,
    }]
    const toolCtx = {
      confirm: (title, detail) => {
        emit({
          type: 'text',
          delta: lang === 'en'
            ? 'Approval required, sir. '
            : 'اجازت چاہیے، سر۔ ',
        })
        return requestConfirm(title, detail, send, askId, ws)
      },
    }

    try {
      // GUI flows can need more than a few tool hops; keep a hard ceiling.
      for (let step = 0; step < 16 && !turn.cancelled; step++) {
        let stepDone = false
        let finalAnswer = false
        for (let attempt = 0; attempt < CHAIN.length && !stepDone && !turn.cancelled; attempt++) {
          const client = currentClient()
          let streamed = false
          try {
            const { content, toolCalls } = await chatTurn(client, history, (d) => {
              streamed = true
              if (!turn.cancelled) emit({ type: 'text', delta: d })
            })
            if (turn.cancelled) break
            if (content) history.push({ role: 'assistant', content })
            if (!toolCalls.length) { stepDone = true; finalAnswer = true; break }

            const results = []
            for (const call of toolCalls) {
              if (turn.cancelled) break
              const name = call.function.name
              // A malformed tool call is one failed tool, not a dead turn.
              let args
              try {
                args = JSON.parse(call.function.arguments || '{}')
                if (!args || typeof args !== 'object' || Array.isArray(args)) args = {}
              } catch {
                args = {}
              }
              emit({ type: 'tool', name })
              console.log('[jarvis] tool:', name, JSON.stringify(args).slice(0, 400))
              let result
              try {
                if (name === 'display') {
                  send({ type: 'panel', panel: args.html })
                  result = 'Panel shown.'
                } else if (EFFECTFUL.has(name)) {
                  emit({ type: 'text', delta: (lang === 'ru' ? REPLY.ur : REPLY[lang]).perm(name) })
                  result = await (TOOL_FNS[name]?.(args, toolCtx) ?? 'Unknown tool')
                } else {
                  result = await (TOOL_FNS[name]?.(args, toolCtx) ?? 'Unknown tool')
                }
              } catch (err) {
                // A failing tool must not kill the whole turn: hand the error
                // back to the model so it can answer or try a different tool.
                console.error('[jarvis] tool error:', name, err?.message ?? err)
                result = `Tool error: ${err?.message ?? String(err)}`
              }
              results.push({ tool_call_id: call.id, role: 'tool', content: String(result).slice(0, 4000) })
            }
            history.push({ role: 'assistant', tool_calls: toolCalls })
            history.push(...results)
            if (history.length > 40) history.splice(2, history.length - 40)
            stepDone = true
          } catch (err) {
            // Only retry on a clean pre-stream API refusal; never duplicate
            // text the user has already heard.
            if (err.rotate && !streamed && rotateClient(err.message)) continue
            throw err
          }
        }
        // A tool result is not the end of the turn — the model must get another
        // step to answer from it. Only a text-only reply finishes the loop.
        if (finalAnswer || turn.cancelled) break
        if (!stepDone) throw new Error('all providers unavailable')
      }
      emit({ type: 'done', text: '' })
    } catch (err) {
      console.error('[jarvis] turn failed:', err)
      emit({ type: 'error', message: String(err.message ?? err) })
    }
  })
})

server.listen(PORT, HOST, () => {
  console.log(`[jarvis] free bridge listening on ws://${HOST}:${PORT}`)
})
