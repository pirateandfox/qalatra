// Opening a file path someone clicked in a chat.
//
// A Markdown file opens in Qalatra's Markdown editor when the server the app is on can read it
// (the editor reads through that server, so this works for a cloud server's files too). Anything
// else opens with this computer's default app, but only when the chat runs on this computer: a
// path in a cloud server's chat names a file on that server.

import { getActiveInstance, localServerInstance, textFileExists, type QalatraInstance } from '../../api'

export const OPEN_FILE_EVENT = 'qalatra:open-file'

const same = (a?: QalatraInstance | null, b?: QalatraInstance | null) =>
  !!a && !!b && a.url.replace(/\/+$/, '') === b.url.replace(/\/+$/, '')

type ElectronOpen = { openPath?: (p: string) => Promise<{ ok: boolean; revealed?: boolean; error?: string }> }

/** Opens it; returns a sentence to show when it could not be opened as asked, else null. */
export async function openChatPath(path: string, chatServer?: QalatraInstance): Promise<string | null> {
  const local = await localServerInstance().catch(() => null)
  const active = getActiveInstance() ?? local
  const server = chatServer ?? active
  if (/\.(md|markdown)$/i.test(path) && same(server, active)) {
    if (await textFileExists(path).catch(() => false)) {
      window.dispatchEvent(new CustomEvent(OPEN_FILE_EVENT, { detail: { path } }))
      return null
    }
  }
  const api = (window as unknown as { electronAPI?: ElectronOpen }).electronAPI
  if (same(server, local) && api?.openPath) {
    const r = await api.openPath(path)
    if (!r.ok) return `Couldn't open ${path}: ${r.error ?? 'unknown error'}`
    if (r.revealed) return 'That file runs code when opened, so it is shown in Finder instead.'
    return null
  }
  if (!api?.openPath) return 'Files can only be opened from the desktop app.'
  return `${path} is on ${server?.name ?? 'another server'}, not this computer.`
}
