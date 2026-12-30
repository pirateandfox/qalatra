import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { OVERRIDE_REASONS, setQuestionReason, type OverrideReason, type Question } from '@qalatra/shared'
import { colors, space } from '../theme'

/**
 * Why the owner edited, declined or overrode a card: four one-tap buttons, shown only when the
 * server says the answer went against the agent (`override_reason_allowed`). Optional; tapping the
 * selected one clears it. Saving never re-sends the answer to the agent. Mirrors the desktop one.
 */
export function OverrideReasonButtons({ question: q, onSaved }: {
  question: Question
  /** The question as stored after a save. */
  onSaved?: (question: Question) => void
}) {
  // What was last tapped here, until the list brings back the stored value.
  const [local, setLocal] = useState<{ value: OverrideReason | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const value = local ? local.value : q.override_reason ?? null

  async function pick(id: OverrideReason) {
    if (busy) return
    const next = value === id ? null : id
    const before = local
    setLocal({ value: next }); setBusy(true); setError(null)
    try {
      onSaved?.(await setQuestionReason(q.id, next, q.revision))
    } catch (e) {
      setLocal(before)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={styles.wrap}>
      <View style={styles.row} accessibilityLabel="Why did you change it? (optional)">
        <Text style={styles.label}>Why?</Text>
        {OVERRIDE_REASONS.map(r => {
          const on = value === r.id
          return (
            <Pressable
              key={r.id}
              onPress={() => void pick(r.id)}
              disabled={busy}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityState={{ selected: on, disabled: busy }}
              style={[styles.btn, on && styles.btnOn]}
            >
              <Text style={[styles.btnText, on && styles.btnTextOn]}>{r.label}</Text>
            </Pressable>
          )
        })}
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: space.xs },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm },
  label: { color: colors.muted, fontSize: 13 },
  btn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: 1, borderColor: colors.border },
  btnOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  btnText: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  btnTextOn: { color: '#fff' },
  error: { color: colors.danger, fontSize: 13 },
})
