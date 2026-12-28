// Only one AWAIS XMD may run: two copies fight over the port and the WhatsApp session.
// A new start stops the old copy and carries on in this terminal with the same session.
import fs from 'node:fs'
import path from 'node:path'

// Other running copies, in any folder. /proc is readable for your own processes on Termux and Linux.
function otherCopies() {
  let ids = []
  try { ids = fs.readdirSync('/proc').filter(n => /^\d+$/.test(n)) } catch { return [] }
  return ids.map(Number).filter(pid => {
    if (pid === process.pid) return false
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
      const node = argv.findIndex(a => /(^|\/)node(js)?$/.test(a))
      if (node < 0 || node > 1) return false
      const script = argv.slice(node + 1).find(a => !a.startsWith('-'))
      if (!script) return false
      const target = path.resolve(fs.readlinkSync(`/proc/${pid}/cwd`), script)
      const dir = path.basename(target) === 'index.js' ? path.dirname(target) : target
      return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === 'awais-xmd'
    } catch { return false } // already gone, or not ours
  })
}

const signal = (pid, name) => { try { process.kill(pid, name) } catch {} }

export async function stopOtherCopies() {
  const old = otherCopies()
  if (!old.length) return
  console.log('♻️ Bot was already running. Restarting it here...')
  // SIGCONT wakes a copy that was paused with Ctrl+Z, so it can exit
  for (const pid of old) { signal(pid, 'SIGTERM'); signal(pid, 'SIGCONT') }
  const alive = () => otherCopies().filter(pid => old.includes(pid))
  for (let i = 0; i < 40 && alive().length; i++) await new Promise(r => setTimeout(r, 100))
  for (const pid of alive()) signal(pid, 'SIGKILL')
}
