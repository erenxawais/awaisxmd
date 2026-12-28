import { fileURLToPath } from 'node:url'
import fs from 'node:fs/promises'
import path from 'node:path'
import { BufferJSON, initAuthCreds, makeCacheableSignalKeyStore, proto } from 'baileys'
import { spawn } from 'node:child_process'
import os from 'node:os'
import { randomBytes, createHash } from 'node:crypto'
import webp from 'node-webpmux'

// AWAIS XMD settings (edit here)

export const config = {
  botName: 'AWAIS XMD',
  ownerName: 'Awais Zafar',
  ownerNumber: (process.env.OWNER_NUMBER || '923706491264').replace(/\D/g, ''), // e.g. 923001234567 (empty = linked number)
  prefix: '.',
  port: Number(process.env.PORT) || 3000,
  logo: 'https://files.catbox.moe/0pukeh.jpg',
  banner: 'https://files.catbox.moe/krgu8k.jpg',
  website: 'https://awaistechx.vercel.app/',
  channelLink: 'https://whatsapp.com/channel/0029Vb9SD7H6hENvNSE8QS1Y',
  channelJids: ['120363413161576587@newsletter'],
  channelName: '𝘼𝙒𝘼𝙄𝙎 𝙓𝙈𝘿',
  footer: '> _ᴘᴏᴡᴇʀᴇᴅ ʙʏ *ᴀᴡᴀɪs ᴛᴇᴄʜ x*_',
  pairCode: 'AWAISXMD', // empty = random code
  maxSessions: 20,
  webTitle: 'AWAIS XMD MULTIUSER WHATSAPP BOT PAIRING WEB',
  dataDir: process.env.DATA_DIR || fileURLToPath(new URL('./session', import.meta.url)),
  // optional API keys
  geminiKey: process.env.GEMINI_API_KEY || '', geminiModel: 'gemini-3.5-flash-lite',
  groqKey: process.env.GROQ_API_KEY || '', groqModel: 'openai/gpt-oss-120b',
  pollinationsKey: process.env.POLLINATIONS_KEY || '', ytCookies: process.env.YT_COOKIES || ''
}

// ───── registry ─────
export const commands = new Map()
export const all = []

export function cmd(def) {
  for (const n of [def.name, ...(def.alias || [])]) {
    if (commands.has(n)) throw new Error(`Duplicate command: ${n}`)
    commands.set(n, def)
  }
  all.push(def)
}

// extra names for an existing command; ignored if the name is already taken
export function addAlias(name, aliases) {
  const def = commands.get(name)
  if (!def) throw new Error(`Alias target missing: ${name}`)
  for (const a of aliases) if (!commands.has(a)) { commands.set(a, def); (def.alias ||= []).push(a) }
}

export const CATEGORIES = {
  general: '🏠 General', owner: '👑 Owner & Settings', group: '👥 Group', download: '📥 Download',
  ai: '🤖 AI', sticker: '🖼️ Sticker & Image', audio: '🎧 Audio & Video', tools: '🛠️ Tools',
  search: '🔎 Search', islamic: '🕌 Islamic', fun: '🎉 Fun', games: '🎮 Games',
  anime: '🌸 Anime', economy: '💰 Economy',
  chat: '💬 Chat, Channel & Privacy', personal: '📝 Personal', convert: '📐 Converters'
}

// ───── ratelimit ─────
const hits = new Map()
export const isLimited = (key, max, windowMs) => (hits.get(key) || []).filter(t => Date.now() - t < windowMs).length >= max

export function rateLimit(key, max, windowMs) {
  const now = Date.now()
  const recent = (hits.get(key) || []).filter(t => now - t < windowMs)
  if (recent.length >= max) return false
  recent.push(now)
  hits.set(key, recent)
  if (hits.size > 5000) for (const k of hits.keys()) { hits.delete(k); if (hits.size <= 4000) break }
  return true
}

// ───── calc ─────
// Safe arithmetic parser (no eval)

export function calculate(input) {
  const s = String(input).replace(/\s+/g, '').replace(/×/g, '*').replace(/÷/g, '/')
  if (s.length > 200) throw new UserError('Expression too long.')
  let i = 0, depth = 0
  const bad = () => { throw new UserError('Invalid expression.') }
  const eat = c => (s[i] === c ? (i++, true) : false)
  const expr = () => { let v = term(); for (;;) { if (eat('+')) v += term(); else if (eat('-')) v -= term(); else return v } }
  const term = () => { let v = unary(); for (;;) { if (eat('*')) v *= unary(); else if (eat('/')) v /= unary(); else if (eat('%')) v %= unary(); else return v } }
  const unary = () => {
    if (++depth > 60) bad()
    const v = eat('-') ? -unary() : eat('+') ? unary() : power()
    depth--
    return v
  }
  const power = () => { const v = atom(); return eat('^') ? v ** unary() : v }
  const atom = () => {
    if (eat('(')) { const v = expr(); if (!eat(')')) bad(); return v }
    const m = s.slice(i).match(/^(\d+(\.\d*)?|\.\d+)/)
    if (!m) bad()
    i += m[0].length
    return Number(m[0])
  }
  const v = expr()
  if (i !== s.length || !Number.isFinite(v)) bad()
  return Number(v.toPrecision(12))
}

// ───── ai ─────
export const aiReady = () => !!(config.geminiKey || config.groqKey)

export async function askAI(prompt, system = '', provider) {
  const sys = `You are ${config.botName}, a helpful WhatsApp assistant. Keep answers concise. ${system}`
  const use = provider || (config.geminiKey ? 'gemini' : 'groq')
  if (use === 'gemini' && config.geminiKey) {
    const data = await getJSON(`https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': config.geminiKey },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents: [{ parts: [{ text: prompt.slice(0, 8000) }] }] }),
      signal: AbortSignal.timeout(60000)
    })
    return data.candidates?.[0]?.content?.parts?.map(p => p.text).join('').trim() || 'No answer.'
  }
  if (use === 'groq' && config.groqKey) {
    const data = await getJSON('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.groqKey}` },
      body: JSON.stringify({ model: config.groqModel, messages: [{ role: 'system', content: sys }, { role: 'user', content: prompt.slice(0, 8000) }] }),
      signal: AbortSignal.timeout(60000)
    })
    return data.choices?.[0]?.message?.content?.trim() || 'No answer.'
  }
  throw new UserError('AI is not set up. The server owner must add GEMINI_API_KEY or GROQ_API_KEY.')
}

// ───── store ─────
// Tiny hash store in files under ./session

const DATA = config.dataDir
const safe = s => encodeURIComponent(s).replace(/\*/g, '%2A').replace(/\./g, '%2E')
const dir = h => path.join(DATA, safe(h))
const file = (h, f) => path.join(dir(h), safe(f))

let seq = 0
// Writes to one file run in order, so an older value can never overwrite a newer one
const writing = new Map()
function inOrder(target, task) {
  const next = (writing.get(target) || Promise.resolve()).catch(() => {}).then(task)
  writing.set(target, next)
  const done = () => { if (writing.get(target) === next) writing.delete(target) }
  next.then(done, done)
  return next
}
const settled = target => writing.get(target)?.catch(() => {})

const local = {
  kind: 'file',
  async hmget(h, fields) {
    return Promise.all(fields.map(async f => {
      await settled(file(h, f))
      return fs.readFile(file(h, f), 'utf8').catch(() => null)
    }))
  },
  async hset(h, obj) {
    await Promise.all(Object.entries(obj).map(([f, v]) => inOrder(file(h, f), async () => {
      await fs.mkdir(dir(h), { recursive: true })
      const tmp = `${file(h, f)}~${process.pid}.${seq++}`
      await fs.writeFile(tmp, String(v))
      await fs.rename(tmp, file(h, f))
    })))
  },
  async hdel(h, fields) {
    await Promise.all(fields.map(f => inOrder(file(h, f), () => fs.rm(file(h, f), { force: true }))))
  },
  async hgetall(h) {
    const names = await fs.readdir(dir(h)).catch(() => [])
    const out = {}
    for (const n of names) {
      if (n.includes('~')) continue
      await settled(path.join(dir(h), n))
      const value = await fs.readFile(path.join(dir(h), n), 'utf8').catch(() => null)
      if (value != null) out[decodeURIComponent(n)] = value
    }
    return out
  },
  async del(h) {
    await Promise.all([...writing.keys()].filter(k => path.dirname(k) === dir(h)).map(settled))
    await fs.rm(dir(h), { recursive: true, force: true })
  }
}

const kv = local

export const loadJSON = async (h, f, fallback) => {
  const [v] = await kv.hmget(h, [f])
  if (v == null) return fallback
  try { return JSON.parse(v) } catch { return fallback }
}
export const setJSON = (h, f, value) => kv.hset(h, { [f]: JSON.stringify(value) })
export { kv }

// ───── settings ─────
export const DEFAULTS = {
  mode: 'private', prefix: config.prefix, sudo: [],
  autoread: false, autotyping: false, autorecording: false, alwaysonline: false,
  autostatus: false, statusreact: false, statusemoji: '💙', autoreact: false,
  anticall: false, antidelete: false, chatbot: false, antipm: false, autobio: false,
  disabled: [], banned: [], filters: {}, notes: {}, reminders: []
}

const cache = new Map()

// the promise is cached, so two messages arriving together share one object
export function getSettings(number) {
  let p = cache.get(number)
  if (!p) {
    cache.set(number, p = loadJSON('settings', number, {}).then(saved => {
      const s = { ...structuredClone(DEFAULTS), ...saved }
      if (s.prefix.length > 1) s.prefix = DEFAULTS.prefix // repair values saved by the old PREFIX bug
      return s
    }))
    p.catch(() => cache.delete(number))
  }
  return p
}
export const saveSettings = (number, s) => setJSON('settings', number, s)

export function getGroup(number, jid) {
  const key = `g:${number}:${jid}`
  let p = cache.get(key)
  if (!p) {
    cache.set(key, p = loadJSON(`groups:${number}`, jid, {}))
    p.catch(() => cache.delete(key))
  }
  return p
}
export const saveGroup = (number, jid, g) => setJSON(`groups:${number}`, jid, g)

// wait for pending writes before the process exits
export const flushStore = () => Promise.allSettled([...writing.values()])

export function forget(number) {
  for (const k of cache.keys()) if (k === number || k.startsWith(`g:${number}:`)) cache.delete(k)
}

// ───── auth ─────
// Baileys auth state stored in one hash per session, so it survives redeploys

const enc = v => JSON.stringify(v, BufferJSON.replacer)
const dec = v => (v == null ? null : JSON.parse(v, BufferJSON.reviver))

// "number" may be a function: a warm socket gets its number only when someone pairs it
export async function useStoreAuthState(number, logger) {
  const id = typeof number === 'function' ? number : () => number
  const hash = () => `auth:${id()}`
  const [raw] = id() ? await kv.hmget(hash(), ['creds']) : [null]
  const creds = dec(raw) || initAuthCreds()

  // one record per message, only needed for recent ones: kept in memory instead of thousands of files
  const secrets = new Map()
  const AppKey = proto.Message.AppStateSyncKeyData

  const keys = {
    async get(type, ids) {
      if (type === 'message-secret') return Object.fromEntries(ids.filter(id => secrets.has(id)).map(id => [id, secrets.get(id)]))
      const values = await kv.hmget(hash(), ids.map(id => `${type}-${id}`))
      const out = {}
      ids.forEach((id, i) => {
        let v = dec(values[i])
        if (v && type === 'app-state-sync-key') v = AppKey.fromObject ? AppKey.fromObject(v) : AppKey.create(v)
        if (v) out[id] = v
      })
      return out
    },
    async set(data) {
      const set = {}
      const del = []
      for (const type in data) {
        for (const id in data[type]) {
          const v = data[type][id]
          if (type === 'message-secret') {
            if (v) secrets.set(id, v)
            else secrets.delete(id)
            if (secrets.size > 2000) secrets.delete(secrets.keys().next().value)
          } else if (v) set[`${type}-${id}`] = enc(v)
          else del.push(`${type}-${id}`)
        }
      }
      await Promise.all([kv.hset(hash(), set), kv.hdel(hash(), del)])
    }
  }

  return {
    state: { creds, keys: makeCacheableSignalKeyStore(keys, logger) },
    saveCreds: () => kv.hset(hash(), { creds: enc(creds) })
  }
}

// ───── util ─────
export const num = jid => String(jid || '').split('@')[0].split(':')[0]
export const pick = a => a[Math.floor(Math.random() * a.length)]
export class UserError extends Error { constructor(m) { super(m); this.expose = true } }
export const need = (value, usage) => { if (!value) throw new UserError(usage); return value }

// Shows messages as coming from your channel (only when CHANNEL_JIDS is set)
export function fancyContext() {
  const jid = config.channelJids[0]
  if (!jid) return undefined
  return { forwardingScore: 1, isForwarded: true, forwardedNewsletterMessageInfo: { newsletterJid: jid, newsletterName: config.channelName, serverMessageId: 100 } }
}

export async function getJSON(url, opts = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000), ...opts, headers: { 'user-agent': 'AWAIS-XMD/1.0', ...opts.headers } })
  if (!res.ok) throw new UserError(`Service unavailable (${res.status}). Try again later.`)
  return res.json()
}
export async function getBuffer(url, opts = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000), ...opts, headers: { 'user-agent': 'AWAIS-XMD/1.0', ...opts.headers } })
  if (!res.ok) throw new UserError(`Download failed (${res.status}).`)
  if (Number(res.headers.get('content-length')) > 50e6) throw new UserError('File too large.')
  return Buffer.from(await res.arrayBuffer())
}

export function run(bin, args, { timeout = 120000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    const timer = setTimeout(() => p.kill('SIGKILL'), timeout)
    p.stdout.on('data', d => { if (out.length < 2e6) out += d })
    p.stderr.on('data', d => { err = (err + d).slice(-2000) })
    p.on('error', e => { clearTimeout(timer); reject(e.code === 'ENOENT' ? new UserError(`${bin} is not installed on this server.`) : e) })
    p.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').pop() || `${bin} failed`)) })
  })
}

export async function withTmp(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'axmd-'))
  try { return await fn(dir) } finally { await fs.rm(dir, { recursive: true, force: true }) }
}

// buffer in -> ffmpeg -> buffer out
export function ffmpeg(input, args, ext) {
  return withTmp(async dir => {
    const inFile = path.join(dir, 'in')
    const outFile = path.join(dir, `out.${ext}`)
    await fs.writeFile(inFile, input)
    // only local files may be opened, so a crafted playlist cannot make the server fetch URLs
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe', '-i', inFile, ...args, outFile])
    return fs.readFile(outFile)
  })
}

export async function toSticker(buffer, { video = false, pack = config.botName, author = config.ownerName, mode = 'fit' } = {}) {
  const shape = mode === 'crop'
    ? 'crop=min(iw\\,ih):min(iw\\,ih),scale=512:512'
    : 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:-1:-1:color=#00000000'
  const circle = mode === 'circle'
    ? "crop=min(iw\\,ih):min(iw\\,ih),scale=512:512,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(hypot(X-256,Y-256),256),255,0)'"
    : shape
  const args = video
    ? ['-t', '6', '-vf', `${circle},fps=12`, '-loop', '0', '-an', '-c:v', 'libwebp', '-quality', '45']
    : ['-vf', circle, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '80']
  return tagSticker(await ffmpeg(buffer, args, 'webp'), pack, author)
}

export async function tagSticker(buffer, pack, author) {
  const img = new webp.Image()
  await img.load(buffer)
  const json = Buffer.from(JSON.stringify({ 'sticker-pack-id': randomBytes(8).toString('hex'), 'sticker-pack-name': pack, 'sticker-pack-publisher': author, emojis: ['💙'] }))
  const head = Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x41, 0x57, 7, 0, 0, 0, 0, 0, 0x16, 0, 0, 0])
  head.writeUIntLE(json.length, 14, 4)
  img.exif = Buffer.concat([head, json])
  return img.save(null)
}

// ───── banner and style ─────
export const smallCaps = t => t.toLowerCase().replace(/[a-z]/g, c => 'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀsᴛᴜᴠᴡxʏᴢ'[c.charCodeAt(0) - 97])

const isImage = b => b?.length > 12 && (b.readUInt16BE(0) === 0xffd8 || b.readUInt32BE(0) === 0x89504e47 || b.toString('latin1', 8, 12) === 'WEBP')
let banner, bannerJob, bannerRetryAt = 0

// Downloaded once and kept on disk. The bundled banner.jpg covers a blocked or slow image host.
export async function getBanner() {
  if (banner) return banner
  bannerJob ||= (async () => {
    const saved = path.join(DATA, `banner-${createHash('sha1').update(config.banner).digest('hex').slice(0, 8)}.img`)
    const disk = await fs.readFile(saved).catch(() => null)
    if (isImage(disk)) return void (banner = disk)
    if (Date.now() < bannerRetryAt) return
    bannerRetryAt = Date.now() + 60000
    const web = await getBuffer(config.banner, { signal: AbortSignal.timeout(6000) }).catch(() => null)
    if (!isImage(web)) return
    banner = web
    await fs.mkdir(DATA, { recursive: true }).then(() => fs.writeFile(saved, web)).catch(() => {})
  })().finally(() => { bannerJob = null })
  await bannerJob
  return banner || fs.readFile(new URL('./banner.jpg', import.meta.url)).catch(() => null)
}

// shared by index.js and case.js
export const sessions = new Map()
export const control = {}
