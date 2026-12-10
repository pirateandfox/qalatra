import { useState } from 'react'
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { fetchConversations, type Conversation } from '@qalatra/shared'
import type { TaskStackParamList } from '../../navigation/types'
import { Avatar, Badge, EmptyView, ErrorView, IconButton, Loading, ScreenHeader, Segmented } from '../../components/ui'
import { agentDisplay, CHAT_STATE, relativeTime, useAgentDirectory, usePolling } from '../../lib/agentWorkspace'
import { colors, space } from '../../theme'

type Nav = NativeStackNavigationProp<TaskStackParamList>

/** Open chats with agents, newest activity first. Tap one to read and reply; + starts a new one. */
export function ChatsScreen() {
  const navigation = useNavigation<Nav>()
  const { directory } = useAgentDirectory()
  const [filter, setFilter] = useState<'open' | 'closed'>('open')
  const [chats, setChats] = useState<Conversation[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  async function load() {
    try {
      const list = await fetchConversations({ status: filter })
      list.sort((a, b) => (b.last_activity_at ?? '').localeCompare(a.last_activity_at ?? ''))
      setChats(list)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  usePolling(load, 8000)

  const needs = chats?.filter(c => c.state === 'needs_you').length ?? 0

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScreenHeader
        title="Chats"
        count={chats && filter === 'open' ? chats.length : null}
        subtitle={needs ? `${needs} waiting on you` : 'Talk to your agents'}
        action={<IconButton name="create-outline" color="#fff" tint={colors.accent} onPress={() => navigation.navigate('NewChat')} accessibilityLabel="New chat" />}
      />
      <View style={styles.seg}>
        <Segmented
          value={filter}
          options={[{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }]}
          onChange={v => { setFilter(v); setChats(null); void fetchConversations({ status: v }).then(setChats).catch(() => {}) }}
        />
      </View>
      {error && !chats ? <ErrorView message={error} onRetry={load} />
        : !chats ? <Loading />
        : !chats.length ? (
          <EmptyView
            icon="chatbubbles-outline"
            title={filter === 'open' ? 'No open chats' : 'No closed chats'}
            message={filter === 'open' ? 'Tap the pencil to start a chat with one of your agents.' : 'Closed chats show up here.'}
          />
        ) : (
          <FlatList
            data={chats}
            keyExtractor={c => c.id}
            contentContainerStyle={styles.list}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false) }} tintColor={colors.muted} />}
            renderItem={({ item }) => {
              const who = agentDisplay(directory, item.agent_path)
              const st = CHAT_STATE[item.state] ?? CHAT_STATE.paused
              return (
                <Pressable
                  onPress={() => navigation.navigate('Chat', { conversationId: item.id, title: item.title ?? who.name })}
                  style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                >
                  <Avatar initials={who.initials} hue={who.hue} size={46} />
                  <View style={styles.body}>
                    <View style={styles.top}>
                      <Text style={styles.name} numberOfLines={1}>{who.name}</Text>
                      <Text style={styles.time}>{relativeTime(item.last_activity_at)}</Text>
                    </View>
                    <Text style={styles.title} numberOfLines={1}>{item.title || 'New chat'}</Text>
                    <View style={styles.badges}>
                      {item.state !== 'paused' && item.state !== 'closed' && !(item.state === 'needs_you' && item.open_questions) ? <Badge label={st.label} color={st.color} soft={st.soft} /> : null}
                      {item.open_questions ? <Badge label={`${item.open_questions} question${item.open_questions === 1 ? '' : 's'}`} color={colors.warning} soft={colors.warningSoft} /> : null}
                      {item.open_task_count ? <Badge label={`${item.open_task_count} task${item.open_task_count === 1 ? '' : 's'}`} /> : null}
                      {item.mode === 'live' ? <Badge label="Live terminal" /> : null}
                    </View>
                  </View>
                </Pressable>
              )
            }}
          />
        )}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  seg: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  list: { paddingHorizontal: space.sm, paddingBottom: 48 },
  row: { flexDirection: 'row', gap: space.md, padding: space.md, borderRadius: 16, alignItems: 'flex-start' },
  pressed: { backgroundColor: colors.surface },
  body: { flex: 1, minWidth: 0 },
  top: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: space.sm },
  name: { color: colors.text, fontSize: 16, fontWeight: '700', flexShrink: 1 },
  time: { color: colors.muted2, fontSize: 13 },
  title: { color: colors.muted, fontSize: 15, marginTop: 2 },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },
})
