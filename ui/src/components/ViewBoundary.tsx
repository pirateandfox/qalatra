import { Component, type ReactNode } from 'react'

/**
 * Catches a crash in one screen so the rest of the app stays up (a render error otherwise
 * unmounts the whole tree and the window goes black). Changing `resetKey` (the screen) clears it.
 */
export default class ViewBoundary extends Component<{ resetKey?: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error) {
    console.error('[ViewBoundary]', error)
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div style={{ padding: 40, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center', textAlign: 'center', color: 'var(--text)' }}>
        <div style={{ fontSize: 16, fontWeight: 600 }}>This screen hit an error.</div>
        <div style={{ fontSize: 13, color: 'var(--muted)', maxWidth: 520 }}>{this.state.error.message}</div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn" onClick={() => this.setState({ error: null })}>Try again</button>
          <button type="button" className="btn" onClick={() => window.location.reload()}>Reload app</button>
        </div>
      </div>
    )
  }
}
