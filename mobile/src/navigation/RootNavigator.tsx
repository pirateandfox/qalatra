import { useState } from 'react'
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs'
import { createNativeStackNavigator } from '@react-navigation/native-stack'
import type { NativeStackNavigationOptions } from '@react-navigation/native-stack'
import type { ComponentType } from 'react'
import { fetchQuestionCounts, onQuestionsChanged } from '@qalatra/shared'
import type { RootTabParamList, TaskStackParamList } from './types'
import { colors } from '../theme'
import { Icon, type IconName } from '../components/ui'
import { usePolling } from '../lib/agentWorkspace'
import { PriorityScreen } from '../screens/PriorityScreen'
import { BacklogScreen, CodeScreen, ReadingMoreScreen } from '../screens/lists'
import { TaskDetailScreen } from '../screens/TaskDetailScreen'
import { CreateTaskScreen } from '../screens/CreateTaskScreen'
import { MarkdownViewerScreen } from '../screens/MarkdownViewerScreen'
import { MarkdownEditorScreen } from '../screens/MarkdownEditorScreen'
import { TerminalListScreen } from '../screens/TerminalListScreen'
import { TerminalSessionScreen } from '../screens/TerminalSessionScreen'
import { CreateTerminalScreen } from '../screens/CreateTerminalScreen'
import { FileBrowserScreen } from '../screens/FileBrowserScreen'
import { ToolsScreen } from '../screens/ToolsScreen'
import { MoreScreen } from '../screens/MoreScreen'
import { DailyNoteScreen } from '../screens/DailyNoteScreen'
import { HabitsScreen } from '../screens/HabitsScreen'
import { SearchScreen } from '../screens/SearchScreen'
import { InstancesScreen } from '../screens/InstancesScreen'
import { AddInstanceScreen } from '../screens/AddInstanceScreen'
import { NavigationSettingsScreen } from '../screens/NavigationSettingsScreen'
import { ProjectScreen, ProjectsScreen } from '../screens/ProjectsScreen'
import { ChatsScreen } from '../screens/agents/ChatsScreen'
import { ChatScreen } from '../screens/agents/ChatScreen'
import { NewChatScreen } from '../screens/agents/NewChatScreen'
import { QuestionsScreen } from '../screens/agents/QuestionsScreen'
import { isHidden, TAB_ROUTE, toolsLabelOrDefault, useNavConfig } from '../lib/navConfig'
import { useScope } from '../lib/servers'
import { useEffect } from 'react'

const Stack = createNativeStackNavigator<TaskStackParamList>()
const Tab = createBottomTabNavigator<RootTabParamList>()

// Native headers blend into the page: same background, no divider, no "Back" text.
const stackScreenOptions: NativeStackNavigationOptions = {
  headerStyle: { backgroundColor: colors.bg },
  headerShadowVisible: false,
  headerTintColor: colors.text,
  headerTitleStyle: { color: colors.text, fontWeight: '700' },
  headerBackButtonDisplayMode: 'minimal',
  contentStyle: { backgroundColor: colors.bg },
}

const noHeader = { headerShown: false }

/** Screens every stack can push: a task, a new task, documents, chats and projects. */
function sharedScreens() {
  return (
    <>
      <Stack.Screen name="TaskDetail" component={TaskDetailScreen} options={{ title: '' }} />
      <Stack.Screen name="CreateTask" component={CreateTaskScreen} options={{ title: 'New task', presentation: 'modal' }} />
      <Stack.Screen name="MarkdownViewer" component={MarkdownViewerScreen} options={{ title: 'Document' }} />
      <Stack.Screen name="MarkdownEditor" component={MarkdownEditorScreen} options={{ title: 'Editor' }} />
      <Stack.Screen name="Chat" component={ChatScreen} options={{ title: '' }} />
      <Stack.Screen name="NewChat" component={NewChatScreen} options={{ title: 'New chat', presentation: 'modal' }} />
      <Stack.Screen name="Project" component={ProjectScreen} options={{ title: '' }} />
    </>
  )
}

function rootStack(list: ComponentType) {
  return function RootStack() {
    return (
      <Stack.Navigator screenOptions={stackScreenOptions}>
        <Stack.Screen name="List" component={list} options={noHeader} />
        {sharedScreens()}
      </Stack.Navigator>
    )
  }
}

const PriorityStack = rootStack(PriorityScreen)
const ChatsStack = rootStack(ChatsScreen)
const QuestionsStack = rootStack(QuestionsScreen)
const SearchStack = rootStack(SearchScreen)

function MoreStack() {
  return (
    <Stack.Navigator screenOptions={stackScreenOptions}>
      <Stack.Screen name="Menu" component={MoreScreen} options={noHeader} />
      <Stack.Screen name="Reading" component={ReadingMoreScreen} options={noHeader} />
      <Stack.Screen name="Backlog" component={BacklogScreen} options={noHeader} />
      <Stack.Screen name="Code" component={CodeScreen} options={noHeader} />
      <Stack.Screen name="Projects" component={ProjectsScreen} options={noHeader} />
      <Stack.Screen name="DailyNote" component={DailyNoteScreen} options={{ title: 'Daily note' }} />
      <Stack.Screen name="Habits" component={HabitsScreen} options={noHeader} />
      <Stack.Screen name="Terminal" component={TerminalListScreen} options={{ title: 'Terminals' }} />
      <Stack.Screen name="TerminalSession" component={TerminalSessionScreen} options={{ title: 'Terminal' }} />
      <Stack.Screen name="CreateTerminal" component={CreateTerminalScreen} options={{ title: 'New terminal' }} />
      <Stack.Screen name="FileBrowser" component={FileBrowserScreen} options={{ title: 'Files' }} />
      <Stack.Screen name="Instances" component={InstancesScreen} options={{ title: 'Servers' }} />
      <Stack.Screen name="AddInstance" component={AddInstanceScreen} options={{ title: 'Add server', presentation: 'modal' }} />
      <Stack.Screen name="NavigationSettings" component={NavigationSettingsScreen} options={{ title: 'Navigation' }} />
      {sharedScreens()}
    </Stack.Navigator>
  )
}

function tabIcon(name: IconName, active: IconName) {
  return ({ color, focused }: { color: string; focused: boolean }) => <Icon name={focused ? active : name} size={24} color={color} />
}

/** Open questions, for the tab badge: every server's when the Questions tab shows all servers. */
function useOpenQuestionCount(): number {
  const [n, setN] = useState(0)
  const { all, servers } = useScope('questions')
  const load = async () => {
    try {
      if (!all) { setN((await fetchQuestionCounts()).open); return }
      const counts = await Promise.all(servers.map(s => fetchQuestionCounts(s).then(c => c.open).catch(() => 0)))
      setN(counts.reduce((a, b) => a + b, 0))
    } catch { /* keep last */ }
  }
  usePollingAlways(load, 20000, `${all}:${servers.map(s => s.id).join(',')}`)
  useEffect(() => onQuestionsChanged(() => { void load() }), [all, servers]) // eslint-disable-line react-hooks/exhaustive-deps
  return n
}

function usePollingAlways(fn: () => Promise<void>, ms: number, key = '') {
  useEffect(() => {
    void fn()
    const t = setInterval(() => { void fn() }, ms)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, key])
}

export function RootNavigator() {
  const navConfig = useNavConfig()
  const questions = useOpenQuestionCount()
  // The landing tab is guaranteed visible by normalizeNavConfig, so
  // initialRouteName always points at a rendered screen.
  return (
    <Tab.Navigator
      initialRouteName={TAB_ROUTE[navConfig.landing]}
      screenOptions={{
        headerShown: false,
        tabBarStyle: { backgroundColor: colors.bg, borderTopColor: colors.border },
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.muted2,
        tabBarLabelStyle: { fontSize: 11, fontWeight: '600' },
      }}
    >
      {!isHidden(navConfig, 'priority') && (
        <Tab.Screen name="PriorityTab" component={PriorityStack} options={{ title: 'Today', tabBarIcon: tabIcon('sunny-outline', 'sunny') }} />
      )}
      {!isHidden(navConfig, 'chats') && (
        <Tab.Screen name="ChatsTab" component={ChatsStack} options={{ title: 'Chats', tabBarIcon: tabIcon('chatbubbles-outline', 'chatbubbles') }} />
      )}
      {!isHidden(navConfig, 'questions') && (
        <Tab.Screen
          name="QuestionsTab"
          component={QuestionsStack}
          options={{
            title: 'Questions',
            tabBarIcon: tabIcon('help-circle-outline', 'help-circle'),
            tabBarBadge: questions || undefined,
            tabBarBadgeStyle: { backgroundColor: colors.warning, color: '#111', fontSize: 11, fontWeight: '700' },
          }}
        />
      )}
      {!isHidden(navConfig, 'search') && (
        <Tab.Screen name="SearchTab" component={SearchStack} options={{ title: 'Search', tabBarIcon: tabIcon('search-outline', 'search') }} />
      )}
      {/* Tools (boxWeb) is opt-in with a custom label — a per-backend nav preference,
          not a standard toggleable tab. */}
      {navConfig.toolsEnabled && (
        <Tab.Screen
          name="ToolsTab"
          component={ToolsScreen}
          options={{
            title: toolsLabelOrDefault(navConfig),
            headerShown: true,
            headerStyle: { backgroundColor: colors.bg },
            headerShadowVisible: false,
            headerTintColor: colors.text,
            tabBarIcon: tabIcon('construct-outline', 'construct'),
          }}
        />
      )}
      {/* The More tab is structural — it holds Servers, Disconnect, and Navigation
          settings — so it is always shown and can't be hidden. */}
      <Tab.Screen name="MoreTab" component={MoreStack} options={{ title: 'More', tabBarIcon: tabIcon('ellipsis-horizontal-circle-outline', 'ellipsis-horizontal-circle') }} />
    </Tab.Navigator>
  )
}
