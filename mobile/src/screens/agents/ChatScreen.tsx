import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ActionSheetIOS, Alert, FlatList, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View,
  type NativeScrollEvent, type NativeSyntheticEvent,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { NativeStackScreenProps } from '@react-navigation/native-stack'
import {
  answerConversationPrompt, closeConversation, fetchConversationChat, fetchConversationQuestions, pauseConversation,
  reopenConversation, sendConversationMessage,
  type ChatItem, type ConversationChat, type Question,
} from '@qalatra/shared'
import type { TaskStackParamList } from '../../navigation/types'
import { Avatar, Badge, ErrorView, Icon, IconButton, Loading, PillButton } from '../../components/ui'
import { ChatMarkdown } from '../../components/ChatMarkdown'
import { QuestionCard } from '../../components/QuestionCard'
import { agentDisplay, CHAT_STATE, relativeTime, useAgentDirectory, useNow, usePolling } from '../../lib/agentWorkspace'
import { buildRows, mergeTranscriptItems, type ChatRowData } from '../../lib/chatRows'
import { rememberChatServer, serverById } from '../../lib/servers'
import { colors, radius, space } from '../../theme'

type Props = NativeStackScreenProps<TaskStackParamList, 'Chat'>

type Row = ChatRowData

/** Further than this from the newest message, the reader is reading back and gets "Latest". */
const AT_BOTTOM_PX = 120
/**
 * The list is inverted, so offset 0 is the newest message. New rows leave a reader who scrolled
 * up where they are, and a reader within 80 px of the newest message is taken back to it.
 */
const KEEP_POSITION = { minIndexForVisible: 0, autoscrollToTopThreshold: 80 }

const rowKey = (r: Row) => r.key
const renderRow = ({ item: row }: { item: Row }) => row.type === 'pending'
  ? <UserBubble text={row.text} pending />
  : <ChatRow item={row.item} />

/** One conversation: the transcript, the agent's open questions, and a composer. */
export function ChatScreen({ route, navigation }: Props) {
  const { conversationId, serverId } = route.params
  const server = serverById(serverId)
  // Listed from All servers: every call for this chat goes to the server that runs it.
  // Set during render, before the first load, so no request reaches the wrong server.
  if (server) rememberChatServer(conversationId, server)
  const insets = useSafeAreaInsets()
  const { directory } = useAgentDirectory(server)
  const [chat, setChat] = useState<ConversationChat | null>(null)
  const [questions, setQuestions] = useState<Question[]>([])
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const listRef = useRef<FlatList<Row>>(null)
  // The transcript as shown: each poll's window folded into what is already on screen.
  const [items, setItems] = useState<ChatItem[]>([])
  const sessionRef = useRef<string | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const atBottomRef = useRef(true)

  const load = useCallback(async () => {
    try {
      const next = await fetchConversationChat(conversationId, { limit: 80 })
      const sessionChanged = sessionRef.current !== next.transcript.session_id
      sessionRef.current = next.transcript.session_id
      setItems(prev => mergeTranscriptItems(prev, next.transcript, sessionChanged))
      setChat(next)
      setError(null)
      fetchConversationQuestions(conversationId, { sessionId: next.conversation.session_id })
        .then(qs => setQuestions(qs.filter(q => q.status === 'open')))
        .catch(() => {})
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [conversationId])
  usePolling(load, 3000)

  const conv = chat?.conversation
  const who = agentDisplay(directory, conv?.agent_path ?? '', null)
  const st = conv ? CHAT_STATE[conv.state] ?? CHAT_STATE.paused : null

  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <View style={styles.headerTitle}>
          <Avatar initials={who.initials} hue={who.hue} size={28} />
          <View style={{ flexShrink: 1 }}>
            <Text style={styles.headerName} numberOfLines={1}>{conv?.title || route.params.title || who.name}</Text>
            <Text style={[styles.headerState, st ? { color: st.color } : null]} numberOfLines={1}>{conv ? `${who.name} · ${st?.label}` : ''}</Text>
          </View>
        </View>
      ),
      headerRight: () => conv ? <IconButton name="ellipsis-horizontal" onPress={menu} accessibilityLabel="Chat actions" /> : null,
    })
  })

  function menu() {
    if (!conv) return
    const items: { label: string; run: () => Promise<unknown>; destructive?: boolean }[] = conv.status === 'closed'
      ? [{ label: 'Reopen chat', run: () => reopenConversation(conv.id) }]
      : [
          ...(conv.state !== 'paused' ? [{ label: 'Pause', run: () => pauseConversation(conv.id) }] : []),
          { label: 'Close chat', run: () => closeConversation(conv.id), destructive: true },
        ]
    const go = (i: number) => { const it = items[i]; if (it) void it.run().then(load).catch(e => Alert.alert('Could not do that', String(e))) }
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        { options: [...items.map(i => i.label), 'Cancel'], cancelButtonIndex: items.length, destructiveButtonIndex: items.findIndex(i => i.destructive) },
        go,
      )
    } else {
      Alert.alert('Chat', undefined, [...items.map((it, i) => ({ text: it.label, onPress: () => go(i), style: it.destructive ? 'destructive' as const : 'default' as const })), { text: 'Cancel', style: 'cancel' }])
    }
  }

  async function send() {
    const text = draft.trim()
    if (!text || sending || !conv) return
    setSending(true); setSendError(null)
    try {
      await sendConversationMessage(conv.id, text)
      setDraft('')
      await load()
      jumpToLatest()
    } catch (e) {
      setSendError(e instanceof Error ? e.message : String(e))
    } finally {
      setSending(false)
    }
  }

  function jumpToLatest() {
    listRef.current?.scrollToOffset({ offset: 0, animated: true })
  }

  const onScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const near = e.nativeEvent.contentOffset.y < AT_BOTTOM_PX
    if (near !== atBottomRef.current) { atBottomRef.current = near; setAtBottom(near) }
  }, [])

  const pending = chat?.pending
  const rows = useMemo(() => buildRows(items, pending ?? []), [items, pending])

  if (error && !chat) return <ErrorView message={error} onRetry={load} />
  if (!chat || !conv) return <Loading />

  const working = conv.state === 'working' || conv.turn_open
  const hasEarlier = (items[0]?.index ?? chat.transcript.start) > 0

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={insets.top + 44}>
      <View style={styles.listWrap}>
      {/* Inverted: the newest row is first and drawn at the bottom, so the chat opens on it with
          no scrolling. The header is therefore the block under the newest message, and the footer
          the line above the oldest. */}
      <FlatList
        ref={listRef}
        data={rows}
        inverted
        keyExtractor={rowKey}
        contentContainerStyle={styles.list}
        maintainVisibleContentPosition={KEEP_POSITION}
        onScroll={onScroll}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        ListFooterComponent={
          hasEarlier ? <Text style={styles.earlier}>Earlier messages are on the desktop app</Text> : undefined
        }
        ListHeaderComponent={
          <View style={{ gap: space.md, marginBottom: space.sm }}>
            {questions.map(q => (
              <QuestionCard key={q.id} question={q} agentName={who.name} initials={who.initials} hue={who.hue} onChanged={load} inConversationId={conversationId} />
            ))}
            {chat.live_question ? <LiveQuestion conversationId={conv.id} question={chat.live_question} onDone={load} /> : null}
            {chat.live_screen && !chat.live_question ? (
              <View style={styles.screenBox}>
                <Text style={styles.screenLabel}>The terminal is showing</Text>
                <Text style={styles.screenText} numberOfLines={14}>{chat.live_screen.text.trim()}</Text>
              </View>
            ) : null}
            {chat.last_problem ? <Text style={styles.problem}>{chat.last_problem.message}</Text> : null}
            {working ? (
              <View style={styles.typing}><Badge label={`${who.name} is working…`} color={colors.accent} soft={colors.accentSoft} /></View>
            ) : null}
          </View>
        }
        renderItem={renderRow}
      />
      {atBottom ? null : (
        <View style={styles.latest} pointerEvents="box-none">
          <PillButton label="Latest" icon="arrow-down" small onPress={jumpToLatest} accessibilityLabel="Jump to latest" style={styles.latestPill} />
        </View>
      )}
      </View>
      {conv.status === 'closed' ? (
        <View style={[styles.closedBar, { paddingBottom: insets.bottom + space.sm }]}>
          <Text style={styles.closedText}>This chat is closed.</Text>
          <PillButton label="Reopen" small onPress={() => void reopenConversation(conv.id).then(load)} />
        </View>
      ) : (
        <View style={[styles.composer, { paddingBottom: Math.max(insets.bottom, space.sm) }]}>
          {sendError ? <Text style={styles.problem}>{sendError}</Text> : null}
          <View style={styles.composerRow}>
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder={`Message ${who.name}`}
              placeholderTextColor={colors.muted2}
              multiline
              style={styles.composerInput}
            />
            <Pressable
              onPress={send}
              disabled={!draft.trim() || sending}
              style={[styles.sendBtn, (!draft.trim() || sending) && { opacity: 0.4 }]}
              accessibilityLabel="Send"
            >
              <Icon name="arrow-up" size={20} color="#fff" />
            </Pressable>
          </View>
        </View>
      )}
    </KeyboardAvoidingView>
  )
}

/** Memoized: an unchanged item keeps its object between polls, so its markdown is not parsed again. */
const ChatRow = memo(function ChatRow({ item }: { item: ChatItem }) {
  const [open, setOpen] = useState(false)
  if (item.kind === 'compact') return <Text style={styles.earlier}>Conversation compacted</Text>
  if (item.kind !== 'tools') {
    return item.kind === 'user'
      ? <UserBubble text={item.text} at={item.at} />
      : <View style={styles.assistant}><ChatMarkdown text={item.text} /></View>
  }
  const failed = item.calls.some(c => c.ok === false)
  return (
    <Pressable onPress={() => setOpen(o => !o)} style={styles.tools}>
      <View style={styles.toolsHead}>
        <Icon name={failed ? 'alert-circle-outline' : 'construct-outline'} size={14} color={failed ? colors.danger : colors.muted2} />
        <Text style={styles.toolsText}>{item.calls.length === 1 ? item.calls[0].summary || item.calls[0].name : `Used ${item.calls.length} tools`}</Text>
        {item.calls.length > 1 ? <Icon name={open ? 'chevron-up' : 'chevron-down'} size={14} color={colors.muted2} /> : null}
      </View>
      {open && item.calls.length > 1 ? item.calls.map((c, i) => (
        <Text key={i} style={styles.toolLine} numberOfLines={2}>{c.ok === false ? '✕ ' : ''}{c.summary || c.name}</Text>
      )) : null}
    </Pressable>
  )
})

const UserBubble = memo(function UserBubble({ text, at, pending }: { text: string; at?: string | null; pending?: boolean }) {
  useNow() // the age under the bubble ("2m") keeps moving though the row no longer renders per poll
  return (
    <View style={styles.userWrap}>
      <View style={[styles.userBubble, pending && { opacity: 0.6 }]}>
        <Text style={styles.userText}>{text}</Text>
      </View>
      <Text style={styles.userMeta}>{pending ? 'Sending…' : relativeTime(at ?? null)}</Text>
    </View>
  )
})

function LiveQuestion({ conversationId, question, onDone }: { conversationId: string; question: NonNullable<ConversationChat['live_question']>; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const q = question.questions[0]
  if (!q) return null
  async function choose(i: number) {
    setBusy(true)
    try { await answerConversationPrompt(conversationId, question.id, question.questions.map((_, qi) => (qi === 0 ? { option: i } : { option: 0 }))); onDone() } finally { setBusy(false) }
  }
  return (
    <View style={styles.liveQ}>
      {q.header ? <Text style={styles.screenLabel}>{q.header}</Text> : null}
      <Text style={styles.liveQTitle}>{q.question}</Text>
      {q.options.map((o, i) => (
        <Pressable key={i} disabled={busy} onPress={() => void choose(i)} style={({ pressed }) => [styles.liveOpt, pressed && { backgroundColor: colors.accentSoft }]}>
          <Text style={styles.liveOptLabel}>{o.label}</Text>
          {o.description ? <Text style={styles.liveOptDesc}>{o.description}</Text> : null}
        </Pressable>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  listWrap: { flex: 1 },
  // The container is flipped with the list: paddingTop is the space above the composer, and
  // flex-end is the top of the screen, where a chat shorter than the screen starts.
  list: { padding: space.lg, gap: space.md, paddingTop: space.xl, flexGrow: 1, justifyContent: 'flex-end' },
  latest: { position: 'absolute', left: 0, right: 0, bottom: space.md, alignItems: 'center' },
  latestPill: { alignSelf: 'center', backgroundColor: colors.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.borderStrong },
  headerTitle: { flexDirection: 'row', alignItems: 'center', gap: space.sm, maxWidth: 240 },
  headerName: { color: colors.text, fontSize: 16, fontWeight: '700' },
  headerState: { color: colors.muted2, fontSize: 12 },
  earlier: { color: colors.muted2, fontSize: 13, textAlign: 'center' },
  assistant: { paddingRight: space.md },
  userWrap: { alignItems: 'flex-end' },
  userBubble: { backgroundColor: colors.accent, borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 14, paddingVertical: 10, maxWidth: '85%' },
  userText: { color: '#fff', fontSize: 16, lineHeight: 22 },
  userMeta: { color: colors.muted2, fontSize: 11, marginTop: 3, marginRight: 4 },
  tools: { alignSelf: 'flex-start', backgroundColor: colors.surface, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: 8, maxWidth: '100%' },
  toolsHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  toolsText: { color: colors.muted, fontSize: 13, flexShrink: 1 },
  toolLine: { color: colors.muted2, fontSize: 12, marginTop: 4, fontFamily: 'Menlo' },
  typing: { alignItems: 'flex-start' },
  problem: { color: colors.danger, fontSize: 13 },
  screenBox: { backgroundColor: colors.surface, borderRadius: radius.md, padding: space.md },
  screenLabel: { color: colors.muted, fontSize: 12, fontWeight: '700', marginBottom: 6 },
  screenText: { color: colors.textDim, fontFamily: 'Menlo', fontSize: 11, lineHeight: 15 },
  liveQ: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.lg, gap: space.sm },
  liveQTitle: { color: colors.text, fontSize: 16, fontWeight: '700' },
  liveOpt: { backgroundColor: colors.surface2, borderRadius: radius.md, padding: space.md },
  liveOptLabel: { color: colors.text, fontSize: 15, fontWeight: '600' },
  liveOptDesc: { color: colors.muted, fontSize: 13, marginTop: 2 },
  composer: { paddingHorizontal: space.md, paddingTop: space.sm, backgroundColor: colors.bg, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, gap: 4 },
  composerRow: { flexDirection: 'row', alignItems: 'flex-end', gap: space.sm },
  composerInput: { flex: 1, backgroundColor: colors.surface, color: colors.text, fontSize: 16, borderRadius: 22, paddingHorizontal: 16, paddingTop: 11, paddingBottom: 11, maxHeight: 140 },
  sendBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center', marginBottom: 2 },
  closedBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: space.lg, paddingTop: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  closedText: { color: colors.muted, fontSize: 14 },
})
