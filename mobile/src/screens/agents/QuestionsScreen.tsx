import { useState } from 'react'
import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { fetchQuestions, type Question } from '@qalatra/shared'
import type { TaskStackParamList } from '../../navigation/types'
import { EmptyView, ErrorView, Loading, ScreenHeader, Segmented } from '../../components/ui'
import { QuestionCard } from '../../components/QuestionCard'
import { agentDisplay, useAgentDirectory, usePolling } from '../../lib/agentWorkspace'
import { colors, space } from '../../theme'

type Nav = NativeStackNavigationProp<TaskStackParamList>

/** Everything agents are waiting on you for, blocking ones first. */
export function QuestionsScreen() {
  const navigation = useNavigation<Nav>()
  const { directory } = useAgentDirectory()
  const [filter, setFilter] = useState<'open' | 'answered'>('open')
  const [list, setList] = useState<Question[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  async function load(f = filter) {
    try {
      const qs = await fetchQuestions({ status: f, limit: 100 })
      if (f === 'open') qs.sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.created_at.localeCompare(b.created_at))
      setList(qs); setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  usePolling(() => load(), 10000)

  const blocking = list?.filter(q => q.blocking).length ?? 0

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScreenHeader
        title="Questions"
        count={list && filter === 'open' ? list.length : null}
        subtitle={filter === 'open' && list?.length ? (blocking ? `${blocking} blocking an agent` : 'Agents waiting on your answer') : 'From your agents'}
      />
      <View style={styles.seg}>
        <Segmented
          value={filter}
          options={[{ value: 'open', label: 'Open' }, { value: 'answered', label: 'Answered' }]}
          onChange={v => { setFilter(v); setList(null); void load(v) }}
        />
      </View>
      {error && !list ? <ErrorView message={error} onRetry={() => load()} />
        : !list ? <Loading />
        : !list.length ? <EmptyView icon="help-buoy-outline" title={filter === 'open' ? 'Nothing waiting' : 'No answers yet'} message={filter === 'open' ? 'When an agent needs a decision, it shows up here.' : 'Questions you answer show up here.'} />
        : (
          <ScrollView
            contentContainerStyle={styles.list}
            keyboardShouldPersistTaps="handled"
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false) }} tintColor={colors.muted} />}
          >
            {list.map(q => {
              const who = agentDisplay(directory, q.agent_path, q.agent_name)
              return (
                <QuestionCard
                  key={q.id}
                  question={q}
                  agentName={who.name}
                  initials={who.initials}
                  hue={who.hue}
                  onChanged={() => load()}
                  onOpenChat={q.conversation_id ? () => navigation.navigate('Chat', { conversationId: q.conversation_id!, title: who.name }) : undefined}
                />
              )
            })}
          </ScrollView>
        )}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  seg: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  list: { padding: space.lg, gap: space.md, paddingBottom: 48 },
})
