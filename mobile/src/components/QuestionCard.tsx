import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { answerQuestion, answerText, delegateBy, overruleQuestion, withdrawQuestion, type Question } from '@qalatra/shared'
import { colors, radius, space } from '../theme'
import { Avatar, Badge, Icon, PillButton, SoftInput } from './ui'
import { relativeTime } from '../lib/agentWorkspace'
import { OverrideReasonButtons } from './OverrideReasonButtons'

/**
 * One question from an agent, answerable in place: pick options (single or multi), type an answer,
 * or approve a drafted message. Mirrors the desktop QuestionCard and MessageApprovalCard.
 */
export function QuestionCard({ question: q, agentName, initials, hue, onChanged, onOverruled, onOpenChat }: {
  question: Question
  agentName: string
  initials: string
  hue: string
  onChanged?: () => void
  onOverruled?: (reopened: Question) => void
  onOpenChat?: () => void
}) {
  const [picks, setPicks] = useState<string[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const open = q.status === 'open'
  const multi = q.answer_type === 'multi_choice'
  const delegate = delegateBy(q)
  const previous = q.answer_history?.[0]
  const relay = q.answered_by?.startsWith('relay:') ? q.answered_by.slice(6) : null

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
      await answerQuestion(q.id, { choices, text: answerText })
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
      <Text style={styles.title}>{q.title}</Text>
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
        <ApprovalBody question={q} busy={busy} onAnswer={submit} />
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
            <PillButton label="Withdraw" variant="ghost" disabled={busy} onPress={() => void withdraw()} />
          </View>
        </>
      )}
      {q.status === 'answered' && q.override_reason_allowed ? <OverrideReasonButtons question={q} onSaved={() => onChanged?.()} /> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  )
}

function ApprovalBody({ question: q, busy, onAnswer }: { question: Question; busy: boolean; onAnswer: (choices: string[], text: string | null) => void }) {
  const m = q.message!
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
      {mode === 'editing' ? (
        <SoftInput value={edited} onChangeText={setEdited} multiline style={styles.draftInput} />
      ) : (
        <View style={styles.draft}><Text style={styles.draftText}>{m.draft.body}</Text></View>
      )}
      {mode === 'changes' ? (
        <SoftInput value={changes} onChangeText={setChanges} multiline placeholder="What should change?" style={styles.input} />
      ) : null}
      <View style={styles.actions}>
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
      </View>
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
})
