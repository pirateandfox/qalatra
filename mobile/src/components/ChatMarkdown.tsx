import { StyleSheet } from 'react-native'
import Markdown from 'react-native-markdown-display'
import { colors, radius, space } from '../theme'

const mono = 'Menlo'

/** Assistant text in a chat: compact markdown sized for a phone. */
export function ChatMarkdown({ text }: { text: string }) {
  return <Markdown style={md}>{text}</Markdown>
}

const md = StyleSheet.create({
  body: { color: colors.text, fontSize: 16, lineHeight: 23 },
  paragraph: { marginTop: 0, marginBottom: 8 },
  heading1: { color: colors.text, fontSize: 20, fontWeight: '800', marginTop: 8, marginBottom: 6 },
  heading2: { color: colors.text, fontSize: 18, fontWeight: '700', marginTop: 8, marginBottom: 4 },
  heading3: { color: colors.text, fontSize: 16, fontWeight: '700', marginTop: 6, marginBottom: 4 },
  link: { color: colors.accent },
  strong: { fontWeight: '700' },
  blockquote: { backgroundColor: colors.surface, borderLeftColor: colors.borderStrong, borderLeftWidth: 3, paddingHorizontal: space.md, marginBottom: space.sm },
  code_inline: { backgroundColor: colors.surface2, color: colors.textDim, borderRadius: 4, fontFamily: mono, fontSize: 14 },
  fence: { backgroundColor: colors.surface, color: colors.textDim, borderWidth: 0, borderRadius: radius.md, padding: space.md, fontFamily: mono, fontSize: 13 },
  code_block: { backgroundColor: colors.surface, color: colors.textDim, borderWidth: 0, borderRadius: radius.md, padding: space.md, fontFamily: mono, fontSize: 13 },
  bullet_list: { marginBottom: 6 },
  ordered_list: { marginBottom: 6 },
  list_item: { marginBottom: 3 },
  bullet_list_icon: { color: colors.muted },
  ordered_list_icon: { color: colors.muted },
  hr: { backgroundColor: colors.border, height: StyleSheet.hairlineWidth, marginVertical: space.md },
  table: { borderColor: colors.border, borderWidth: 1, borderRadius: radius.sm, marginBottom: space.sm },
  th: { borderColor: colors.border, padding: 6, color: colors.text },
  td: { borderColor: colors.border, padding: 6 },
})
