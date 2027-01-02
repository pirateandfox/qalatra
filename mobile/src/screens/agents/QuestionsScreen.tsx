import { useEffect, useRef, useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { fetchQuestionInbox, getActiveInstanceId, groupByAddressee, type QalatraInstance, type Question } from '@qalatra/shared'
import type { TaskStackParamList } from '../../navigation/types'
import { EmptyView, ErrorView, Icon, Loading, PillButton, ScreenHeader, Segmented } from '../../components/ui'
import { QuestionCard } from '../../components/QuestionCard'
import { agentDisplay, useAgentDirectory, usePolling } from '../../lib/agentWorkspace'
import { colors, radius, space } from '../../theme'
import { fromEveryServer, rememberChatServer, useAgentDirectories, useScope } from '../../lib/servers'

type Nav = NativeStackNavigationProp<TaskStackParamList>

/**
 * Everything agents are waiting on you for, blocking ones first. With more than one server,
 * "All servers" gathers every server's questions; each is answered on the server that asked it.
 */
export function QuestionsScreen() {
  const navigation = useNavigation<Nav>()
  const { directory } = useAgentDirectory()
  const { scope, all, setScope, servers } = useScope('questions')
  const directories = useAgentDirectories(all ? servers : [])
  const homes = useRef(new Map<string, QalatraInstance>())
  const [unreachable, setUnreachable] = useState<string[]>([])
  const [filter, setFilter] = useState<'open' | 'answered'>('open')
  const [delegates, setDelegates] = useState<string[]>([])
  const [delegate, setDelegate] = useState<string | null>(null)
  const request = useRef(0)
  const focus = useRef<string | null>(null)
  const [list, setList] = useState<Question[] | null>(null)
  const [withAgents, setWithAgents] = useState<{ name: string; items: Question[] }[]>([])
  // "With <agent>" sections start closed and stay as the person left them while the list polls.
  const [openAgents, setOpenAgents] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  async function load(f = filter, by = delegate, everywhere = all) {
    const current = ++request.current
    try {
      let qs: Question[]
      let names: string[]
      let failed: string[] = []
      const nextHomes = new Map<string, QalatraInstance>()
      if (everywhere) {
        const results = await fromEveryServer(servers, server =>
          fetchQuestionInbox({ status: f, decidedByToday: by, limit: 200 }, server).then(r => [r]))
        failed = results.filter(r => r.error).map(r => r.server.name)
        if (failed.length === results.length && results.length) throw new Error(results[0]!.error!)
        qs = []
        const seenDelegates = new Set<string>()
        for (const r of results) for (const inbox of r.items) {
          for (const q of inbox.questions) { qs.push(q); nextHomes.set(q.id, r.server) }
          inbox.delegates.forEach(n => seenDelegates.add(n))
        }
        names = [...seenDelegates]
      } else {
        ({ questions: qs, delegates: names } = await fetchQuestionInbox({ status: f, decidedByToday: by, limit: 200 }))
      }
      // Cards addressed to another agent: never in the list above or the badge. A server from
      // before they existed, or one that is unreachable, simply has none.
      let others: Question[] = []
      if (!by) {
        if (everywhere) {
          const results = await fromEveryServer(servers, server =>
            fetchQuestionInbox({ status: f, audience: 'agents', limit: 200 }, server).then(r => r.questions))
          for (const r of results) for (const q of r.items) { others.push(q); nextHomes.set(q.id, r.server) }
        } else {
          others = await fetchQuestionInbox({ status: f, audience: 'agents', limit: 200 }).then(r => r.questions).catch(() => [])
        }
      }
      if (request.current !== current) return
      homes.current = nextHomes
      setWithAgents(groupByAddressee(others, q => q))
      setUnreachable(failed)
      setDelegates(names)
      if (!by && f === 'open') qs.sort((a, b) => Number(b.id === focus.current) - Number(a.id === focus.current)
        || Number(b.blocking) - Number(a.blocking) || a.created_at.localeCompare(b.created_at))
      setList(qs); setError(null)
    } catch (e) {
      if (request.current === current) setError(e instanceof Error ? e.message : String(e))
    }
  }
  function select(f: 'open' | 'answered', by: string | null = null) {
    setFilter(f); setDelegate(by); setList(null); void load(f, by)
  }
  usePolling(() => load(), 10000)
  useEffect(() => { setList(null); void load(filter, delegate, all) }, [all]) // eslint-disable-line react-hooks/exhaustive-deps

  const blocking = list?.filter(q => q.blocking).length ?? 0
  const sections = delegate ? [] : withAgents

  const card = (q: Question) => {
    const home = homes.current.get(q.id) ?? null
    const who = agentDisplay(home ? directories[home.id] ?? null : directory, q.agent_path, q.agent_name)
    return (
      <QuestionCard
        key={`${home?.id ?? ''}:${q.id}`}
        question={q}
        agentName={home ? `${who.name} · ${home.name}` : who.name}
        initials={who.initials}
        hue={who.hue}
        onChanged={() => load()}
        // The task screen reads the active server, so the button is only offered for its own tasks.
        onOpenTask={!home || home.id === getActiveInstanceId() ? taskId => navigation.navigate('TaskDetail', { taskId }) : undefined}
        onOverruled={reopened => {
          if (delegate) { void load(); return }
          focus.current = reopened.id
          select('open')
        }}
        onOpenChat={q.conversation_id ? () => {
          if (home) rememberChatServer(q.conversation_id!, home)
          navigation.navigate('Chat', { conversationId: q.conversation_id!, title: who.name, serverId: home?.id })
        } : undefined}
        // "Talk about this": the chat is on the server that holds the card.
        onOpenDiscussion={(conversation, server) => {
          const on = home ?? server
          if (on) rememberChatServer(conversation.id, on)
          void load()
          navigation.navigate('Chat', { conversationId: conversation.id, title: who.name, serverId: on?.id })
        }}
      />
    )
  }

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScreenHeader
        title="Questions"
        count={list && !delegate && filter === 'open' ? list.length : null}
        subtitle={delegate ? `Decided by ${delegate} today` : filter === 'open' && list?.length ? (blocking ? `${blocking} blocking an agent` : 'Agents waiting on your answer') : 'From your agents'}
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
          options={[{ value: 'open', label: 'Open' }, { value: 'answered', label: 'Answered' }]}
          onChange={v => select(v)}
        />
        {delegates.map(name => (
          <PillButton key={name} label={`Decided by ${name} today`} variant={name === delegate ? 'primary' : 'soft'}
            onPress={() => select('answered', name === delegate ? null : name)} />
        ))}
        {unreachable.length ? <Text style={styles.warn}>Couldn’t reach {unreachable.join(', ')}</Text> : null}
      </View>
      {error && !list ? <ErrorView message={error} onRetry={() => load()} />
        : !list ? <Loading />
        : !list.length && delegate ? <EmptyView icon="help-buoy-outline" title="No decisions today" message={`${delegate} hasn’t answered any questions today.`} />
        : !list.length && !sections.length ? <EmptyView icon="help-buoy-outline" title={filter === 'open' ? 'Nothing waiting' : 'No answers yet'} message={filter === 'open' ? 'When an agent needs a decision, it shows up here.' : 'Questions you answer show up here.'} />
        : (
          <ScrollView
            contentContainerStyle={styles.list}
            keyboardShouldPersistTaps="handled"
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false) }} tintColor={colors.muted} />}
          >
            {list.length ? list.map(card) : (
              <Text style={styles.none}>{filter === 'open' ? 'Nothing waiting on you.' : 'No answers yet.'}</Text>
            )}
            {sections.map(group => {
              const shown = openAgents.includes(group.name)
              const waiting = group.items.filter(q => q.status === 'open').length
              return (
                <View key={group.name} style={styles.group}>
                  <Pressable
                    style={styles.groupHead}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: shown }}
                    onPress={() => setOpenAgents(names => shown ? names.filter(n => n !== group.name) : [...names, group.name])}
                  >
                    <Icon name={shown ? 'chevron-down' : 'chevron-forward'} size={16} />
                    <Text style={styles.groupTitle}>With {group.name}</Text>
                    <Text style={styles.groupCount}>{group.items.length}</Text>
                    <Text style={styles.groupNote} numberOfLines={1}>{waiting ? 'not waiting on you' : 'answered'}</Text>
                  </Pressable>
                  {shown ? group.items.map(card) : null}
                </View>
              )
            })}
          </ScrollView>
        )}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  seg: { paddingHorizontal: space.lg, paddingBottom: space.sm, gap: space.sm },
  warn: { color: colors.warning, fontSize: 13 },
  list: { padding: space.lg, gap: space.md, paddingBottom: 48 },
  none: { color: colors.muted, fontSize: 15, textAlign: 'center', paddingVertical: space.lg },
  group: { gap: space.md, marginTop: space.sm },
  groupHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm, backgroundColor: colors.surface2, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.md },
  groupTitle: { color: colors.text, fontSize: 15, fontWeight: '700' },
  groupCount: { color: colors.muted, fontSize: 14, fontWeight: '700' },
  groupNote: { color: colors.muted2, fontSize: 13, marginLeft: 'auto', flexShrink: 1 },
})
