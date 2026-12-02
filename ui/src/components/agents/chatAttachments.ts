import type { ConversationFile } from '../../api'

// Files attached in the composer are saved on the conversation's server, in the agent's folder.
// Sending names their saved paths under this marker so the agent can open them; the chat renders
// the same marker as file chips.
export const ATTACHED_MARKER = '\n\nAttached files:\n'

export function withAttachments(text: string, files: ConversationFile[]): string {
  if (!files.length) return text
  return `${text}${ATTACHED_MARKER}${files.map(f => `- ${f.path}`).join('\n')}`
}

/** Split a sent message back into its text and attached file paths. */
export function splitAttachments(text: string): { body: string; paths: string[] } {
  const at = text.lastIndexOf(ATTACHED_MARKER)
  if (at < 0) return { body: text, paths: [] }
  const paths = text.slice(at + ATTACHED_MARKER.length).split('\n').map(l => l.replace(/^- /, '').trim()).filter(Boolean)
  return { body: text.slice(0, at), paths }
}

export function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
