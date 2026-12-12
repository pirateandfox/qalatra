// Opening a file path someone clicked in a chat.
//
// A Markdown file opens in Qalatra's Markdown editor, read and saved through the server that runs
// the chat (a cloud server's files included), or, for a file on this computer outside that
// server's roots, by the desktop app directly. Anything else opens with this computer's default
// app, but only when the chat runs on this computer: a path in a cloud server's chat names a file
// on that server.

import { getActiveInstance, localServerInstance, textFileExists, type QalatraInstance } from '../../api'

export const OPEN_FILE_EVENT = 'qalatra:open-file'

/** What OPEN_FILE_EVENT carries: `server` when not the one the app is on, `localFile` for the desktop app. */
export interface OpenFileDetail { path: string; server?: QalatraInstance | null; localFile?: boolean }

const same = (a?: QalatraInstance | null, b?: QalatraInstance | null) =>
  !!a && !!b && a.url.replace(/\/+$/, '') === b.url.replace(/\/+$/, '')

type ElectronOpen = {
  openPath?: (p: string) => Promise<{ ok: boolean; revealed?: boolean; error?: string }>
  mdExists?: (p: string) => Promise<boolean>
}

export function openInEditor(detail: OpenFileDetail) {
  window.dispatchEvent(new CustomEvent<OpenFileDetail>(OPEN_FILE_EVENT, { detail }))
}

/** Opens it; returns a sentence to show when it could not be opened as asked, else null. */
export async function openChatPath(path: string, chatServer?: QalatraInstance): Promise<string | null> {
  const local = await localServerInstance().catch(() => null)
  const active = getActiveInstance() ?? local
  const server = chatServer ?? active
  const api = (window as unknown as { electronAPI?: ElectronOpen }).electronAPI
  if (/\.(md|markdown)$/i.test(path)) {
    if (server && await textFileExists(path, server).catch(() => false)) {
      openInEditor({ path, server: same(server, active) ? null : server })
      return null
    }
    if (same(server, local) && await api?.mdExists?.(path).catch(() => false)) {
      openInEditor({ path, localFile: true })
      return null
    }
  }
  if (same(server, local) && api?.openPath) {
    const r = await api.openPath(path)
    if (!r.ok) return `Couldn't open ${path}: ${r.error ?? 'unknown error'}`
    if (r.revealed) return 'That file runs code when opened, so it is shown in Finder instead.'
    return null
  }
  if (!api?.openPath) return 'Files can only be opened from the desktop app.'
  return `${path} is on ${server?.name ?? 'another server'}, not this computer.`
}

/**
 * A file path clicked in a question's explanation. The question may be on any server, so the path is
 * tried on the server the app is on; when it can't be opened there the reason is shown.
 */
export function openQuestionPath(path: string) {
  void openChatPath(path).then(problem => { if (problem) window.alert(problem) })
}
