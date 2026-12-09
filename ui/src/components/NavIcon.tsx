import type { ReactNode } from 'react'
import type { NavSection } from '../lib/nav'
import type { ThemeMode } from '../lib/theme'

/**
 * The sidebar's icons: one line-drawn set (24 grid, 1.8 stroke, currentColor), so every item
 * renders the same on every platform. Unicode glyphs did not: some came out as colour emoji,
 * others as plain symbols, and ▣ (Tools) as an empty square.
 */
export type NavIconName = NavSection | 'new' | 'note' | `theme-${ThemeMode}`

const PATHS: Record<NavIconName, ReactNode> = {
  priority: <><circle cx="12" cy="12" r="9" /><path d="M8 12.5l2.7 2.7L16.2 9.6" /></>,
  agents: <><rect x="4" y="8" width="16" height="12" rx="3.5" /><path d="M12 4.5V8" /><circle cx="12" cy="3.8" r="0.9" /><path d="M9 13.2v1M15 13.2v1M10 17.2h4" /></>,
  questions: <><path d="M20.5 11.5a8.5 8.5 0 0 1-12.4 7.6L3.5 20.5l1.4-4.4A8.5 8.5 0 1 1 20.5 11.5z" /><path d="M9.7 9.4a2.4 2.4 0 0 1 4.6.9c0 1.6-2.3 1.9-2.3 3.2" /><path d="M12 16.4v.1" /></>,
  project: <><rect x="4" y="4" width="7" height="7" rx="1.8" /><rect x="13" y="4" width="7" height="7" rx="1.8" /><rect x="4" y="13" width="7" height="7" rx="1.8" /><rect x="13" y="13" width="7" height="7" rx="1.8" /></>,
  terminals: <><rect x="3" y="4.5" width="18" height="15" rx="3" /><path d="M7 10l3 2.5L7 15M12.5 15H17" /></>,
  files: <><path d="M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z" /><path d="M14 3v5h5M9 13h6M9 17h4" /></>,
  desktop: <><rect x="3" y="4" width="18" height="12.5" rx="2.5" /><path d="M9 20.5h6M12 16.5v4" /></>,
  boxWeb: <><rect x="3" y="8" width="18" height="12" rx="2.5" /><path d="M8.5 8V6.2A2.2 2.2 0 0 1 10.7 4h2.6a2.2 2.2 0 0 1 2.2 2.2V8M3 13.5h18M10 13.5v2h4v-2" /></>,
  reading: <><path d="M12 7a3 3 0 0 0-3-3H4.5A1.5 1.5 0 0 0 3 5.5v11A1.5 1.5 0 0 0 4.5 18H9.5a2.5 2.5 0 0 1 2.5 2.5z" /><path d="M12 7a3 3 0 0 1 3-3h4.5A1.5 1.5 0 0 1 21 5.5v11a1.5 1.5 0 0 1-1.5 1.5h-5a2.5 2.5 0 0 0-2.5 2.5z" /></>,
  backlog: <><rect x="3" y="4" width="18" height="5" rx="1.8" /><path d="M5 9v8.5A2.5 2.5 0 0 0 7.5 20h9a2.5 2.5 0 0 0 2.5-2.5V9M10 13h4" /></>,
  habits: <><path d="M17 3l3.5 3.5L17 10" /><path d="M3.5 11.5v-1A4 4 0 0 1 7.5 6.5h13" /><path d="M7 21l-3.5-3.5L7 14" /><path d="M20.5 12.5v1a4 4 0 0 1-4 4h-13" /></>,
  heartbeats: <path d="M3 12h4l2.5-6.5 5 13L17 12h4" />,
  threads: <><path d="M7.5 4L4 7.5 7.5 11M4 7.5h12.5M16.5 13l3.5 3.5-3.5 3.5M20 16.5H7.5" /></>,
  code: <path d="M8.5 7L3.5 12l5 5M15.5 7l5 5-5 5" />,
  daily: <><path d="M12 20h8.5" /><path d="M16.3 3.7a2.1 2.1 0 0 1 3 3L7.5 18.5l-4 1 1-4z" /></>,
  note: <><path d="M12 20h8.5" /><path d="M16.3 3.7a2.1 2.1 0 0 1 3 3L7.5 18.5l-4 1 1-4z" /></>,
  settings: <><path d="M4 6.5h9M17 6.5h3M4 12h3M11 12h9M4 17.5h11M19 17.5h1" /><circle cx="15" cy="6.5" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="17" cy="17.5" r="2" /></>,
  new: <path d="M12 5v14M5 12h14" />,
  'theme-system': <><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" /></>,
  'theme-light': <><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></>,
  'theme-dark': <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z" />,
}

export default function NavIcon({ name, size = 16 }: { name: NavIconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  )
}
