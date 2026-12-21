import { useEffect, useRef, useState } from 'react'
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { fetchConversations, type Conversation, type QalatraInstance } from '@qalatra/shared'
import type { TaskStackParamList } from '../../navigation/types'
import { Avatar, Badge, EmptyView, ErrorView, IconButton, Loading, ScreenHeader, Segmented } from '../../components/ui'
import { agentDisplay, CHAT_STATE, relativeTime, useAgentDirectory, usePolling } from '../../lib/agentWorkspace'
import { colors, space } from '../../theme'
import { fromEveryServer, rememberChatServer, useAgentDirectories, useScope } from '../../lib/servers'

type Nav = NativeStackNavigationProp<TaskStackParamList>

interface Row { chat: Conversation; server: QalatraInstance | null }

/**
 * Open chats with agents, newest activity first. Tap one to read and reply; + starts a new one.
 * With more than one server, "All servers" lists every server's chats together, each labelled
 * with its server and opened there.
 */
export function ChatsScreen() {
  const navigation = useNavigation<Nav>()
  const { directory } = useAgentDirectory()
  const { scope, all, setScope, servers } = useScope('chats')
  const directories = useAgentDirectories(all ? servers : [])
  const [filter, setFilter] = useState<'open' | 'closed'>('open')
  const [rows, setRows] = useState<Row[] | null>(null)
  const [unreachable, setUnreachable] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const request = useRef(0)

  async function load(f = filter, everywhere = all) {
    const current = ++request.current
    try {
      let next: Row[]
      let failed: string[] = []
      if (everywhere) {
        const results = await fromEveryServer(servers, server => fetchConversations({ status: f }, server))
        failed = results.filter(r => r.error).map(r => r.server.name)
        if (failed.length === results.length && results.length) throw new Error(results[0]!.error!)
        next = results.flatMap(r => r.items.map(chat => ({ chat, server: r.server })))
      } else {
        next = (await fetchConversations({ status: f })).map(chat => ({ chat, server: null }))
      }
      if (request.current !== current) return
      next.sort((a, b) => (b.chat.last_activity_at ?? '').localeCompare(a.chat.last_activity_at ?? ''))
      setRows(next)
      setUnreachable(failed)
      setError(null)
    } catch (e) {
      if (request.current === current) setError(e instanceof Error ? e.message : String(e))
    }
  }
  usePolling(() => load(), 8000)
  useEffect(() => { setRows(null); void load(filter, all) }, [all]) // eslint-disable-line react-hooks/exhaustive-deps

  const chats = rows?.map(r => r.chat) ?? null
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
        {servers.length > 1 ? (
          <Segmented
            value={scope}
            options={[{ value: 'all', label: 'All servers' }, { value: 'this', label: 'This server' }]}
            onChange={setScope}
          />
        ) : null}
        <Segmented
          value={filter}
          options={[{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }]}
          onChange={v => { setFilter(v); setRows(null); void load(v) }}
        />
        {unreachable.length ? <Text style={styles.warn}>Couldn’t reach {unreachable.join(', ')}</Text> : null}
      </View>
      {error && !chats ? <ErrorView message={error} onRetry={() => load()} />
        : !chats ? <Loading />
        : !chats.length ? (
          <EmptyView
            icon="chatbubbles-outline"
            title={filter === 'open' ? 'No open chats' : 'No closed chats'}
            message={filter === 'open' ? 'Tap the pencil to start a chat with one of your agents.' : 'Closed chats show up here.'}
          />
        ) : (
          <FlatList
            data={rows ?? []}
            keyExtractor={r => `${r.server?.id ?? ''}:${r.chat.id}`}
            contentContainerStyle={styles.list}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false) }} tintColor={colors.muted} />}
            renderItem={({ item: row }) => {
              const item = row.chat
              const dir = row.server ? directories[row.server.id] ?? null : directory
              const who = agentDisplay(dir, item.agent_path)
              const st = CHAT_STATE[item.state] ?? CHAT_STATE.paused
              return (
                <Pressable
                  onPress={() => {
                    if (row.server) rememberChatServer(item.id, row.server)
                    navigation.navigate('Chat', { conversationId: item.id, title: item.title ?? who.name, serverId: row.server?.id })
                  }}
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
                      {row.server ? <Badge label={row.server.name} /> : null}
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
  seg: { paddingHorizontal: space.lg, paddingBottom: space.sm, gap: space.sm },
  warn: { color: colors.warning, fontSize: 13 },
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
