import { useState, type ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import {
  addresseeNote, answerQuestion, answerText, canDiscussQuestion, delegateBy, discussQuestion, incidentJobLog, incidentOutcome, isIncidentCard,
  markRevisionSeen, overruleQuestion,
  questionChangedSince, seenRevision, withdrawQuestion, type Conversation, type QalatraInstance, type Question,
} from '@qalatra/shared'
import { colors, radius, space } from '../theme'
import { Avatar, Badge, Icon, PillButton, SoftInput } from './ui'
import { relativeTime } from '../lib/agentWorkspace'
import { OverrideReasonButtons } from './OverrideReasonButtons'

/**
 * One question from an agent, answerable in place: pick options (single or multi), type an answer,
 * or approve a drafted message. Mirrors the desktop QuestionCard and MessageApprovalCard.
 */
interface CardProps {
  question: Question
  agentName: string
  initials: string
  hue: string
  onChanged?: () => void
  onOverruled?: (reopened: Question) => void
  onOpenChat?: () => void
  /** Opens the chat this card is discussed in ("Talk about this"); without it the button is not offered. */
  onOpenDiscussion?: (conversation: Conversation, server: QalatraInstance | null) => void
  /** The chat this card is shown inside, so a card being discussed there doesn't offer its own chat. */
  inConversationId?: string
  /** Opens a task: a failed-job card offers "Open the task" with it. */
  onOpenTask?: (taskId: string) => void
}

export function QuestionCard(props: CardProps) {
  // A failed job, raised by Qalatra itself: plain words and buttons that act.
  if (isIncidentCard(props.question)) return <IncidentCard key={props.question.revision ?? 1} {...props} />
  return <AgentQuestionCard {...props} />
}

/**
 * A card Qalatra raised because an agent job failed. Each button answers the card at once; the
 * log-like detail and the job log stay behind "Technical details". Mirrors the desktop IncidentCard.
 */
function IncidentCard({ question: q, agentName, initials, hue, onChanged, onOpenTask }: CardProps) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showDetails, setShowDetails] = useState(false)
  const [jobLog, setJobLog] = useState<string | null>(null)
  const open = q.status === 'open'
  const addressed = addresseeNote(q)

  async function press(id: string) {
    if (busy) return // one press, one answer
    setBusy(id); setError(null)
    try {
      await answerQuestion(q.id, { choices: [id], text: null, revision: q.revision ?? null })
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  async function toggleLog() {
    if (jobLog !== null) { setJobLog(null); return }
    try { setJobLog(await incidentJobLog(q.id, q.job_id!)) }
    catch { setJobLog('The job log is no longer available.') }
  }

  const openTask = q.task_id && onOpenTask ? <PillButton label="Open the task" onPress={() => onOpenTask(q.task_id!)} /> : null
  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <Avatar initials={initials} hue={hue} size={30} />
        <Text style={styles.agent} numberOfLines={1}>{agentName}</Text>
        <Text style={styles.age}>{relativeTime(q.created_at)}</Text>
      </View>
      <Text style={styles.title}>{q.title}</Text>
      {addressed ? <Text style={[styles.addressed, q.returned_at ? styles.addressedBack : null]}>{addressed}</Text> : null}
      {q.context ? <Text style={styles.context}>{q.context}</Text> : null}
      {open ? (
        <View style={styles.actions}>
          {q.options.filter(o => o.id !== 'dismiss').map((o, i) => (
            <PillButton key={o.id} label={busy === o.id ? 'Working…' : o.label} variant={i === 0 ? 'primary' : undefined} disabled={!!busy} onPress={() => void press(o.id)} />
          ))}
          {openTask}
          {q.options.some(o => o.id === 'dismiss')
            ? <PillButton label={busy === 'dismiss' ? 'Dismissing…' : 'Dismiss'} variant="ghost" disabled={!!busy} onPress={() => void press('dismiss')} />
            : null}
        </View>
      ) : (
        <>
          <View style={styles.answered}>
            <Icon name={q.status === 'answered' ? 'checkmark-circle' : 'remove-circle-outline'} size={16} color={q.status === 'answered' ? colors.success : colors.muted2} />
            <Text style={styles.answeredText}>{incidentOutcome(q)}</Text>
          </View>
          {openTask ? <View style={styles.actions}>{openTask}</View> : null}
        </>
      )}
      {q.details || q.job_id ? (
        <>
          <Pressable onPress={() => setShowDetails(v => !v)} accessibilityRole="button" style={styles.detailsToggle}>
            <Icon name={showDetails ? 'chevron-down' : 'chevron-forward'} size={14} color={colors.muted2} />
            <Text style={styles.detailsLabel}>Technical details</Text>
          </Pressable>
          {showDetails ? (
            <View style={styles.quote}>
              {q.details ? <Text style={styles.detailsText} selectable>{q.details}</Text> : null}
              {q.job_id ? (
                <View style={styles.actions}>
                  <PillButton label={jobLog !== null ? 'Hide job log' : 'View job log'} onPress={() => void toggleLog()} />
                </View>
              ) : null}
              {jobLog !== null ? <Text style={styles.detailsText} selectable>{jobLog.length > 6000 ? '…' + jobLog.slice(-6000) : jobLog}</Text> : null}
            </View>
          ) : null}
        </>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  )
}

function AgentQuestionCard({ question: q, agentName, initials, hue, onChanged, onOverruled, onOpenChat, onOpenDiscussion, inConversationId }: CardProps) {
  const [opening, setOpening] = useState(false)
  const linked = !!q.discussion_conversation_id
  const discussedHere = linked && q.discussion_conversation_id === inConversationId
  const canTalk = canDiscussQuestion(q) && !discussedHere && !!onOpenDiscussion

  // The card stays open: this only opens (or reopens) the chat about it.
  function talk() {
    if (opening || !onOpenDiscussion) return
    setOpening(true); setError(null)
    discussQuestion(q.id)
      .then(r => onOpenDiscussion(r.conversation, r.server))
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setOpening(false))
  }
  const talkButton = canTalk
    ? <PillButton label={opening ? 'Opening…' : linked ? 'Open discussion' : 'Talk about this'} disabled={opening} onPress={talk} />
    : null
  const [picks, setPicks] = useState<string[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const open = q.status === 'open'
  const multi = q.answer_type === 'multi_choice'
  const delegate = delegateBy(q)
  const previous = q.answer_history?.[0]
  const relay = q.answered_by?.startsWith('relay:') ? q.answered_by.slice(6) : null
  // Who the card is for, when that is (or was) another agent.
  const addressed = addresseeNote(q)

  async function overrule() {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const reopened = await overruleQuestion(q.id)
      if (onOverruled) onOverruled(reopened)
      else onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function submit(choices: string[], answerText: string | null) {
    if (busy) return
    setBusy(true); setError(null)
    try {
      // The revision shown: the server refuses the answer if the card has changed since.
      await answerQuestion(q.id, { choices, text: answerText, revision: q.revision ?? null })
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function withdraw() {
    if (busy) return
    setBusy(true); setError(null)
    try {
      await withdrawQuestion(q.id)
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function pick(id: string) {
    if (!multi) { setPicks([id]); return }
    setPicks(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id]))
  }

  return (
    <View style={[styles.card, open && q.blocking && styles.blocking]}>
      <View style={styles.head}>
        <Avatar initials={initials} hue={hue} size={30} />
        <Text style={styles.agent} numberOfLines={1}>{agentName}</Text>
        {q.blocking && open ? <Badge label="Blocking" color={colors.warning} soft={colors.warningSoft} /> : null}
        <Text style={styles.age}>{relativeTime(q.created_at)}</Text>
      </View>
      {open && linked ? (
        <View style={styles.discussion}>
          <Badge label={discussedHere ? 'You are discussing this card' : 'In discussion'} color={colors.accent} soft={colors.accentSoft} />
        </View>
      ) : null}
      <Text style={styles.title}>{q.title}</Text>
      {addressed ? <Text style={[styles.addressed, q.returned_at ? styles.addressedBack : null]}>{addressed}</Text> : null}
      {q.context ? <Text style={styles.context}>{q.context}</Text> : null}

      {previous ? (
        <View style={styles.quote}>
          <Text style={styles.quoteFrom}>You overruled {delegateBy(previous)}</Text>
          <Text style={styles.quoteText}>{answerText(previous.answer)}</Text>
          <Text style={styles.quoteText}>{previous.answer.delegate_reason}</Text>
          {open && previous.delivered_at ? <Text style={styles.quoteText}>The agent received this answer. Send your correction below.</Text> : null}
        </View>
      ) : null}
      {delegate && q.status === 'answered' ? (
        <View style={styles.approval}>
          <View style={styles.actions}>
            <Badge label={`Answered by ${delegate}`} color={colors.accent} soft={colors.accentSoft} />
            <PillButton label={busy ? 'Reopening…' : 'Overrule'} disabled={busy} onPress={() => void overrule()} />
          </View>
          <Text style={styles.optionLabel}>{answerText(q.answer)}</Text>
          <Text style={styles.context}>{q.answer?.delegate_reason}</Text>
        </View>
      ) : !open ? (
        <View style={styles.answered}>
          <Icon name={q.status === 'answered' ? 'checkmark-circle' : 'remove-circle-outline'} size={16} color={q.status === 'answered' ? colors.success : colors.muted2} />
          <Text style={styles.answeredText}>
            {relay ? `Answered by ${relay} for you\n` : ''}
            {q.status === 'withdrawn' ? 'Withdrawn' : answerText(q.answer) || 'Answered'}
            {relay && q.answer?.relayed_from ? `\n“${q.answer.relayed_from}”` : ''}
          </Text>
        </View>
      ) : q.answer_type === 'message_approval' && q.message ? (
        <ApprovalBody key={q.revision ?? 1} question={q} busy={busy} onAnswer={submit} extra={talkButton} />
      ) : (
        <>
          {q.options.length ? (
            <View style={styles.options}>
              {q.options.map(o => {
                const on = picks.includes(o.id)
                const rec = q.recommendation === o.id
                return (
                  <Pressable key={o.id} onPress={() => pick(o.id)} style={[styles.option, on && styles.optionOn]}>
                    <View style={[multi ? styles.box : styles.radio, on && styles.markOn]}>
                      {on ? <Icon name="checkmark" size={12} color="#fff" /> : null}
                    </View>
                    <View style={styles.optionBody}>
                      <Text style={styles.optionLabel}>{o.label}{rec ? <Text style={styles.rec}>  Recommended</Text> : null}</Text>
                      {o.description ? <Text style={styles.optionDesc}>{o.description}</Text> : null}
                    </View>
                  </Pressable>
                )
              })}
            </View>
          ) : null}
          <SoftInput
            value={text}
            onChangeText={setText}
            placeholder={q.options.length ? 'Add a note (optional)' : 'Your answer'}
            multiline
            style={styles.input}
          />
          <View style={styles.actions}>
            <PillButton
              label={busy ? 'Sending…' : previous ? 'Send correction' : 'Answer'}
              variant="primary"
              disabled={busy || (q.answer_type === 'free_text' ? !text.trim() : !picks.length && !text.trim())}
              onPress={() => void submit(q.answer_type === 'free_text' ? [] : picks, text.trim() || null)}
            />
            {onOpenChat && q.conversation_id ? <PillButton label="Open chat" onPress={onOpenChat} /> : null}
            {talkButton}
            <PillButton label="Withdraw" variant="ghost" disabled={busy} onPress={() => void withdraw()} />
          </View>
        </>
      )}
      {q.status === 'answered' && q.override_reason_allowed ? <OverrideReasonButtons question={q} onSaved={() => onChanged?.()} /> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  )
}

/**
 * Mounted with key={revision}: a new draft starts fresh, so the edit box holds the new draft. A
 * draft that changed since the person last saw it is hidden behind a notice until they ask for it.
 */
function ApprovalBody({ question: q, busy, onAnswer, extra }: {
  question: Question; busy: boolean; onAnswer: (choices: string[], text: string | null) => void; extra?: ReactNode
}) {
  const m = q.message!
  const revision = q.revision ?? 1
  const [changed, setChanged] = useState(() => {
    const unread = questionChangedSince(q, seenRevision(q.id))
    if (!unread) markRevisionSeen(q.id, revision)
    return unread
  })
  const [mode, setMode] = useState<'idle' | 'editing' | 'changes'>('idle')
  const [edited, setEdited] = useState(m.draft.body)
  const [changes, setChanges] = useState('')
  const verb = m.channel === 'slack' ? 'Post' : 'Send'
  const last = m.thread?.[m.thread.length - 1]
  return (
    <View style={styles.approval}>
      {last ? (
        <View style={styles.quote}>
          <Text style={styles.quoteFrom}>{last.from}{last.subject ? ` · ${last.subject}` : ''}</Text>
          <Text style={styles.quoteText} numberOfLines={6}>{last.text}</Text>
        </View>
      ) : null}
      <Text style={styles.draftLabel}>
        {m.channel === 'slack' ? 'Slack reply' : 'Email reply'}{m.draft.to ? ` to ${m.draft.to}` : ''}{q.revision && q.revision > 1 ? ` · draft ${q.revision}` : ''}
      </Text>
      {changed ? (
        <View style={styles.changed}>
          <Text style={styles.changedText}>This text changed since you last saw it. Read the new draft before you answer.</Text>
          <PillButton label="Show me the new text" onPress={() => { markRevisionSeen(q.id, revision); setChanged(false) }} />
          {extra}
        </View>
      ) : null}
      {changed ? null : mode === 'editing' ? (
        <SoftInput value={edited} onChangeText={setEdited} multiline style={styles.draftInput} />
      ) : (
        <View style={styles.draft}><Text style={styles.draftText}>{m.draft.body}</Text></View>
      )}
      {mode === 'changes' ? (
        <SoftInput value={changes} onChangeText={setChanges} multiline placeholder="What should change?" style={styles.input} />
      ) : null}
      {changed ? null : <View style={styles.actions}>
        <PillButton
          variant="primary"
          disabled={busy || (mode === 'editing' && !edited.trim()) || (mode === 'changes' && !changes.trim())}
          label={busy ? 'Sending…' : mode === 'editing' ? `${verb} my version` : mode === 'changes' ? 'Ask for a redraft' : verb}
          onPress={() => mode === 'editing' ? onAnswer(['send_edited'], edited.trim()) : mode === 'changes' ? onAnswer(['revise'], changes.trim()) : onAnswer(['send'], null)}
        />
        {mode === 'idle' ? (
          <>
            <PillButton label="Edit" onPress={() => setMode('editing')} />
            <PillButton label="Ask for changes" onPress={() => setMode('changes')} />
          </>
        ) : <PillButton label="Cancel" variant="ghost" onPress={() => setMode('idle')} />}
        {mode === 'idle' ? <PillButton label={m.channel === 'slack' ? "Don't post" : "Don't send"} variant="ghost" onPress={() => onAnswer(['dont_send'], null)} /> : null}
        {mode === 'idle' ? extra : null}
      </View>}
    </View>
  )
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.lg, gap: space.sm },
  blocking: { borderLeftWidth: 3, borderLeftColor: colors.warning },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  agent: { color: colors.muted, fontSize: 14, fontWeight: '700', flexShrink: 1 },
  age: { color: colors.muted2, fontSize: 13, marginLeft: 'auto' },
  title: { color: colors.text, fontSize: 17, fontWeight: '700', lineHeight: 23, marginTop: 2 },
  context: { color: colors.muted, fontSize: 15, lineHeight: 21 },
  addressed: { alignSelf: 'flex-start', color: colors.muted, fontSize: 13, lineHeight: 18, backgroundColor: colors.surface2, borderRadius: radius.md, paddingHorizontal: space.sm, paddingVertical: 4, overflow: 'hidden' },
  addressedBack: { color: colors.text, backgroundColor: colors.warningSoft },
  options: { gap: space.sm, marginTop: space.xs },
  option: { flexDirection: 'row', gap: space.md, padding: space.md, borderRadius: radius.md, backgroundColor: colors.surface2 },
  optionOn: { backgroundColor: colors.accentSoft },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 1.8, borderColor: colors.muted2, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  box: { width: 20, height: 20, borderRadius: 6, borderWidth: 1.8, borderColor: colors.muted2, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  markOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  optionBody: { flex: 1 },
  optionLabel: { color: colors.text, fontSize: 15, fontWeight: '600' },
  rec: { color: colors.success, fontSize: 12, fontWeight: '700' },
  optionDesc: { color: colors.muted, fontSize: 14, marginTop: 2, lineHeight: 19 },
  input: { minHeight: 56, marginTop: space.xs },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, marginTop: space.xs },
  answered: { flexDirection: 'row', gap: space.sm, alignItems: 'center' },
  answeredText: { color: colors.muted, fontSize: 14, flex: 1 },
  error: { color: colors.danger, fontSize: 13 },
  approval: { gap: space.sm },
  quote: { backgroundColor: colors.surface2, borderRadius: radius.md, padding: space.md },
  quoteFrom: { color: colors.muted, fontSize: 13, fontWeight: '700', marginBottom: 4 },
  quoteText: { color: colors.textDim, fontSize: 14, lineHeight: 20 },
  draftLabel: { color: colors.muted, fontSize: 13, fontWeight: '700', marginTop: space.xs },
  draft: { backgroundColor: colors.accentSoft, borderRadius: radius.md, padding: space.md },
  draftText: { color: colors.text, fontSize: 15, lineHeight: 21 },
  draftInput: { minHeight: 140 },
  discussion: { flexDirection: 'row' },
  detailsToggle: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', paddingVertical: 4 },
  detailsLabel: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  detailsText: { color: colors.textDim, fontSize: 13, lineHeight: 18 },
  changed: { backgroundColor: colors.warningSoft, borderRadius: radius.md, padding: space.md, gap: space.sm, alignItems: 'flex-start' },
  changedText: { color: colors.text, fontSize: 14, lineHeight: 20 },
})
