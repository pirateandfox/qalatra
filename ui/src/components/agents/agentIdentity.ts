// Client-side fallbacks for a question whose folder isn't a scanned agent (a hand-started session).
// Mirrors initialsFor / hueForPath in server/agent-profiles.js so the same folder gets the same look.

const HUES = ['#a77bff', '#5aa6ff', '#38bdf8', '#3ccf91', '#a3e635', '#f5b544', '#ff8a5c', '#f472b6', '#94a3b8']

export function hueFallback(agentPath: string): string {
  let h = 0
  for (const ch of agentPath) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0
  return HUES[h % HUES.length]
}

export function initialsFallback(name: string): string {
  const words = name.replace(/[^\p{L}\p{N}\s&]/gu, ' ').split(/\s+/).filter(w => w && w !== '&')
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase()
  return (words[0] || '?').slice(0, 2).toUpperCase()
}

export const NUDGE_KEY = 'qalatra.questions.nudgeHours'
export const NUDGE_CHOICES = [1, 2, 4, 8, 24]

/** Hours an open question may wait before it gets the amber "waiting" ring (Questions screen setting). */
export function getNudgeHours(): number {
  const n = Number(localStorage.getItem(NUDGE_KEY))
  return NUDGE_CHOICES.includes(n) ? n : 4
}
