// AWAIS XMD: start, sessions, pairing and web
import http from 'node:http'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { stopOtherCopies } from './single.js'

process.on('unhandledRejection', e => console.error('unhandled:', e?.message || e))
process.on('uncaughtException', e => console.error('uncaught:', e?.message || e))
spawn('termux-wake-lock').on('error', () => {})
await stopOtherCopies() // before any session is loaded

// Baileys 7.3.1 can drop healthy but slow links (408 loop). Only give up after 90s of total silence.
// The upstream fix is planned for Baileys 7.4.0; remove this block when you upgrade.
try {
  const file = fileURLToPath(new URL('./Socket/socket.js', import.meta.resolve('baileys')))
  const src = fs.readFileSync(file, 'utf8')
  if (!src.includes('diff > 90000')) {
    const slow = 'diff > keepAliveIntervalMs + 5000', ping = 'if (generation === keepAliveGeneration && !closed) {'
    if (src.includes(slow) && src.includes(ping)) fs.writeFileSync(file, src.replace(slow, 'diff > 90000').replace(ping, 'if (false) {'))
    else console.warn('Connection patch not applied: different Baileys version.')
  }
} catch (e) {
  console.warn('Connection patch skipped:', e.message)
}

const { default: makeWASocket, Browsers, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion } = await import('baileys')
const { default: pino } = await import('pino')
const { config, sessions, control, kv, loadJSON, setJSON, useStoreAuthState, forget, rateLimit, all, getBanner, fancyContext, smallCaps, flushStore } = await import('./lib.js')
const { attachHandlers } = await import('./case.js')

// ───── sessions ─────
// Multi-user session manager: one Baileys socket per paired number

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })
const log = (n, ...a) => console.log(`[${n.slice(0, 4)}***${n.slice(-3)}]`, ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))

const CODE_TTL = 180000
const CODE_CHARS = '123456789ABCDEFGHJKLMNPQRSTVWXYZ'
const randomCode = () => Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('')
const pretty = code => code.match(/.{1,4}/g).join('-')
const linked = s => !!s.auth?.state.creds.account

// undefined = the version shipped inside Baileys, so pairing never waits for a download.
// Only fetched when WhatsApp refuses that one (405).
let version
let refreshing
// remembered for a week, so a refused version costs time only once
const versionFile = path.join(config.dataDir, 'wa-version.json')
try {
  const saved = JSON.parse(fs.readFileSync(versionFile, 'utf8'))
  if (Date.now() - saved.at < 7 * 864e5) version = saved.version
} catch {}
function refreshVersion() {
  refreshing ||= (async () => {
    for (const fetcher of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
      const r = await Promise.race([Promise.resolve().then(() => fetcher?.()), sleep(5000)]).catch(() => null)
      if (!r?.isLatest || !r.version) continue
      version = r.version
      try {
        fs.mkdirSync(config.dataDir, { recursive: true })
        fs.writeFileSync(versionFile, JSON.stringify({ version, at: Date.now() }))
      } catch {}
      return
    }
  })().finally(() => { refreshing = null })
  return refreshing
}

// Loaded once per session: a reconnect must never read older creds from storage while a save is still running
async function authFor(s) {
  if (!s.auth) {
    const { state, saveCreds } = await useStoreAuthState(() => s.number, logger)
    let queue = Promise.resolve()
    const save = () => (queue = queue.then(() => s.dead || !s.number || saveCreds()).catch(e => log(s.number, 'save:', e.message)))
    s.auth = { state, save, flush: () => queue }
  }
  return s.auth
}

// remembers how often a message was re-requested, across reconnects
function smallCache(max = 1000) {
  const m = new Map()
  return {
    get: k => m.get(k),
    set: (k, v) => { m.set(k, v); if (m.size > max) m.delete(m.keys().next().value) },
    del: k => { m.delete(k) },
    flushAll: () => m.clear()
  }
}

function reconnectIn(s, ms) {
  clearTimeout(s.reconnect)
  if (s.dead) return
  s.reconnect = setTimeout(() => connect(s).catch(e => { log(s.number, 'reconnect:', e.message); reconnectIn(s, 5000) }), ms)
}

async function connect(s) {
  if (s.dead) return
  const { state, save } = await authFor(s)
  if (s.dead) return
  s.groups.clear() // membership may have changed while we were away
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger,
    keepAliveIntervalMs: 25000,
    connectTimeoutMs: state.creds.account ? 60000 : 20000,
    defaultQueryTimeoutMs: 60000,
    qrTimeout: 30000, // keeps the link open for the full 3 minutes a pairing code is valid
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false, // skip old chats: faster start, less memory
    // without this, every group reply first downloads the member list
    cachedGroupMetadata: async jid => {
      let meta = s.groups.get(jid)
      if (!meta) {
        meta = await sock.groupMetadata(jid).catch(() => undefined)
        if (meta) s.groups.set(jid, meta)
      }
      return meta
    },
    msgRetryCounterCache: s.retryCache,
    emitOwnEvents: false, // the bot's own replies must never be read as commands
    getMessage: async key => s.messages.get(key.id)?.message || undefined
  })
  s.sock = sock
  sock.ev.on('creds.update', save)
  attachHandlers(sock, s)
  sock.ev.on('groups.update', updates => updates.forEach(u => s.groups.delete(u.id)))
  sock.ev.on('group-participants.update', u => s.groups.delete(u.id))

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr, isNewLogin }) => {
    if (s.sock !== sock || s.dead) return
    try {
      if (isNewLogin) {
        clearTimeout(s.pairTimer) // code accepted, do not expire
        await setJSON('sessions', s.number, { since: Date.now(), welcomed: false })
      }
      // "qr" means the server is ready to accept a pairing request
      if (qr) {
        if (s.onReady) {
          const ready = s.onReady
          s.onReady = null
          ready.resolve(sock)
        } else if (s.code && s.codeSock !== sock && !linked(s) && s.resends < 5) {
          // the link dropped while a code was on screen: register the same code again
          s.codeSock = sock
          s.resends++
          await sock.requestPairingCode(s.number, s.code)
            .then(() => log(s.number, `reconnected, code ${pretty(s.code)} is still valid`))
            .catch(e => { log(s.number, 'code:', e.message); sock.end(e) })
        }
      }
      if (connection === 'open') {
        s.status = 'online'
        s.openedAt = Date.now()
        s.retries = 0
        s.code = null
        clearTimeout(s.pairTimer)
        log(s.number, 'connected ✅')
        onFirstOpen(s).catch(e => log(s.number, 'welcome:', e.message))
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode
        s.status = 'offline'
        if (s !== spare) log(s.number, `disconnected (${code || '?'}): ${lastDisconnect?.error?.message || 'unknown'}`)
        if (code === 405) await refreshVersion() // WhatsApp refused the version
        if (s === spare) return dropSpare(s)
        if (s.dead || s.sock !== sock) return
        if (code === DisconnectReason.forbidden) return await removeSession(s.number, s)
        if (!linked(s)) return await retryPairing(s)
        if (code === DisconnectReason.loggedOut) {
          log(s.number, 'logged out from WhatsApp, session removed')
          return await removeSession(s.number, s)
        }
        const healthy = s.openedAt && Date.now() - s.openedAt > 10000
        if (healthy && Date.now() - s.openedAt > 300000) s.replaced = 0
        s.openedAt = 0
        if (code === DisconnectReason.connectionReplaced) {
          if (++s.replaced > 3) return log(s.number, 'opened elsewhere. Stop the other copy, then restart.')
          return reconnectIn(s, 30000)
        }
        // restart after pairing is instant; a healthy link comes straight back, a failing one backs off
        reconnectIn(s, code === DisconnectReason.restartRequired ? 0 : healthy ? 500 : Math.min(60000, 2000 * 2 ** s.retries++))
      }
    } catch (e) {
      log(s.number, 'connection handler:', e.message)
    }
  })
}

// Not linked yet. WhatsApp rejects a half finished login (creds.me without an account),
// so clear it and connect again as a new device.
async function retryPairing(s) {
  const firstCode = !!s.onReady // the user is still waiting for the code
  const pending = firstCode ? s.attempts < 3 : s.code && Date.now() < s.pairingUntil
  if (!pending) return removeSession(s.number, s)
  const { creds } = s.auth.state
  creds.me = undefined
  creds.pairingCode = undefined
  creds.registered = false
  await s.auth.save()
  reconnectIn(s, Math.min(5000, 500 * ++s.attempts))
}

async function onFirstOpen(s) {
  if (s.welcoming) return
  s.welcoming = true
  try {
    const meta = await loadJSON('sessions', s.number, null)
    if (meta?.welcomed) return
    const me = s.sock.user.id.split(':')[0].split('@')[0] + '@s.whatsapp.net'
    const text = `✅ *${smallCaps(`${config.botName} connected`)}*\n\nSend *${config.prefix}menu* to see all commands.\n` +
      `Mode is *private* (only you). Use *${config.prefix}mode public* to let others use it.\n\n` +
      `📢 You now follow the official updates channel (notifications on). You can unfollow it any time.\n` +
      `To disconnect at any time: WhatsApp › Linked devices › log out this device.\n\n🌐 ${config.website}\n\n${config.footer}`
    const image = await getBanner()
    const send = content => s.sock.sendMessage(me, { ...content, contextInfo: fancyContext() })
    // fancyContext shows the "forwarded" label. If the picture fails, the text still goes out.
    if (image) await send({ image, caption: text }).catch(() => send({ text }))
    else await send({ text })
    await setJSON('sessions', s.number, { since: meta?.since || Date.now(), welcomed: true }) // only after it was sent
    // the official updates channel (stated on the pairing page); unfollowing later is respected
    for (const jid of config.channelJids) await s.sock.newsletterFollow(jid).catch(e => log(s.number, 'channel:', e.message))
    for (const jid of config.channelJids) await s.sock.newsletterUnmute(jid).catch(() => {}) // notifications on
  } finally {
    s.welcoming = false
  }
}

function makeSession(number) {
  return { number, status: 'connecting', retries: 0, attempts: 0, resends: 0, replaced: 0, messages: new Map(), groups: new Map(), retryCache: smallCache(), started: Date.now() }
}

function newSession(number) {
  const s = makeSession(number)
  sessions.set(number, s)
  return s
}

// ───── warm socket ─────
// Most of the wait for a code is opening the connection, so one is opened while the
// user is still typing their number. It is dropped after a minute if nobody uses it.
let spare = null

// resolves with the socket once WhatsApp is ready for a pairing request
function whenReady(s) {
  s.ready = new Promise((resolve, reject) => { s.onReady = { resolve, reject } })
  s.ready.catch(() => {}) // awaited by requestCode
}

function warm() {
  if (spare && Date.now() - spare.started < 40000) return
  dropSpare()
  if (sessions.size >= config.maxSessions) return
  const s = spare = makeSession('')
  whenReady(s)
  s.expire = setTimeout(() => dropSpare(s), 60000)
  connect(s).catch(() => dropSpare(s))
}

function dropSpare(s = spare) {
  if (!s || s !== spare) return
  spare = null
  s.dead = true
  clearTimeout(s.expire)
  s.onReady?.reject(new Error('Connection closed'))
  s.sock?.end?.(undefined)
}

function takeSpare(number) {
  const s = spare
  if (!s) return null
  spare = null
  clearTimeout(s.expire)
  s.number = number
  sessions.set(number, s)
  return s
}

// "expected" stops a late timer or error from removing a newer session of the same number
async function removeSession(number, expected) {
  const s = sessions.get(number)
  if (expected && s !== expected) return
  const wasLinked = !!s && linked(s)
  if (s) {
    s.dead = true
    clearTimeout(s.reconnect)
    clearTimeout(s.pairTimer)
    s.onReady?.reject(new Error('Could not reach WhatsApp. Check your internet and try again.'))
    s.sock?.end?.(undefined)
    sessions.delete(number)
  }
  forget(number)
  await Promise.all([
    kv.del(`auth:${number}`), kv.del(`groups:${number}`), kv.del(`eco:${number}`),
    kv.hdel('sessions', [number]), kv.hdel('settings', [number])
  ])
  if (wasLinked && !sessions.size) openWeb() // a failed code must not reopen the browser
}

class PairError extends Error {
  constructor(message, status = 400) { super(message); this.status = status }
}

async function pair(number) {
  // Never overwrite a linked session: otherwise anyone who knows a number could kick its owner off
  if (await loadJSON('sessions', number, null)) {
    throw new PairError('This number is already linked here. Log out the device in WhatsApp › Linked devices first.', 409)
  }
  if (sessions.has(number)) throw new PairError('A code is already pending for this number. Wait 3 minutes.', 429)
  if (sessions.size >= config.maxSessions) throw new PairError('This server is full. Choose another one.', 503)

  const ready = takeSpare(number)
  if (ready) {
    try {
      return await requestCode(ready)
    } catch {
      await removeSession(number, ready) // the warm socket had died: start a fresh one
    }
  }
  const s = newSession(number)
  try {
    return await requestCode(s)
  } catch (e) {
    await removeSession(number, s)
    throw new PairError(e.message || 'Pairing failed', 502)
  }
}

async function requestCode(s) {
  let timeout
  try {
    await kv.del(`auth:${s.number}`)
    if (!s.ready) {
      whenReady(s)
      await connect(s)
    }
    const sock = await Promise.race([s.ready, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('WhatsApp did not respond, try again')), 20000)
    })])
    s.code = config.pairCode.length === 8 ? config.pairCode.toUpperCase() : randomCode()
    s.codeSock = sock
    s.pairingUntil = Date.now() + CODE_TTL
    await sock.requestPairingCode(s.number, s.code)
    s.pairTimer = setTimeout(() => { if (!linked(s)) removeSession(s.number, s) }, CODE_TTL)
    return pretty(s.code)
  } finally {
    clearTimeout(timeout)
  }
}

async function restoreSessions() {
  const numbers = Object.keys(await kv.hgetall('sessions'))
  console.log(numbers.length ? `⏳ Loading ${numbers.length} session(s)...` : '⏳ Loading...')
  let live = 0
  for (const n of numbers) {
    const s = newSession(n)
    try {
      await authFor(s)
    } catch (e) {
      log(n, 'could not read session:', e.message)
      sessions.delete(n)
      continue
    }
    if (!linked(s)) { await removeSession(n, s); continue } // half finished pairing left over
    live++
    connect(s).catch(e => { log(n, e.message); reconnectIn(s, 5000) })
    await sleep(300)
  }
  return live
}

control.removeSession = removeSession

// ───── web pairing ─────
const CSS = String.raw`:root{--bg:#05080a;--panel:#0d1317;--line:#1e2a31;--text:#f4f8fa;--muted:#93a4ad;--cyan:#1ad6f0}
*{box-sizing:border-box;margin:0;padding:0}
[hidden]{display:none!important}
body{background:var(--bg);color:var(--text);font:400 16px/1.6 Archivo,system-ui,sans-serif;overflow-x:hidden}
a{color:var(--cyan)}
.nav,main,footer{max-width:1080px;margin:auto;padding-inline:20px}
.nav{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding-block:18px}
.nav nav{display:flex;gap:20px}.nav nav a{color:var(--muted);text-decoration:none}.nav nav a:hover{color:var(--text)}
.brand{display:flex;align-items:center;gap:10px;color:var(--text);text-decoration:none;font:italic 800 20px Archivo,sans-serif}
.brand img{border-radius:8px}b{color:var(--cyan)}
h1,h2,h3{line-height:1.15}
h1{font:italic 800 clamp(2.6rem,9vw,5rem)/1 Archivo,sans-serif;margin-bottom:20px}
h1 span{display:block;font-style:normal;font-weight:400;font-size:.26em;letter-spacing:.55em;text-transform:uppercase;margin-top:12px}
h2{font:italic 800 1.6rem Archivo,sans-serif;margin:8px 0 18px}
section{padding-block:40px}
.hero{display:grid;grid-template-columns:1.1fr .9fr;gap:48px;align-items:center;position:relative}
.hero::before{content:"";position:absolute;top:-80px;left:-300px;width:520px;height:3px;background:linear-gradient(90deg,transparent,var(--cyan),transparent);box-shadow:0 0 30px 4px #1ad6f066;transform:rotate(-42deg);pointer-events:none}
.intro p{color:var(--muted);font-size:1.15rem;max-width:44ch}
.steps{margin:24px 0 0 20px}.steps li{margin-bottom:6px}.steps li::marker{color:var(--cyan);font-weight:600}
.card{background:var(--panel);border:1px solid var(--line);border-top:3px solid var(--cyan);border-radius:14px;padding:26px;min-width:0}
label{display:block;margin:14px 0 6px;font-size:.9rem;color:var(--muted)}
input:not([type=checkbox]),select{width:100%;padding:13px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--text);font:inherit}
input:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--cyan);outline-offset:2px}
.check{display:flex;gap:10px;align-items:flex-start}.check input{margin-top:6px;accent-color:var(--cyan)}
button{width:100%;margin-top:18px;padding:14px;border:0;border-radius:8px;background:var(--cyan);color:#00181c;font:italic 800 1.05rem Archivo,sans-serif;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}
#msg{margin-top:12px;min-height:1.4em}#msg.error{color:#ff8b8b}
#code{background:transparent;color:var(--cyan);border:2px dashed var(--cyan);font:600 2rem ui-monospace,monospace;letter-spacing:.12em}
.note{font-size:.8rem;color:var(--muted);margin-top:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:28px;margin-bottom:24px}
article{border-left:3px solid var(--cyan);padding-left:14px}article p{color:var(--muted)}
details{border-bottom:1px solid var(--line);padding:14px 0}summary{cursor:pointer;font-weight:600}details p{color:var(--muted);margin-top:8px}
dl{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:8px 24px;margin-bottom:28px}
dt{color:var(--cyan)}dd{color:var(--muted);font-size:.9rem}
main section>h2,main section>p{margin-bottom:14px}
pre{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px;overflow-x:auto;margin:10px 0 22px}
footer{border-top:1px solid var(--line);padding-block:28px;color:var(--muted);font-size:.9rem}
@media(max-width:820px){.hero{grid-template-columns:1fr;gap:28px}}
#notice{border:1px solid var(--cyan);border-radius:8px;padding:10px;margin-top:8px}
`
const JS = String.raw`const $ = id => document.getElementById(id)
const form = $('pair'), button = form.querySelector('button[type=submit]'), msg = $('msg'), codeBox = $('code')
const say = (text, error) => { msg.textContent = text; msg.className = error ? 'error' : '' }
const warm = () => fetch('/warm').catch(() => {})
$('number').addEventListener('focus', warm)
$('agree').addEventListener('change', warm)
let poll
const watch = number => {
  clearInterval(poll)
  const end = Date.now() + 180000
  poll = setInterval(async () => {
    if (Date.now() > end) return clearInterval(poll)
    const data = await fetch('/status?number=' + number).then(r => r.json()).catch(() => null)
    if (!data?.linked) return
    clearInterval(poll)
    codeBox.hidden = true
    say('✅ Linked. Check your WhatsApp.')
  }, 1500)
}

form.addEventListener('submit', async e => {
  e.preventDefault()
  const number = $('number').value.replace(/\D/g, '')
  if (number.length < 8 || number.startsWith('0')) return say('Use your country code, for example 923001234567.', true)
  if (!$('agree').checked) return say('Please tick the box to confirm this is your number.', true)
  button.disabled = true
  codeBox.hidden = true
  say('Getting your code…')
  try {
    const res = await fetch('/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ number })
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error)
    codeBox.textContent = data.code
    codeBox.hidden = false
    watch(number)
    say('Enter this code in WhatsApp within 3 minutes. Tap the code to copy it. If WhatsApp cannot link yet, wait 10 seconds and enter the same code again.')
  } catch (err) {
    say(err.message || 'Something went wrong. Try again.', true)
  } finally {
    button.disabled = false
  }
})
codeBox.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(codeBox.textContent.replace(/-/g, '')); say('Copied.') }
  catch { say('Copy the code by hand.') }
})`
const count = all.length + 1
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${config.webTitle}</title><meta property="og:title" content="${config.webTitle}"><meta property="og:image" content="${config.logo}"><link rel="icon" href="${config.logo}">
<style>${CSS}</style></head><body><header class="nav"><a class="brand" href="/">AWAIS <b>XMD</b></a><nav><a href="${config.channelLink}">Channel</a></nav></header>
<main><section class="hero">
<div class="intro">
<h1>AWAIS <b>XMD</b><span>WhatsApp bot</span></h1>
<p>Link your number with an 8-character code and get ${count} commands inside WhatsApp. No QR scan, no app to install.</p>
<ol class="steps"><li>Enter your number</li><li>Copy the code</li><li>WhatsApp › Linked devices › Link with phone number</li></ol>
</div>
<form class="card" id="pair" novalidate>
<h2>Get your pairing code</h2>
<p id="notice" hidden></p>
<label for="number">WhatsApp number with country code</label><input id="number" inputmode="numeric" autocomplete="tel" placeholder="923001234567" required>
<label class="check"><input type="checkbox" id="agree" required><span>I own this number and accept the <a href="/privacy">privacy terms</a></span></label>
<button type="submit">Get pairing code</button>
<p id="msg" role="status" aria-live="polite"></p>
<button type="button" id="code" hidden title="Tap to copy"></button>
<p class="note">Pairing also follows the AWAIS XMD channel with notifications on; you can unfollow any time. The bot owner’s server can read and send messages on linked accounts, so pair only if you trust them.</p>
<p class="note">Only type a code you requested yourself. Never enter a code someone else sends you.</p>
</form>
</section>
<section><h2>What AWAIS XMD does</h2><div class="grid">
${[['Group management', 'Anti-link, warnings, welcome messages, tag all, promote, lock and more.'], ['Downloader', 'Songs and video from YouTube, TikTok, Instagram, Facebook, X and Pinterest.'], ['Stickers and audio', 'Make, crop and rename stickers. Bass boost, voice effects and format conversion.'], ['AI chat', 'Ask questions, translate, summarise and generate images when the server has AI keys.'], ['Islamic tools', 'Quran verses with Urdu and English, recitation, prayer times and qibla.'], ['Automation', 'Auto status view, anti-call, anti-delete, always online and chatbot switches.']].map(([h, p]) => `<article><h3>${h}</h3><p>${p}</p></article>`).join('\n')}
</div></section>
</main><footer><p>ᴘᴏᴡᴇʀᴇᴅ ʙʏ ᴀᴡᴀɪs ᴛᴇᴄʜ x</p></footer><script>${JS}</script></body></html>`

const PRIVACY = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Privacy - AWAIS XMD</title><style>${CSS}</style></head><body><main><section>
<h1>Privacy</h1>
<p>This server stores your number, the WhatsApp session keys and your bot settings in its <b>session</b> folder.</p>
<p>Whoever runs this server can read and send messages on a linked account. Pair only if you trust them.</p>
<p>Pairing also follows the AWAIS XMD channel with notifications on. You can unfollow it at any time.</p>
<p>To remove your data, log out the device in WhatsApp › Linked devices, or send <b>${config.prefix}unlink confirm</b>.</p>
<p><a href="/">Back</a></p>
</section></main></body></html>`

async function handle(req, res) {
  const send = (status, body, type = 'application/json') => {
    res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' })
    res.end(type === 'text/html' ? body : JSON.stringify(body))
  }
  try {
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '')) return send(403, { error: 'Forbidden' })
    const route = req.url.split('?')[0]
    if (req.method === 'GET' && route === '/') { warm(); return send(200, PAGE, 'text/html') }
    if (req.method === 'GET' && route === '/warm') { warm(); return send(200, {}) }
    if (req.method === 'GET' && route === '/status') {
      const s = sessions.get(new URL(req.url, 'http://localhost').searchParams.get('number'))
      return send(200, { linked: s?.status === 'online' && !!linked(s) })
    }
    if (req.method === 'GET' && route === '/privacy') return send(200, PRIVACY, 'text/html')
    if (req.method !== 'POST' || route !== '/pair' || !req.headers['content-type']?.startsWith('application/json')) return send(404, { error: 'Not found' })
    let raw = ''
    for await (const chunk of req) if ((raw += chunk).length > 1000) throw new PairError('Too large.')
    let body
    try { body = JSON.parse(raw) } catch { throw new PairError('Invalid request.') }
    const number = String(body?.number || '').replace(/\D/g, '')
    if (number.length < 8 || number.length > 15 || number.startsWith('0')) throw new PairError('Enter number with country code, e.g. 923001234567')
    if (!rateLimit(`pair:${number}`, 5, 600000)) throw new PairError('Too many attempts. Wait 10 minutes.', 429)
    if (sessions.has(number) && !await loadJSON('sessions', number, null)) await removeSession(number) // replace an unused code
    send(200, { code: await pair(number) })
  } catch (e) {
    send(e.status || 500, { error: e.message })
  }
}

const url = `http://localhost:${config.port}`
function openWeb() {
  console.log('⏳ Waiting for pairing in your browser...')
  spawn('termux-open-url', [url]).on('error', () => console.log(`Open ${url}`))
}

// Pair without the browser:  node index.js 923001234567
async function pairInTerminal(number) {
  if (sessions.has(number)) return console.log('That number is already linked.')
  try {
    if (number.length < 8 || number.length > 15 || number.startsWith('0')) throw new Error('Use the number with country code, e.g. 923001234567')
    console.log('Pairing also follows the AWAIS XMD channel with notifications on (you can unfollow it).')
    const code = await pair(number)
    console.log(`\n  PAIRING CODE:  ${code}\n\n  WhatsApp › Linked devices › Link a device › Link with phone number\n  Valid for 3 minutes. Keep this terminal open.\n`)
  } catch (e) {
    console.log('Pairing failed:', e.message)
    openWeb()
  }
}

const server = http.createServer(handle)
let listenTries = 0
server.on('error', e => {
  // the old copy may need a moment to release the port
  if (e.code === 'EADDRINUSE' && ++listenTries <= 10) return void setTimeout(() => server.listen(config.port, '127.0.0.1'), 300)
  console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is still busy. Run:  pkill -9 -f "node index.js"  then npm start` : e.message)
  process.exit(1)
})

// finish saving the session before exiting (Ctrl+C, restart, closed terminal)
let stopping = false
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, async () => {
  if (stopping) return
  stopping = true
  await Promise.race([Promise.allSettled([...sessions.values()].map(s => s.auth?.flush())).then(flushStore), sleep(2000)])
  process.exit(0)
})
server.listen(config.port, '127.0.0.1', async () => {
  const live = await restoreSessions()
  const number = String(process.argv[2] || process.env.PAIR_NUMBER || '').replace(/\D/g, '')
  if (number) await pairInTerminal(number)
  else if (!live) openWeb()
})
