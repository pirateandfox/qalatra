import { useEffect, useState } from 'react'
import { Keyboard, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { onOverrideAnswered, type Question } from '@qalatra/shared'
import { colors, radius, space } from '../theme'
import { Icon } from './ui'
import { OverrideReasonButtons } from './OverrideReasonButtons'

const IDLE_MS = 60_000
const SAVED_MS = 6_000
/** Clears the tab bar, which sits above the bottom inset. */
const TAB_BAR = 56

/**
 * The strip that follows an answer that went against the agent (an edit, a "no", a non-recommended
 * option). The list drops a card the moment it is answered, so this is where the one-tap reason is
 * offered without holding up the next card. Mounted once over the app; it leaves on its own.
 */
export function JustAnsweredReason() {
  const insets = useSafeAreaInsets()
  const [shown, setShown] = useState<{ question: Question; until: number } | null>(null)
  const [keyboard, setKeyboard] = useState(0)

  useEffect(() => onOverrideAnswered(question => setShown({ question, until: Date.now() + IDLE_MS })), [])
  useEffect(() => {
    if (!shown) return
    const timer = setTimeout(() => setShown(null), Math.max(0, shown.until - Date.now()))
    return () => clearTimeout(timer)
  }, [shown])
  useEffect(() => {
    const show = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', e => setKeyboard(e.endCoordinates.height))
    const hide = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', () => setKeyboard(0))
    return () => { show.remove(); hide.remove() }
  }, [])

  if (!shown) return null
  const q = shown.question
  const answered = q.answer?.labels?.join(', ')
  return (
    <View pointerEvents="box-none" style={[styles.host, { bottom: keyboard ? keyboard + space.sm : insets.bottom + TAB_BAR + space.sm }]}>
      <View style={styles.strip} accessibilityLiveRegion="polite">
        <View style={styles.head}>
          <Text style={styles.title} numberOfLines={1}>{answered ? `${answered}: ` : ''}{q.title}</Text>
          <Pressable onPress={() => setShown(null)} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close">
            <Icon name="close" size={18} color={colors.muted} />
          </Pressable>
        </View>
        <OverrideReasonButtons
          key={`${q.id}:${q.revision ?? 1}`}
          question={q}
          onSaved={saved => setShown({ question: saved, until: Date.now() + (saved.override_reason ? SAVED_MS : IDLE_MS) })}
        />
        {q.override_reason ? <Text style={styles.saved}>Saved. You can change it here or on the answered card.</Text> : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  host: { position: 'absolute', left: space.md, right: space.md },
  strip: {
    backgroundColor: colors.surface2, borderRadius: radius.lg, padding: space.md, gap: space.sm,
    borderWidth: 1, borderColor: colors.borderStrong,
    shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 12, shadowOffset: { width: 0, height: 6 }, elevation: 8,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  title: { flex: 1, color: colors.text, fontSize: 14, fontWeight: '700' },
  saved: { color: colors.muted, fontSize: 12 },
})
