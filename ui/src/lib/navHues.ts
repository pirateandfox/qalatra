import type { NavIconName } from '../components/NavIcon'

/** Each section's colour: its icon tile is tinted with it, and filled with it when selected. */
export const NAV_HUES: Partial<Record<NavIconName, string>> = {
  priority: '#4f9cf9',
  agents: '#8b45ff',
  questions: '#f59e0b',
  project: '#14b8a6',
  terminals: '#64748b',
  files: '#0ea5e9',
  desktop: '#0891b2',
  boxWeb: '#f97316',
  reading: '#ec4899',
  backlog: '#94a3b8',
  habits: '#22c55e',
  heartbeats: '#ef4444',
  threads: '#6366f1',
  code: '#4f9cf9',
  daily: '#f59e0b',
  settings: '#94a3b8',
}
