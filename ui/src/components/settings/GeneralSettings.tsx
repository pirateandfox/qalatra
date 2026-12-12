import { getPlatform, clearAccountToken, accountPortalUrl } from '@qalatra/shared'
import { useEffect, useState } from 'react'
import { applyMcpPort, getMcpStatus } from '../../api'
import { DARK_TOKENS, LIGHT_TOKENS, TOKEN_KEYS, TOKEN_LABELS, type ThemeMode, type TokenKey } from '../../lib/theme'
import { useTheme } from '../../lib/ThemeProvider'

interface GeneralSettingsProps {
  settings: Record<string, string>
  setSetting: (key: string, value: string) => void
  saved: boolean
  onSave: () => Promise<void>
}

/**
 * Mirrors the server's runtime inference (server/agent-runtimes.js commandBinary/inferRuntime): with
 * no explicit runtime, a prompt-mode command whose binary is neither `claude` nor `codex` still gets
 * Claude's prompt flags, which is wrong for a non-Claude CLI.
 * Empty (the built-in default) and template commands ({description}/{title}/{spec_file}) never warn.
 */
function isUnknownRuntimeCommand(command: string | undefined): boolean {
  const text = (command ?? '').trim()
  if (!text || /\{(spec_file|description|title)\}/.test(text)) return false
  const word = text.split(/\s+/).find(w => !/^[A-Za-z_]\w*=/.test(w))
  if (!word) return false
  const binary = word.replace(/^(['"])(.*)\1$/, '$2').split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
  return binary !== 'claude' && binary !== 'codex'
}

export function GeneralSettings({ settings, setSetting, saved, onSave }: GeneralSettingsProps) {
  const { mode: themeMode, effectiveMode, tokens, setMode: setThemeMode, setToken, resetOverrides } = useTheme()
  const [mcpPort, setMcpPort] = useState('3457')
  const [mcpStatus, setMcpStatus] = useState<{ isHttpConfigured: boolean } | null>(null)
  const [mcpApplying, setMcpApplying] = useState(false)
  const [mcpResult, setMcpResult] = useState<'ok' | 'fail' | null>(null)

  useEffect(() => {
    getMcpStatus().then(s => {
      setMcpPort(String(s.port))
      setMcpStatus(s)
    }).catch(() => {})
  }, [])

  async function applyPort() {
    setMcpApplying(true)
    setMcpResult(null)
    const data = await applyMcpPort(parseInt(mcpPort, 10))
    setMcpApplying(false)
    if (data.ok) {
      setMcpResult('ok')
      setMcpStatus({ isHttpConfigured: true })
    } else {
      setMcpResult('fail')
    }
  }

  return (
    <>
      {getPlatform().capabilities.requiresAccountAuth && <>
        <div className="settings-section-header">Qalatra account</div>
        <div className="settings-row">
          <a href={accountPortalUrl('/team')} target="_blank" rel="noreferrer">Manage account and access</a>
          <button className="settings-save" onClick={clearAccountToken}>Sign out</button>
        </div>
      </>}
      <div className="settings-section-header" style={{ borderTop: 'none', paddingTop: 0, marginTop: 0 }}>Appearance</div>

      <div className="settings-row">
        <label className="settings-label">Theme</label>
        <div style={{ display: 'flex', gap: 6 }}>
          {(['system', 'light', 'dark'] as ThemeMode[]).map(m => (
            <button
              key={m}
              className="settings-save"
              style={{
                padding: '4px 14px',
                fontSize: 12,
                background: themeMode === m ? 'var(--accent)' : 'transparent',
                border: '1px solid var(--border)',
                color: themeMode === m ? '#fff' : 'var(--muted)',
              }}
              onClick={() => setThemeMode(m)}
            >
              {m === 'system' ? 'System' : m === 'light' ? 'Light' : 'Dark'}
            </button>
          ))}
        </div>
        <span className="settings-hint">Currently using {effectiveMode} theme.</span>
      </div>

      <div className="settings-row">
        <label className="settings-label">Color Tokens</label>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 8 }}>
          {TOKEN_KEYS.map(key => (
            <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="color"
                value={tokens[key]}
                onChange={e => setToken(key, e.target.value)}
                style={{ width: 28, height: 28, border: 'none', background: 'none', cursor: 'pointer', padding: 0, flexShrink: 0 }}
              />
              <div>
                <div style={{ fontSize: 12, color: 'var(--text)' }}>{TOKEN_LABELS[key]}</div>
                <div style={{ fontSize: 10, color: 'var(--muted)', fontFamily: 'monospace' }}>{tokens[key]}</div>
              </div>
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button
            className="settings-save"
            style={{ padding: '4px 12px', fontSize: 12, background: 'transparent', border: '1px solid var(--border)', color: 'var(--muted)' }}
            onClick={() => { (Object.entries(DARK_TOKENS) as [TokenKey, string][]).forEach(([k, v]) => setToken(k, v)) }}
          >
            Reset to Dark
          </button>
          <button
            className="settings-save"
            style={{ padding: '4px 12px', fontSize: 12, background: 'transparent', border: '1px solid var(--border)', color: 'var(--muted)' }}
            onClick={() => { (Object.entries(LIGHT_TOKENS) as [TokenKey, string][]).forEach(([k, v]) => setToken(k, v)) }}
          >
            Reset to Light
          </button>
          <button
            className="settings-save"
            style={{ padding: '4px 12px', fontSize: 12, background: 'transparent', border: '1px solid var(--border)', color: 'var(--muted)' }}
            onClick={resetOverrides}
          >
            Reset to Preset
          </button>
        </div>
      </div>

      <div className="settings-section-header">Terminal &amp; Agents</div>

      <div className="settings-row">
        <label className="settings-label">Workspace root</label>
        <input
          className="settings-input"
          type="text"
          value={settings.workspaceRoot ?? ''}
          onChange={e => setSetting('workspaceRoot', e.target.value)}
          placeholder="e.g. /home/qalatra/workspaces"
          spellCheck={false}
        />
        <span className="settings-hint">Primary root for Agent IDE terminals and file browsing. Also scanned for agents when "Agents scan root" is empty.</span>
      </div>
      <div className="settings-row">
        <label className="settings-label">Additional file roots</label>
        <input
          className="settings-input"
          type="text"
          value={settings.fileRoots ?? ''}
          onChange={e => setSetting('fileRoots', e.target.value)}
          placeholder="Comma-separated absolute paths"
          spellCheck={false}
        />
        <span className="settings-hint">Allowed roots for remote file browsing/editing. Keep this narrower than the whole machine.</span>
      </div>
      <div className="settings-row">
        <label className="settings-label">Terminal working directory</label>
        <input
          className="settings-input"
          type="text"
          value={settings.terminalCwd ?? ''}
          onChange={e => setSetting('terminalCwd', e.target.value)}
          placeholder="e.g. /Users/you/Projects"
          spellCheck={false}
        />
        <span className="settings-hint">Takes effect on next terminal open</span>
      </div>
      <div className="settings-row">
        <label className="settings-label">Agents scan root</label>
        <input
          className="settings-input"
          type="text"
          value={settings.agentsRoot ?? ''}
          onChange={e => setSetting('agentsRoot', e.target.value)}
          placeholder="Defaults to workspace root"
          spellCheck={false}
        />
        <span className="settings-hint">Folder scanned for agent.config files. Empty means the workspace root, then the terminal working directory; with none of the three set, nothing is scanned. ~ is allowed. Dot-folders, Library, cloud-storage mounts and app packages are always skipped.</span>
      </div>
      <div className="settings-row">
        <label className="settings-label">Exclude agent folders</label>
        <input
          className="settings-input"
          type="text"
          value={settings.agentExcludeFolders ?? ''}
          onChange={e => setSetting('agentExcludeFolders', e.target.value)}
          placeholder="e.g. projects-template, sandbox"
          spellCheck={false}
        />
        <span className="settings-hint">Comma-separated folder names to skip when scanning for agents.</span>
      </div>
      <div className="settings-row">
        <label className="settings-label">Terminal auto-run command</label>
        <input
          className="settings-input"
          type="text"
          value={settings.terminalAutoRun ?? ''}
          onChange={e => setSetting('terminalAutoRun', e.target.value)}
          placeholder="e.g. dangerclaude"
          spellCheck={false}
        />
        <span className="settings-hint">Runs automatically when terminal opens. Takes effect on next terminal open.</span>
      </div>
      <div className="settings-row">
        <label className="settings-label">Default agent command</label>
        <input
          className="settings-input"
          type="text"
          value={settings.defaultAgentCommand ?? ''}
          onChange={e => setSetting('defaultAgentCommand', e.target.value)}
          placeholder="claude --dangerously-skip-permissions"
          spellCheck={false}
        />
        <span className="settings-hint">Used when launching agents from task queue and the Chat button in file previewers. Per-agent agent.config overrides this.</span>
        {isUnknownRuntimeCommand(settings.defaultAgentCommand) && (
          <span className="settings-hint" style={{ color: '#f59e0b' }}>
            Not a recognised runtime. Qalatra will append Claude's prompt flags. For a non-Claude CLI, set runtime in the agent's agent.config.
          </span>
        )}
      </div>
      <div className="settings-row">
        <label className="settings-label">Agents offered on this server</label>
        <span className="settings-hint">
          New chats and terminals offer Claude, Codex and OpenCode when this server has them installed and signed in.
          These settings correct that for this server.
        </span>
        <input className="settings-input" type="text" spellCheck={false} placeholder="Never offer, e.g. codex, opencode"
          aria-label="Agents never to offer" value={settings.hiddenAgents ?? ''} onChange={e => setSetting('hiddenAgents', e.target.value)} />
        <input className="settings-input" type="text" spellCheck={false} placeholder="Always offer, even if the sign-in check fails, e.g. claude"
          aria-label="Agents always to offer" value={settings.alwaysOfferAgents ?? ''} onChange={e => setSetting('alwaysOfferAgents', e.target.value)} />
        <input className="settings-input" type="text" spellCheck={false} placeholder="OpenCode models to offer (blank: every model it can launch), e.g. google/gemini-2.5-pro, ollama/qwen3"
          aria-label="OpenCode models to offer" value={settings.opencodeModels ?? ''} onChange={e => setSetting('opencodeModels', e.target.value)} />
        <textarea className="settings-input" rows={3} spellCheck={false} placeholder={'Other terminal agents, one per line: Name = command\ne.g. Gemini = gemini --yolo'}
          aria-label="Other terminal agents" value={settings.terminalCommands ?? ''} onChange={e => setSetting('terminalCommands', e.target.value)} />
        <span className="settings-hint">Other terminal agents can be started in a new terminal. They don't get a chat view.</span>
      </div>

      <div className="settings-row">
        <label className="settings-label">This server runs on</label>
        <select className="settings-input" style={{ width: 200 }} value={settings.instanceLocation ?? ''} onChange={e => setSetting('instanceLocation', e.target.value)}>
          <option value="">Detect automatically</option>
          <option value="laptop">💻 A laptop or desktop</option>
          <option value="cloud">☁ A cloud box</option>
        </select>
        <span className="settings-hint">Shown as 💻/☁ on agents, conversations and terminals. Automatic: a headless Linux server is a cloud box, anything else a laptop.</span>
      </div>

      <div className="settings-row">
        <label className="settings-label">Live conversation pause</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            className="settings-input"
            type="number"
            min={0}
            style={{ width: 90 }}
            value={settings.conversationIdleMinutes ?? ''}
            onChange={e => setSetting('conversationIdleMinutes', e.target.value)}
            placeholder="Never"
          />
          <span className="settings-hint" style={{ margin: 0 }}>minutes</span>
        </div>
        <span className="settings-hint">Blank or 0: Live conversations stay running, like terminals, until you pause or close them. Set minutes to pause one that has had nothing happening for that long (its Claude process stops); the next message resumes it where it left off.</span>
      </div>

      <div className="settings-section-header">MCP Server</div>

      <div className="settings-row">
        <label className="settings-label">HTTP Port</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            className="settings-input"
            type="number"
            min={1024}
            max={65535}
            value={mcpPort}
            onChange={e => {
              setMcpPort(e.target.value)
              setMcpResult(null)
            }}
            style={{ width: 100, flex: 'unset' }}
          />
          <button className="settings-save" disabled={mcpApplying} onClick={applyPort}>
            {mcpApplying ? 'Applying...' : 'Apply'}
          </button>
          {mcpResult === 'ok' && <span style={{ fontSize: 12, color: '#4ade80' }}>Applied</span>}
          {mcpResult === 'fail' && <span style={{ fontSize: 12, color: '#ef4444' }}>Failed</span>}
        </div>
        <span className="settings-hint">
          {mcpStatus?.isHttpConfigured
            ? 'Claude Code is configured to use HTTP transport'
            : 'Claude Code is using stdio; click Apply to switch to HTTP'}
        </span>
        {mcpResult === 'ok' && <span className="settings-hint" style={{ color: '#f59e0b' }}>Restart Claude Code to pick up the change.</span>}
      </div>

      <div className="settings-actions">
        <button className="settings-save" onClick={onSave}>{saved ? 'Saved' : 'Save'}</button>
      </div>
    </>
  )
}
