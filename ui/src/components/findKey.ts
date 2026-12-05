// The find shortcut and the event that opens a terminal's find bar (FindBar, ServerTerminal, ConversationView).

/** Event a parent dispatches on a terminal's .server-terminal-wrap to open its find bar. */
export const TERMINAL_FIND_EVENT = 'qalatra:terminal-find'

/** True for the find shortcut: ⌘F on a Mac, Ctrl+F elsewhere (never with Shift or Alt). */
export function isFindKey(e: KeyboardEvent): boolean {
  if (e.key.toLowerCase() !== 'f' || e.altKey || e.shiftKey) return false
  const mac = /Mac|iPhone|iPad/.test(navigator.platform)
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
}
