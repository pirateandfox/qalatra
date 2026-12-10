import { useMemo, useState } from 'react'
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'
import { createConversation, type DirectoryAgent } from '@qalatra/shared'
import type { TaskStackParamList } from '../../navigation/types'
import { Avatar, EmptyView, ErrorView, Icon, Loading, PillButton, SectionLabel, SoftInput } from '../../components/ui'
import { useAgentDirectory } from '../../lib/agentWorkspace'
import { colors, radius, space } from '../../theme'

type Props = NativeStackScreenProps<TaskStackParamList, 'NewChat'>

/** Pick an agent, write the first message, start the chat. */
export function NewChatScreen({ navigation }: Props) {
  const { directory, error, reload } = useAgentDirectory()
  const [filter, setFilter] = useState('')
  const [agent, setAgent] = useState<DirectoryAgent | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)

  const groups = useMemo(() => {
    const visible = (directory?.agents ?? []).filter(a => !a.hidden && !a.missing)
    const f = filter.trim().toLowerCase()
    const match = f ? visible.filter(a => a.name.toLowerCase().includes(f) || (a.blurb ?? '').toLowerCase().includes(f)) : visible
    const favs = match.filter(a => a.favorite)
    const cats = directory?.categories ?? []
    const out: { key: string; label: string; agents: DirectoryAgent[] }[] = []
    if (favs.length && !f) out.push({ key: 'fav', label: 'Favourites', agents: favs })
    for (const c of cats) {
      const list = match.filter(a => a.category_id === c.id && (f || !a.favorite))
      if (list.length) out.push({ key: c.id, label: c.name, agents: list })
    }
    const rest = match.filter(a => !cats.some(c => c.id === a.category_id) && (f || !a.favorite))
    if (rest.length) out.push({ key: 'other', label: cats.length ? 'Other' : 'Agents', agents: rest })
    return out
  }, [directory, filter])

  async function start() {
    if (!agent || busy) return
    setBusy(true); setStartError(null)
    try {
      const conv = await createConversation({ agentPath: agent.path, message: message.trim() || null })
      navigation.replace('Chat', { conversationId: conv.id, title: agent.name })
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  if (error && !directory) return <ErrorView message={error} onRetry={reload} />
  if (!directory) return <Loading />

  if (agent) {
    return (
      <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.compose} keyboardShouldPersistTaps="handled">
          <Pressable onPress={() => setAgent(null)} style={styles.chosen}>
            <Avatar initials={agent.initials} hue={agent.hue} size={44} />
            <View style={{ flex: 1 }}>
              <Text style={styles.name}>{agent.name}</Text>
              {agent.blurb ? <Text style={styles.blurb} numberOfLines={2}>{agent.blurb}</Text> : null}
            </View>
            <Text style={styles.change}>Change</Text>
          </Pressable>
          <SoftInput
            autoFocus
            value={message}
            onChangeText={setMessage}
            placeholder={`What do you want ${agent.name} to do?`}
            multiline
            style={styles.message}
          />
          {startError ? <Text style={styles.error}>{startError}</Text> : null}
          <PillButton label={busy ? 'Starting…' : 'Start chat'} icon="arrow-up" variant="primary" disabled={busy} onPress={start} style={styles.startBtn} />
        </ScrollView>
      </KeyboardAvoidingView>
    )
  }

  return (
    <View style={styles.screen}>
      <View style={styles.search}>
        <Icon name="search" size={16} color={colors.muted2} />
        <SoftInput value={filter} onChangeText={setFilter} placeholder="Find an agent" style={styles.searchInput} autoCorrect={false} />
      </View>
      {!groups.length ? <EmptyView icon="people-outline" message={filter ? 'No agent matches.' : 'No agents on this server yet.'} /> : (
        <ScrollView contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled">
          {groups.map(g => (
            <View key={g.key}>
              <SectionLabel label={g.label} count={g.agents.length} />
              <View style={styles.grid}>
                {g.agents.map(a => (
                  <Pressable key={a.path} onPress={() => setAgent(a)} style={({ pressed }) => [styles.tile, pressed && { backgroundColor: colors.pressed }]}>
                    <Avatar initials={a.initials} hue={a.hue} size={40} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.tileName} numberOfLines={1}>{a.name}</Text>
                      <Text style={styles.tileBlurb} numberOfLines={1}>{a.blurb || a.relative_path || a.path}</Text>
                    </View>
                    {a.open_conversations ? <Text style={styles.tileCount}>{a.open_conversations} open</Text> : null}
                  </Pressable>
                ))}
              </View>
            </View>
          ))}
        </ScrollView>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  search: { flexDirection: 'row', alignItems: 'center', margin: space.lg, marginBottom: 0, backgroundColor: colors.input, borderRadius: radius.md, paddingLeft: 12 },
  searchInput: { flex: 1, backgroundColor: 'transparent' },
  list: { paddingBottom: 48 },
  grid: { marginHorizontal: space.lg, backgroundColor: colors.surface, borderRadius: radius.lg, overflow: 'hidden' },
  tile: { flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.md },
  tileName: { color: colors.text, fontSize: 16, fontWeight: '700' },
  tileBlurb: { color: colors.muted2, fontSize: 13, marginTop: 1 },
  tileCount: { color: colors.muted, fontSize: 12 },
  compose: { padding: space.lg, gap: space.lg },
  chosen: { flexDirection: 'row', alignItems: 'center', gap: space.md, backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.md },
  name: { color: colors.text, fontSize: 17, fontWeight: '700' },
  blurb: { color: colors.muted, fontSize: 14, marginTop: 2 },
  change: { color: colors.accent, fontSize: 14, fontWeight: '600' },
  message: { minHeight: 160 },
  error: { color: colors.danger, fontSize: 14 },
  startBtn: { alignSelf: 'stretch' },
})
