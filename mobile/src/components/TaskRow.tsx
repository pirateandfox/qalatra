import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { Task } from '@qalatra/shared'
import { api, fmtTime } from '@qalatra/shared'
import { colors, ENERGY_ICONS, priorityColor, space } from '../theme'
import { ctxColor, ctxLabel, useContexts } from '../lib/contexts'
import { Icon } from './ui'

function dueLabel(task: Task): string | null {
  if (task.task_type === 'event') return task.event_time ? fmtTime(task.event_time) : null
  if (task.due_date) return friendlyDate(task.due_date)
  return null
}

function friendlyDate(ymd: string): string {
  const d = new Date(ymd + 'T00:00:00')
  if (Number.isNaN(d.getTime())) return ymd
  const day = 86400000
  const start = new Date(); start.setHours(0, 0, 0, 0)
  const diff = Math.round((d.getTime() - start.getTime()) / day)
  if (diff === 0) return 'Today'
  if (diff === 1) return 'Tomorrow'
  if (diff === -1) return 'Yesterday'
  if (diff < 0) return `${-diff} days overdue`
  if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'long' })
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/**
 * One task inside a grouped card. The circle completes it (events have no circle); the rest of
 * the row opens it. `last` drops the divider under the final row of a group.
 */
export function TaskRow({ task, selected, onPress, onChanged, last }: {
  task: Task
  selected?: boolean
  onPress: () => void
  onChanged?: () => void
  last?: boolean
}) {
  const contexts = useContexts()
  const [done, setDone] = useState(task.status === 'done')
  const pColor = priorityColor(task.my_priority)
  const due = dueLabel(task)
  const energy = task.energy_required ? ENERGY_ICONS[task.energy_required] : null
  const isEvent = task.task_type === 'event'
  const ctx = ctxLabel(contexts, task.context)

  async function toggle() {
    const next = !done
    setDone(next)
    try {
      if (next) await api.complete(task.id)
      else await api.uncomplete(task.id)
      onChanged?.()
    } catch {
      setDone(!next)
    }
  }

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.row, selected && styles.selected, pressed && styles.pressed]}
    >
      {isEvent ? (
        <View style={styles.check}><Icon name="calendar-outline" size={18} color={colors.accent} /></View>
      ) : (
        <Pressable onPress={toggle} hitSlop={10} style={styles.check} accessibilityLabel={done ? 'Mark not done' : 'Complete'}>
          <View style={[styles.circle, pColor ? { borderColor: pColor } : null, done && styles.circleDone]}>
            {done ? <Icon name="checkmark" size={13} color="#fff" /> : null}
          </View>
        </Pressable>
      )}
      <View style={[styles.body, !last && styles.divider]}>
        <Text style={[styles.title, done && styles.titleDone]} numberOfLines={2}>
          {task.title}
        </Text>
        <View style={styles.meta}>
          {ctx ? (
            <View style={styles.ctx}>
              <View style={[styles.ctxDot, { backgroundColor: ctxColor(contexts, task.context) }]} />
              <Text style={styles.metaText}>{ctx}</Text>
            </View>
          ) : null}
          {task.project ? <Text style={styles.metaText}>{task.project}</Text> : null}
          {due ? <Text style={styles.metaText}>{due}</Text> : null}
          {task.hard_deadline ? <Text style={styles.deadline}>hard deadline</Text> : null}
          {energy ? <Text style={styles.metaText}>{energy}</Text> : null}
          {task.blocked ? <Text style={styles.deadline}>blocked</Text> : null}
        </View>
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-start', paddingLeft: space.md },
  selected: { backgroundColor: colors.selected },
  pressed: { backgroundColor: colors.pressed },
  check: { width: 30, paddingTop: 13, alignItems: 'flex-start' },
  circle: {
    width: 20, height: 20, borderRadius: 10, borderWidth: 1.8, borderColor: colors.muted2,
    alignItems: 'center', justifyContent: 'center',
  },
  circleDone: { backgroundColor: colors.success, borderColor: colors.success },
  body: { flex: 1, paddingVertical: 12, paddingRight: space.md },
  divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  title: { color: colors.text, fontSize: 16, lineHeight: 21 },
  titleDone: { color: colors.muted2, textDecorationLine: 'line-through' },
  meta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', marginTop: 4, columnGap: 10, rowGap: 2 },
  ctx: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  ctxDot: { width: 7, height: 7, borderRadius: 4 },
  metaText: { color: colors.muted2, fontSize: 13 },
  deadline: { color: colors.danger, fontSize: 13 },
})
