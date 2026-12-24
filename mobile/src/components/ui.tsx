import type { ReactNode } from 'react'
import {
  ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View,
  type StyleProp, type TextInputProps, type ViewStyle,
} from 'react-native'
import Ionicons from '@expo/vector-icons/Ionicons'
import { colors, radius, space, type } from '../theme'

export type IconName = keyof typeof Ionicons.glyphMap

export function Icon({ name, size = 18, color = colors.muted }: { name: IconName; size?: number; color?: string }) {
  return <Ionicons name={name} size={size} color={color} />
}

export function Screen({ children }: { children: ReactNode }) {
  return <View style={styles.screen}>{children}</View>
}

export function Centered({ children }: { children: ReactNode }) {
  return <View style={styles.centered}>{children}</View>
}

export function Loading() {
  return (
    <Centered>
      <ActivityIndicator color={colors.muted} />
    </Centered>
  )
}

export function ErrorView({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Centered>
      <Icon name="cloud-offline-outline" size={32} color={colors.muted2} />
      <Text style={styles.errorText}>{message}</Text>
      {onRetry ? <PillButton label="Try again" onPress={onRetry} style={styles.retry} /> : null}
    </Centered>
  )
}

export function EmptyView({ message, icon = 'checkmark-done-outline', title }: { message: string; icon?: IconName; title?: string }) {
  return (
    <Centered>
      <View style={styles.emptyIcon}><Icon name={icon} size={26} color={colors.muted} /></View>
      {title ? <Text style={styles.emptyTitle}>{title}</Text> : null}
      <Text style={styles.emptyText}>{message}</Text>
    </Centered>
  )
}

/** The bold title row every main screen starts with: title, a muted count, an optional action. */
export function ScreenHeader({ title, count, subtitle, action }: {
  title: string
  count?: number | string | null
  subtitle?: string | null
  action?: ReactNode
}) {
  return (
    <View style={styles.header}>
      <View style={styles.headerRow}>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {title}
          {count != null && count !== '' ? <Text style={styles.headerCount}>{'\u00A0\u00A0'}{count}</Text> : null}
        </Text>
        {action}
      </View>
      {subtitle ? <Text style={styles.headerSub}>{subtitle}</Text> : null}
    </View>
  )
}

/** Sentence-case section label with an optional coloured dot and count. */
export function SectionLabel({ label, count, dot, style }: { label: string; count?: number; dot?: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[styles.section, style]}>
      {dot ? <View style={[styles.ctxDot, { backgroundColor: dot }]} /> : null}
      <Text style={styles.sectionText}>{label}</Text>
      {count != null ? <Text style={styles.sectionCount}>{count}</Text> : null}
    </View>
  )
}

export function Card({ children, onPress, style, tint }: { children: ReactNode; onPress?: () => void; style?: StyleProp<ViewStyle>; tint?: string }) {
  const base = [styles.card, tint ? { backgroundColor: tint } : null, style]
  if (!onPress) return <View style={base}>{children}</View>
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [base, pressed && styles.cardPressed]}>
      {children}
    </Pressable>
  )
}

export function PillButton({ label, onPress, variant = 'soft', icon, disabled, style, small, accessibilityLabel }: {
  label: string
  accessibilityLabel?: string
  onPress: () => void
  variant?: 'primary' | 'soft' | 'danger' | 'ghost'
  icon?: IconName
  disabled?: boolean
  small?: boolean
  style?: StyleProp<ViewStyle>
}) {
  const fg = variant === 'primary' ? '#fff' : variant === 'danger' ? colors.danger : variant === 'ghost' ? colors.muted : colors.text
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={6}
      accessibilityLabel={accessibilityLabel}
      style={({ pressed }) => [
        styles.pill,
        small && styles.pillSmall,
        variant === 'primary' && styles.pillPrimary,
        variant === 'danger' && styles.pillDanger,
        variant === 'ghost' && styles.pillGhost,
        pressed && { opacity: 0.75 },
        disabled && { opacity: 0.45 },
        style,
      ]}
    >
      {icon ? <Icon name={icon} size={small ? 14 : 16} color={fg} /> : null}
      <Text style={[styles.pillText, small && styles.pillTextSmall, { color: fg }]}>{label}</Text>
    </Pressable>
  )
}

/** Round icon button for headers and card corners. */
export function IconButton({ name, onPress, color = colors.text, size = 20, tint = colors.surface2, accessibilityLabel }: {
  name: IconName; onPress: () => void; color?: string; size?: number; tint?: string; accessibilityLabel?: string
}) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      accessibilityLabel={accessibilityLabel}
      style={({ pressed }) => [styles.iconBtn, { backgroundColor: tint }, pressed && { opacity: 0.7 }]}
    >
      <Icon name={name} size={size} color={color} />
    </Pressable>
  )
}

export function SoftInput(props: TextInputProps) {
  return (
    <TextInput
      placeholderTextColor={colors.muted2}
      {...props}
      style={[styles.input, props.multiline && styles.inputMulti, props.style]}
    />
  )
}

/** Two-to-four way pill switch (Open / All). */
export function Segmented<T extends string>({ value, options, onChange }: {
  value: T; options: { value: T; label: string }[]; onChange: (v: T) => void
}) {
  return (
    <View style={styles.seg}>
      {options.map(o => {
        const on = o.value === value
        return (
          <Pressable key={o.value} onPress={() => onChange(o.value)} style={[styles.segItem, on && styles.segItemOn]}>
            <Text style={[styles.segText, on && styles.segTextOn]}>{o.label}</Text>
          </Pressable>
        )
      })}
    </View>
  )
}

export function Badge({ label, color, soft }: { label: string; color?: string; soft?: string }) {
  return (
    <View style={[styles.badge, soft ? { backgroundColor: soft } : null]}>
      <Text style={[styles.badgeText, color ? { color } : null]}>{label}</Text>
    </View>
  )
}

export function Dot({ color, size = 8 }: { color: string; size?: number }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />
}

/** An agent's round avatar: initials on its colour. */
export function Avatar({ initials, hue, size = 40 }: { initials: string; hue: string; size?: number }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: hue, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ color: '#fff', fontWeight: '800', fontSize: Math.round(size * 0.36) }}>{initials}</Text>
    </View>
  )
}

/** A grouped list inside one card: rows separated by insets, like iOS settings. */
export function ListGroup({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.group, style]}>{children}</View>
}

export function ListRow({ label, detail, icon, iconTint, onPress, destructive, last, right }: {
  label: string
  detail?: string | null
  icon?: IconName
  iconTint?: string
  onPress: () => void
  destructive?: boolean
  last?: boolean
  right?: ReactNode
}) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.listRow, pressed && styles.cardPressed]}>
      {icon ? (
        <View style={[styles.listIcon, { backgroundColor: (iconTint ?? colors.accent) + '26' }]}>
          <Icon name={icon} size={17} color={iconTint ?? colors.accent} />
        </View>
      ) : null}
      <View style={[styles.listBody, !last && styles.listDivider]}>
        <View style={styles.listText}>
          <Text style={[styles.listLabel, destructive && { color: colors.danger }]} numberOfLines={1}>{label}</Text>
          {detail ? <Text style={styles.listDetail} numberOfLines={1}>{detail}</Text> : null}
        </View>
        {right}
        {!destructive ? <Icon name="chevron-forward" size={16} color={colors.muted2} /> : null}
      </View>
    </Pressable>
  )
}

export const ui = StyleSheet.create({
  pad: { paddingHorizontal: space.lg },
  scrollContent: { paddingBottom: 48 },
})

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.xl, gap: space.sm, backgroundColor: colors.bg },
  errorText: { color: colors.muted, fontSize: 15, textAlign: 'center', marginTop: space.sm },
  retry: { marginTop: space.md },
  emptyIcon: { width: 56, height: 56, borderRadius: 28, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center', marginBottom: space.sm },
  emptyTitle: { color: colors.text, ...type.heading },
  emptyText: { color: colors.muted2, fontSize: 15, textAlign: 'center', lineHeight: 21 },

  header: { paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.sm },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md },
  headerTitle: { color: colors.text, ...type.title, flexShrink: 1 },
  headerCount: { color: colors.muted2, fontSize: 20, fontWeight: '600' },
  headerSub: { color: colors.muted2, fontSize: 14, marginTop: 2 },

  section: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg, marginTop: space.xl, marginBottom: space.sm },
  ctxDot: { width: 10, height: 10, borderRadius: 5 },
  sectionText: { color: colors.text, fontSize: 15, fontWeight: '700' },
  sectionCount: { color: colors.muted2, fontSize: 14, fontWeight: '600' },

  card: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.md },
  cardPressed: { backgroundColor: colors.pressed },

  pill: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    backgroundColor: colors.surface2, borderRadius: radius.pill,
    paddingHorizontal: 16, paddingVertical: 10, alignSelf: 'flex-start',
  },
  pillSmall: { paddingHorizontal: 12, paddingVertical: 6 },
  pillPrimary: { backgroundColor: colors.accent },
  pillDanger: { backgroundColor: colors.dangerSoft },
  pillGhost: { backgroundColor: 'transparent' },
  pillText: { fontSize: 15, fontWeight: '700' },
  pillTextSmall: { fontSize: 13 },

  iconBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },

  input: {
    backgroundColor: colors.input, color: colors.text, fontSize: 16,
    borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12,
  },
  inputMulti: { minHeight: 96, textAlignVertical: 'top' },

  seg: { flexDirection: 'row', backgroundColor: colors.surface, borderRadius: radius.pill, padding: 3, alignSelf: 'flex-start' },
  segItem: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: radius.pill },
  segItemOn: { backgroundColor: colors.text },
  segText: { color: colors.muted, fontSize: 13, fontWeight: '700' },
  segTextOn: { color: colors.bg },

  badge: { backgroundColor: colors.surface2, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 },
  badgeText: { color: colors.muted, fontSize: 11, fontWeight: '700' },

  group: { backgroundColor: colors.surface, borderRadius: radius.lg, marginHorizontal: space.lg, overflow: 'hidden' },
  listRow: { flexDirection: 'row', alignItems: 'center', paddingLeft: space.md },
  listIcon: { width: 30, height: 30, borderRadius: 9, alignItems: 'center', justifyContent: 'center', marginRight: space.md },
  listBody: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingVertical: 13, paddingRight: space.md, gap: space.sm },
  listDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  listText: { flex: 1 },
  listLabel: { color: colors.text, fontSize: 16 },
  listDetail: { color: colors.muted2, fontSize: 13, marginTop: 1 },
})
