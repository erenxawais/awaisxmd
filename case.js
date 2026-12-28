import { config, all, CATEGORIES, getBuffer, cmd, control, commands, getSettings, getGroup, saveGroup, rateLimit, askAI, aiReady, fancyContext, num, need, getJSON, ffmpeg, UserError, run, withTmp, kv, loadJSON, setJSON, pick, toSticker, tagSticker, saveSettings, DEFAULTS, calculate, addAlias, sessions, getBanner, smallCaps } from './lib.js'
import { getContentType, jidNormalizedUser, normalizeMessageContent, downloadMediaMessage } from 'baileys'
import pino from 'pino'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomInt, createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import { Jimp, loadFont, HorizontalAlign, VerticalAlign } from 'jimp'
import { SANS_64_WHITE, SANS_64_BLACK } from 'jimp/fonts'
import jsQR from 'jsqr'
import QRCode from 'qrcode'

const removeSession = n => control.removeSession(n)

// ───── message handler ─────
const quiet = pino({ level: 'silent' })
const MEDIA = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', stickerMessage: 'sticker', documentMessage: 'document' }

const isViewOnce = msg => Object.keys(msg || {}).some(k => k.startsWith('viewOnce')) || Object.values(normalizeMessageContent(msg) || {}).some(v => v?.viewOnce)

export function textOf(content) {
  if (!content) return ''
  const flow = content.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson
  if (flow) { try { return JSON.parse(flow).id || '' } catch { return '' } }
  return content.conversation || content.extendedTextMessage?.text || content.imageMessage?.caption ||
    content.videoMessage?.caption || content.documentMessage?.caption || content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId || content.templateButtonReplyMessage?.selectedId || ''
}

// All ids a participant may be known by (WhatsApp uses both phone numbers and LIDs)
const idsOf = p => [p.id, p.lid, p.phoneNumber].filter(Boolean).map(jidNormalizedUser)

export function findParticipant(meta, ids) {
  const want = new Set(ids.filter(Boolean).map(jidNormalizedUser))
  return meta?.participants?.find(p => idsOf(p).some(i => want.has(i)))
}

const groupCache = new Map()
export async function groupMeta(sock, jid, fresh, s) {
  const hit = groupCache.get(sock.user.id + jid)
  if (!fresh && hit && Date.now() - hit.at < 60000) return hit.meta
  const meta = await sock.groupMetadata(jid)
  groupCache.set(sock.user.id + jid, { meta, at: Date.now() })
  s?.groups?.set(jid, meta)
  return meta
}

function mediaFrom(sock, content, key) {
  const type = getContentType(content)
  if (!MEDIA[type]) return null
  const node = content[type]
  if (node.viewOnce) return null // view-once media stays view-once
  return {
    kind: MEDIA[type],
    mime: node.mimetype || '',
    size: Number(node.fileLength || 0),
    animated: !!node.isAnimated,
    async download() {
      if (this.size > 50 * 1024 * 1024) throw new Error('File is larger than 50 MB')
      return downloadMediaMessage({ key, message: content }, 'buffer', {}, { logger: quiet, reuploadRequest: sock.updateMediaMessage })
    }
  }
}

export async function buildContext(sock, s, m) {
  const content = normalizeMessageContent(m.message)
  if (!content) return null
  const chat = m.key.remoteJid
  const isGroup = chat.endsWith('@g.us')
  const fromMe = !!m.key.fromMe
  const me = [sock.user.id, sock.user.lid].filter(Boolean).map(jidNormalizedUser)
  const sender = fromMe ? me[0] : jidNormalizedUser(isGroup ? m.key.participant : chat)
  const senderAlt = fromMe ? me[1] : (isGroup ? m.key.participantAlt : m.key.remoteJidAlt)
  const settings = await getSettings(s.number)
  const info = content[getContentType(content)]?.contextInfo

  let quoted = null
  if (info?.quotedMessage) {
    const q = normalizeMessageContent(info.quotedMessage)
    const qKey = {
      remoteJid: chat, id: info.stanzaId, participant: info.participant,
      fromMe: me.includes(jidNormalizedUser(info.participant || ''))
    }
    quoted = { key: qKey, sender: info.participant, text: textOf(q), media: mediaFrom(sock, q, qKey), raw: info.quotedMessage }
  }

  const senderNumbers = [sender, senderAlt].filter(Boolean).map(num)
  const isOwner = fromMe || senderNumbers.some(n => settings.sudo.includes(n))
  const ctx = {
    sock, session: s, m, chat, isGroup, fromMe, sender, senderAlt, settings, quoted, me,
    isOwner,
    isAdminBot: fromMe && s.number === config.ownerNumber,
    text: textOf(content).trim(),
    media: mediaFrom(sock, content, m.key),
    mentions: info?.mentionedJid || [],
    forwarded: !!info?.isForwarded,
    pushName: m.pushName || num(sender),
    reply: (text, extra = {}) => sock.sendMessage(chat, { text, ...extra }, { quoted: m }),
    send: (msg, opts = {}) => sock.sendMessage(chat, { contextInfo: fancyContext(), ...msg }, { quoted: m, ...opts }),
    react: emoji => sock.sendMessage(chat, { react: { text: emoji, key: m.key } })
  }
  return ctx
}

async function checkGroupRights(ctx, def) {
  if (def.group && !ctx.isGroup) return 'This command works only in groups.'
  if (!def.admin && !def.botAdmin) return
  ctx.meta = await groupMeta(ctx.sock, ctx.chat, false, ctx.session)
  if (def.admin && !ctx.isOwner && !findParticipant(ctx.meta, [ctx.sender, ctx.senderAlt])?.admin) return 'Only group admins can use this.'
  // "admin" commands run from your account, so group admin rights are needed for those that change the group
  if (def.botAdmin && !findParticipant(ctx.meta, ctx.me)?.admin) return 'Make the linked account a group admin first.'
}

async function moderate(ctx) {
  const g = await getGroup(ctx.session.number, ctx.chat)
  if (!g.antilink && !g.antibad && !g.antisticker && !g.antimedia && !g.antiforward && !g.antimention) return false
  const lower = ctx.text.toLowerCase()
  const link = g.antilink && /(https?:\/\/|www\.|chat\.whatsapp\.com\/|wa\.me\/)\S+/i.test(lower)
  const bad = g.antibad && (g.badwords || []).some(w => lower.split(/[^\p{L}\p{M}\p{N}_]+/u).includes(w))
  const blocked = (g.antisticker && ctx.media?.kind === 'sticker' && 'sticker') ||
    (g.antimedia && ['image', 'video', 'audio', 'document'].includes(ctx.media?.kind) && 'media') ||
    (g.antiforward && ctx.forwarded && 'forwarded message') ||
    (g.antimention && ctx.mentions.length > 5 && 'mass mention')
  if (!link && !bad && !blocked) return false
  const meta = await groupMeta(ctx.sock, ctx.chat)
  if (findParticipant(meta, [ctx.sender, ctx.senderAlt])?.admin) return false
  if (!findParticipant(meta, ctx.me)?.admin) return false
  await ctx.sock.sendMessage(ctx.chat, { delete: ctx.m.key })
  const action = link ? g.antilink : blocked ? 'delete' : 'warn'
  const tag = { mentions: [ctx.sender] }
  if (action === 'kick') {
    await ctx.sock.groupParticipantsUpdate(ctx.chat, [ctx.sender], 'remove')
  } else if (action === 'warn') {
    g.warns ||= {}
    const n = g.warns[ctx.sender] = (g.warns[ctx.sender] || 0) + 1
    await ctx.sock.sendMessage(ctx.chat, { text: `⚠️ @${num(ctx.sender)} warning ${n}/3 (${link ? 'link' : 'bad word'})`, ...tag })
    if (n >= 3) {
      delete g.warns[ctx.sender]
      await ctx.sock.groupParticipantsUpdate(ctx.chat, [ctx.sender], 'remove')
    }
    await saveGroup(ctx.session.number, ctx.chat, g)
  }
  return true
}

export async function onMessage(sock, s, m) {
  if (!m.message || !m.key?.remoteJid) return
  const chat = m.key.remoteJid
  const settings = await getSettings(s.number)

  if (chat === 'status@broadcast') {
    if (m.key.fromMe || !settings.autostatus) return
    await sock.readMessages([m.key])
    if (settings.statusreact && m.key.participant) {
      await sock.sendMessage(chat, { react: { text: settings.statusemoji, key: m.key } },
        { statusJidList: [m.key.participant, jidNormalizedUser(sock.user.id)] })
    }
    return
  }
  if (chat.endsWith('@newsletter') || chat.endsWith('@broadcast')) return

  // Anti-delete: forward the original to the owner's own chat
  const proto = normalizeMessageContent(m.message)?.protocolMessage
  if (proto?.type === 0 && settings.antidelete && !m.key.fromMe) {
    const old = s.messages.get(proto.key?.id)
    if (old && !old.key.fromMe) {
      const self = jidNormalizedUser(sock.user.id)
      const who = old.key.participant || old.key.remoteJid
      await sock.sendMessage(self, { text: `🗑️ Deleted message from @${num(who)}`, mentions: [who] })
      if (!isViewOnce(old.message)) await sock.sendMessage(self, { forward: old }).catch(() => {})
    }
    return
  }

  const type = getContentType(normalizeMessageContent(m.message))
  if (!type || ['protocolMessage', 'reactionMessage', 'encReactionMessage', 'pollUpdateMessage', 'keepInChatMessage', 'pinInChatMessage'].includes(type)) return

  s.messages.set(m.key.id, m)
  if (s.messages.size > 500) s.messages.delete(s.messages.keys().next().value)

  const ctx = await buildContext(sock, s, m)
  if (!ctx) return

  if (!ctx.fromMe) {
    const later = p => p.catch(e => console.error('auto:', e.message))
    if (settings.autoread) later(sock.readMessages([m.key]))
    if (settings.autotyping) later(sock.sendPresenceUpdate('composing', chat))
    else if (settings.autorecording) later(sock.sendPresenceUpdate('recording', chat))
    if (settings.autoreact) later(ctx.react(['❤️', '🔥', '👍', '😂', '💙', '✨'][Math.floor(Math.random() * 6)]))
    if (ctx.isGroup) countMessage(s, ctx)
    if (ctx.isGroup && !ctx.isOwner && await moderate(ctx)) return
    if (settings.banned.includes(num(ctx.sender)) || settings.banned.includes(num(ctx.senderAlt))) return
  }
  for (const fn of watchers) if (await fn(ctx)) return
  if (!ctx.text) return

  const prefix = settings.prefix
  if (!ctx.text.startsWith(prefix)) return passive(ctx)

  const body = ctx.text.slice(prefix.length).trim()
  const name = body.split(/\s+/)[0]?.toLowerCase()
  const def = commands.get(name) || { name }
  if (settings.disabled.includes(def.name) && !ctx.isOwner) return
  if (!ctx.isOwner) {
    if (settings.mode !== 'public' || def.owner) return
    if (!rateLimit(`cmd:${s.number}:${ctx.sender}`, 8, 20000)) return
  }
  ctx.command = name
  ctx.prefix = prefix
  ctx.q = body.slice(name.length).trim()
  ctx.args = ctx.q ? ctx.q.split(/\s+/) : []

  try {
    const problem = await checkGroupRights(ctx, def)
    if (problem) return await ctx.reply(`❌ ${problem}`)
    if (await handleCase(ctx)) return
    await def.run?.(ctx)
  } catch (e) {
    console.error(`cmd ${name}:`, e.message)
    await ctx.reply(`❌ ${e.expose ? e.message : 'Command failed: ' + String(e.message).slice(0, 200)}`).catch(() => {})
  }
}

// Runs for every message before commands (AFK, private message guard)
const watchers = []
export const onAny = fn => watchers.push(fn)

function countMessage(s, ctx) {
  s.counts ||= new Map()
  if (!s.counts.has(ctx.chat)) s.counts.set(ctx.chat, new Map())
  const c = s.counts.get(ctx.chat)
  c.set(ctx.sender, (c.get(ctx.sender) || 0) + 1)
}

// Non-command text: game answers, then the optional chatbot
const listeners = []
export const onText = fn => listeners.push(fn)

async function passive(ctx) {
  for (const fn of listeners) if (await fn(ctx)) return
  if (!ctx.settings.chatbot || ctx.fromMe || !aiReady()) return
  const mentioned = ctx.mentions.some(j => ctx.me.includes(jidNormalizedUser(j))) ||
    ctx.me.includes(jidNormalizedUser(ctx.quoted?.sender || ''))
  if (ctx.isGroup && !mentioned) return
  if (!rateLimit(`bot:${ctx.session.number}:${ctx.chat}`, 6, 60000)) return
  await ctx.reply(await askAI(ctx.text, 'Reply briefly and naturally, in the language of the message.'))
}

async function onParticipants(sock, s, { id, participants, action }) {
  if (action !== 'add' && action !== 'remove') return
  const g = await getGroup(s.number, id)
  const on = action === 'add' ? g.welcome : g.goodbye
  if (!on) return
  const meta = await groupMeta(sock, id, true)
  for (const p of participants) {
    const jid = typeof p === 'string' ? p : p.id
    const template = action === 'add'
      ? g.welcomeText || '👋 Welcome @user to *@group*! You are member #@count.'
      : g.goodbyeText || '👋 Goodbye @user.'
    const text = template.replaceAll('@user', `@${num(jid)}`).replaceAll('@group', meta.subject)
      .replaceAll('@count', meta.participants.length)
    await sock.sendMessage(id, { text, mentions: [jid] })
  }
}

const openHooks = []
export const onOpen = fn => openHooks.push(fn)

export function attachHandlers(sock, s) {
  const guard = (label, fn) => async (...a) => { try { await fn(...a) } catch (e) { console.error(label, e.message) } }
  // keep what we send, so WhatsApp can ask for it again if a device could not decrypt it
  const send = sock.sendMessage?.bind(sock)
  if (send) sock.sendMessage = async (...args) => {
    const sent = await send(...args).catch(async e => {
      // the link dropped before the reply left: wait for the new connection and send it there
      if (!/Connection Closed/i.test(e.message)) throw e
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 500))
        if (s.sock !== sock && s.status === 'online') return s.sock.sendMessage(...args)
      }
      throw e
    })
    if (sent?.message) s.messages.set(sent.key.id, sent)
    return sent
  }
  s.seen ||= new Set()
  // "notify" = live, "append" = queued while we were reconnecting. Both can hold commands.
  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const m of messages) {
      if (Number(m.messageTimestamp) * 1000 < Date.now() - 120000) continue
      const id = `${m.key.remoteJid}:${m.key.id}`
      if (!m.message || s.seen.has(id)) continue
      s.seen.add(id)
      if (s.seen.size > 1000) s.seen.delete(s.seen.values().next().value)
      guard('message:', onMessage)(sock, s, m)
    }
  })
  const stale = jid => groupCache.delete(sock.user?.id + jid)
  sock.ev.on('groups.update', updates => updates.forEach(u => stale(u.id)))
  sock.ev.on('group-participants.update', ev => stale(ev.id))
  sock.ev.on('group-participants.update', guard('participants:', ev => onParticipants(sock, s, ev)))
  sock.ev.on('call', guard('call:', async calls => {
    const settings = await getSettings(s.number)
    if (!settings.anticall) return
    for (const c of calls) {
      if (c.status !== 'offer') continue
      await sock.rejectCall(c.id, c.from)
      await sock.sendMessage(c.from, { text: '📵 Calls are not accepted on this number. Please send a message.' })
    }
  }))
  sock.ev.on('connection.update', guard('presence:', async ({ connection }) => {
    if (connection !== 'open') return
    if ((await getSettings(s.number)).alwaysonline) await sock.sendPresenceUpdate('available')
    for (const fn of openHooks) await fn(sock, s)
  }))
}

// ───── ai/chat ─────
{
const input = ctx => need([ctx.q, ctx.quoted?.text].filter(Boolean).join('\n\n'), `Usage: ${ctx.prefix}${ctx.command} <text> (or reply to a message)`)

for (const [name, alias, desc, system, provider] of [
  ['ai', ['gpt', 'ask'], 'Ask anything', ''],
  ['gemini', null, 'Ask Google Gemini', '', 'gemini'],
  ['llama', ['groq'], 'Ask Llama (Groq)', '', 'groq'],
  ['summarize', ['tldr'], 'Summarise text', 'Summarise the text in a few short points.'],
  ['grammar', null, 'Fix grammar', 'Correct the grammar and spelling. Return only the corrected text.'],
  ['code', null, 'Coding help', 'You are a coding assistant. Give working code with a short explanation.'],
  ['explain', null, 'Explain simply', 'Explain in simple words a beginner understands.'],
  ['urdu', null, 'Translate to Urdu', 'Translate into natural Urdu. Return only the translation.'],
  ['reply', null, 'Suggest a reply', 'Suggest three short replies to this message.'],
  ['poem', null, 'Write a poem', 'Write a short original poem about the topic.'],
  ['story', null, 'Write a story', 'Write a short original story about the topic.'],
  ['caption', null, 'Social media captions', 'Write five short social media captions with hashtags.']
]) {
  cmd({
    name, alias: alias || undefined, cat: 'ai', desc,
    async run(ctx) {
      const text = input(ctx)
      await ctx.react('🤖')
      await ctx.reply(await askAI(text, system, provider))
    }
  })
}

cmd({
  name: 'imagine', alias: ['img', 'aiimage'], cat: 'ai', desc: 'Generate an image (Pollinations)',
  async run(ctx) {
    need(ctx.q, `Usage: ${ctx.prefix}imagine a tiger in neon city`)
    await ctx.react('🎨')
    const key = config.pollinationsKey
    const url = key
      ? `https://gen.pollinations.ai/image/${encodeURIComponent(ctx.q.slice(0, 500))}`
      : `https://image.pollinations.ai/prompt/${encodeURIComponent(ctx.q.slice(0, 500))}?width=1024&height=1024&safe=true`
    const image = await getBuffer(url, key ? { headers: { authorization: `Bearer ${key}` } } : {})
    await ctx.send({ image, caption: ctx.q })
  }
})
}

// ───── anime/anime ─────
{
const anime = def => cmd({ cat: 'anime', ...def })

for (const type of ['waifu', 'neko', 'kitsune', 'husbando']) {
  anime({
    name: type, desc: `Random ${type} art (SFW)`,
    async run(ctx) {
      const d = await getJSON(`https://nekos.best/api/v2/${type}`)
      await ctx.send({ image: await getBuffer(d.results[0].url), caption: d.results[0].artist_name ? `Art: ${d.results[0].artist_name}` : '' })
    }
  })
}
for (const [type, verb] of [['hug', 'hugs'], ['pat', 'pats'], ['slap', 'slaps'], ['wave', 'waves at'], ['highfive', 'high-fives'], ['poke', 'pokes'], ['dance', 'dances with'], ['cry', 'cries with'], ['smile', 'smiles at']]) {
  anime({
    name: type, desc: `${type} reaction`,
    async run(ctx) {
      const who = ctx.mentions[0] || ctx.quoted?.sender
      const d = await getJSON(`https://nekos.best/api/v2/${type}`)
      const video = await ffmpeg(await getBuffer(d.results[0].url), ['-movflags', '+faststart', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264'], 'mp4')
      await ctx.send({ video, gifPlayback: true, caption: `@${num(ctx.sender)} ${verb} ${who ? '@' + num(who) : 'everyone'}`, mentions: [ctx.sender, who].filter(Boolean) })
    }
  })
}
for (const [name, path] of [['animeinfo', 'anime'], ['manga', 'manga'], ['character', 'characters']]) {
  anime({
    name, desc: `Search ${path}`,
    async run(ctx) {
      need(ctx.q, `Usage: ${ctx.prefix}${name} naruto`)
      const d = (await getJSON(`https://api.jikan.moe/v4/${path}?limit=1&sfw=true&q=${encodeURIComponent(ctx.q)}`)).data?.[0]
      need(d, 'Nothing found.')
      await ctx.send({ image: await getBuffer(d.images.jpg.image_url), caption: `*${d.title || d.name}*\n${d.score ? `Score: ${d.score}\n` : ''}\n${(d.synopsis || d.about || '').slice(0, 800)}\n\n${d.url}` })
    }
  })
}
}

// ───── chat/privacy-channel ─────
{
// Chat management, privacy and channels. All act on the linked account, so owner only.

const own = def => cmd({ cat: 'chat', owner: true, ...def })
const last = ctx => [{ key: ctx.m.key, messageTimestamp: ctx.m.messageTimestamp }]
const done = ctx => ctx.react('✅')
const person = ctx => ctx.mentions[0] || ctx.quoted?.sender || (ctx.q.replace(/\D/g, '') ? `${ctx.q.replace(/\D/g, '')}@s.whatsapp.net` : ctx.chat)

for (const [name, desc, mod] of [
  ['archive', 'Archive this chat', ctx => ({ archive: true, lastMessages: last(ctx) })],
  ['unarchive', 'Unarchive this chat', ctx => ({ archive: false, lastMessages: last(ctx) })],
  ['pinchat', 'Pin this chat', () => ({ pin: true })],
  ['unpinchat', 'Unpin this chat', () => ({ pin: false })],
  ['mutechat', 'Mute this chat (hours)', ctx => ({ mute: Date.now() + (Number(ctx.args[0]) || 8) * 36e5 })],
  ['unmutechat', 'Unmute this chat', () => ({ mute: null })],
  ['markread', 'Mark chat as read', ctx => ({ markRead: true, lastMessages: last(ctx) })],
  ['markunread', 'Mark chat as unread', ctx => ({ markRead: false, lastMessages: last(ctx) })]
]) own({ name, desc, async run(ctx) { await ctx.sock.chatModify(mod(ctx), ctx.chat); await done(ctx) } })

for (const [name, star] of [['star', true], ['unstar', false]]) {
  own({
    name, desc: `${star ? 'Star' : 'Unstar'} the replied message`,
    async run(ctx) {
      need(ctx.quoted, 'Reply to a message.')
      await ctx.sock.chatModify({ star: { messages: [{ id: ctx.quoted.key.id, fromMe: ctx.quoted.key.fromMe }], star } }, ctx.chat)
      await done(ctx)
    }
  })
}
own({ name: 'pinmsg', desc: 'Pin the replied message for 24h', async run(ctx) { need(ctx.quoted, 'Reply to a message.'); await ctx.sock.sendMessage(ctx.chat, { pin: ctx.quoted.key, type: 1, time: 86400 }) } })
own({ name: 'unpinmsg', desc: 'Unpin the replied message', async run(ctx) { need(ctx.quoted, 'Reply to a message.'); await ctx.sock.sendMessage(ctx.chat, { pin: ctx.quoted.key, type: 2 }) } })
own({ name: 'edit', desc: 'Edit your replied message', async run(ctx) { need(ctx.quoted?.key.fromMe, 'Reply to your own message.'); await ctx.sock.sendMessage(ctx.chat, { text: need(ctx.q, 'Type the new text.'), edit: ctx.quoted.key }) } })
own({ name: 'react', desc: 'React to the replied message', async run(ctx) { need(ctx.quoted, 'Reply to a message.'); await ctx.sock.sendMessage(ctx.chat, { react: { text: need(ctx.args[0], 'Add an emoji.'), key: ctx.quoted.key } }) } })
own({ name: 'save', desc: 'Copy the replied message to your own chat', async run(ctx) { need(ctx.quoted && !Object.keys(ctx.quoted.raw).some(k => k.startsWith('viewOnce')) && !Object.values(ctx.quoted.raw).some(v => v?.viewOnce), 'Reply to a normal message.'); await ctx.sock.sendMessage(ctx.me[0], { forward: { key: ctx.quoted.key, message: ctx.quoted.raw } }); await done(ctx) } })
cmd({ name: 'quoted', alias: ['q'], cat: 'chat', desc: 'Show details of the replied message', run(ctx) { need(ctx.quoted, 'Reply to a message.'); return ctx.reply(`From: @${num(ctx.quoted.sender)}\nID: ${ctx.quoted.key.id}\nType: ${ctx.quoted.media?.kind || 'text'}`, { mentions: [ctx.quoted.sender] }) } })

// Privacy
const PRIVACY = {
  lastseen: ['updateLastSeenPrivacy', ['all', 'contacts', 'contact_blacklist', 'none']],
  onlineprivacy: ['updateOnlinePrivacy', ['all', 'match_last_seen']],
  pfpprivacy: ['updateProfilePicturePrivacy', ['all', 'contacts', 'contact_blacklist', 'none']],
  statusprivacy: ['updateStatusPrivacy', ['all', 'contacts', 'contact_blacklist', 'none']],
  readreceipts: ['updateReadReceiptsPrivacy', ['all', 'none']],
  groupprivacy: ['updateGroupsAddPrivacy', ['all', 'contacts', 'contact_blacklist']]
}
for (const [name, [method, values]] of Object.entries(PRIVACY)) {
  own({
    name, desc: `Privacy: ${values.join('/')}`,
    async run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      need(values.includes(v), `Usage: ${ctx.prefix}${name} ${values.join('/')}`)
      await ctx.sock[method](v)
      await done(ctx)
    }
  })
}
own({ name: 'privacy', desc: 'Show privacy settings', async run(ctx) { const p = await ctx.sock.fetchPrivacySettings(true); await ctx.reply('🔒 *Privacy*\n' + Object.entries(p).map(([k, v]) => `▸ ${k}: ${v}`).join('\n')) } })
own({
  name: 'defaultdisappear', desc: 'Default disappearing timer: off/1/7/90',
  async run(ctx) {
    const map = { off: 0, 1: 86400, 7: 604800, 90: 7776000 }
    need(ctx.args[0] in map, `Usage: ${ctx.prefix}defaultdisappear off/1/7/90`)
    await ctx.sock.updateDefaultDisappearingMode(map[ctx.args[0]])
    await done(ctx)
  }
})
own({ name: 'blocklist', desc: 'Blocked users', async run(ctx) { const l = (await ctx.sock.fetchBlocklist()).filter(Boolean); await ctx.reply(l.map(j => `▸ ${num(j)}`).join('\n') || 'Nobody is blocked.') } })
own({ name: 'removepp', desc: 'Remove your profile picture', async run(ctx) { await ctx.sock.removeProfilePicture(ctx.me[0]); await done(ctx) } })
own({ name: 'removegpp', desc: 'Remove the group photo', group: true, botAdmin: true, async run(ctx) { await ctx.sock.removeProfilePicture(ctx.chat); await done(ctx) } })
own({
  name: 'getbio', desc: 'About text of a user',
  async run(ctx) {
    const res = await ctx.sock.fetchStatus(jidNormalizedUser(person(ctx)))
    await ctx.reply(res?.[0]?.status?.status || 'Not visible.')
  }
})
own({
  name: 'bizprofile', desc: 'Business profile of a user',
  async run(ctx) {
    const b = await ctx.sock.getBusinessProfile(jidNormalizedUser(person(ctx)))
    need(b, 'Not a business account.')
    await ctx.reply(`🏢 ${b.category || ''}\n${b.description || ''}\n${b.email || ''}\n${(b.website || []).join(' ')}\n${b.address || ''}`)
  }
})

// Groups by the linked account
own({ name: 'newgroup', desc: 'Create a group: .newgroup Name', async run(ctx) { const g = await ctx.sock.groupCreate(need(ctx.q, 'Type a group name.'), ctx.mentions); await ctx.reply(`✅ Created *${g.subject}*`) } })
own({
  name: 'inviteinfo', desc: 'Details of a group link',
  async run(ctx) {
    const code = need((ctx.q || ctx.quoted?.text || '').match(/chat\.whatsapp\.com\/([\w-]+)/)?.[1], 'Send a group invite link.')
    const m = await ctx.sock.groupGetInviteInfo(code)
    await ctx.reply(`*${m.subject}*\nMembers: ${m.size ?? m.participants?.length}\n${m.desc || ''}`)
  }
})

// Channels
async function channel(ctx) {
  const link = ctx.q.match(/whatsapp\.com\/channel\/([\w-]+)/)?.[1]
  const jid = ctx.q.match(/\d+@newsletter/)?.[0] || (ctx.chat.endsWith('@newsletter') ? ctx.chat : null)
  need(link || jid, 'Send a channel link or JID.')
  const meta = await ctx.sock.newsletterMetadata(link ? 'invite' : 'jid', link || jid)
  if (!meta?.id) throw new UserError('Channel not found.')
  return meta
}
own({ name: 'channelinfo', desc: 'Channel details', async run(ctx) { const m = await channel(ctx); await ctx.reply(`📢 *${m.name || m.thread_metadata?.name?.text}*\n${m.id}\nFollowers: ${m.subscribers ?? m.thread_metadata?.subscribers_count ?? '-'}`) } })
for (const [name, method] of [['followchannel', 'newsletterFollow'], ['unfollowchannel', 'newsletterUnfollow'], ['mutechannel', 'newsletterMute'], ['unmutechannel', 'newsletterUnmute']]) {
  own({ name, desc: `${name.replace('channel', '')} a channel`, async run(ctx) { await ctx.sock[method]((await channel(ctx)).id); await done(ctx) } })
}
}

// ───── custom ─────
{
// ─── Add your own commands here ────────────────────────────────────────────────
// 1. Copy one example below and change the name and code.
// 2. Push to GitHub (botcmd).
// 3. Open /botadmin and press "Update bot from GitHub and restart".
// A name that already exists stops this file from loading, so pick a new one.

// Simple reply
cmd({
  name: 'salam',
  cat: 'fun', // general owner group download ai sticker audio tools search islamic fun games anime economy chat personal convert
  desc: 'Greet',
  run: ctx => ctx.reply(`Wa alaikum assalam, ${ctx.pushName}!`)
})

// Command that takes text: .shout hello
cmd({
  name: 'shout',
  alias: ['loud'],
  cat: 'fun',
  desc: 'Repeat in capitals',
  run: ctx => ctx.reply(need(ctx.q, `Usage: ${ctx.prefix}shout hello`).toUpperCase())
})

// Command that calls a web API
cmd({
  name: 'myip',
  cat: 'tools',
  owner: true, // only you. Also available: group, admin, botAdmin
  desc: 'IP address of the server',
  async run(ctx) {
    const data = await getJSON('https://api.ipify.org?format=json')
    await ctx.reply(data.ip)
  }
})

// Useful things on ctx:
//   ctx.q (text after the command)   ctx.args (words)      ctx.sender   ctx.chat
//   ctx.quoted?.text                 ctx.quoted?.media     ctx.media    ctx.isGroup
//   ctx.reply('text')                ctx.react('✅')        ctx.send({ image: buffer, caption: 'x' })
}

// ───── download/media ─────
{
let running = 0
async function ytdlp(args, opts) {
  const base = ['--no-playlist', '--no-warnings', '--js-runtimes', 'node']
  if (config.ytCookies) base.push('--cookies', config.ytCookies)
  return run('yt-dlp', [...base, ...args], { timeout: 240000, ...opts })
}

async function download(target, audio) {
  if (running >= 2) throw new UserError('The server is busy downloading. Try again in a minute.')
  running++
  try {
    return await withTmp(async dir => {
      const format = audio
        ? ['-x', '--audio-format', 'mp3', '--audio-quality', '5']
        : ['-f', 'bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/b[height<=720]/b', '--merge-output-format', 'mp4']
      await ytdlp([...format, '--max-filesize', '60M', '--match-filter', 'duration<?1200 & !is_live', '-o', path.join(dir, 'file.%(ext)s'), '--write-info-json', '--', target])
      const files = await fs.readdir(dir)
      const media = files.find(f => /^file\.(mp3|mp4|webm|mkv|jpg|jpeg|png)$/.test(f))
      if (!media) throw new UserError('Nothing downloaded. The limit is 20 minutes and 60 MB.')
      const info = JSON.parse(await fs.readFile(path.join(dir, 'file.info.json'), 'utf8').catch(() => '{}'))
      return { buffer: await fs.readFile(path.join(dir, media)), ext: media.split('.').pop(), title: String(info.title || 'file').slice(0, 100) }
    })
  } finally {
    running--
  }
}

// Only known sites, so strangers cannot make the server fetch arbitrary addresses
function link(ctx, hosts) {
  const raw = (ctx.q || ctx.quoted?.text || '').match(/https?:\/\/\S+/)?.[0]
  need(raw, `Usage: ${ctx.prefix}${ctx.command} <link>`)
  const u = new URL(raw)
  if (u.username || u.port || !hosts.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) throw new UserError(`Send a ${hosts[0]} link.`)
  return u.href
}

async function sendMedia(ctx, file, asDocument) {
  if (file.ext === 'mp3') {
    return ctx.send(asDocument
      ? { document: file.buffer, mimetype: 'audio/mpeg', fileName: `${file.title.replace(/[\\/]/g, ' ')}.mp3` }
      : { audio: file.buffer, mimetype: 'audio/mpeg' })
  }
  if (/jpe?g|png/.test(file.ext)) return ctx.send({ image: file.buffer, caption: file.title })
  return ctx.send({ video: file.buffer, mimetype: 'video/mp4', caption: `${file.title}\n\n_${config.botName}_` })
}

const YT = ['youtube.com', 'youtu.be']
const dl = def => cmd({ cat: 'download', ...def })

for (const [name, alias, audio, doc, desc] of [
  ['play', ['song'], true, false, 'Search and send a song'],
  ['songdoc', [], true, true, 'Song as a file'],
  ['video', [], false, false, 'Search and send a video']
]) {
  dl({
    name, alias: alias.length ? alias : undefined, desc,
    async run(ctx) {
      need(ctx.q, `Usage: ${ctx.prefix}${name} <name>`)
      await ctx.react('⏳')
      await sendMedia(ctx, await download(`ytsearch1:${ctx.q}`, audio), doc)
      await ctx.react('✅')
    }
  })
}

for (const [name, alias, hosts, audio, desc] of [
  ['ytmp3', [], YT, true, 'YouTube audio from link'],
  ['ytmp4', [], YT, false, 'YouTube video from link'],
  ['tiktok', ['tt'], ['tiktok.com'], false, 'TikTok video'],
  ['tiktokmp3', ['ttmp3'], ['tiktok.com'], true, 'TikTok audio'],
  ['instagram', ['ig', 'reel'], ['instagram.com'], false, 'Instagram reel/video'],
  ['facebook', ['fb'], ['facebook.com', 'fb.watch'], false, 'Facebook video'],
  ['twitter', ['x'], ['x.com', 'twitter.com'], false, 'X / Twitter video'],
  ['pinterest', ['pin'], ['pinterest.com', 'pin.it'], false, 'Pinterest video'],
  ['soundcloud', ['sc'], ['soundcloud.com'], true, 'SoundCloud audio'],
  ['snapchat', [], ['snapchat.com'], false, 'Snapchat spotlight']
]) {
  dl({
    name, alias: alias.length ? alias : undefined, desc,
    async run(ctx) {
      const url = link(ctx, hosts)
      await ctx.react('⏳')
      await sendMedia(ctx, await download(url, audio))
      await ctx.react('✅')
    }
  })
}

dl({
  name: 'yts', alias: ['ytsearch'], desc: 'Search YouTube',
  async run(ctx) {
    need(ctx.q, `Usage: ${ctx.prefix}yts <words>`)
    const out = await ytdlp(['--flat-playlist', '--print', '%(title)s\n%(duration_string)s | https://youtu.be/%(id)s\n', '--', `ytsearch7:${ctx.q}`])
    await ctx.reply(out.trim() || 'No results.')
  }
})
dl({
  name: 'gitclone', alias: ['repo'], desc: 'Download a GitHub repo as zip',
  async run(ctx) {
    const [, user, repo] = need(ctx.q.match(/github\.com\/([\w.-]+)\/([\w.-]+)/), `Usage: ${ctx.prefix}gitclone <github link>`)
    const name = repo.replace(/\.git$/, '')
    const info = await getJSON(`https://api.github.com/repos/${user}/${name}`)
    if (info.size > 45000) throw new UserError('Repository is too large.')
    const zip = await getBuffer(`https://api.github.com/repos/${user}/${name}/zipball`)
    await ctx.send({ document: zip, mimetype: 'application/zip', fileName: `${name}.zip` })
  }
})
}

// ───── economy/economy ─────
{
// Play-money game. No real value.

const eco = def => cmd({ cat: 'economy', ...def })
const load = (ctx, who = ctx.sender) => loadJSON(`eco:${ctx.session.number}`, who, { coins: 100, bank: 0 })
const save = (ctx, u, who = ctx.sender) => setJSON(`eco:${ctx.session.number}`, who, u)

// Serialise per session so two quick commands cannot spend the same coins
const queues = new Map()
const locked = fn => ctx => {
  const k = ctx.session.number
  const next = (queues.get(k) || Promise.resolve()).then(() => fn(ctx))
  queues.set(k, next.catch(() => {}))
  return next
}
const amount = (ctx, max) => {
  const n = ctx.args.find(a => a === 'all') ? max : Number(ctx.args.find(a => /^\d{1,9}$/.test(a)))
  need(Number.isInteger(n) && n > 0, 'Type an amount.')
  if (n > max) throw new UserError(`You only have ${max}.`)
  return n
}
function cooldown(u, field, ms) {
  const left = (u[field] || 0) + ms - Date.now()
  if (left > 0) throw new UserError(`Wait ${Math.ceil(left / 60000)} minutes.`)
  u[field] = Date.now()
}

eco({ name: 'balance', alias: ['bal', 'wallet'], desc: 'Your coins', async run(ctx) { const u = await load(ctx); await ctx.reply(`👛 Wallet: ${u.coins}\n🏦 Bank: ${u.bank}`) } })
for (const [name, field, ms, min, max, desc] of [['daily', 'daily', 864e5, 500, 501, 'Daily reward'], ['work', 'work', 36e5, 50, 201, 'Earn coins hourly'], ['fish', 'fish', 6e5, 5, 81, 'Go fishing']]) {
  eco({
    name, desc,
    run: locked(async ctx => {
      const u = await load(ctx)
      cooldown(u, field, ms)
      const won = randomInt(min, max)
      u.coins += won
      await save(ctx, u)
      await ctx.reply(`✅ +${won} coins. Wallet: ${u.coins}`)
    })
  })
}
for (const [name, from, to] of [['deposit', 'coins', 'bank'], ['withdraw', 'bank', 'coins']]) {
  eco({
    name, desc: `${name} coins`,
    run: locked(async ctx => {
      const u = await load(ctx)
      const n = amount(ctx, u[from])
      u[from] -= n
      u[to] += n
      await save(ctx, u)
      await ctx.reply(`✅ Wallet: ${u.coins} | Bank: ${u.bank}`)
    })
  })
}
eco({
  name: 'gamble', alias: ['bet'], desc: 'Double or lose',
  run: locked(async ctx => {
    const u = await load(ctx)
    const n = amount(ctx, u.coins)
    const win = randomInt(100) < 47
    u.coins += win ? n : -n
    await save(ctx, u)
    await ctx.reply(`${win ? '🎉 Won' : '💸 Lost'} ${n}. Wallet: ${u.coins}`)
  })
})
eco({
  name: 'transfer', alias: ['give'], desc: 'Send coins to someone',
  run: locked(async ctx => {
    const who = ctx.mentions[0] || ctx.quoted?.sender
    need(who && who !== ctx.sender, 'Tag or reply to someone.')
    const u = await load(ctx)
    const n = amount(ctx, u.coins)
    const other = await load(ctx, who)
    u.coins -= n
    other.coins += n
    await save(ctx, u)
    await save(ctx, other, who)
    await ctx.reply(`✅ Sent ${n} to @${num(who)}`, { mentions: [who] })
  })
})
eco({
  name: 'leaderboard', alias: ['top'], desc: 'Richest players',
  async run(ctx) {
    const top = Object.entries(await kv.hgetall(`eco:${ctx.session.number}`))
      .map(([who, v]) => { const u = JSON.parse(v); return { who, total: u.coins + u.bank } })
      .sort((a, b) => b.total - a.total).slice(0, 10)
    await ctx.reply(top.map((t, i) => `${i + 1}. @${num(t.who)} — ${t.total}`).join('\n') || 'No players yet.', { mentions: top.map(t => t.who) })
  }
})
}

// ───── fun/basic ─────
{
const fun = def => cmd({ cat: 'fun', ...def })
const list = (name, desc, items, alias) => fun({ name, alias, desc, run: ctx => ctx.reply(pick(items)) })

list('truth', 'Truth question', ['What is a fear you have never told anyone?', 'What was your most embarrassing moment?', 'Who here do you trust the most?', 'What is one habit you want to quit?', 'What did you last search online?', 'What is the biggest lie you told as a kid?'])
list('dare', 'Dare challenge', ['Send a voice note singing any song.', 'Talk in rhymes for the next 3 messages.', 'Send the 5th photo you find in your gallery of food or scenery.', 'Text a friend "I believe in you".', 'Change your About to "I lost a dare" for one hour.'])
list('quote', 'Motivational quote', ['Small steps every day add up.', 'Done is better than perfect.', 'Discipline beats motivation.', 'Start where you are. Use what you have.', 'A river cuts rock by persistence, not force.', 'Learn something today that your yesterday self did not know.'])
list('fact', 'Random fact', ['Honey can stay edible for centuries.', 'Octopuses have three hearts.', 'A day on Venus is longer than its year.', 'Bananas are berries, strawberries are not.', 'Sharks existed before trees.', 'Wombat droppings are cube shaped.'])
list('riddle', 'Riddle', ['What has keys but no locks? ||A keyboard||', 'What gets wetter as it dries? ||A towel||', 'What has a neck but no head? ||A bottle||', 'The more you take, the more you leave behind. ||Footsteps||'])
list('wyr', 'Would you rather', ['Would you rather fly or be invisible?', 'Would you rather never use social media or never watch films again?', 'Would you rather visit the past or the future?', 'Would you rather be rich and busy or modest and free?'])
list('compliment', 'Nice words', ['You make people feel welcome.', 'Your effort shows.', 'You have great taste.', 'The group is better with you in it.'])
list('roast', 'Gentle roast', ['You are the reason "seen" was invented.', 'Your battery has more drama than your life.', 'You type "on my way" from bed.', 'Your WiFi has more commitment than you.'])

fun({ name: '8ball', desc: 'Magic 8-ball', run: ctx => { need(ctx.q, 'Ask a question.'); return ctx.reply(`🎱 ${pick(['Yes.', 'No.', 'Definitely.', 'Not likely.', 'Ask again later.', 'Signs point to yes.'])}`) } })
fun({ name: 'dice', alias: ['roll'], desc: 'Roll a die', run: ctx => ctx.reply(`🎲 ${randomInt(1, 7)}`) })
fun({ name: 'coin', alias: ['toss'], desc: 'Toss a coin', run: ctx => ctx.reply(randomInt(2) ? '🪙 Heads' : '🪙 Tails') })
fun({ name: 'random', desc: 'Random number: .random 1 100', run: ctx => { const [a = 1, b = 100] = ctx.args.map(Number); need(Number.isSafeInteger(a) && Number.isSafeInteger(b) && b > a && b - a < 1e12, 'Usage: .random 1 100'); return ctx.reply(String(randomInt(a, b + 1))) } })
fun({ name: 'choose', desc: 'Pick one: .choose tea | coffee', run: ctx => { const o = ctx.q.split('|').map(x => x.trim()).filter(Boolean); need(o.length > 1, 'Usage: .choose tea | coffee'); return ctx.reply(`👉 ${pick(o)}`) } })
fun({ name: 'rate', desc: 'Rate anything', run: ctx => ctx.reply(`⭐ ${need(ctx.q, 'Rate what?')}: ${randomInt(1, 11)}/10`) })
fun({
  name: 'ship', alias: ['love'], desc: 'Match percentage',
  run(ctx) {
    const [a, b = ctx.sender] = ctx.mentions.length ? ctx.mentions : [ctx.quoted?.sender]
    need(a, 'Tag one or two people.')
    return ctx.reply(`💞 @${num(a)} + @${num(b)} = ${randomInt(0, 101)}%`, { mentions: [a, b] })
  }
})
fun({ name: 'rps', desc: 'Rock paper scissors', run(ctx) { const all = ['rock', 'paper', 'scissors']; const me = all.indexOf(ctx.args[0]?.toLowerCase()); need(me >= 0, 'Usage: .rps rock'); const bot = randomInt(3); return ctx.reply(`You: ${all[me]}\nBot: ${all[bot]}\n${me === bot ? '🤝 Draw' : (me - bot + 3) % 3 === 1 ? '🎉 You win' : '😎 Bot wins'}`) } })
fun({ name: 'joke', desc: 'Random joke', async run(ctx) { const j = await getJSON('https://official-joke-api.appspot.com/random_joke'); await ctx.reply(`${j.setup}\n\n${j.punchline} 😄`) } })
fun({ name: 'catfact', desc: 'Cat fact', async run(ctx) { await ctx.reply(`🐱 ${(await getJSON('https://catfact.ninja/fact')).fact}`) } })
fun({ name: 'dog', desc: 'Random dog photo', async run(ctx) { const d = await getJSON('https://dog.ceo/api/breeds/image/random'); await ctx.send({ image: await getBuffer(d.message) }) } })
fun({ name: 'cat', desc: 'Random cat photo', async run(ctx) { const [d] = await getJSON('https://api.thecatapi.com/v1/images/search'); await ctx.send({ image: await getBuffer(d.url) }) } })
fun({ name: 'meme', desc: 'Random meme', async run(ctx) { const d = await getJSON('https://meme-api.com/gimme/wholesomememes'); need(!d.nsfw && !d.spoiler, 'Try again.'); await ctx.send({ image: await getBuffer(d.url), caption: d.title }) } })
fun({ name: 'advice', desc: 'Random advice', async run(ctx) { await ctx.reply(`💡 ${(await getJSON('https://api.adviceslip.com/advice')).slip.advice}`) } })
}

// ───── fun/extra ─────
{
const lines = (name, desc, items, alias) => cmd({ name, alias, cat: 'fun', desc, run: ctx => ctx.reply(pick(items)) })
lines('shayari', 'Urdu shayari (Roman)', ['Khwab wo nahi jo neend mein aayen,\nKhwab wo hain jo neend hi udaa jaayen.', 'Raste mushkil sahi, safar jaari rakho,\nManzil khud pata degi, bas hausla rakho.', 'Dosti woh chiragh hai jo jalta rahe,\nAndheron mein bhi saath chalta rahe.', 'Waqt ki dhoop mein jo saaya ban jaye,\nWohi apna, wohi dost kehlaye.'], ['sher'])
lines('goodmorning', 'Morning message', ['🌅 Good morning! A fresh day, a fresh start.', '☀️ Subah bakhair! Allah aap ka din achha kare.', '🌼 Good morning! Hope today is kind to you.'], ['gm'])
lines('goodnight', 'Night message', ['🌙 Good night! Rest well.', '✨ Shab bakhair! Sukoon ki neend aaye.', '😴 Sleep well, tomorrow is waiting.'], ['gn'])
lines('birthdaywish', 'Birthday message', ['🎂 Happy birthday! May this year bring you joy.', '🎉 Janamdin Mubarak! Khush raho, salamat raho.'], ['hbd'])
lines('eidwish', 'Eid message', ['🌙 Eid Mubarak! May your home be full of joy.', '✨ Eid Mubarak! Taqabbal Allahu minna wa minkum.'], ['eid'])
lines('jummah', 'Jummah message', ['🕌 Jummah Mubarak! Remember me in your duas.', '🤲 Jumma Mubarak! Surah Al-Kahf parhna na bhoolein.'])
lines('pickupline', 'Pickup line', ['Are you Wi-Fi? Because I feel a connection.', 'Are you a keyboard? Because you are just my type.', 'Do you have a map? I got lost in the conversation.'], ['pickup'])
lines('motivate', 'Motivation', ['Keep going. Slow progress is still progress.', 'You have solved hard things before.', 'One focused hour changes a day.'], ['inspire'])
lines('tongue', 'Tongue twister', ['She sells seashells by the seashore.', 'Red lorry, yellow lorry.', 'Kacha papar, pakka papar.'], ['tonguetwister'])
lines('emojistory', 'Guess the story', ['🦁👑 = ?  ||The Lion King||', '🚢🧊💔 = ?  ||Titanic||', '🕷️🧑 = ?  ||Spider-Man||', '❄️👸 = ?  ||Frozen||'])

const meter = (name, desc, label) => cmd({
  name, cat: 'fun', desc,
  run(ctx) {
    const who = ctx.mentions[0] || ctx.quoted?.sender || ctx.sender
    return ctx.reply(`${label} @${num(who)}: *${randomInt(0, 101)}%*\n_Just for fun._`, { mentions: [who] })
  }
})
meter('cute', 'Cute meter', '🥰 Cuteness of')
meter('smart', 'Smart meter', '🧠 Smartness of')
meter('lucky', 'Luck meter', '🍀 Luck of')
meter('hero', 'Hero meter', '🦸 Hero level of')
meter('sleepy', 'Sleepy meter', '😴 Sleepiness of')
meter('foodie', 'Foodie meter', '🍔 Foodie level of')
meter('friendship', 'Friendship meter', '🤝 Friendship with')
cmd({ name: 'iq', cat: 'fun', desc: 'Pretend IQ', run: ctx => ctx.reply(`🧠 Pretend IQ: ${randomInt(90, 161)}\n_Just for fun._`) })
cmd({ name: 'mytrait', alias: ['charcheck'], cat: 'fun', desc: 'Random character trait', run: ctx => ctx.reply(`✨ Today you are *${pick(['generous', 'curious', 'calm', 'funny', 'brave', 'creative', 'loyal', 'patient'])}*.`) })
cmd({ name: 'say2', alias: ['echotext'], cat: 'fun', desc: 'Bot repeats your text', run: ctx => ctx.reply(need(ctx.q, 'Say what?')) })
}

// ───── games/basic ─────
{
const games = new Map() // one game per chat
const key = ctx => `${ctx.session.number}:${ctx.chat}`
const game = def => cmd({ cat: 'games', ...def })

function start(ctx, data) {
  const k = key(ctx)
  clearTimeout(games.get(k)?.timer)
  data.timer = setTimeout(() => games.delete(k), 300000)
  data.timer.unref()
  games.set(k, data)
}
const end = ctx => { clearTimeout(games.get(key(ctx))?.timer); games.delete(key(ctx)) }

game({ name: 'guess', desc: 'Guess a number 1-100', run(ctx) { start(ctx, { type: 'guess', n: randomInt(1, 101), tries: 0 }); return ctx.reply('🔢 I picked a number from 1 to 100. Send your guess!') } })
game({
  name: 'mathquiz', desc: 'Quick maths',
  run(ctx) {
    const a = randomInt(2, 50), b = randomInt(2, 20), op = pick(['+', '-', '*'])
    start(ctx, { type: 'answer', answer: String(op === '+' ? a + b : op === '-' ? a - b : a * b) })
    return ctx.reply(`🧮 ${a} ${op} ${b} = ?`)
  }
})
game({
  name: 'scramble', desc: 'Unscramble the word',
  run(ctx) {
    const word = pick(['pakistan', 'mountain', 'keyboard', 'sticker', 'whatsapp', 'computer', 'biryani', 'cricket', 'journey', 'library'])
    let s = word
    while (s === word) { const a = [...word]; for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]] } s = a.join('') }
    start(ctx, { type: 'answer', answer: word })
    return ctx.reply(`🔤 Unscramble: *${s}*`)
  }
})
game({
  name: 'hangman', desc: 'Guess the word letter by letter',
  run(ctx) {
    const word = pick(['elephant', 'network', 'mango', 'diamond', 'rocket', 'language', 'monsoon', 'falcon'])
    start(ctx, { type: 'hangman', word, got: new Set(), lives: 6 })
    return ctx.reply(`🪢 ${'_ '.repeat(word.length)}\nSend one letter. Lives: 6`)
  }
})

const WINS = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]]
const draw = b => [0, 3, 6].map(i => b.slice(i, i + 3).map((v, j) => v || `${i + j + 1}️⃣`).join('')).join('\n')
game({
  name: 'tictactoe', alias: ['ttt'], desc: 'Play against the bot',
  run(ctx) {
    const board = Array(9).fill(null)
    start(ctx, { type: 'ttt', board, player: ctx.sender })
    return ctx.reply(`${draw(board)}\nYou are ❌. Send 1-9.`)
  }
})
game({ name: 'endgame', desc: 'Stop the current game', run(ctx) { end(ctx); return ctx.react('✅') } })

onText(async ctx => {
  const g = games.get(key(ctx))
  if (!g) return false
  const t = ctx.text.trim().toLowerCase()
  if (g.type === 'guess') {
    if (!/^\d{1,3}$/.test(t)) return false
    g.tries++
    if (Number(t) === g.n) { end(ctx); await ctx.reply(`🎉 Correct! ${g.n} in ${g.tries} tries.`) }
    else await ctx.reply(Number(t) < g.n ? '⬆️ Higher' : '⬇️ Lower')
    return true
  }
  if (g.type === 'answer') {
    if (t !== g.answer) return false
    end(ctx)
    await ctx.reply(`🎉 @${num(ctx.sender)} got it!`, { mentions: [ctx.sender] })
    return true
  }
  if (g.type === 'hangman') {
    if (!/^[a-z]$/.test(t) || g.got.has(t)) return false
    g.got.add(t)
    if (!g.word.includes(t)) g.lives--
    const shown = [...g.word].map(c => (g.got.has(c) ? c : '_')).join(' ')
    if (!shown.includes('_')) { end(ctx); await ctx.reply(`🎉 You got it: *${g.word}*`) }
    else if (g.lives <= 0) { end(ctx); await ctx.reply(`💀 Out of lives. The word was *${g.word}*`) }
    else await ctx.reply(`${shown}\nLives: ${g.lives}`)
    return true
  }
  if (g.type === 'ttt') {
    const i = Number(t) - 1
    if (ctx.sender !== g.player || !/^[1-9]$/.test(t) || g.board[i]) return false
    const b = g.board
    b[i] = '❌'
    const winner = () => WINS.find(w => b[w[0]] && w.every(x => b[x] === b[w[0]]))
    const finishing = mark => { for (const w of WINS) { if (w.filter(x => b[x] === mark).length === 2) { const free = w.find(x => !b[x]); if (free !== undefined) return free } } }
    if (!winner() && b.some(v => !v)) {
      const free = b.map((v, n) => (v ? null : n)).filter(n => n !== null)
      b[finishing('⭕') ?? finishing('❌') ?? (b[4] ? pick(free) : 4)] = '⭕'
    }
    const w = winner()
    const over = w || b.every(Boolean)
    if (over) end(ctx)
    await ctx.reply(`${draw(b)}${w ? (b[w[0]] === '❌' ? '\n🎉 You win!' : '\n🤖 Bot wins!') : over ? '\n🤝 Draw' : ''}`)
    return true
  }
  return false
})
}

// ───── games/extra ─────
{
const game = def => cmd({ cat: 'games', ...def })
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]] } return a }
const decode = s => decodeURIComponent(s)

// quiz: reveal the answer after 30 seconds
const quiz = async (ctx, question, answer) => {
  await ctx.reply(`${question}\n\n_Answer in 30 seconds_`)
  setTimeout(() => ctx.reply(`✅ Answer: *${answer}*`).catch(() => {}), 30000).unref()
}
game({
  name: 'trivia', desc: 'General knowledge question',
  async run(ctx) {
    const { results } = await getJSON('https://opentdb.com/api.php?amount=1&type=multiple&encode=url3986')
    const q = need(results?.[0], 'Try again in a few seconds.')
    const options = shuffle([q.correct_answer, ...q.incorrect_answers].map(decode))
    await quiz(ctx, `❓ ${decode(q.question)}\n\n${options.map((o, i) => `${'ABCD'[i]}. ${o}`).join('\n')}`, decode(q.correct_answer))
  }
})
const CAPITALS = [['Pakistan', 'Islamabad'], ['Japan', 'Tokyo'], ['Turkey', 'Ankara'], ['Egypt', 'Cairo'], ['Canada', 'Ottawa'], ['Australia', 'Canberra'], ['Brazil', 'Brasília'], ['Malaysia', 'Kuala Lumpur'], ['Qatar', 'Doha'], ['Kenya', 'Nairobi']]
game({ name: 'capital', desc: 'Capital city quiz', run: ctx => { const [c, a] = pick(CAPITALS); return quiz(ctx, `🌍 Capital of *${c}*?`, a) } })
const FLAGS = [['🇵🇰', 'Pakistan'], ['🇯🇵', 'Japan'], ['🇹🇷', 'Turkey'], ['🇸🇦', 'Saudi Arabia'], ['🇧🇷', 'Brazil'], ['🇨🇦', 'Canada'], ['🇩🇪', 'Germany'], ['🇳🇬', 'Nigeria']]
game({ name: 'flag', desc: 'Guess the flag', run: ctx => { const [f, a] = pick(FLAGS); return quiz(ctx, `${f} Which country?`, a) } })
game({ name: 'slot', desc: 'Slot machine', run: ctx => { const r = [0, 0, 0].map(() => pick(['🍒', '🍋', '🍉', '⭐', '💎'])); const n = new Set(r).size; return ctx.reply(`🎰 ${r.join(' | ')}\n${n === 1 ? 'JACKPOT!' : n === 2 ? 'Two match!' : 'No match.'}`) } })
game({
  name: 'blackjack', alias: ['21'], desc: 'One-round blackjack',
  run(ctx) {
    const hand = () => { const h = []; let sum = 0; while (sum < 17) { const c = Math.min(10, randomInt(1, 14)); h.push(c); sum += c } return [h, sum] }
    const [a, x] = hand(), [b, y] = hand()
    const you = x > 21 ? 0 : x, bot = y > 21 ? 0 : y
    return ctx.reply(`🃏 You: ${a.join(' ')} = ${x}\nBot: ${b.join(' ')} = ${y}\n${you === bot ? 'Draw' : you > bot ? '🎉 You win' : 'Bot wins'}`)
  }
})
game({ name: 'highlow', desc: '.highlow high or low (1-100)', run: ctx => { const g = ctx.args[0]?.toLowerCase(); need(g === 'high' || g === 'low', 'Usage: .highlow high'); const n = randomInt(1, 101); return ctx.reply(`Number: ${n}\n${(n > 50) === (g === 'high') ? '🎉 You win' : '😅 You lose'}`) } })
}

// ───── general/core ─────
{
const uptime = (s = process.uptime()) => `${Math.floor(s / 86400)}d ${Math.floor(s / 3600) % 24}h ${Math.floor(s / 60) % 60}m ${Math.floor(s) % 60}s`
cmd({
  name: 'ping', cat: 'general', desc: 'Response speed',
  async run(ctx) {
    const t = Date.now()
    await ctx.react('⚡')
    await ctx.reply(`🏓 Pong! *${Date.now() - t} ms*`)
  }
})
cmd({
  name: 'alive', cat: 'general', desc: 'Check the bot is running',
  async run(ctx) {
    const image = await getBanner()
    const text = `💙 *${config.botName} is alive*\nUptime: ${uptime()}\nPrefix: ${ctx.prefix}\n\n${config.footer}`
    await ctx.send(image ? { image, caption: text } : { text })
  }
})
cmd({ name: 'runtime', alias: ['uptime'], cat: 'general', desc: 'Bot uptime', run: ctx => ctx.reply(`⏱️ ${uptime()}`) })
cmd({
  name: 'botinfo', alias: ['info'], cat: 'general', desc: 'Server information',
  run: ctx => ctx.reply(`*${config.botName}*\nNode ${process.version}\nPlatform: ${os.platform()}\nMemory: ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB\nCommands: ${all.length}`)
})
cmd({
  name: 'owner', cat: 'general', desc: 'Owner contact',
  async run(ctx) {
    const n = config.ownerNumber || num(ctx.me[0])
    await ctx.send({ contacts: { displayName: config.ownerName, contacts: [{ vcard: `BEGIN:VCARD\nVERSION:3.0\nFN:${config.ownerName}\nTEL;type=CELL;waid=${n}:+${n}\nEND:VCARD` }] } })
  }
})
cmd({ name: 'channel', cat: 'general', desc: 'Official channel', run: ctx => ctx.reply(config.channelLink ? `📢 ${config.channelLink}` : 'No channel link is set yet.') })
cmd({ name: 'jid', cat: 'general', desc: 'Show chat and user IDs', run: ctx => ctx.reply(`Chat: ${ctx.chat}\nYou: ${ctx.sender}${ctx.quoted?.sender ? `\nQuoted: ${ctx.quoted.sender}` : ''}`) })
cmd({
  name: 'channeljid', alias: ['newsletter'], cat: 'general', desc: 'Get a channel JID from its link',
  async run(ctx) {
    const code = need(ctx.q.match(/whatsapp\.com\/channel\/([\w-]+)/)?.[1], `Usage: ${ctx.prefix}channeljid https://whatsapp.com/channel/...`)
    const meta = await ctx.sock.newsletterMetadata('invite', code)
    if (!meta?.id) throw new UserError('Channel not found.')
    await ctx.reply(`📢 *${meta.name || meta.thread_metadata?.name?.text || 'Channel'}*\nJID: ${meta.id}`)
  }
})
cmd({ name: 'mynumber', alias: ['whoami'], cat: 'general', desc: 'Your number', run: ctx => ctx.reply(`wa.me/${num(ctx.senderAlt?.endsWith('@s.whatsapp.net') ? ctx.senderAlt : ctx.sender)}`) })
}

// ───── group/manage ─────
{
const grp = def => cmd({ cat: 'group', group: true, admin: true, ...def })

function targets(ctx) {
  let list = ctx.mentions.length ? ctx.mentions : ctx.quoted?.sender ? [ctx.quoted.sender] : []
  if (!list.length) list = (ctx.q.replace(/(?<=\d)[ -](?=\d)/g, '').match(/\d{8,15}/g) || []).map(n => `${n}@s.whatsapp.net`)
  // never act on your own account by accident
  list = list.filter(j => !ctx.me.includes(jidNormalizedUser(j)))
  need(list.length, 'Tag someone else, reply to them, or type their number.')
  return list
}

for (const [name, action, desc] of [['add', 'add', 'Add members'], ['kick', 'remove', 'Remove members'], ['promote', 'promote', 'Make admin'], ['demote', 'demote', 'Remove admin']]) {
  grp({
    name, desc, botAdmin: true,
    async run(ctx) {
      const list = targets(ctx).slice(0, 5)
      const res = await ctx.sock.groupParticipantsUpdate(ctx.chat, list, action)
      const failed = res.filter(r => String(r.status) !== '200')
      await ctx.reply(failed.length ? `⚠️ ${failed.length} could not be updated (privacy settings or already done).` : '✅ Done')
    }
  })
}
for (const [name, setting, desc] of [['mute', 'announcement', 'Only admins can send'], ['unmute', 'not_announcement', 'Everyone can send'], ['lock', 'locked', 'Only admins edit group info'], ['unlock', 'unlocked', 'Everyone edits group info']]) {
  grp({ name, desc, botAdmin: true, async run(ctx) { await ctx.sock.groupSettingUpdate(ctx.chat, setting); await ctx.react('✅') } })
}
grp({ name: 'setgname', desc: 'Change group name', botAdmin: true, async run(ctx) { await ctx.sock.groupUpdateSubject(ctx.chat, need(ctx.q, 'Type the new name.')); await ctx.react('✅') } })
grp({ name: 'setgdesc', desc: 'Change group description', botAdmin: true, async run(ctx) { await ctx.sock.groupUpdateDescription(ctx.chat, need(ctx.q, 'Type the description.')); await ctx.react('✅') } })
grp({
  name: 'setgpp', desc: 'Change group photo (reply to image)', botAdmin: true,
  async run(ctx) {
    need(ctx.quoted?.media?.kind === 'image', 'Reply to an image.')
    await ctx.sock.updateProfilePicture(ctx.chat, await ctx.quoted.media.download())
    await ctx.react('✅')
  }
})
grp({ name: 'linkgroup', alias: ['grouplink'], desc: 'Group invite link', botAdmin: true, async run(ctx) { await ctx.reply(`https://chat.whatsapp.com/${await ctx.sock.groupInviteCode(ctx.chat)}`) } })
grp({ name: 'revoke', desc: 'Reset invite link', botAdmin: true, async run(ctx) { await ctx.sock.groupRevokeInvite(ctx.chat); await ctx.react('✅') } })
cmd({
  name: 'groupinfo', alias: ['ginfo'], cat: 'group', group: true, desc: 'Group details',
  async run(ctx) {
    const m = await groupMeta(ctx.sock, ctx.chat, true)
    await ctx.reply(`*${m.subject}*\nMembers: ${m.participants.length}\nAdmins: ${m.participants.filter(p => p.admin).length}\nCreated: ${m.creation ? new Date(m.creation * 1000).toDateString() : '-'}\n\n${m.desc || ''}`)
  }
})
cmd({
  name: 'admins', cat: 'group', group: true, desc: 'List admins',
  async run(ctx) {
    const a = (await groupMeta(ctx.sock, ctx.chat, true)).participants.filter(p => p.admin)
    await ctx.reply('👮 *Admins*\n' + a.map(p => `▸ @${num(p.id)}`).join('\n'), { mentions: a.map(p => p.id) })
  }
})
for (const [name, visible] of [['tagall', true], ['hidetag', false]]) {
  grp({
    name, desc: visible ? 'Mention everyone' : 'Silent mention of everyone',
    async run(ctx) {
      const meta = await groupMeta(ctx.sock, ctx.chat, true)
      const ids = meta.participants.map(p => p.id)
      const msg = ctx.q || ctx.quoted?.text || '📢 Attention'
      await ctx.sock.sendMessage(ctx.chat, { text: visible ? `${msg}\n\n${ids.map(i => `@${num(i)}`).join(' ')}` : msg, mentions: ids })
    }
  })
}
grp({
  name: 'del', alias: ['delete'], desc: 'Delete the replied message',
  async run(ctx) {
    need(ctx.quoted, 'Reply to the message to delete.')
    if (!ctx.quoted.key.fromMe && !findParticipant(await groupMeta(ctx.sock, ctx.chat, true), ctx.me)?.admin) throw new UserError('Admin rights needed.')
    await ctx.sock.sendMessage(ctx.chat, { delete: ctx.quoted.key })
  }
})

const withGroup = async (ctx, change) => {
  const g = await getGroup(ctx.session.number, ctx.chat)
  const out = await change(g)
  await saveGroup(ctx.session.number, ctx.chat, g)
  return out
}
grp({
  name: 'warn', desc: 'Warn a member (3 = removed)', botAdmin: true,
  async run(ctx) {
    const [who] = targets(ctx)
    const n = await withGroup(ctx, g => { g.warns ||= {}; return (g.warns[who] = (g.warns[who] || 0) + 1) })
    await ctx.reply(`⚠️ @${num(who)} warning ${n}/3`, { mentions: [who] })
    if (n >= 3) {
      await ctx.sock.groupParticipantsUpdate(ctx.chat, [who], 'remove')
      await withGroup(ctx, g => { delete g.warns[who] })
    }
  }
})
grp({ name: 'warnings', desc: 'Show warnings', async run(ctx) { const [who] = targets(ctx); const g = await getGroup(ctx.session.number, ctx.chat); await ctx.reply(`@${num(who)}: ${g.warns?.[who] || 0}/3`, { mentions: [who] }) } })
grp({ name: 'resetwarn', desc: 'Clear warnings', async run(ctx) { const [who] = targets(ctx); await withGroup(ctx, g => { delete g.warns?.[who] }); await ctx.react('✅') } })
grp({
  name: 'antilink', desc: 'delete, warn, kick or off', botAdmin: true,
  async run(ctx) {
    const v = ctx.args[0]?.toLowerCase()
    need(['delete', 'warn', 'kick', 'off'].includes(v), `Usage: ${ctx.prefix}antilink delete/warn/kick/off`)
    await withGroup(ctx, g => { g.antilink = v === 'off' ? false : v })
    await ctx.reply(`✅ Antilink: ${v}`)
  }
})
for (const [name, key, desc] of [['antibadword', 'antibad', 'Bad word filter on/off'], ['welcome', 'welcome', 'Welcome messages on/off'], ['goodbye', 'goodbye', 'Goodbye messages on/off']]) {
  grp({
    name, desc,
    async run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      need(v === 'on' || v === 'off', `Usage: ${ctx.prefix}${name} on/off`)
      await withGroup(ctx, g => { g[key] = v === 'on' })
      await ctx.reply(`✅ ${name}: ${v}`)
    }
  })
}
grp({ name: 'addbadword', desc: 'Add a filtered word', async run(ctx) { const w = need(ctx.args[0], 'Type a word.').toLowerCase(); await withGroup(ctx, g => { g.badwords = [...new Set([...(g.badwords || []), w])] }); await ctx.react('✅') } })
grp({ name: 'delbadword', desc: 'Remove a filtered word', async run(ctx) { const w = need(ctx.args[0], 'Type a word.').toLowerCase(); await withGroup(ctx, g => { g.badwords = (g.badwords || []).filter(x => x !== w) }); await ctx.react('✅') } })
grp({ name: 'setwelcome', desc: 'Custom welcome (@user @group @count)', async run(ctx) { need(ctx.q, 'Type the message.'); await withGroup(ctx, g => { g.welcomeText = ctx.q; g.welcome = true }); await ctx.react('✅') } })
grp({ name: 'setgoodbye', desc: 'Custom goodbye (@user @group)', async run(ctx) { need(ctx.q, 'Type the message.'); await withGroup(ctx, g => { g.goodbyeText = ctx.q; g.goodbye = true }); await ctx.react('✅') } })
cmd({
  name: 'poll', cat: 'group', desc: 'poll Question | A | B',
  async run(ctx) {
    const [name, ...values] = ctx.q.split('|').map(x => x.trim()).filter(Boolean)
    need(values.length >= 2 && values.length <= 12, `Usage: ${ctx.prefix}poll Question | Option 1 | Option 2`)
    await ctx.send({ poll: { name, values, selectableCount: 1 } })
  }
})
grp({ name: 'requests', desc: 'Pending join requests', botAdmin: true, async run(ctx) { const r = await ctx.sock.groupRequestParticipantsList(ctx.chat); await ctx.reply(r.map(x => `▸ ${num(x.phone_number || x.jid)}`).join('\n') || 'No pending requests.') } })
for (const [name, action] of [['approveall', 'approve'], ['rejectall', 'reject']]) {
  grp({
    name, desc: `${action} all join requests`, botAdmin: true,
    async run(ctx) {
      const r = await ctx.sock.groupRequestParticipantsList(ctx.chat)
      need(r.length, 'No pending requests.')
      await ctx.sock.groupRequestParticipantsUpdate(ctx.chat, r.map(x => x.jid), action)
      await ctx.reply(`✅ ${action}: ${r.length}`)
    }
  })
}
grp({
  name: 'ephemeral', alias: ['disappear'], desc: 'Disappearing messages: off/1/7/90 days', botAdmin: true,
  async run(ctx) {
    const map = { off: 0, 1: 86400, 7: 604800, 90: 7776000 }
    need(ctx.args[0] in map, `Usage: ${ctx.prefix}ephemeral off/1/7/90`)
    await ctx.sock.groupToggleEphemeral(ctx.chat, map[ctx.args[0]])
    await ctx.react('✅')
  }
})
cmd({ name: 'leave', alias: ['left'], cat: 'group', group: true, owner: true, desc: 'Leave this group', run: ctx => ctx.sock.groupLeave(ctx.chat) })
}

// ───── group/protection ─────
{
const grp = def => cmd({ cat: 'group', group: true, admin: true, ...def })
const pub = def => cmd({ cat: 'group', group: true, ...def })
const members = async ctx => (await groupMeta(ctx.sock, ctx.chat, true)).participants
const change = async (ctx, fn) => { const g = await getGroup(ctx.session.number, ctx.chat); fn(g); await saveGroup(ctx.session.number, ctx.chat, g) }

for (const [name, desc] of [['antisticker', 'Delete stickers'], ['antimedia', 'Delete photos, videos and files'], ['antiforward', 'Delete forwarded messages'], ['antimention', 'Delete mass mentions']]) {
  grp({
    name, desc: `${desc}: on/off`, botAdmin: true,
    async run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      need(v === 'on' || v === 'off', `Usage: ${ctx.prefix}${name} on/off`)
      await change(ctx, g => { g[name] = v === 'on' })
      await ctx.react('✅')
    }
  })
}
pub({
  name: 'groupsettings', desc: 'Protection status',
  async run(ctx) {
    const g = await getGroup(ctx.session.number, ctx.chat)
    await ctx.reply(['antilink', 'antibad', 'antisticker', 'antimedia', 'antiforward', 'antimention', 'welcome', 'goodbye'].map(k => `▸ ${k}: ${g[k] || 'off'}`).join('\n'))
  }
})
grp({ name: 'setrules', desc: 'Save group rules', async run(ctx) { const t = need(ctx.q || ctx.quoted?.text, 'Type the rules.'); await change(ctx, g => { g.rules = t }); await ctx.react('✅') } })
pub({ name: 'rules', desc: 'Show group rules', async run(ctx) { await ctx.reply((await getGroup(ctx.session.number, ctx.chat)).rules || 'No rules set.') } })
grp({
  name: 'tagadmins', desc: 'Mention admins',
  async run(ctx) {
    const a = (await members(ctx)).filter(p => p.admin).map(p => p.id)
    await ctx.sock.sendMessage(ctx.chat, { text: `📣 ${ctx.q || 'Admins'}\n${a.map(j => `@${num(j)}`).join(' ')}`, mentions: a })
  }
})
pub({ name: 'membercount', desc: 'Number of members', async run(ctx) { await ctx.reply(`👥 ${(await members(ctx)).length} members`) } })
pub({ name: 'owneroftheday', alias: ['memberoftheday'], desc: 'Random member of the day', async run(ctx) { const p = pick(await members(ctx)); await ctx.reply(`🌟 Member of the day: @${num(p.id)}`, { mentions: [p.id] }) } })
pub({ name: 'randomcouple', alias: ['couple'], desc: 'Random pair', async run(ctx) { const m = await members(ctx); need(m.length > 1, 'Not enough members.'); const a = pick(m); const b = pick(m.filter(x => x !== a)); await ctx.reply(`💑 @${num(a.id)} + @${num(b.id)}`, { mentions: [a.id, b.id] }) } })
pub({
  name: 'topmembers', alias: ['groupstats', 'active'], desc: 'Most active since bot restart',
  async run(ctx) {
    const top = [...(ctx.session.counts?.get(ctx.chat) || [])].sort((a, b) => b[1] - a[1]).slice(0, 10)
    need(top.length, 'No messages counted yet.')
    await ctx.reply('🏆 *Most active*\n' + top.map(([j, n], i) => `${i + 1}. @${num(j)} — ${n}`).join('\n'), { mentions: top.map(t => t[0]) })
  }
})
for (const [name, action] of [['approve1', 'approve'], ['reject1', 'reject']]) {
  grp({
    name, desc: `${action} one join request by number`, botAdmin: true,
    async run(ctx) {
      const n = need(ctx.q.replace(/\D/g, ''), 'Type the number.')
      const r = (await ctx.sock.groupRequestParticipantsList(ctx.chat)).find(x => num(x.phone_number || x.jid) === n)
      need(r, 'No request from that number.')
      await ctx.sock.groupRequestParticipantsUpdate(ctx.chat, [r.jid], action)
      await ctx.react('✅')
    }
  })
}
for (const [name, fn, desc] of [['membersadd', ['groupMemberAddMode', 'all_member_add'], 'Everyone can add members'], ['adminsadd', ['groupMemberAddMode', 'admin_add'], 'Only admins add members'], ['approvalon', ['groupJoinApprovalMode', 'on'], 'Require join approval'], ['approvaloff', ['groupJoinApprovalMode', 'off'], 'No join approval']]) {
  grp({ name, desc, botAdmin: true, async run(ctx) { await ctx.sock[fn[0]](ctx.chat, fn[1]); await ctx.react('✅') } })
}
}

// ───── islamic/quran ─────
{
const isl = def => cmd({ cat: 'islamic', ...def })
const ref = (ctx, fallback) => need((ctx.args[0] || fallback).match(/^\d{1,3}(:\d{1,3})?$/)?.[0], `Usage: ${ctx.prefix}${ctx.command} 2:255`)

isl({
  name: 'ayah', alias: ['quran'], desc: 'Quran verse with Urdu and English: .ayah 2:255',
  async run(ctx) {
    const r = ref(ctx, String(1 + Math.floor(Math.random() * 6236)))
    const { data } = await getJSON(`https://api.alquran.cloud/v1/ayah/${r}/editions/quran-uthmani,ur.jalandhry,en.sahih`)
    const [ar, ur, en] = data
    await ctx.reply(`📖 *${ar.surah.englishName}* ${ar.surah.number}:${ar.numberInSurah}\n\n${ar.text}\n\n${ur.text}\n\n${en.text}`)
  }
})
isl({
  name: 'recite', desc: 'Verse audio: .recite 2:255',
  async run(ctx) {
    const { data } = await getJSON(`https://api.alquran.cloud/v1/ayah/${ref(ctx, '1:1')}/ar.alafasy`)
    await ctx.send({ audio: await getBuffer(data.audio), mimetype: 'audio/mpeg' })
  }
})
isl({
  name: 'prayer', alias: ['namaz'], desc: 'Prayer times: .prayer Lahore, Pakistan',
  async run(ctx) {
    const [city, country = 'Pakistan'] = need(ctx.q, `Usage: ${ctx.prefix}prayer Lahore, Pakistan`).split(',').map(x => x.trim())
    const { data } = await getJSON(`https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(city)}&country=${encodeURIComponent(country)}&method=1`)
    const t = data.timings
    await ctx.reply(`🕌 *${city}* — ${data.date.readable}\n${data.date.hijri.date} AH\n\nFajr: ${t.Fajr}\nSunrise: ${t.Sunrise}\nDhuhr: ${t.Dhuhr}\nAsr: ${t.Asr}\nMaghrib: ${t.Maghrib}\nIsha: ${t.Isha}`)
  }
})
isl({
  name: 'surah', desc: 'Surah information: .surah 36',
  async run(ctx) {
    const n = need(Number(ctx.args[0]) >= 1 && Number(ctx.args[0]) <= 114 && Number(ctx.args[0]), 'Usage: .surah 1-114')
    const { data } = await getJSON(`https://api.alquran.cloud/v1/surah/${n}`)
    await ctx.reply(`📖 *${data.englishName}* (${data.name})\n${data.englishNameTranslation}\nAyahs: ${data.numberOfAyahs}\nRevealed: ${data.revelationType}`)
  }
})
isl({
  name: 'qibla', desc: 'Qibla direction: share latitude longitude',
  async run(ctx) {
    const [lat, lon] = ctx.args.map(Number)
    need(Number.isFinite(lat) && Number.isFinite(lon), `Usage: ${ctx.prefix}qibla 31.52 74.35`)
    const { data } = await getJSON(`https://api.aladhan.com/v1/qibla/${lat}/${lon}`)
    await ctx.reply(`🧭 Qibla: ${data.direction.toFixed(1)}° from true north`)
  }
})
}

// ───── media/effects ─────
{
const find = (ctx, kinds) => need([ctx.quoted?.media, ctx.media].find(m => m && kinds.includes(m.kind)), `Reply to ${kinds.join(' or ')}.`)

for (const [name, filter, desc] of [
  ['brighten', 'eq=brightness=0.12', 'Brighter image'], ['darken', 'eq=brightness=-0.15', 'Darker image'],
  ['contrast', 'eq=contrast=1.5', 'More contrast'], ['saturate', 'eq=saturation=2', 'Vivid colours'],
  ['vignette', 'vignette', 'Vignette'], ['sketch', 'edgedetect=low=0.1:high=0.3,negate', 'Pencil sketch'],
  ['edges', 'edgedetect', 'Edge detection'], ['emboss', 'convolution=-2 -1 0 -1 1 1 0 1 2:-2 -1 0 -1 1 1 0 1 2:-2 -1 0 -1 1 1 0 1 2:-2 -1 0 -1 1 1 0 1 2', 'Emboss'],
  ['noise', 'noise=alls=25:allf=t', 'Film grain'], ['warm', 'colorbalance=rm=0.2:bm=-0.2', 'Warm tone'],
  ['cool', 'colorbalance=rm=-0.2:bm=0.2', 'Cool tone'], ['vintage', 'curves=preset=vintage', 'Vintage'],
  ['posterize', 'lutrgb=r=bitand(val\\,192):g=bitand(val\\,192):b=bitand(val\\,192)', 'Poster colours'],
  ['mirrorjoin', 'crop=iw/2:ih:0:0,split[a][b];[b]hflip[c];[a][c]hstack', 'Mirror halves'],
  ['upscale', 'scale=iw*2:ih*2:flags=lanczos,unsharp', 'Enlarge 2x'],
  ['square', 'crop=min(iw\\,ih):min(iw\\,ih)', 'Crop to square'],
  ['wasted', 'hue=s=0,eq=brightness=-0.1:contrast=1.2', 'Washed-out game-over look']
]) {
  cmd({
    name, cat: 'sticker', desc,
    async run(ctx) {
      const media = find(ctx, ['image'])
      const safe = "scale='min(1600,iw)':-2,"
      await ctx.send({ image: await ffmpeg(await media.download(), ['-vf', safe + filter, '-frames:v', '1'], 'jpg') })
    }
  })
}
for (const [name, filter, desc] of [
  ['earrape', 'acrusher=level_in=4:level_out=1:bits=8:mode=log,alimiter=limit=0.5', 'Distorted'],
  ['blown', 'acrusher=.1:1:64:0:log', 'Blown speaker'], ['smooth', 'lowpass=f=3000', 'Soft sound'],
  ['treble', 'treble=g=10', 'Treble boost'], ['squirrel', 'atempo=0.5,asetrate=65100', 'Squirrel voice'],
  ['demon', 'asetrate=44100*0.6,aresample=44100,atempo=1.4,aecho=0.8:0.9:40:0.3', 'Demon voice'],
  ['underwater', 'lowpass=f=500,volume=2', 'Underwater'], ['telephone', 'highpass=f=400,lowpass=f=3000', 'Phone call'],
  ['vibrato', 'vibrato=f=7:d=0.6', 'Vibrato'], ['tremolo', 'tremolo=f=6:d=0.8', 'Tremolo'],
  ['chorus', 'chorus=0.6:0.9:50:0.4:0.25:2', 'Chorus'], ['flanger', 'flanger', 'Flanger'],
  ['lofi', 'asetrate=44100*0.9,aresample=44100,lowpass=f=3500', 'Lo-fi'], ['slowreverb', 'atempo=0.85,aecho=0.8:0.9:80:0.35', 'Slowed + reverb'],
  ['normalize', 'loudnorm', 'Even loudness'], ['denoise', 'afftdn', 'Reduce noise'],
  ['fadein', 'afade=t=in:d=3', 'Fade in'], ['mono', 'pan=mono|c0=c0', 'Mono']
]) {
  cmd({
    name, cat: 'audio', desc,
    async run(ctx) {
      const media = find(ctx, ['audio', 'video'])
      await ctx.send({ audio: await ffmpeg(await media.download(), ['-t', '600', '-vn', '-af', filter, '-c:a', 'libmp3lame', '-b:a', '128k'], 'mp3'), mimetype: 'audio/mpeg' })
    }
  })
}
const video = (name, desc, args, extra = {}) => cmd({
  name, cat: 'audio', desc,
  async run(ctx) {
    const media = find(ctx, ['video'])
    await ctx.send({ video: await ffmpeg(await media.download(), ['-t', '180', ...args, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'], 'mp4'), ...extra })
  }
})
video('mutevideo', 'Remove sound from video', ['-an', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'])
video('slowmo', 'Slow motion video', ['-an', '-vf', 'setpts=2*PTS,scale=trunc(iw/2)*2:trunc(ih/2)*2'])
video('speedvideo', 'Faster video', ['-an', '-vf', 'setpts=0.5*PTS,scale=trunc(iw/2)*2:trunc(ih/2)*2'])
video('reversevideo', 'Reverse a short video', ['-t', '15', '-an', '-vf', "scale='min(480,iw)':-2,reverse"])
cmd({
  name: 'trim', alias: ['cut'], cat: 'audio', desc: 'Cut audio: .trim start seconds',
  async run(ctx) {
    const media = find(ctx, ['audio', 'video'])
    const [start, length] = ctx.args.map(Number)
    need(start >= 0 && length > 0 && length <= 600, `Usage: ${ctx.prefix}trim 10 30`)
    await ctx.send({ audio: await ffmpeg(await media.download(), ['-ss', String(start), '-t', String(length), '-vn', '-c:a', 'libmp3lame'], 'mp3'), mimetype: 'audio/mpeg' })
  }
})
}

// ───── media/stickers-audio ─────
{
const pickMedia = (ctx, kinds, hint) => {
  const media = [ctx.quoted?.media, ctx.media].find(m => m && kinds.includes(m.kind))
  return need(media, hint || `Reply to ${kinds.join(' or ')} with ${ctx.prefix}${ctx.command}`)
}

for (const [name, alias, mode, desc] of [
  ['sticker', ['s'], 'fit', 'Image/video to sticker'],
  ['crop', null, 'crop', 'Square cropped sticker'],
  ['circle', null, 'circle', 'Round sticker']
]) {
  cmd({
    name, alias: alias || undefined, cat: 'sticker', desc,
    async run(ctx) {
      const media = pickMedia(ctx, ['image', 'video'])
      const video = media.kind === 'video' || media.mime.includes('gif')
      await ctx.send({ sticker: await toSticker(await media.download(), { video, mode }) })
    }
  })
}
cmd({
  name: 'take', alias: ['steal', 'wm'], cat: 'sticker', desc: 'Rename a sticker: .take pack|author',
  async run(ctx) {
    const media = pickMedia(ctx, ['sticker'])
    const [pack, author] = (ctx.q || ctx.pushName).split('|')
    await ctx.send({ sticker: await tagSticker(await media.download(), pack, author || config.ownerName) })
  }
})
cmd({
  name: 'toimg', alias: ['photo'], cat: 'sticker', desc: 'Sticker to image',
  async run(ctx) {
    const media = pickMedia(ctx, ['sticker'])
    if (media.animated) throw new UserError('Animated stickers cannot be converted yet.')
    await ctx.send({ image: await ffmpeg(await media.download(), ['-frames:v', '1'], 'png') })
  }
})
for (const [name, filter, desc] of [
  ['blur', 'boxblur=8:2', 'Blur image'],
  ['grayscale', 'hue=s=0', 'Black and white'],
  ['invert', 'negate', 'Invert colours'],
  ['sepia', 'colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131', 'Sepia tone'],
  ['flip', 'vflip', 'Flip vertically'],
  ['mirror', 'hflip', 'Mirror image'],
  ['rotate', 'transpose=1', 'Rotate 90°'],
  ['pixelate', 'scale=iw/12:-1,scale=iw*12:-1:flags=neighbor', 'Pixelate'],
  ['enhance', 'unsharp=5:5:0.8,eq=contrast=1.08:saturation=1.15', 'Sharpen and boost colours']
]) {
  cmd({
    name, cat: 'sticker', desc,
    async run(ctx) {
      const media = pickMedia(ctx, ['image'])
      await ctx.send({ image: await ffmpeg(await media.download(), ['-vf', filter, '-frames:v', '1'], 'jpg') })
    }
  })
}
cmd({
  name: 'getpp', cat: 'sticker', desc: 'Get a profile picture',
  async run(ctx) {
    const who = ctx.mentions[0] || ctx.quoted?.sender || (ctx.isGroup ? ctx.chat : ctx.sender)
    const url = await ctx.sock.profilePictureUrl(who, 'image').catch(() => null)
    if (!url) throw new UserError('No visible profile picture.')
    await ctx.send({ image: await getBuffer(url) })
  }
})

const audio = (name, filter, desc) => cmd({
  name, cat: 'audio', desc,
  async run(ctx) {
    const media = pickMedia(ctx, ['audio', 'video'])
    const out = await ffmpeg(await media.download(), ['-vn', '-af', filter, '-c:a', 'libmp3lame', '-b:a', '128k'], 'mp3')
    await ctx.send({ audio: out, mimetype: 'audio/mpeg' })
  }
})
audio('bass', 'bass=g=15', 'Bass boost')
audio('nightcore', 'asetrate=44100*1.25,aresample=44100', 'Nightcore')
audio('slow', 'atempo=0.8', 'Slow down')
audio('fast', 'atempo=1.3', 'Speed up')
audio('deep', 'asetrate=44100*0.75,aresample=44100,atempo=1.33', 'Deep voice')
audio('chipmunk', 'asetrate=44100*1.5,aresample=44100,atempo=0.75', 'Chipmunk voice')
audio('robot', "afftfilt=real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75", 'Robot voice')
audio('reverse', 'areverse', 'Reverse audio')
audio('echo', 'aecho=0.8:0.88:60:0.4', 'Echo')
audio('louder', 'volume=2', 'Louder')
audio('8d', 'apulsator=hz=0.09', '8D effect')

cmd({
  name: 'tomp3', alias: ['toaudio'], cat: 'audio', desc: 'Video to mp3',
  async run(ctx) {
    const media = pickMedia(ctx, ['video', 'audio'])
    await ctx.send({ audio: await ffmpeg(await media.download(), ['-vn', '-c:a', 'libmp3lame', '-b:a', '128k'], 'mp3'), mimetype: 'audio/mpeg' })
  }
})
cmd({
  name: 'tovn', alias: ['ptt'], cat: 'audio', desc: 'Audio to voice note',
  async run(ctx) {
    const media = pickMedia(ctx, ['audio', 'video'])
    await ctx.send({ audio: await ffmpeg(await media.download(), ['-vn', '-c:a', 'libopus', '-ac', '1', '-b:a', '64k'], 'ogg'), mimetype: 'audio/ogg; codecs=opus', ptt: true })
  }
})
cmd({
  name: 'tomp4', cat: 'audio', desc: 'GIF/video to mp4',
  async run(ctx) {
    const media = pickMedia(ctx, ['video'])
    await ctx.send({ video: await ffmpeg(await media.download(), ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-movflags', '+faststart'], 'mp4') })
  }
})
cmd({
  name: 'compress', cat: 'audio', desc: 'Make a video smaller',
  async run(ctx) {
    const media = pickMedia(ctx, ['video'])
    await ctx.send({ video: await ffmpeg(await media.download(), ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '32', '-vf', "scale='min(640,iw)':-2", '-c:a', 'aac', '-b:a', '96k'], 'mp4') })
  }
})
cmd({
  name: 'togif', cat: 'audio', desc: 'Video as looping GIF',
  async run(ctx) {
    const media = pickMedia(ctx, ['video'])
    await ctx.send({ video: await ffmpeg(await media.download(), ['-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'], 'mp4'), gifPlayback: true })
  }
})
}

// ───── media/text ─────
{
// Text styles and text stickers

const input = ctx => need(ctx.q || ctx.quoted?.text, `Usage: ${ctx.prefix}${ctx.command} <text>`).slice(0, 1000)
const style = (name, desc, fn) => cmd({ name, cat: 'tools', desc, run: ctx => ctx.reply(fn(input(ctx))) })

const alpha = (U, L, D) => t => t.replace(/[A-Za-z0-9]/g, c => {
  const n = c.charCodeAt(0)
  if (c >= 'A' && c <= 'Z') return String.fromCodePoint(U + n - 65)
  if (c >= 'a' && c <= 'z') return String.fromCodePoint(L + n - 97)
  return D ? String.fromCodePoint(D + n - 48) : c
})
style('boldfont', 'Bold letters', alpha(0x1d5d4, 0x1d5ee, 0x1d7ec))
style('italicfont', 'Italic letters', alpha(0x1d608, 0x1d622))
style('scriptfont', 'Script letters', alpha(0x1d4d0, 0x1d4ea))
style('gothic', 'Gothic letters', alpha(0x1d56c, 0x1d586))
style('monofont', 'Typewriter letters', alpha(0x1d670, 0x1d68a, 0x1d7f6))
style('fullwidth', 'Wide letters', alpha(0xff21, 0xff41, 0xff10))
style('smallcaps', 'Small capitals', t => t.toLowerCase().replace(/[a-z]/g, c => 'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘꞯʀꜱᴛᴜᴠᴡxʏᴢ'[c.charCodeAt(0) - 97]))
style('bubble', 'Circled letters', t => t.replace(/[a-z]/gi, c => String.fromCodePoint((c <= 'Z' ? 0x24b6 - 65 : 0x24d0 - 97) + c.charCodeAt(0))))
style('upsidedown', 'Upside down text', t => [...t.toLowerCase()].reverse().map(c => { const i = 'abcdefghijklmnopqrstuvwxyz.,!?'.indexOf(c); return i < 0 ? c : [...'ɐqɔpǝɟƃɥᴉɾʞlɯuodbɹsʇnʌʍxʎz˙\'¡¿'][i] }).join(''))
style('spaced', 'S p a c e d text', t => [...t].join(' '))
style('strike', 'Strikethrough', t => [...t].map(c => c + '\u0336').join(''))
style('underline', 'Underline', t => [...t].map(c => c + '\u0332').join(''))
style('clap', 'Clap between words', t => t.split(/\s+/).join(' 👏 '))
style('leet', '1337 speak', t => t.replace(/[aeiost]/gi, c => ({ a: '4', e: '3', i: '1', o: '0', s: '5', t: '7' })[c.toLowerCase()]))
style('vaporwave', 'A e s t h e t i c', t => [...alpha(0xff21, 0xff41, 0xff10)(t)].join(' '))

// Image text uses a built-in Latin bitmap font
const latin = t => { if (!/^[\x20-\x7e\n]+$/.test(t)) throw new UserError('Picture text supports English letters only.'); return t.slice(0, 80) }
async function textImage(text, fg, bg) {
  const img = new Jimp({ width: 512, height: 512, color: bg })
  img.print({ font: await loadFont(fg), x: 24, y: 24, text: { text, alignmentX: HorizontalAlign.CENTER, alignmentY: VerticalAlign.MIDDLE }, maxWidth: 464, maxHeight: 464 })
  return img.getBuffer('image/png')
}
for (const [name, font, bg, desc] of [
  ['ttp', SANS_64_WHITE, 0x00000000, 'Text to sticker'],
  ['brat', SANS_64_BLACK, 0xffffffff, 'White text sticker'],
  ['neonsticker', SANS_64_WHITE, 0x0b7c8cff, 'Cyan text sticker'],
  ['darksticker', SANS_64_WHITE, 0x05080aff, 'Black text sticker']
]) {
  cmd({ name, cat: 'sticker', desc, async run(ctx) { await ctx.send({ sticker: await toSticker(await textImage(latin(input(ctx)), font, bg)) }) } })
}
cmd({
  name: 'smeme', alias: ['memetext'], cat: 'sticker', desc: 'Meme sticker: .smeme top|bottom',
  async run(ctx) {
    const media = [ctx.quoted?.media, ctx.media].find(m => m?.kind === 'image' || m?.kind === 'sticker' && !m.animated)
    need(media, 'Reply to an image.')
    const [top = '', bottom = ''] = latin(input(ctx)).split('|')
    const img = await Jimp.read(await ffmpeg(await media.download(), ['-vf', 'scale=512:512:force_original_aspect_ratio=decrease', '-frames:v', '1'], 'png'))
    const font = await loadFont(SANS_64_WHITE)
    for (const [text, y] of [[top, 4], [bottom, Math.max(0, img.height - 90)]]) {
      if (text) img.print({ font, x: 8, y, text: { text: text.toUpperCase(), alignmentX: HorizontalAlign.CENTER }, maxWidth: img.width - 16 })
    }
    await ctx.send({ sticker: await toSticker(await img.getBuffer('image/png')) })
  }
})
cmd({
  name: 'readqr', alias: ['qrread'], cat: 'tools', desc: 'Read a QR code from an image',
  async run(ctx) {
    const media = [ctx.quoted?.media, ctx.media].find(m => m?.kind === 'image')
    need(media, 'Reply to a QR image.')
    const img = await Jimp.read(await media.download())
    if (img.width > 1200) img.resize({ w: 1200 })
    const r = jsQR(new Uint8ClampedArray(img.bitmap.data), img.width, img.height)
    need(r, 'No QR code found.')
    await ctx.reply(`🔍 ${r.data}`)
  }
})
cmd({
  name: 'topdf', alias: ['imgtopdf'], cat: 'tools', desc: 'Image to PDF',
  async run(ctx) {
    const media = [ctx.quoted?.media, ctx.media].find(m => m?.kind === 'image')
    need(media, 'Reply to an image.')
    const jpg = await ffmpeg(await media.download(), ['-vf', "scale='min(1600,iw)':-2,format=yuvj420p", '-frames:v', '1'], 'jpg')
    const { width, height } = (await Jimp.read(jpg)).bitmap
    await ctx.send({ document: pdf(jpg, width, height), mimetype: 'application/pdf', fileName: `${(ctx.q || 'AWAIS-XMD').replace(/[^\w -]/g, '')}.pdf` })
  }
})
// Minimal one-page PDF wrapping a JPEG
function pdf(jpg, w, h) {
  const content = `q ${w} 0 0 ${h} 0 0 cm /I Do Q`
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${w} ${h}]/Resources<</XObject<</I 4 0 R>>>>/Contents 5 0 R>>`,
    [`<</Type/XObject/Subtype/Image/Width ${w}/Height ${h}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpg.length}>>\nstream\n`, jpg, '\nendstream'],
    `<</Length ${content.length}>>\nstream\n${content}\nendstream`
  ]
  const parts = [Buffer.from('%PDF-1.4\n')]
  const offsets = []
  let size = parts[0].length
  const push = v => { const b = Buffer.isBuffer(v) ? v : Buffer.from(v); parts.push(b); size += b.length }
  objects.forEach((o, i) => { offsets.push(size); push(`${i + 1} 0 obj\n`); [].concat(o).forEach(push); push('\nendobj\n') })
  const xref = size
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`)
  return Buffer.concat(parts)
}
}

// ───── owner/settings ─────
{
const save = ctx => saveSettings(ctx.session.number, ctx.settings)
const own = def => cmd({ cat: 'owner', owner: true, ...def })

const toggles = {
  autoread: 'Read messages automatically', autotyping: 'Show typing', autorecording: 'Show recording',
  alwaysonline: 'Stay online', autostatus: 'View statuses automatically', statusreact: 'React to statuses (needs autostatus)',
  autoreact: 'React to messages', anticall: 'Reject calls', antidelete: 'Send deleted messages to your own chat',
  chatbot: 'AI replies (private chats, or when tagged)'
}
for (const [key, desc] of Object.entries(toggles)) {
  own({
    name: key, desc: `${desc}: on/off`,
    async run(ctx) {
      const v = ctx.args[0]?.toLowerCase()
      if (v !== 'on' && v !== 'off') return ctx.reply(`${desc}\nNow: *${ctx.settings[key] ? 'on' : 'off'}*\nUsage: ${ctx.prefix}${key} on/off`)
      ctx.settings[key] = v === 'on'
      await save(ctx)
      if (key === 'alwaysonline') await ctx.sock.sendPresenceUpdate(ctx.settings[key] ? 'available' : 'unavailable')
      await ctx.reply(`✅ ${key} is now *${v}*`)
    }
  })
}

own({
  name: 'settings', desc: 'Show all settings',
  run: ctx => ctx.reply('⚙️ *Settings*\n' + Object.entries(ctx.settings).filter(([k, v]) => k === 'sudo' || typeof v !== 'object').map(([k, v]) => `▸ ${k}: ${Array.isArray(v) ? v.join(', ') || '-' : v}`).join('\n'))
})
own({
  name: 'mode', desc: 'public or private',
  async run(ctx) {
    const v = ctx.args[0]?.toLowerCase()
    need(['public', 'private'].includes(v), `Now: ${ctx.settings.mode}\nUsage: ${ctx.prefix}mode public/private`)
    ctx.settings.mode = v
    await save(ctx)
    await ctx.reply(`✅ Mode: *${v}*`)
  }
})
own({
  name: 'setprefix', alias: ['prefix'], desc: 'Change the command prefix',
  async run(ctx) {
    need(ctx.q.length === 1, `Usage: ${ctx.prefix}setprefix !`)
    ctx.settings.prefix = ctx.q
    await save(ctx)
    await ctx.reply(`✅ Prefix is now *${ctx.q}*`)
  }
})
own({
  name: 'statusemoji', desc: 'Emoji for status reactions',
  async run(ctx) {
    ctx.settings.statusemoji = need(ctx.args[0], `Usage: ${ctx.prefix}statusemoji 🔥`)
    await save(ctx)
    await ctx.react('✅')
  }
})

const target = ctx => {
  const jid = ctx.mentions[0] || ctx.quoted?.sender
  const n = jid ? num(jid) : ctx.q.replace(/\D/g, '')
  need(n, 'Reply to someone, tag them, or type their number.')
  return { number: n, jid: jid ? jidNormalizedUser(jid) : `${n}@s.whatsapp.net` }
}
own({
  name: 'setsudo', desc: 'Give someone owner access',
  async run(ctx) {
    if (!ctx.fromMe) throw new UserError('Only the linked account itself can change sudo users.')
    const { number } = target(ctx)
    ctx.settings.sudo = [...new Set([...ctx.settings.sudo, number])]
    await save(ctx)
    await ctx.reply(`✅ ${number} added to sudo`)
  }
})
own({
  name: 'delsudo', desc: 'Remove sudo access',
  async run(ctx) {
    if (!ctx.fromMe) throw new UserError('Only the linked account itself can change sudo users.')
    const { number } = target(ctx)
    ctx.settings.sudo = ctx.settings.sudo.filter(n => n !== number)
    await save(ctx)
    await ctx.reply(`✅ ${number} removed`)
  }
})
own({ name: 'sudolist', desc: 'List sudo users', run: ctx => ctx.reply(ctx.settings.sudo.join('\n') || 'No sudo users.') })
own({ name: 'block', desc: 'Block a user', async run(ctx) { await ctx.sock.updateBlockStatus(ctx.isGroup || ctx.quoted || ctx.q ? target(ctx).jid : ctx.chat, 'block'); await ctx.react('✅') } })
own({ name: 'unblock', desc: 'Unblock a user', async run(ctx) { await ctx.sock.updateBlockStatus(target(ctx).jid, 'unblock'); await ctx.react('✅') } })
own({
  name: 'setpp', desc: 'Set your profile picture (reply to an image)',
  async run(ctx) {
    const media = ctx.quoted?.media || ctx.media
    need(media?.kind === 'image', 'Reply to an image.')
    await ctx.sock.updateProfilePicture(ctx.me[0], await media.download())
    await ctx.react('✅')
  }
})
own({ name: 'botpp', desc: 'Use the AWAIS XMD logo as your profile picture', async run(ctx) { await ctx.sock.updateProfilePicture(ctx.me[0], await getBuffer(config.logo)); await ctx.react('✅') } })
own({ name: 'setbio', desc: 'Set your About text', async run(ctx) { await ctx.sock.updateProfileStatus(need(ctx.q, 'Type the new text.')); await ctx.react('✅') } })
own({ name: 'setname', desc: 'Set your profile name', async run(ctx) { await ctx.sock.updateProfileName(need(ctx.q, 'Type the new name.')); await ctx.react('✅') } })
own({
  name: 'join', desc: 'Join a group by invite link',
  async run(ctx) {
    const code = need((ctx.q || ctx.quoted?.text || '').match(/chat\.whatsapp\.com\/([\w-]+)/)?.[1], 'Send a group invite link.')
    await ctx.sock.groupAcceptInvite(code)
    await ctx.react('✅')
  }
})
own({
  name: 'clearchat', desc: 'Clear this chat on your devices',
  async run(ctx) {
    await ctx.sock.chatModify({ delete: true, lastMessages: [{ key: ctx.m.key, messageTimestamp: ctx.m.messageTimestamp }] }, ctx.chat)
  }
})
own({
  name: 'unlink', alias: ['logout'], desc: 'Disconnect the bot and delete your data',
  async run(ctx) {
    if (!ctx.fromMe) throw new UserError('Only the linked account can do this.')
    need(ctx.q === 'confirm', `This logs the bot out and deletes your session.\nSend *${ctx.prefix}unlink confirm*`)
    await ctx.reply('👋 Disconnected. Your data has been deleted.')
    await ctx.sock.logout().catch(() => {})
    await removeSession(ctx.session.number)
  }
})
}

// ───── personal/notes-reminders ─────
{
// Notes, reminders, AFK, auto-reply filters and bot controls

const own = def => cmd({ cat: 'personal', owner: true, ...def })
const save = ctx => saveSettings(ctx.session.number, ctx.settings)
const done = ctx => ctx.react('✅')
const key = s => s.toLowerCase().slice(0, 40)
const has = (o, k) => Object.hasOwn(o, k)

// notes and filters
for (const [field, add, del, list] of [['notes', 'addnote', 'delnote', 'notes'], ['filters', 'filter', 'stopfilter', 'filters']]) {
  own({
    name: add, desc: `Save: .${add} name | text`,
    async run(ctx) {
      const [name, ...rest] = ctx.q.split('|')
      const value = rest.join('|').trim() || ctx.quoted?.text
      need(name?.trim() && value, `Usage: ${ctx.prefix}${add} name | text`)
      need(Object.keys(ctx.settings[field]).length < 100, 'Limit of 100 reached.')
      ctx.settings[field] = { ...ctx.settings[field], [key(name.trim())]: value.slice(0, 2000) }
      await save(ctx)
      await done(ctx)
    }
  })
  own({
    name: del, desc: `Delete from ${field}`,
    async run(ctx) {
      const k = key(need(ctx.q, 'Which name?'))
      need(has(ctx.settings[field], k), 'Not found.')
      const { [k]: _, ...rest } = ctx.settings[field]
      ctx.settings[field] = rest
      await save(ctx)
      await done(ctx)
    }
  })
  own({ name: list, desc: `List ${field}`, run: ctx => ctx.reply(Object.keys(ctx.settings[field]).map(k => `▸ ${k}`).join('\n') || 'Empty.') })
}
own({ name: 'note', desc: 'Read a note: .note name', run: ctx => { const k = key(need(ctx.q, 'Which note?')); need(has(ctx.settings.notes, k), 'Not found.'); return ctx.reply(ctx.settings.notes[k]) } })
onText(async ctx => {
  const k = ctx.text.toLowerCase()
  if (ctx.fromMe || !has(ctx.settings.filters, k)) return false
  await ctx.reply(ctx.settings.filters[k])
  return true
})

// AFK
own({
  name: 'afk', desc: 'Away message: .afk reason',
  async run(ctx) {
    ctx.session.afk = { reason: ctx.q || 'Busy', since: Date.now(), told: new Map() }
    await ctx.reply('💤 AFK is on. It turns off when you send a message.')
  }
})
onAny(async ctx => {
  const afk = ctx.session.afk
  if (!afk) return false
  if (ctx.fromMe) {
    if (ctx.text && !ctx.text.startsWith(ctx.settings.prefix + 'afk')) {
      ctx.session.afk = null
      await ctx.reply(`👋 Welcome back. You were away ${Math.round((Date.now() - afk.since) / 60000)} min.`)
    }
    return false
  }
  const called = !ctx.isGroup || ctx.mentions.some(j => ctx.me.includes(j)) || ctx.me.includes(ctx.quoted?.sender)
  if (called && Date.now() - (afk.told.get(ctx.chat) || 0) > 300000) {
    afk.told.set(ctx.chat, Date.now())
    await ctx.reply(`💤 I am away: ${afk.reason}`)
  }
  return false
})

// Private message guard: warns unknown chats 3 times, then blocks. Reply in a chat to approve it.
own({
  name: 'antipm', desc: 'Block unapproved private messages: on/off',
  async run(ctx) {
    const v = ctx.args[0]?.toLowerCase()
    need(v === 'on' || v === 'off', `Usage: ${ctx.prefix}antipm on/off\nUse ${ctx.prefix}approve inside a chat to allow it.`)
    ctx.settings.antipm = v === 'on'
    await save(ctx)
    await done(ctx)
  }
})
for (const [name, add] of [['approve', true], ['disapprove', false]]) {
  own({
    name, desc: `${name} this private chat`,
    async run(ctx) {
      const ids = [ctx.chat, ctx.m.key.remoteJidAlt].filter(Boolean).map(num)
      const list = (ctx.settings.approved || []).filter(n => !ids.includes(n))
      ctx.settings.approved = add ? [...list, ...ids] : list
      await save(ctx)
      await done(ctx)
    }
  })
}
onAny(async ctx => {
  if (!ctx.settings.antipm || ctx.isGroup) return false
  // people you write to yourself are approved automatically
  if (ctx.fromMe) {
    const ids = [ctx.chat, ctx.m.key.remoteJidAlt].filter(Boolean).map(num).filter(n => !(ctx.settings.approved || []).includes(n))
    if (ids.length && !ctx.text.startsWith(ctx.settings.prefix)) {
      ctx.settings.approved = [...(ctx.settings.approved || []), ...ids]
      await save(ctx)
    }
    return false
  }
  if (ctx.isOwner) return false
  if ([ctx.sender, ctx.senderAlt].some(j => j && (ctx.settings.approved || []).includes(num(j)))) return false
  ctx.session.pm ||= new Map()
  const n = (ctx.session.pm.get(ctx.chat) || 0) + 1
  ctx.session.pm.set(ctx.chat, n)
  if (n > 3) await ctx.sock.updateBlockStatus(ctx.chat, 'block')
  else await ctx.reply(`🛡️ Private messages need approval. Please wait. (${n}/3)`)
  return true
})

// Reminders
const timers = new Map()
function schedule(sock, number, r) {
  const id = `${number}:${r.id}`
  clearTimeout(timers.get(id))
  timers.set(id, setTimeout(async () => {
    try {
      const live = sessions.get(number)
      const s = await getSettings(number)
      if (!live || !s.reminders.some(x => x.id === r.id)) return
      await live.sock.sendMessage(r.chat, { text: `⏰ *Reminder:* ${r.text}` })
      s.reminders = s.reminders.filter(x => x.id !== r.id)
      await saveSettings(number, s)
    } catch (e) {
      console.error('reminder:', e.message)
    }
  }, Math.max(1000, r.at - Date.now())).unref())
}
onOpen(async (sock, s) => { for (const r of (await getSettings(s.number)).reminders) schedule(sock, s.number, r) })
own({
  name: 'remind', alias: ['remindme'], desc: '.remind 10m drink water (m/h/d)',
  async run(ctx) {
    const m = ctx.q.match(/^(\d{1,4})\s*([mhd])\s+([\s\S]+)/i)
    need(m, `Usage: ${ctx.prefix}remind 10m drink water`)
    const ms = Number(m[1]) * { m: 6e4, h: 36e5, d: 864e5 }[m[2].toLowerCase()]
    need(ms > 0 && ms <= 7 * 864e5, 'Maximum is 7 days.')
    need(ctx.settings.reminders.length < 20, 'Limit of 20 reminders.')
    const r = { id: Date.now().toString(36), chat: ctx.chat, at: Date.now() + ms, text: m[3].slice(0, 500) }
    ctx.settings.reminders = [...ctx.settings.reminders, r]
    await save(ctx)
    schedule(ctx.sock, ctx.session.number, r)
    await done(ctx)
  }
})
own({ name: 'reminders', desc: 'List reminders', run: ctx => ctx.reply(ctx.settings.reminders.map(r => `▸ ${r.id}: ${r.text} (in ${Math.max(0, Math.round((r.at - Date.now()) / 60000))} min)`).join('\n') || 'No reminders.') })
own({ name: 'delreminder', desc: 'Delete a reminder by id', async run(ctx) { ctx.settings.reminders = ctx.settings.reminders.filter(r => r.id !== ctx.args[0]); await save(ctx); await done(ctx) } })

// Command control and user bans
const commandName = ctx => need(commands.get(ctx.args[0]?.toLowerCase().replace(/^\W/, '')), 'Unknown command.').name
own({ name: 'disablecmd', desc: 'Stop others using a command', async run(ctx) { ctx.settings.disabled = [...new Set([...ctx.settings.disabled, commandName(ctx)])]; await save(ctx); await done(ctx) } })
own({ name: 'enablecmd', desc: 'Allow a disabled command', async run(ctx) { const n = commandName(ctx); ctx.settings.disabled = ctx.settings.disabled.filter(x => x !== n); await save(ctx); await done(ctx) } })
own({ name: 'disabledcmds', desc: 'List disabled commands', run: ctx => ctx.reply(ctx.settings.disabled.join(', ') || 'None.') })
for (const [name, add] of [['ban', true], ['unban', false]]) {
  own({
    name, desc: `${name} a user from using your bot`,
    async run(ctx) {
      const who = ctx.mentions[0] || ctx.quoted?.sender
      const n = who ? num(who) : ctx.q.replace(/\D/g, '')
      need(n, 'Reply, tag or type a number.')
      if (ctx.me.some(j => num(j) === n)) throw new UserError('That is you.')
      const rest = ctx.settings.banned.filter(x => x !== n)
      ctx.settings.banned = add ? [...rest, n] : rest
      await save(ctx)
      await done(ctx)
    }
  })
}
own({ name: 'banlist', desc: 'Banned users', run: ctx => ctx.reply(ctx.settings.banned.join('\n') || 'None.') })
own({
  name: 'autobio', desc: 'Keep your About updated with uptime: on/off',
  async run(ctx) {
    const v = ctx.args[0]?.toLowerCase()
    need(v === 'on' || v === 'off', `Usage: ${ctx.prefix}autobio on/off`)
    ctx.settings.autobio = v === 'on'
    await save(ctx)
    await done(ctx)
  }
})
setInterval(async () => {
  for (const s of sessions.values()) {
    if (s.status !== 'online' || !(await getSettings(s.number)).autobio) continue
    await s.sock.updateProfileStatus(`💙 ${config.botName} | online ${Math.floor(process.uptime() / 3600)}h`).catch(() => {})
  }
}, 36e5).unref()

own({
  name: 'resetsettings', desc: 'Reset all bot settings',
  async run(ctx) {
    need(ctx.q === 'confirm', `Send ${ctx.prefix}resetsettings confirm`)
    Object.assign(ctx.settings, structuredClone(DEFAULTS), { approved: [] })
    await save(ctx)
    await done(ctx)
  }
})
cmd({ name: 'searchcmd', alias: ['findcmd'], cat: 'personal', desc: 'Find a command', run(ctx) { const t = need(ctx.q, 'Search what?').toLowerCase(); return ctx.reply(all.filter(c => `${c.name} ${c.desc}`.toLowerCase().includes(t)).slice(0, 30).map(c => `▸ ${ctx.prefix}${c.name} - ${c.desc}`).join('\n') || 'Nothing found.') } })
}

// ───── search/info ─────
{
// Public web APIs

const info = def => cmd({ cat: 'search', ...def })
const enc = (ctx, example) => encodeURIComponent(need(ctx.q, `Usage: ${ctx.prefix}${ctx.command} ${example}`))

async function place(ctx) {
  const d = await getJSON(`https://geocoding-api.open-meteo.com/v1/search?count=1&name=${enc(ctx, 'Lahore')}`)
  return need(d.results?.[0], 'City not found.')
}
info({
  name: 'forecast', desc: '5 day forecast',
  async run(ctx) {
    const p = await place(ctx)
    const { daily: d } = await getJSON(`https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=5&timezone=auto`)
    await ctx.reply(`🌦️ *${p.name}*\n` + d.time.map((t, i) => `${t}: ${d.temperature_2m_min[i]}–${d.temperature_2m_max[i]}°C, rain ${d.precipitation_probability_max[i]}%`).join('\n'))
  }
})
info({
  name: 'airquality', alias: ['aqi'], desc: 'Air quality of a city',
  async run(ctx) {
    const p = await place(ctx)
    const { current: c } = await getJSON(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${p.latitude}&longitude=${p.longitude}&current=us_aqi,pm2_5,pm10`)
    await ctx.reply(`🌫️ *${p.name}*\nUS AQI: ${c.us_aqi}\nPM2.5: ${c.pm2_5}\nPM10: ${c.pm10}`)
  }
})
info({
  name: 'sunrise', alias: ['sunset'], desc: 'Sunrise and sunset',
  async run(ctx) {
    const p = await place(ctx)
    const { daily: d } = await getJSON(`https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&daily=sunrise,sunset&forecast_days=1&timezone=auto`)
    await ctx.reply(`🌅 *${p.name}*\nSunrise: ${d.sunrise[0].slice(11)}\nSunset: ${d.sunset[0].slice(11)}`)
  }
})
info({
  name: 'news', alias: ['headlines'], desc: 'Latest headlines: .news cricket',
  async run(ctx) {
    const q = ctx.q ? `search?q=${encodeURIComponent(ctx.q)}&` : '?'
    const xml = (await getBuffer(`https://news.google.com/rss/${q}hl=en-PK&gl=PK&ceid=PK:en`)).toString()
    const items = [...xml.matchAll(/<item><title>([\s\S]*?)<\/title>/g)].slice(0, 8)
    need(items.length, 'No news found.')
    await ctx.reply('📰 *Headlines*\n\n' + items.map(m => `▸ ${m[1].replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')}`).join('\n\n'))
  }
})
info({
  name: 'holidays', desc: 'Public holidays: .holidays PK',
  async run(ctx) {
    const code = (ctx.args[0] || 'PK').toUpperCase()
    need(/^[A-Z]{2}$/.test(code), 'Use a 2 letter country code.')
    const d = await getJSON(`https://date.nager.at/api/v3/NextPublicHolidays/${code}`)
    await ctx.reply(d.slice(0, 8).map(h => `▸ ${h.date} ${h.name}`).join('\n') || 'No data.')
  }
})
info({
  name: 'recipe', desc: 'Find a recipe',
  async run(ctx) {
    const d = await getJSON(`https://www.themealdb.com/api/json/v1/1/search.php?s=${enc(ctx, 'biryani')}`)
    const m = need(d.meals?.[0], 'Recipe not found.')
    const ing = Array.from({ length: 20 }, (_, i) => m[`strIngredient${i + 1}`] && `▸ ${m[`strMeasure${i + 1}`]} ${m[`strIngredient${i + 1}`]}`).filter(Boolean)
    await ctx.send({ image: await getBuffer(m.strMealThumb), caption: `🍲 *${m.strMeal}*\n\n${ing.join('\n')}\n\n${m.strInstructions.slice(0, 1500)}` })
  }
})
info({
  name: 'cocktail', alias: ['drink'], desc: 'Non-alcoholic drink idea',
  async run(ctx) {
    const list = await getJSON('https://www.thecocktaildb.com/api/json/v1/1/filter.php?a=Non_Alcoholic')
    const { drinks } = await getJSON(`https://www.thecocktaildb.com/api/json/v1/1/lookup.php?i=${pick(list.drinks).idDrink}`)
    const d = drinks[0]
    await ctx.send({ image: await getBuffer(d.strDrinkThumb), caption: `🥤 *${d.strDrink}*\n\n${d.strInstructions}` })
  }
})
info({
  name: 'pokemon', alias: ['pokedex'], desc: 'Pokémon details',
  async run(ctx) {
    const d = await getJSON(`https://pokeapi.co/api/v2/pokemon/${enc(ctx, 'pikachu').toLowerCase()}`)
    await ctx.send({ image: await getBuffer(d.sprites.other['official-artwork'].front_default), caption: `*${d.name}* #${d.id}\nType: ${d.types.map(t => t.type.name).join(', ')}\nHeight: ${d.height / 10} m\nWeight: ${d.weight / 10} kg` })
  }
})
info({
  name: 'nasa', alias: ['apod'], desc: 'NASA picture of the day',
  async run(ctx) {
    const d = await getJSON(`https://api.nasa.gov/planetary/apod?api_key=${process.env.NASA_API_KEY || 'DEMO_KEY'}`)
    if (d.media_type !== 'image') return ctx.reply(`${d.title}\n${d.url}`)
    await ctx.send({ image: await getBuffer(d.url), caption: `🚀 *${d.title}*\n\n${d.explanation}` })
  }
})
info({ name: 'poetry', alias: ['classicpoem'], desc: 'Classic poem by title', async run(ctx) { const d = await getJSON(`https://poetrydb.org/title/${enc(ctx, 'Ozymandias')}`); need(Array.isArray(d), 'Not found.'); await ctx.reply(`*${d[0].title}*\n_${d[0].author}_\n\n${d[0].lines.slice(0, 40).join('\n')}`) } })
info({ name: 'bible', desc: 'Bible verse (WEB): .bible john 3:16', async run(ctx) { const d = await getJSON(`https://bible-api.com/${enc(ctx, 'john 3:16')}`); await ctx.reply(`📖 *${d.reference}*\n${d.text.slice(0, 3000)}`) } })
info({
  name: 'hadith', desc: 'Hadith from Bukhari by number',
  async run(ctx) {
    const n = need(ctx.args[0]?.match(/^\d{1,4}$/)?.[0], 'Usage: .hadith 1')
    const d = await getJSON(`https://cdn.jsdelivr.net/gh/fawazahmed0/hadith-api@1/editions/eng-bukhari/${n}.json`)
    await ctx.reply(`📿 *Sahih al-Bukhari ${n}*\n\n${need(d.hadiths?.[0]?.text, 'Not found.')}`)
  }
})
info({ name: 'allahnames', alias: ['asmaulhusna'], desc: 'The 99 names', async run(ctx) { const n = Number(ctx.args[0]) || 0; need(n >= 0 && n <= 99, 'Choose 1-99.'); const { data } = await getJSON(`https://api.aladhan.com/v1/asmaAlHusna${n ? `/${n}` : ''}`); await ctx.reply(data.map(x => `${x.number}. ${x.name} — ${x.transliteration}: ${x.en.meaning}`).join('\n')) } })
info({ name: 'hijri', desc: "Today's Islamic date", async run(ctx) { const t = new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Karachi' }).replaceAll('/', '-'); const { data } = await getJSON(`https://api.aladhan.com/v1/gToH/${t}`); const h = data.hijri; await ctx.reply(`🌙 ${h.day} ${h.month.en} ${h.year} AH`) } })

for (const [name, desc, url, take] of [
  ['uselessfact', 'Odd fact', 'https://uselessfacts.jsph.pl/api/v2/facts/random?language=en', d => d.text],
  ['dadjoke', 'Dad joke', 'https://icanhazdadjoke.com/', d => d.joke],
  ['chucknorris', 'Chuck Norris joke', 'https://api.chucknorris.io/jokes/random?category=dev', d => d.value],
  ['kanye', 'Kanye quote', 'https://api.kanye.rest/', d => d.quote],
  ['activity', 'Something to do', 'https://bored-api.appbrewery.com/random', d => d.activity],
  ['animequote', 'Anime quote', 'https://api.animechan.io/v1/quotes/random', d => `${d.data.content}\n— ${d.data.character.name}`]
]) {
  cmd({ name, cat: 'fun', desc, async run(ctx) { await ctx.reply(take(await getJSON(url, { headers: { accept: 'application/json' } }))) } })
}
cmd({
  name: 'onthisday', alias: ['history'], cat: 'search', desc: 'Events on this day',
  async run(ctx) {
    const d = new Date()
    const data = await getJSON(`https://en.wikipedia.org/api/rest_v1/feed/onthisday/selected/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`)
    await ctx.reply('🗓️ *On this day*\n\n' + data.selected.slice(0, 6).map(e => `▸ ${e.year}: ${e.text}`).join('\n\n'))
  }
})
info({
  name: 'screenshot', alias: ['ss', 'ssweb'], desc: 'Screenshot of a website (thum.io)',
  async run(ctx) {
    const url = new URL(need(ctx.q.match(/^https?:\/\/\S+$/)?.[0], 'Send a link.'))
    if (url.username || !url.hostname.includes('.')) throw new UserError('Send a public website link.')
    await ctx.send({ image: await getBuffer(`https://image.thum.io/get/width/1200/crop/900/noanimate/${url.href}`), caption: url.href })
  }
})
}

// ───── search/lookup ─────
{
const search = def => cmd({ cat: 'search', ...def })
const q = ctx => encodeURIComponent(need(ctx.q, `Usage: ${ctx.prefix}${ctx.command} <name>`))

search({
  name: 'wiki', alias: ['wikipedia'], desc: 'Wikipedia summary',
  async run(ctx) {
    const found = await getJSON(`https://en.wikipedia.org/w/api.php?action=opensearch&limit=1&format=json&search=${q(ctx)}`)
    const title = need(found[1]?.[0], 'Nothing found.')
    const d = await getJSON(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`)
    await ctx.reply(`📚 *${d.title}*\n\n${d.extract}\n\n${d.content_urls?.desktop?.page || ''}`)
  }
})
search({
  name: 'define', alias: ['dict'], desc: 'English dictionary',
  async run(ctx) {
    const [d] = await getJSON(`https://api.dictionaryapi.dev/api/v2/entries/en/${q(ctx)}`)
    await ctx.reply(`📖 *${d.word}* ${d.phonetic || ''}\n\n` + d.meanings.slice(0, 3).map(m => `_${m.partOfSpeech}_: ${m.definitions[0].definition}`).join('\n'))
  }
})
search({
  name: 'github', alias: ['gh'], desc: 'GitHub profile',
  async run(ctx) {
    const d = await getJSON(`https://api.github.com/users/${q(ctx)}`)
    await ctx.send({ image: await getBuffer(d.avatar_url), caption: `*${d.name || d.login}*\n${d.bio || ''}\nRepos: ${d.public_repos} | Followers: ${d.followers}\n${d.html_url}` })
  }
})
search({
  name: 'npm', desc: 'npm package info',
  async run(ctx) {
    const d = await getJSON(`https://registry.npmjs.org/${q(ctx)}/latest`)
    await ctx.reply(`📦 *${d.name}* ${d.version}\n${d.description || ''}\nnpm i ${d.name}`)
  }
})
search({
  name: 'country', desc: 'Country facts (Wikipedia)',
  async run(ctx) {
    const d = await getJSON(`https://en.wikipedia.org/api/rest_v1/page/summary/${q(ctx)}`)
    await ctx.reply(`🌍 *${d.title}*\n\n${d.extract}`)
  }
})
search({
  name: 'lyrics', desc: 'Find a song and link to lyrics info',
  async run(ctx) {
    const list = await getJSON(`https://lrclib.net/api/search?q=${q(ctx)}`)
    need(list.length, 'Song not found.')
    await ctx.reply('🎵 *Matches*\n' + list.slice(0, 5).map(s => `▸ ${s.trackName} — ${s.artistName}\n  https://genius.com/search?q=${encodeURIComponent(`${s.trackName} ${s.artistName}`)}`).join('\n'))
  }
})
search({
  name: 'movie', alias: ['series'], desc: 'TV show info',
  async run(ctx) {
    const d = await getJSON(`https://api.tvmaze.com/singlesearch/shows?q=${q(ctx)}`)
    await ctx.reply(`🎬 *${d.name}* (${d.premiered?.slice(0, 4) || '?'})\nRating: ${d.rating?.average || '-'}\nGenres: ${d.genres?.join(', ')}\n\n${(d.summary || '').replace(/<[^>]+>/g, '')}`)
  }
})
search({
  name: 'book', desc: 'Find a book',
  async run(ctx) {
    const d = await getJSON(`https://openlibrary.org/search.json?limit=5&q=${q(ctx)}`)
    await ctx.reply(d.docs.map(b => `📘 *${b.title}* — ${b.author_name?.[0] || '?'} (${b.first_publish_year || '?'})`).join('\n') || 'Nothing found.')
  }
})
}

// ───── tools/converters ─────
{
// Unit converters and everyday calculators

const add = def => cmd({ cat: 'convert', ...def })
const fmt = n => Number(n.toPrecision(8)).toLocaleString('en-US', { maximumFractionDigits: 6 })
const numbers = (ctx, count, usage) => {
  const v = ctx.args.slice(0, count).map(Number)
  need(v.length === count && v.every(Number.isFinite), `Usage: ${ctx.prefix}${usage}`)
  return v
}

const PAIRS = [
  ['km', 'mi', v => v * 0.621371, v => v / 0.621371], ['m', 'ft', v => v * 3.28084, v => v / 3.28084],
  ['cm', 'inch', v => v / 2.54, v => v * 2.54], ['m', 'yard', v => v * 1.09361, v => v / 1.09361],
  ['kg', 'lb', v => v * 2.20462, v => v / 2.20462], ['g', 'oz', v => v * 0.035274, v => v / 0.035274],
  ['c', 'f', v => v * 9 / 5 + 32, v => (v - 32) * 5 / 9], ['c', 'k', v => v + 273.15, v => v - 273.15],
  ['l', 'gal', v => v * 0.264172, v => v / 0.264172], ['ml', 'cup', v => v / 236.588, v => v * 236.588],
  ['kmh', 'mph', v => v * 0.621371, v => v / 0.621371], ['kmh', 'knot', v => v * 0.539957, v => v / 0.539957],
  ['acre', 'hectare', v => v * 0.404686, v => v / 0.404686], ['marla', 'sqft', v => v * 272.25, v => v / 272.25],
  ['kanal', 'marla', v => v * 20, v => v / 20], ['tola', 'g', v => v * 11.6638, v => v / 11.6638],
  ['maund', 'kg', v => v * 37.3242, v => v / 37.3242], ['mb', 'gb', v => v / 1024, v => v * 1024],
  ['gb', 'tb', v => v / 1024, v => v * 1024], ['min', 'hour', v => v / 60, v => v * 60],
  ['day', 'hour', v => v * 24, v => v / 24], ['deg', 'rad', v => v * Math.PI / 180, v => v * 180 / Math.PI],
  ['bar', 'psi', v => v * 14.5038, v => v / 14.5038], ['kcal', 'kj', v => v * 4.184, v => v / 4.184]
]
for (const [a, b, ab, ba] of PAIRS) {
  for (const [from, to, fn] of [[a, b, ab], [b, a, ba]]) {
    add({ name: `${from}2${to}`, desc: `${from} to ${to}`, run: ctx => { const [v] = numbers(ctx, 1, `${from}2${to} 10`); return ctx.reply(`📐 ${fmt(v)} ${from} = ${fmt(fn(v))} ${to}`) } })
  }
}

add({ name: 'percent', desc: '.percent 45 60 (45 of 60)', run: ctx => { const [a, b] = numbers(ctx, 2, 'percent 45 60'); need(b, 'Cannot divide by zero.'); return ctx.reply(`${fmt(a / b * 100)}%`) } })
add({ name: 'discount', desc: '.discount 2000 15', run: ctx => { const [p, d] = numbers(ctx, 2, 'discount 2000 15'); return ctx.reply(`Save ${fmt(p * d / 100)}\nPay ${fmt(p * (1 - d / 100))}`) } })
add({ name: 'tip', desc: '.tip 3000 10', run: ctx => { const [b, t] = numbers(ctx, 2, 'tip 3000 10'); return ctx.reply(`Tip ${fmt(b * t / 100)}\nTotal ${fmt(b * (1 + t / 100))}`) } })
add({ name: 'split', desc: 'Split a bill: .split 5000 4', run: ctx => { const [b, n] = numbers(ctx, 2, 'split 5000 4'); need(n >= 1, 'At least 1 person.'); return ctx.reply(`Each pays ${fmt(b / n)}`) } })
add({ name: 'emi', alias: ['loan'], desc: '.emi amount rate% months', run: ctx => { const [p, r, n] = numbers(ctx, 3, 'emi 500000 18 24'); need(n >= 1 && r >= 0, 'Invalid values.'); const i = r / 1200; const e = i ? p * i / (1 - (1 + i) ** -n) : p / n; return ctx.reply(`Monthly: ${fmt(e)}\nTotal: ${fmt(e * n)}`) } })
add({ name: 'zakat', desc: '2.5% of zakatable wealth', run: ctx => { const [v] = numbers(ctx, 1, 'zakat 500000'); return ctx.reply(`Zakat (2.5%): ${fmt(v * 0.025)}\n_Check nisab and your case with a scholar._`) } })
add({ name: 'bmi', desc: '.bmi weightKg heightCm', run: ctx => { const [w, h] = numbers(ctx, 2, 'bmi 70 175'); need(w > 0 && h > 0, 'Invalid values.'); return ctx.reply(`BMI: ${(w / (h / 100) ** 2).toFixed(1)}\n_A rough screening number, not a diagnosis._`) } })
add({ name: 'gpa', desc: 'Average of grade points', run: ctx => { const v = ctx.args.map(Number); need(v.length && v.every(x => x >= 0 && x <= 5), 'Usage: .gpa 3.5 4 3'); return ctx.reply(`Average: ${(v.reduce((a, b) => a + b) / v.length).toFixed(2)}`) } })
add({ name: 'average', alias: ['avg'], desc: 'Average of numbers', run: ctx => { const v = ctx.args.map(Number); need(v.length && v.every(Number.isFinite), 'Usage: .average 1 2 3'); return ctx.reply(fmt(v.reduce((a, b) => a + b) / v.length)) } })
add({ name: 'daysuntil', alias: ['countdown'], desc: 'Days until YYYY-MM-DD', run: ctx => { const d = new Date(need(ctx.args[0]?.match(/^\d{4}-\d{2}-\d{2}$/)?.[0], 'Usage: .daysuntil 2027-03-10')); need(!isNaN(d), 'Invalid date.'); return ctx.reply(`📅 ${Math.ceil((d - Date.now()) / 864e5)} days`) } })
add({ name: 'roman', desc: 'Number to Roman numeral', run: ctx => { let [n] = numbers(ctx, 1, 'roman 2026'); need(Number.isInteger(n) && n > 0 && n < 4000, '1-3999 only.'); let out = ''; for (const [s, v] of [['M', 1000], ['CM', 900], ['D', 500], ['CD', 400], ['C', 100], ['XC', 90], ['L', 50], ['XL', 40], ['X', 10], ['IX', 9], ['V', 5], ['IV', 4], ['I', 1]]) while (n >= v) { out += s; n -= v } return ctx.reply(out) } })
add({ name: 'base', desc: '.base 255 10 16', run: ctx => { const [value, from, to] = ctx.args; const f = Number(from), t = Number(to); need(value && f >= 2 && f <= 36 && t >= 2 && t <= 36, 'Usage: .base 255 10 16'); const n = parseInt(value, f); need(Number.isSafeInteger(n), 'Invalid number.'); return ctx.reply(n.toString(t).toUpperCase()) } })
add({ name: 'color', desc: 'Hex to RGB: .color #1ad6f0', run: ctx => { const h = need(ctx.args[0]?.match(/^#?([0-9a-f]{6})$/i)?.[1], 'Usage: .color #1ad6f0'); return ctx.reply(`#${h}\nrgb(${[0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)).join(', ')})`) } })
}

// ───── tools/utility ─────
{
const tool = def => cmd({ cat: 'tools', ...def })
const input = ctx => need(ctx.q || ctx.quoted?.text, `Usage: ${ctx.prefix}${ctx.command} <text>`)
const text = (name, desc, fn, alias) => tool({ name, alias, desc, run: async ctx => ctx.reply(String(fn(input(ctx)))) })

tool({ name: 'calc', alias: ['math'], desc: 'Calculator', run: ctx => ctx.reply(`🧮 ${calculate(input(ctx))}`) })
tool({ name: 'qr', desc: 'Make a QR code', async run(ctx) { await ctx.send({ image: await QRCode.toBuffer(input(ctx), { width: 600, margin: 2 }) }) } })
text('base64', 'Encode base64', t => Buffer.from(t).toString('base64'))
text('unbase64', 'Decode base64', t => Buffer.from(t, 'base64').toString('utf8'))
text('binary', 'Text to binary', t => [...Buffer.from(t)].map(b => b.toString(2).padStart(8, '0')).join(' '))
text('unbinary', 'Binary to text', t => Buffer.from((t.match(/[01]{8}/g) || []).map(b => parseInt(b, 2))).toString())
text('hex', 'Text to hex', t => Buffer.from(t).toString('hex'))
text('sha256', 'SHA-256 hash', t => createHash('sha256').update(t).digest('hex'))
text('md5', 'MD5 hash', t => createHash('md5').update(t).digest('hex'))
text('upper', 'UPPERCASE', t => t.toUpperCase())
text('lower', 'lowercase', t => t.toLowerCase())
text('fliptext', 'Reverse text', t => [...t].reverse().join(''))
text('count', 'Count words and characters', t => `Characters: ${[...t].length}\nWords: ${t.trim().split(/\s+/).length}\nLines: ${t.split('\n').length}`)
text('mock', 'aLtErNaTiNg CaPs', t => [...t].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join(''))

const MORSE = { a: '.-', b: '-...', c: '-.-.', d: '-..', e: '.', f: '..-.', g: '--.', h: '....', i: '..', j: '.---', k: '-.-', l: '.-..', m: '--', n: '-.', o: '---', p: '.--.', q: '--.-', r: '.-.', s: '...', t: '-', u: '..-', v: '...-', w: '.--', x: '-..-', y: '-.--', z: '--..', 0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.', ' ': '/' }
const UNMORSE = Object.fromEntries(Object.entries(MORSE).map(([k, v]) => [v, k]))
text('morse', 'Text to Morse', t => [...t.toLowerCase()].map(c => MORSE[c] || '').filter(Boolean).join(' '))
text('unmorse', 'Morse to text', t => t.split(/\s+/).map(c => UNMORSE[c] || '').join(''))

const FONTS = { bold: [0x1d400, 0x1d41a], script: [0x1d4d0, 0x1d4ea], fraktur: [0x1d56c, 0x1d586], sans: [0x1d5d4, 0x1d5ee], italic: [0x1d608, 0x1d622], mono: [0x1d670, 0x1d68a] }
text('fancy', 'Stylish fonts', t => Object.values(FONTS).map(([U, L]) => t.replace(/[A-Za-z]/g, c => String.fromCodePoint(c <= 'Z' ? U + c.charCodeAt(0) - 65 : L + c.charCodeAt(0) - 97))).join('\n'), ['font'])

tool({
  name: 'password', alias: ['pass'], desc: 'Strong password',
  run(ctx) {
    const len = Math.min(64, Math.max(8, Number(ctx.args[0]) || 16))
    const set = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%&*?'
    return ctx.reply(Array.from({ length: len }, () => set[randomInt(set.length)]).join(''))
  }
})
tool({ name: 'uuid', desc: 'Random UUID', run: ctx => ctx.reply(randomUUID()) })
tool({
  name: 'time', desc: 'Time in a timezone',
  run(ctx) {
    const zone = ctx.q || 'Asia/Karachi'
    try { return ctx.reply(`🕒 ${new Date().toLocaleString('en-GB', { timeZone: zone, dateStyle: 'full', timeStyle: 'medium' })}\n${zone}`) }
    catch { throw new UserError('Unknown timezone. Example: Asia/Dubai') }
  }
})
tool({
  name: 'age', desc: 'Age from date: .age 2000-05-14',
  run(ctx) {
    const d = new Date(need(ctx.q.match(/^\d{4}-\d{2}-\d{2}$/)?.[0], `Usage: ${ctx.prefix}age 2000-05-14`))
    need(!isNaN(d) && d < new Date(), 'Invalid date.')
    const days = Math.floor((Date.now() - d) / 864e5)
    return ctx.reply(`🎂 ${Math.floor(days / 365.2425)} years (${days.toLocaleString()} days)`)
  }
})
tool({
  name: 'translate', alias: ['tr'], desc: 'Translate: .tr ur hello',
  async run(ctx) {
    const hasLang = /^[a-z]{2}(-[A-Z]{2})?$/.test(ctx.args[0] || '')
    const to = hasLang ? ctx.args[0] : 'en'
    const t = need((hasLang ? ctx.args.slice(1).join(' ') : ctx.q) || ctx.quoted?.text, `Usage: ${ctx.prefix}tr ur hello`)
    const d = await getJSON(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${to}&dt=t&q=${encodeURIComponent(t.slice(0, 1500))}`)
    await ctx.reply(d[0].map(x => x[0]).join(''))
  }
})
tool({
  name: 'tts', alias: ['say'], desc: 'Text to speech: .tts ur salam',
  async run(ctx) {
    const hasLang = ctx.args.length > 1 && /^[a-z]{2}$/.test(ctx.args[0])
    const t = need((hasLang ? ctx.args.slice(1).join(' ') : ctx.q) || ctx.quoted?.text, `Usage: ${ctx.prefix}tts hello`)
    const mp3 = await getBuffer(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${hasLang ? ctx.args[0] : 'en'}&q=${encodeURIComponent(t.slice(0, 200))}`)
    await ctx.send({ audio: await ffmpeg(mp3, ['-c:a', 'libopus', '-ac', '1'], 'ogg'), mimetype: 'audio/ogg; codecs=opus', ptt: true })
  }
})
tool({
  name: 'tinyurl', alias: ['short'], desc: 'Shorten a link',
  async run(ctx) {
    const url = need(ctx.q.match(/^https?:\/\/\S+$/)?.[0], 'Send a link.')
    await ctx.reply((await getBuffer(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(url)}`)).toString())
  }
})
tool({
  name: 'url', alias: ['tourl', 'upload'], desc: 'Upload media and get a public link',
  async run(ctx) {
    const media = need(ctx.quoted?.media || ctx.media, 'Reply to a file.')
    const ext = media.mime.split('/')[1]?.split(';')[0].replace(/[^a-z0-9]/g, '') || 'bin'
    const form = new FormData()
    form.append('reqtype', 'fileupload')
    form.append('fileToUpload', new Blob([await media.download()]), `file.${ext}`)
    const res = await fetch('https://catbox.moe/user/api.php', { method: 'POST', body: form, signal: AbortSignal.timeout(60000) })
    if (!res.ok) throw new UserError('Upload failed.')
    await ctx.reply(`${await res.text()}\n\n⚠️ Anyone with this link can open the file.`)
  }
})
tool({
  name: 'weather', desc: 'Weather for a city',
  async run(ctx) {
    const city = need(ctx.q, `Usage: ${ctx.prefix}weather Lahore`)
    const d = await getJSON(`https://wttr.in/${encodeURIComponent(city)}?format=j1`)
    const c = d.current_condition[0]
    const a = d.nearest_area[0]
    await ctx.reply(`🌤️ *${a.areaName[0].value}, ${a.country[0].value}*\n${c.weatherDesc[0].value}\nTemp: ${c.temp_C}°C (feels ${c.FeelsLikeC}°C)\nHumidity: ${c.humidity}%\nWind: ${c.windspeedKmph} km/h`)
  }
})
tool({
  name: 'currency', alias: ['convert'], desc: '.currency 100 USD PKR',
  async run(ctx) {
    const [a, from, to] = ctx.args
    need(Number(a) > 0 && from && to, `Usage: ${ctx.prefix}currency 100 USD PKR`)
    const d = await getJSON(`https://open.er-api.com/v6/latest/${encodeURIComponent(from.toUpperCase())}`)
    const rate = need(d.rates?.[to.toUpperCase()], 'Unknown currency.')
    await ctx.reply(`💱 ${a} ${from.toUpperCase()} = ${(a * rate).toFixed(2)} ${to.toUpperCase()}`)
  }
})
tool({
  name: 'crypto', desc: 'Coin price: .crypto bitcoin',
  async run(ctx) {
    const id = (ctx.args[0] || 'bitcoin').toLowerCase()
    const d = await getJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd,pkr&include_24hr_change=true`)
    const c = need(d[id], 'Coin not found. Use the full name, e.g. ethereum.')
    await ctx.reply(`🪙 *${id}*\n$${c.usd.toLocaleString()}\nPKR ${c.pkr.toLocaleString()}\n24h: ${c.usd_24h_change?.toFixed(2)}%`)
  }
})
}

// ───── src/aliases ─────
{
// Other names people know these commands by

const map = {
  ping: ['speed', 'pong', 'latency'],
  alive: ['status'], botinfo: ['sysinfo', 'serverinfo', 'stats', 'system'],
  channel: ['support'], mynumber: ['myid'],
  setprefix: ['prefix1'], mode: ['botmode', 'setmode'], settings: ['config', 'setting'], block: ['blockuser'], unblock: ['unblockuser'],
  setpp: ['setdp', 'fullpp'], setbio: ['updatebio'], setname: ['setmyname'], join: ['joingroup'], unlink: ['shutdown'],
  autostatus: ['autostatusview', 'autoviewstatus', 'autosw'], statusreact: ['autoreactstatus'], autoreact: ['areact', 'autoreaction'],
  antidelete: ['antidel'], alwaysonline: ['online'], autotyping: ['autotype'], autorecording: ['autorecord'], anticall: ['antillamada'],
  chatbot: ['autoreply', 'autoai'],
  kick: ['remove'], add: ['gcadd'], promote: ['makeadmin'], demote: ['removeadmin', 'dismiss'], mute: ['close', 'lockgroup', 'lockgc'],
  unmute: ['open', 'unlockgroup', 'unlockgc'], setgname: ['updategname', 'setsubject'], setgdesc: ['setdesc', 'updategdesc'],
  setgpp: ['setgrouppic', 'grouppp', 'setppgc'], linkgroup: ['link', 'linkgc', 'gclink', 'invite'], revoke: ['resetlink', 'revokelink'],
  groupinfo: ['gcinfo', 'infogroup', 'gcmetadata'], admins: ['listadmin', 'adminlist'], tagall: ['everyone', 'mentionall'], hidetag: ['htag', 'tag'],
  del: ['purge1'], warnings: ['checkwarn', 'warncount'], resetwarn: ['unwarn', 'delwarn'], requests: ['joinrequests', 'reqlist'],
  approveall: ['acceptall'], leave: ['leavegc', 'exitgroup'], antibadword: ['antiword', 'antibad'], poll: ['createpoll', 'newpoll'],
  play: ['music', 'mp3', 'ytplay'], video: ['mp4', 'ytvideo', 'playvideo'], ytmp3: ['yta', 'ytaudio'], ytmp4: ['ytv', 'ytdl'],
  tiktok: ['ttdl', 'tiktokdl'], instagram: ['igdl', 'insta'], facebook: ['fbdl', 'facebookdl'], twitter: ['twdl', 'twitterdl', 'tweetdl'],
  pinterest: ['pindl'], soundcloud: ['scdl'], yts: ['youtubesearch'], gitclone: ['githubdl'],
  ai: ['chatgpt', 'openai', 'bot'], imagine: ['aiimg', 'generate'], code: ['coding'], summarize: ['summary'],
  sticker: ['stick', 'stiker'], toimg: ['stoimg', 'toimage'], take: ['rename', 'swm'], ttp: ['attp', 'textsticker'],
  blur: ['blurimg'], grayscale: ['gray', 'grey'], enhance: ['hd'], tomp3: ['audio'], tovn: ['toptt', 'voicenote', 'vnote'],
  fast: ['speedup'], deep: ['fat'], bass: ['bassboost'], reverse: ['revaudio'], chipmunk: ['smurf'],
  url: ['catbox', 'uguu'], tts: ['texttospeech'], translate: ['trt'], tinyurl: ['shorten', 'shorturl'], calc: ['calculate'],
  fancy: ['styletext', 'textstyle'], password: ['gpass'], weather: ['climate'], wiki: ['google1'], define: ['dictionary'],
  github: ['githubstalk', 'ghprofile', 'gitinfo'], npm: ['npmstalk'], movie: ['imdb'], lyrics: ['lyric'], currency: ['exchange'],
  'c2f': ['celsius'], 'f2c': ['fahrenheit'], ayah: ['quranverse'], prayer: ['prayertime', 'salat'],
  truth: ['truthquestion'], quote: ['quotes'], coin: ['coinflip', 'flipcoin'], dice: ['dado'], '8ball': ['magic8ball', 'eightball'],
  ship: ['lovetest'], joke: ['jokes'], tictactoe: ['xo'], mathquiz: ['mathgame'], guess: ['guessnumber'],
  balance: ['money'], deposit: ['dep'], gamble: ['casino'], leaderboard: ['ranking'], transfer: ['pay'],
  channeljid: ['channelid', 'newsletterid'], mutechat: ['chatmute'], pinchat: ['pinthis'], save: ['forwardme'], approve: ['allow']
}
for (const [name, aliases] of Object.entries(map)) addAlias(name, aliases)
}

// ───── extra ─────
for (const [name, desc, apply] of [
  ['bluetick', 'Blue ticks on/off', (ctx, on) => ctx.sock.updateReadReceiptsPrivacy(on ? 'all' : 'none')],
  ['chnotify', 'Updates channel notifications on/off', (ctx, on) => ctx.sock[on ? 'newsletterUnmute' : 'newsletterMute'](config.channelJids[0])]
]) {
  cmd({ name, desc, cat: 'owner', owner: true, async run(ctx) {
    const v = ctx.args[0]?.toLowerCase()
    if (v !== 'on' && v !== 'off') return ctx.reply(`Usage: ${ctx.prefix}${name} on/off`)
    await apply(ctx, v === 'on')
    await ctx.reply(`✅ ${name}: ${v}`)
  } })
}

// ───── switch-case commands ─────
onOpen(() => { getBanner() })

async function handleCase(ctx) {
  switch (ctx.command) {
    case 'help':
    case 'menu': {
      const up = Math.floor(process.uptime())
      const head = `╭━━━〔 *${smallCaps(config.botName)}* 〕━━━╮\n┃ 👤 User: ${ctx.pushName}\n┃ 👑 Owner: ${config.ownerName}\n┃ ⚙️ Mode: ${ctx.settings.mode}\n┃ 🔣 Prefix: ${ctx.prefix}\n┃ ⏱️ Uptime: ${Math.floor(up / 3600)}h ${Math.floor(up / 60) % 60}m\n┃ 📦 Commands: ${all.length + 1}\n╰━━━━━━━━━━━━━━╯`
      const body = Object.entries(CATEGORIES).map(([key, title]) => {
        const list = all.filter(c => c.cat === key)
        return list.length ? `╭───〔 *${smallCaps(title)}* 〕\n${list.map(c => `│ ▸ ${ctx.prefix}${c.name}`).join('\n')}\n╰──────────` : ''
      }).filter(Boolean).join('\n\n')
      const text = `${head}\n\n${body}\n\n${config.footer}`
      const image = await getBanner()
      // ctx.send adds the "forwarded from channel" label
      await ctx.send(image ? { image, caption: text } : { text })
      return true
    }
    default:
      return false
  }
}
