// Shared visual tokens for the mobile app. Matches the desktop's palette (ui/src/index.css,
// dark theme): navy-black background, soft raised surfaces, blue accent, no hard borders.

export const colors = {
  bg: '#0f1117',
  surface: '#1a1d27',
  surface2: '#22263a',
  /** Hairline only where two surfaces would otherwise merge. Cards don't use borders. */
  border: '#262a3d',
  borderStrong: '#2e3250',
  input: '#161b22',
  text: '#e2e8f0',
  textDim: '#cbd5e1',
  muted: '#94a3b8',
  muted2: '#64748b',
  accent: '#4f9cf9',
  accentStrong: '#3b82f6',
  accentSoft: 'rgba(79, 156, 249, 0.14)',
  danger: '#f87171',
  dangerSoft: 'rgba(248, 113, 113, 0.14)',
  success: '#34d399',
  successSoft: 'rgba(52, 211, 153, 0.14)',
  warning: '#fbbf24',
  warningSoft: 'rgba(251, 191, 36, 0.14)',
  selected: 'rgba(79, 156, 249, 0.12)',
  pressed: '#20243a',
}

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 }
export const radius = { sm: 8, md: 12, lg: 16, pill: 999 }

export const type = {
  title: { fontSize: 28, fontWeight: '800' as const, letterSpacing: -0.4 },
  heading: { fontSize: 17, fontWeight: '700' as const },
  body: { fontSize: 16 },
  small: { fontSize: 13 },
  tiny: { fontSize: 11 },
}

export const PRIORITY_COLORS: Record<number, string> = {
  1: '#ef4444',
  2: '#f97316',
  3: '#eab308',
  4: '#6b7280',
  5: '#374151',
}

export const ENERGY_ICONS: Record<string, string> = {
  high: '🔥',
  medium: '⚡',
  low: '🌿',
  async: '📬',
}

export function priorityColor(p: number | null): string | null {
  if (p == null) return null
  return PRIORITY_COLORS[p] ?? null
}

// Context dots: the same stable hash → hue the desktop uses for contexts without a set colour.
const CONTEXT_HUES = ['#4f9cf9', '#a78bfa', '#f472b6', '#34d399', '#fbbf24', '#fb923c', '#22d3ee', '#f87171']
export function contextColor(name: string | null | undefined): string {
  if (!name) return colors.muted2
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0
  return CONTEXT_HUES[Math.abs(h) % CONTEXT_HUES.length]
}
