import { useCallback, type ReactNode } from 'react'
import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useFocusEffect, useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import type { Task } from '@qalatra/shared'
import type { TaskStackParamList } from '../navigation/types'
import { useLoader } from '../lib/useLoader'
import { ctxColor, ctxLabel, useContexts } from '../lib/contexts'
import { TaskRow } from './TaskRow'
import { Loading, ErrorView, EmptyView, IconButton, ListGroup, ScreenHeader, SectionLabel, type IconName } from './ui'
import { colors, space } from '../theme'

type Nav = NativeStackNavigationProp<TaskStackParamList>

export interface TaskGroup { key: string; label: string; dot?: string; tasks: Task[] }

/** A titled task screen: bold header, then tasks in grouped cards. */
export function TaskListView({ title, subtitle, loader, emptyMessage, emptyIcon, groupByContext, showBack }: {
  title: string
  subtitle?: (tasks: Task[]) => string | null
  loader: () => Promise<Task[]>
  emptyMessage: string
  emptyIcon?: IconName
  groupByContext?: boolean
  showBack?: boolean
}) {
  const navigation = useNavigation<Nav>()
  const contexts = useContexts()
  const { data, loading, refreshing, error, reload, refresh } = useLoader(loader)
  useFocusEffect(useCallback(() => { void reload() }, [reload]))
  const tasks = data ?? []

  let groups: TaskGroup[] = [{ key: 'all', label: '', tasks }]
  if (groupByContext) {
    const by = new Map<string, Task[]>()
    for (const t of tasks) {
      const k = t.context ?? ''
      by.set(k, [...(by.get(k) ?? []), t])
    }
    groups = [...by.entries()].map(([k, list]) => ({
      key: k || 'none',
      label: ctxLabel(contexts, k) ?? 'No context',
      dot: ctxColor(contexts, k || null),
      tasks: list,
    }))
  }

  return (
    <TaskScreenFrame
      title={title}
      count={data ? tasks.length : null}
      subtitle={data && subtitle ? subtitle(tasks) : null}
      showBack={showBack}
    >
      {loading ? <Loading />
        : error ? <ErrorView message={error} onRetry={reload} />
        : !tasks.length ? <EmptyView message={emptyMessage} icon={emptyIcon} />
        : (
          <ScrollView
            style={styles.flex}
            contentContainerStyle={styles.content}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.muted} />}
          >
            <TaskGroups groups={groups} onOpen={id => navigation.navigate('TaskDetail', { taskId: id })} onChanged={reload} />
          </ScrollView>
        )}
    </TaskScreenFrame>
  )
}

export function TaskGroups({ groups, onOpen, onChanged }: { groups: TaskGroup[]; onOpen: (id: string) => void; onChanged?: () => void }) {
  return (
    <>
      {groups.filter(g => g.tasks.length).map((g, gi) => (
        <View key={g.key}>
          {g.label ? <SectionLabel label={g.label} count={g.tasks.length} dot={g.dot} style={gi === 0 ? styles.firstSection : null} /> : <View style={styles.gap} />}
          <ListGroup>
            {g.tasks.map((t, i) => (
              <TaskRow key={t.id} task={t} last={i === g.tasks.length - 1} onPress={() => onOpen(t.id)} onChanged={onChanged} />
            ))}
          </ListGroup>
        </View>
      ))}
    </>
  )
}

/** Safe-area frame + header shared by every task list screen. The + opens a new task. */
export function TaskScreenFrame({ title, count, subtitle, showBack, children }: {
  title: string; count?: number | null; subtitle?: string | null; showBack?: boolean; children: ReactNode
}) {
  const navigation = useNavigation<Nav>()
  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      {showBack ? (
        <View style={styles.backRow}>
          <IconButton name="chevron-back" onPress={() => navigation.goBack()} accessibilityLabel="Back" />
        </View>
      ) : null}
      <ScreenHeader
        title={title}
        count={count}
        subtitle={subtitle}
        action={<IconButton name="add" size={22} color="#fff" tint={colors.accent} onPress={() => navigation.navigate('CreateTask')} accessibilityLabel="New task" />}
      />
      {children}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  flex: { flex: 1 },
  content: { paddingBottom: 48 },
  firstSection: { marginTop: space.md },
  gap: { height: space.md },
  backRow: { paddingHorizontal: space.lg, paddingTop: space.xs },
})
