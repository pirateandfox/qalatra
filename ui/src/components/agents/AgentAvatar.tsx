import type { CSSProperties } from 'react'

interface Props { initials: string; hue: string; size?: number; tilt?: boolean; image?: string | null }

/** Monogram avatar: solid agent colour, white initials, tilted a few degrees. */
export default function AgentAvatar({ initials, hue, size = 48, tilt = true, image = null }: Props) {
  const style: CSSProperties = {
    width: size, height: size, borderRadius: Math.round(size * 0.3),
    fontSize: Math.round(size * 0.36), background: hue,
    boxShadow: `0 8px 20px -8px ${hue}`,
    transform: tilt ? 'rotate(-4deg)' : undefined,
  }
  if (image) {
    return <img className="aw-avatar aw-avatar-img" src={image} alt="" aria-hidden="true" style={{ ...style, objectFit: 'cover' }} />
  }
  return <div className="aw-avatar" style={style} aria-hidden="true">{initials}</div>
}
