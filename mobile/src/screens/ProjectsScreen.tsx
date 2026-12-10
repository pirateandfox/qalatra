import { useCallback } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useFocusEffect, useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp, NativeStackScreenProps } from '@react-navigation/native-stack'
import { fetchProjectDetail, fetchProjectSummaries, type ProjectSummary } from '@qalatra/shared'
import type { TaskStackParamList } from '../navigation/types'
import { useLoader } from '../lib/useLoader'
import { ctxColor, ctxLabel, useContexts } from '../lib/contexts'
import { EmptyView, ErrorView, Icon, IconButton, Loading, ScreenHeader, SectionLabel } from '../components/ui'
import { TaskGroups } from '../components/TaskListView'
import { colors, radius, space } from '../theme'

type Nav = NativeStackNavigationProp<TaskStackParamList>

/** Projects grouped by context, each with its open work at a glance. */
export function ProjectsScreen() {
  const navigation = useNavigation<Nav>()
  const contexts = useContexts()
  const { data, loading, refreshing, error, reload, refresh } = useLoader(fetchProjectSummaries)
  useFocusEffect(useCallback(() => { void reload() }, [reload]))

  const by = new Map<string, ProjectSummary[]>()
  for (const p of data ?? []) by.set(p.context ?? '', [...(by.get(p.context ?? '') ?? []), p])

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.back}><IconButton name="chevron-back" onPress={() => navigation.goBack()} accessibilityLabel="Back" /></View>
      <ScreenHeader title="Projects" count={data?.length ?? null} subtitle="Open work by project" />
      {loading ? <Loading /> : error ? <ErrorView message={error} onRetry={reload} /> : !data?.length ? <EmptyView icon="grid-outline" message="No projects yet." /> : (
        <ScrollView contentContainerStyle={styles.list} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.muted} />}>
          {[...by.entries()].map(([ctx, projects]) => (
            <View key={ctx || 'none'}>
              <SectionLabel label={ctxLabel(contexts, ctx) ?? 'No context'} dot={ctxColor(contexts, ctx || null)} count={projects.length} />
              <View style={styles.cards}>
                {projects.map(p => (
                  <Pressable key={p.name} onPress={() => navigation.navigate('Project', { name: p.name })} style={({ pressed }) => [styles.card, pressed && { backgroundColor: colors.pressed }]}>
                    <View style={styles.cardTop}>
                      <Text style={styles.name} numberOfLines={1}>{p.name}</Text>
                      {p.isRepo ? <Icon name="git-branch-outline" size={15} color={colors.muted2} /> : null}
                      <Icon name="chevron-forward" size={16} color={colors.muted2} />
                    </View>
                    <View style={styles.stats}>
                      <Stat n={p.activeCount} label="active" strong />
                      {p.codingCount ? <Stat n={p.codingCount} label="coding" /> : null}
                      {p.backlogCount ? <Stat n={p.backlogCount} label="backlog" /> : null}
                      {p.agentCount ? <Stat n={p.agentCount} label={p.agentCount === 1 ? 'agent' : 'agents'} /> : null}
                    </View>
                  </Pressable>
                ))}
              </View>
            </View>
          ))}
        </ScrollView>
      )}
    </SafeAreaView>
  )
}

function Stat({ n, label, strong }: { n: number; label: string; strong?: boolean }) {
  return <Text style={styles.stat}><Text style={[styles.statN, strong && { color: colors.text }]}>{n}</Text> {label}</Text>
}

type ProjectProps = NativeStackScreenProps<TaskStackParamList, 'Project'>

export function ProjectScreen({ route, navigation }: ProjectProps) {
  const { name } = route.params
  const { data, loading, refreshing, error, reload, refresh } = useLoader(() => fetchProjectDetail(name), [name])
  useFocusEffect(useCallback(() => { void reload() }, [reload]))
  if (loading) return <Loading />
  if (error || !data) return <ErrorView message={error ?? 'Not found'} onRetry={reload} />
  const groups = [
    { key: 'active', label: 'Active', tasks: data.active, dot: colors.accent },
    { key: 'coding', label: 'Coding', tasks: data.coding },
    { key: 'backlog', label: 'Backlog', tasks: data.backlog },
    { key: 'done', label: 'Recently done', tasks: data.doneRecent, dot: colors.success },
  ]
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.list} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.muted} />}>
      <ScreenHeader title={data.name} subtitle={[data.context, data.isRepo ? 'Repository' : null, data.agents.length ? `${data.agents.length} agent${data.agents.length === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ')} />
      {groups.every(g => !g.tasks.length) ? <EmptyView message="No tasks in this project." /> : (
        <TaskGroups groups={groups} onOpen={id => navigation.navigate('TaskDetail', { taskId: id })} onChanged={reload} />
      )}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  back: { paddingHorizontal: space.lg, paddingTop: space.xs },
  list: { paddingBottom: 48 },
  cards: { marginHorizontal: space.lg, gap: space.sm },
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.lg },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  name: { color: colors.text, fontSize: 17, fontWeight: '700', flex: 1 },
  stats: { flexDirection: 'row', flexWrap: 'wrap', columnGap: space.md, marginTop: 6 },
  stat: { color: colors.muted2, fontSize: 14 },
  statN: { color: colors.muted, fontWeight: '700' },
})
