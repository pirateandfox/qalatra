import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { getActiveInstance, removeInstance, clearAccountToken } from '@qalatra/shared'
import type { TaskStackParamList } from '../navigation/types'
import { Icon, ListGroup, ListRow, ScreenHeader, SectionLabel } from '../components/ui'
import { isHidden, useNavConfig, type MoreSection } from '../lib/navConfig'
import { colors, radius, space } from '../theme'

type Nav = NativeStackNavigationProp<TaskStackParamList>

type Item = { key: MoreSection; label: string; icon: Parameters<typeof ListRow>[0]['icon']; tint: string; go: keyof TaskStackParamList }

const GROUPS: { label: string; items: Item[] }[] = [
  {
    label: 'Work',
    items: [
      { key: 'projects', label: 'Projects', icon: 'grid-outline', tint: '#2dd4bf', go: 'Projects' },
      { key: 'backlog', label: 'Backlog', icon: 'archive-outline', tint: '#94a3b8', go: 'Backlog' },
      { key: 'code', label: 'Code', icon: 'code-slash-outline', tint: '#a78bfa', go: 'Code' },
      { key: 'reading', label: 'Reading', icon: 'book-outline', tint: '#f472b6', go: 'Reading' },
    ],
  },
  {
    label: 'Daily',
    items: [
      { key: 'dailyNote', label: 'Daily note', icon: 'create-outline', tint: '#fbbf24', go: 'DailyNote' },
      { key: 'habits', label: 'Habits', icon: 'repeat-outline', tint: '#34d399', go: 'Habits' },
    ],
  },
  {
    label: 'Server',
    items: [
      { key: 'terminals', label: 'Terminals', icon: 'terminal-outline', tint: '#94a3b8', go: 'Terminal' },
      { key: 'files', label: 'Files', icon: 'document-text-outline', tint: '#38bdf8', go: 'FileBrowser' },
    ],
  },
]

export function MoreScreen() {
  const navigation = useNavigation<Nav>()
  const active = getActiveInstance()
  const navConfig = useNavConfig()
  const show = (key: MoreSection) => !isHidden(navConfig, key)

  function disconnect() {
    Alert.alert(
      'Disconnect',
      `Remove the connection to ${active?.name ?? 'this server'}? You'll need its URL and token to reconnect.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Disconnect', style: 'destructive', onPress: () => active && removeInstance(active.id) },
      ],
    )
  }

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScrollView contentContainerStyle={styles.content}>
        <ScreenHeader title="More" />

        <View style={styles.server}>
          <View style={styles.serverIcon}><Icon name="server-outline" size={20} color={colors.accent} /></View>
          <View style={{ flex: 1 }}>
            <Text style={styles.serverName}>{active?.name ?? 'Not connected'}</Text>
            {active?.url ? <Text style={styles.serverUrl} numberOfLines={1}>{active.url}</Text> : null}
          </View>
          <View style={styles.online} />
        </View>

        {GROUPS.map(g => {
          const items = g.items.filter(i => show(i.key))
          if (!items.length) return null
          return (
            <View key={g.label}>
              <SectionLabel label={g.label} />
              <ListGroup>
                {items.map((i, n) => (
                  <ListRow key={i.key} label={i.label} icon={i.icon} iconTint={i.tint} last={n === items.length - 1} onPress={() => navigation.navigate(i.go as never)} />
                ))}
              </ListGroup>
            </View>
          )
        })}

        <SectionLabel label="Settings" />
        <ListGroup>
          <ListRow label="Servers" detail="Switch or add a server" icon="swap-horizontal-outline" iconTint={colors.accent} onPress={() => navigation.navigate('Instances')} />
          <ListRow label="Navigation" detail="Tabs and this menu" icon="options-outline" iconTint={colors.accent} last onPress={() => navigation.navigate('NavigationSettings')} />
        </ListGroup>

        <SectionLabel label="Account" />
        <ListGroup>
          <ListRow label="Disconnect from this server" destructive onPress={disconnect} />
          <ListRow label="Sign out of Qalatra" destructive last onPress={clearAccountToken} />
        </ListGroup>
      </ScrollView>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingBottom: 48 },
  server: { flexDirection: 'row', alignItems: 'center', gap: space.md, marginHorizontal: space.lg, marginTop: space.sm, padding: space.md, backgroundColor: colors.surface, borderRadius: radius.lg },
  serverIcon: { width: 40, height: 40, borderRadius: 12, backgroundColor: colors.accentSoft, alignItems: 'center', justifyContent: 'center' },
  serverName: { color: colors.text, fontSize: 16, fontWeight: '700' },
  serverUrl: { color: colors.muted2, fontSize: 13, marginTop: 1 },
  online: { width: 9, height: 9, borderRadius: 5, backgroundColor: colors.success },
})
