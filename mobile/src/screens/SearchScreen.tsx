import { useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, TextInput, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { searchTasks, type Task } from '@qalatra/shared'
import type { TaskStackParamList } from '../navigation/types'
import { TaskGroups } from '../components/TaskListView'
import { EmptyView, Icon, ScreenHeader, Segmented } from '../components/ui'
import { colors, radius, space } from '../theme'

type Nav = NativeStackNavigationProp<TaskStackParamList>

export function SearchScreen() {
  const navigation = useNavigation<Nav>()
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'open' | 'all'>('open')
  const [results, setResults] = useState<Task[]>([])
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)

  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setResults([])
      setSearched(false)
      return
    }
    setLoading(true)
    const handle = setTimeout(async () => {
      try {
        setResults(await searchTasks(q, scope))
      } catch {
        setResults([])
      } finally {
        setLoading(false)
        setSearched(true)
      }
    }, 300)
    return () => clearTimeout(handle)
  }, [query, scope])

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScreenHeader title="Search" count={searched ? results.length : null} />
      <View style={styles.bar}>
        <Icon name="search" size={17} color={colors.muted2} />
        <TextInput
          style={styles.input}
          value={query}
          onChangeText={setQuery}
          placeholder="Tasks, notes, projects"
          placeholderTextColor={colors.muted2}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="while-editing"
        />
        {loading ? <ActivityIndicator size="small" color={colors.muted} /> : null}
      </View>
      <View style={styles.seg}>
        <Segmented value={scope} options={[{ value: 'open', label: 'Open' }, { value: 'all', label: 'All' }]} onChange={setScope} />
      </View>
      {!query.trim() ? (
        <EmptyView icon="search-outline" message="Find any task by its title, notes or project." />
      ) : searched && !results.length && !loading ? (
        <EmptyView icon="search-outline" message={`Nothing matches “${query.trim()}”.`} />
      ) : (
        <ScrollView contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
          <TaskGroups groups={[{ key: 'r', label: '', tasks: results }]} onOpen={id => navigation.navigate('TaskDetail', { taskId: id })} />
        </ScrollView>
      )}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  bar: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginHorizontal: space.lg, paddingHorizontal: 14, backgroundColor: colors.input, borderRadius: radius.md },
  input: { flex: 1, color: colors.text, fontSize: 16, paddingVertical: 12 },
  seg: { paddingHorizontal: space.lg, paddingTop: space.md },
  list: { paddingBottom: 48 },
})
