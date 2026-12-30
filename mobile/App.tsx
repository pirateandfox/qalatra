// Configure the shared platform adapter before anything touches @qalatra/shared.
import './src/platform.native'

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, AppState, Pressable, StatusBar, StyleSheet, Text, View } from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { DarkTheme, NavigationContainer, type LinkingOptions, type Theme } from '@react-navigation/native'
import type { RootTabParamList } from './src/navigation/types'
import {
  createAccountAccessController,
  clearAccountToken,
  getActiveInstance,
  hydrateInstances,
  onInstanceConfigChange,
  setActiveInstance,
  upsertInstance,
} from '@qalatra/shared'
import { hydrateNavConfig } from './src/lib/navConfig'
import { OnboardingScreen } from './src/screens/OnboardingScreen'
import { RootNavigator } from './src/navigation/RootNavigator'
import { ErrorBoundary } from './src/ErrorBoundary'
import { JustAnsweredReason } from './src/components/JustAnsweredReason'
import { colors } from './src/theme'
import { AccountScreen } from './src/screens/AccountScreen'

// Simulator preview without a qalatra.com sign-in: development builds only, and only when started
// with EXPO_PUBLIC_QALATRA_PREVIEW=1 (Metro inlines the value; release builds are never __DEV__).
const PREVIEW = __DEV__ && process.env.EXPO_PUBLIC_QALATRA_PREVIEW === '1'

async function seedPreviewServer() {
  const url = process.env.EXPO_PUBLIC_QALATRA_PREVIEW_URL
  const token = process.env.EXPO_PUBLIC_QALATRA_PREVIEW_TOKEN
  if (!PREVIEW || !url || !token || getActiveInstance()) return
  const instance = upsertInstance({ id: 'preview', name: 'Preview', url, token })
  setActiveInstance(instance.id)
}

// Typed loosely: nested stack params aren't modelled in RootTabParamList.
const linking: LinkingOptions<RootTabParamList> = {
  prefixes: ['qalatra://'],
  config: {
    screens: {
      PriorityTab: { screens: { List: 'today' } },
      ChatsTab: { screens: { List: 'chats', Chat: 'chats/:conversationId', NewChat: 'chats/new' } },
      QuestionsTab: { screens: { List: 'questions' } },
      SearchTab: { screens: { List: 'search' } },
      MoreTab: {
        screens: {
          Menu: 'more', Projects: 'projects', Project: 'projects/:name', Backlog: 'backlog', Code: 'code',
          Reading: 'reading', DailyNote: 'daily-note', Habits: 'habits', Terminal: 'terminals', FileBrowser: 'files',
          TaskDetail: 'tasks/:taskId', CreateTask: 'tasks/new',
        },
      },
    },
  } as LinkingOptions<RootTabParamList>['config'],
}

const navTheme: Theme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    background: colors.bg,
    card: colors.surface,
    text: colors.text,
    border: colors.border,
    primary: colors.accent,
  },
}

export default function App() {
  const [access] = useState(() => createAccountAccessController())
  const account = useSyncExternalStore(access.subscribe, access.getSnapshot)
  const connected = useSyncExternalStore(onInstanceConfigChange, () => !!getActiveInstance())
  const [ready, setReady] = useState(false)
  const [backendError, setBackendError] = useState('')
  const loadBackendState = useCallback(async () => {
    setBackendError('')
    try {
      // Instances first: the nav config is stored per server and picks the active server's
      // entry when it hydrates. In parallel it could read before the instance cache was warm,
      // fall back to the local-server entry and show the Tools tab as off after every launch.
      await hydrateInstances()
      await hydrateNavConfig()
      await seedPreviewServer()
      setReady(true)
    } catch {
      setBackendError('Could not load your connections. Please try again.')
    }
  }, [])

  useEffect(() => {
    const stop = access.start()
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') void access.check()
    })
    void loadBackendState()
    return () => { stop(); listener.remove() }
  }, [access, loadBackendState])

  return (
    <GestureHandlerRootView style={styles.flex}>
    <SafeAreaProvider>
      <ErrorBoundary>
      <StatusBar barStyle="light-content" />
      {PREVIEW && ready && connected ? (
        <NavigationContainer theme={navTheme} linking={linking}>
          <RootNavigator />
        </NavigationContainer>
      ) : account.status === 'checking' ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.muted} />
        </View>
      ) : account.status === 'login' ? (
        <AccountScreen onAuthenticated={access.check} />
      ) : account.status === 'unlicensed' ? (
        <AccountScreen mode="unlicensed" onAuthenticated={access.check} />
      ) : account.status === 'error' ? (
        <AccountScreen mode="error" message={account.message} onAuthenticated={access.check} />
      ) : !ready ? (
        <View style={styles.center}>
          {backendError ? <><Text style={{ color: colors.text }}>{backendError}</Text><Pressable onPress={() => void loadBackendState()}><Text style={{ color: colors.accent }}>Try again</Text></Pressable></> : <ActivityIndicator color={colors.muted} />}
        </View>
      ) : !connected ? (
        <View style={styles.flex}>
          <OnboardingScreen />
          <Pressable onPress={clearAccountToken} style={{ padding: 16, backgroundColor: colors.bg }}><Text style={{ color: colors.accent, textAlign: 'center' }}>Sign out of Qalatra</Text></Pressable>
        </View>
      ) : (
        <NavigationContainer theme={navTheme} linking={linking}>
          <RootNavigator />
        </NavigationContainer>
      )}
      <JustAnsweredReason />
      </ErrorBoundary>
    </SafeAreaProvider>
    </GestureHandlerRootView>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
})
