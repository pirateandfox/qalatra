import { useCallback, useState } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useFocusEffect, useNavigation } from '@react-navigation/native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { listHabits, logHabit, today, unlogHabit, type Habit, type HabitWeekDay } from '@qalatra/shared'
import { useLoader } from '../lib/useLoader'
import { EmptyView, ErrorView, Icon, IconButton, Loading, ScreenHeader } from '../components/ui'
import { colors, radius, space } from '../theme'

export function HabitsScreen() {
  const { data, loading, refreshing, error, reload, refresh } = useLoader(() => listHabits(today()))
  useFocusEffect(useCallback(() => { void reload() }, [reload]))
  const [busy, setBusy] = useState(false)
  const navigation = useNavigation()

  async function act(fn: () => Promise<unknown>) {
    setBusy(true)
    try {
      await fn()
      await reload()
    } catch (err) {
      Alert.alert('Error', err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const habits = data ?? []
  const done = habits.filter(h => h.today_log?.status === 'done').length
  const due = habits.filter(h => h.week.some(d => d.date === today() && d.due)).length || habits.length

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.back}><IconButton name="chevron-back" onPress={() => navigation.goBack()} accessibilityLabel="Back" /></View>
      <ScreenHeader title="Habits" subtitle={data ? `${done} of ${due} done${due - done > 0 ? ` · ${due - done} to go` : ''}` : null} />
      {loading ? <Loading /> : error ? <ErrorView message={error} onRetry={reload} /> : !habits.length ? <EmptyView icon="repeat-outline" message="No habits yet. Add them on the desktop app." /> : (
        <ScrollView contentContainerStyle={styles.list} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.muted} />}>
          {habits.map(h => <HabitCard key={h.id} habit={h} busy={busy} onAct={act} />)}
        </ScrollView>
      )}
    </SafeAreaView>
  )
}

function HabitCard({ habit, busy, onAct }: { habit: Habit; busy: boolean; onAct: (fn: () => Promise<unknown>) => void }) {
  const done = habit.today_log?.status === 'done'
  const skipped = habit.today_log?.status === 'skipped'
  const d = today()
  // Consecutive due days done this week, counting back from yesterday (today can still be done).
  let streak = 0
  for (const day of habit.week.slice().reverse()) {
    if (day.date === d || !day.due) continue
    if (day.log?.status !== 'done') break
    streak++
  }
  return (
    <View style={[styles.card, done && styles.cardDone]}>
      <View style={styles.cardTop}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.title, done && styles.titleDone]}>{habit.title}</Text>
          {habit.description ? <Text style={styles.desc}>{habit.description}</Text> : null}
        </View>
        <Pressable
          disabled={busy}
          hitSlop={8}
          accessibilityLabel={done ? 'Mark not done' : 'Mark done'}
          onPress={() => onAct(() => (done ? unlogHabit(habit.id, d) : logHabit(habit.id, d, 'done', null)))}
          style={[styles.check, done && styles.checkOn, busy && styles.dim]}
        >
          <Icon name="checkmark" size={22} color={done ? '#fff' : colors.muted2} />
        </Pressable>
      </View>
      <View style={styles.week}>
        {habit.week.map((day, i) => <DayChip key={day.date ?? i} day={day} isToday={day.date === d} />)}
      </View>
      <View style={styles.footerRow}>
        <Text style={styles.meta}>{streak > 0 ? `${streak} day streak` : done ? 'Done today' : skipped ? 'Skipped today' : 'Not done yet today'}</Text>
        {!done ? (
          <Pressable disabled={busy} onPress={() => onAct(() => (skipped ? unlogHabit(habit.id, d) : logHabit(habit.id, d, 'skipped', null)))}>
            <Text style={styles.skip}>{skipped ? 'Undo skip' : 'Skip today'}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  )
}

function DayChip({ day, isToday }: { day: HabitWeekDay; isToday: boolean }) {
  const status = day.log?.status
  const letter = day.date ? new Date(day.date + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'narrow' }) : ''
  const bg = status === 'done' ? colors.success : status === 'skipped' ? colors.surface2 : day.due ? colors.surface2 : 'transparent'
  const fg = status === 'done' ? '#06281d' : day.due ? colors.muted : colors.muted2
  return (
    <View style={[styles.day, { backgroundColor: bg }, isToday && styles.dayToday]}>
      <Text style={[styles.dayText, { color: fg }]}>{status === 'skipped' ? '–' : letter}</Text>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  back: { paddingHorizontal: space.lg, paddingTop: space.xs },
  list: { padding: space.lg, gap: space.md, paddingBottom: 48 },
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.lg },
  cardDone: { backgroundColor: '#17231f' },
  cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md },
  title: { color: colors.text, fontSize: 17, fontWeight: '700' },
  titleDone: { color: colors.textDim },
  desc: { color: colors.muted, fontSize: 14, marginTop: 2 },
  check: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.surface2, alignItems: 'center', justifyContent: 'center' },
  checkOn: { backgroundColor: colors.success },
  week: { flexDirection: 'row', gap: 6, marginTop: space.md },
  day: { flex: 1, height: 30, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  dayToday: { borderWidth: 1.5, borderColor: colors.accent },
  dayText: { fontSize: 12, fontWeight: '700' },
  footerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: space.md },
  meta: { color: colors.muted2, fontSize: 13 },
  skip: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  dim: { opacity: 0.5 },
})
