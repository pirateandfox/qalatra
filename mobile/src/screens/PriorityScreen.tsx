import { useCallback } from 'react'
import { RefreshControl, ScrollView, StyleSheet } from 'react-native'
import { useFocusEffect, useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { fetchTasks, today, type Task, type TaskData } from '@qalatra/shared'
import type { TaskStackParamList } from '../navigation/types'
import { useLoader } from '../lib/useLoader'
import { TaskGroups, TaskScreenFrame } from '../components/TaskListView'
import { Loading, ErrorView, EmptyView } from '../components/ui'
import { colors } from '../theme'

type Nav = NativeStackNavigationProp<TaskStackParamList>

const SECTIONS: { key: keyof TaskData; label: string; dot?: string }[] = [
  { key: 'inbox', label: 'Inbox', dot: colors.accent },
  { key: 'overdue', label: 'Overdue', dot: colors.danger },
  { key: 'dueToday', label: 'Due today', dot: colors.warning },
  { key: 'active', label: 'Active' },
  { key: 'wakingUp', label: 'Waking up' },
  { key: 'events', label: 'Events' },
  { key: 'reminders', label: 'Reminders' },
  { key: 'doneToday', label: 'Done today', dot: colors.success },
]

function todayLabel(): string {
  return new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
}

export function PriorityScreen() {
  const navigation = useNavigation<Nav>()
  const { data, loading, refreshing, error, reload, refresh } = useLoader(() => fetchTasks(today()))
  useFocusEffect(useCallback(() => { void reload() }, [reload]))

  const groups = SECTIONS
    .map(s => ({ key: s.key, label: s.label, dot: s.dot, tasks: (data?.[s.key] as Task[] | undefined) ?? [] }))
    .filter(s => s.tasks.length)
  const open = groups.filter(g => g.key !== 'doneToday' && g.key !== 'events').reduce((n, g) => n + g.tasks.length, 0)
  const done = data?.doneToday?.length ?? 0

  return (
    <TaskScreenFrame
      title="Today"
      subtitle={data ? `${todayLabel()} · ${open} to do${done ? ` · ${done} done` : ''}` : todayLabel()}
    >
      {loading ? <Loading />
        : error ? <ErrorView message={error} onRetry={reload} />
        : !groups.length ? <EmptyView title="All clear" message="Nothing for today. Tap + to capture a task." />
        : (
          <ScrollView style={styles.flex} contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.muted} />}>
            <TaskGroups groups={groups} onOpen={id => navigation.navigate('TaskDetail', { taskId: id })} onChanged={reload} />
          </ScrollView>
        )}
    </TaskScreenFrame>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingBottom: 48 },
})
