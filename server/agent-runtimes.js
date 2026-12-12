/**
 * Agent runtime adapters.
 *
 * Qalatra spawns CLI coding agents in "prompt mode": it owns the argv and reads the agent's
 * structured output to recover the result text plus a resumable session id. Both are CLI-specific,
 * so each supported runtime supplies them here and the rest of the job pipeline (env building,
 * spawn, timeouts, output rules, job lifecycle) stays provider-neutral.
 *
 * Template-mode commands — those containing {spec_file}, {description}, or {title} — bypass this
 * entirely: Qalatra runs them verbatim and never injects flags.
 *
 * Select one with `"runtime": "claude" | "codex" | "raw"` in agent.config. With no explicit runtime it
 * is inferred from the command's binary (see inferRuntime): `codex` → codex, `claude` and any other
 * binary → claude (the latter with a warning, since wrapper scripts commonly forward to claude).
 *
 * Output is consumed incrementally rather than buffered and parsed at exit. That is what lets a
 * killed job (timeout, idle kill) still report a session id and whatever the agent had said so far,
 * and it keeps a long, chatty run from accumulating unbounded stdout in the worker process.
 */

export const DEFAULT_RUNTIME = 'claude'

/** Raw stdout kept for diagnostics and as a last-resort result when nothing parsed. */
const TAIL_LIMIT = 64 * 1024
/** A single "line" larger than this can't be a useful event; drop it instead of growing forever. */
const MAX_PENDING_LINE = 8 * 1024 * 1024
/** Cap on whole-output buffering for runtimes whose result *is* their stdout. */
const MAX_BUFFERED_OUTPUT = 5 * 1024 * 1024

function normalizedUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const value = {
    input_tokens: Number(usage.input_tokens ?? usage.inputTokens) || 0,
    output_tokens: Number(usage.output_tokens ?? usage.outputTokens) || 0,
    cache_creation_input_tokens: Number(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens) || 0,
    cache_read_input_tokens: Number(usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? usage.cacheReadInputTokens) || 0,
  }
  return Object.values(value).some(Boolean) ? value : null
}

function addUsage(total, next) {
  const normalized = normalizedUsage(next)
  if (!normalized) return total
  if (!total) return normalized
  return Object.fromEntries(Object.keys(normalized).map(key => [key, (total[key] ?? 0) + normalized[key]]))
}

function isQalatraToolName(name) {
  return String(name ?? '').toLowerCase().includes('qalatra')
}

/**
 * Streams newline-delimited JSON, tolerating non-JSON lines. Codex interleaves human-readable
 * notices ("Reading additional input from stdin...") with its events and a login shell can add its
 * own, so non-JSON lines are expected rather than exceptional. Lines are assembled across chunk
 * boundaries — a JSON object routinely splits across two 'data' events.
 */
function createNdjsonConsumer({ onEvent, finalize }) {
  let pending = ''
  let tail = ''
  let eventCount = 0

  const handleLine = line => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let event
    try { event = JSON.parse(trimmed) } catch { return }
    eventCount++
    try { onEvent(event) } catch {}
  }

  return {
    push(chunk) {
      const text = String(chunk)
      tail = (tail + text).slice(-TAIL_LIMIT)
      const parts = (pending + text).split('\n')
      pending = parts.pop() ?? ''       // trailing element is the incomplete line
      for (const line of parts) handleLine(line)
      if (pending.length > MAX_PENDING_LINE) pending = ''
    },
    finish() {
      if (pending) { handleLine(pending); pending = '' }
      return finalize({ tail, eventCount })
    },
  }
}

/** Accumulates whole output (bounded) and parses once at exit. */
function createBufferedConsumer(parse) {
  let text = ''
  let truncated = false
  return {
    push(chunk) {
      if (truncated) return
      text += String(chunk)
      if (text.length > MAX_BUFFERED_OUTPUT) {
        text = text.slice(0, MAX_BUFFERED_OUTPUT) + '\n\n[output truncated by Qalatra at 5 MB]'
        truncated = true
      }
    },
    finish() { return parse(text) },
  }
}

// ── Claude Code ───────────────────────────────────────────────────────────────

/**
 * Streaming is the default. `--output-format json` only emits at exit, so killing a job discards the
 * session id along with it and the work becomes unresumable; every stream-json event carries
 * `session_id`, so even a job killed seconds in stays resumable. Set `"stream": false` in
 * agent.config to fall back to the single-blob form without a code change.
 */
const claude = {
  label: 'Claude Code',

  buildArgs({ baseArgs, prompt, resumeMessage, resumeId, newSessionId = null, stream = true }) {
    const format = stream ? ['--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json']
    if (resumeId) return [...baseArgs, '--resume', resumeId, '-p', resumeMessage, ...format]
    // --session-id names a new session up front (conversations reserve theirs at creation).
    const named = newSessionId ? ['--session-id', newSessionId] : []
    return [...baseArgs, ...named, '-p', prompt, ...format]
  },

  createConsumer({ stream = true } = {}) {
    if (!stream) {
      return createBufferedConsumer(stdout => {
        let result = String(stdout ?? '').trim()
        let sessionId = null
        let usage = null
        try {
          const parsed = JSON.parse(stdout)
          if (parsed.result != null) result = String(parsed.result)
          sessionId = parsed.session_id ?? null
          usage = normalizedUsage(parsed.usage)
        } catch {}
        return { result, sessionId, usage, mcpToolCalls: null }
      })
    }

    let sessionId = null
    let resultText = null
    const assistantText = []
    let usage = null
    let mcpToolCalls = 0

    return createNdjsonConsumer({
      onEvent(event) {
        // Present on every event including the first, so this lands within moments of launch.
        if (!sessionId && event.session_id) sessionId = String(event.session_id)
        if (event.type === 'assistant') {
          usage = addUsage(usage, event.message?.usage)
          for (const block of event.message?.content ?? []) {
            if (block?.type === 'text' && block.text) assistantText.push(String(block.text))
            if (block?.type === 'tool_use' && isQalatraToolName(block.name)) mcpToolCalls++
          }
        }
        if (event.type === 'result') {
          if (event.result != null) resultText = String(event.result)
          usage = normalizedUsage(event.usage) ?? usage
        }
      },
      finalize({ tail, eventCount }) {
        // No result event means the run was cut short; the assistant text collected so far is the
        // best available answer, and beats reporting nothing at all. Falling back to the raw tail is
        // only useful when nothing parsed — once events flowed, the tail is JSONL noise, and the
        // caller's stderr/timeout notice carries the real explanation.
        const fallback = eventCount ? '' : tail.trim()
        const result = resultText ?? (assistantText.length ? assistantText.join('\n') : fallback)
        return { result, sessionId, usage, mcpToolCalls }
      },
    })
  },
}

// ── Codex CLI ─────────────────────────────────────────────────────────────────

/**
 * `codex exec resume` accepts a strict subset of `codex exec`'s options — no --sandbox, -C/--cd,
 * --profile, --add-dir, --color, --oss — and clap hard-errors on an unrecognized flag instead of
 * ignoring it. Forwarding a config's flags blindly therefore fails every resumed turn with exit 2,
 * so anything resume doesn't accept is dropped and reported. Dropping degrades toward codex's
 * default sandbox rather than toward more access, so a dropped flag can't widen permissions.
 * Verified against codex-cli 0.151.0 (`codex exec resume --help`).
 */
const CODEX_RESUME_FLAGS = new Set([
  '-c', '--config', '--last', '--all', '--enable', '--disable', '-i', '--image', '--strict-config',
  '-m', '--model', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust',
  '--thread-source', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
  '--output-schema', '--json', '-o', '--output-last-message',
])

/** Flags that consume the following argv entry, so dropping one has to drop its value too. */
const CODEX_VALUE_FLAGS = new Set([
  '-c', '--config', '--enable', '--disable', '-i', '--image', '-m', '--model', '--thread-source',
  '--output-schema', '-o', '--output-last-message', '-s', '--sandbox', '-C', '--cd', '--add-dir',
  '--color', '--local-provider', '-p', '--profile',
])

function filterCodexResumeArgs(baseArgs) {
  const kept = []
  const dropped = []
  for (let i = 0; i < baseArgs.length; i++) {
    const token = baseArgs[i]
    const name = token.split('=')[0]
    const takesValue = CODEX_VALUE_FLAGS.has(name) && !token.includes('=')
    if (token.startsWith('-') && CODEX_RESUME_FLAGS.has(name)) {
      kept.push(token)
      if (takesValue && i + 1 < baseArgs.length) kept.push(baseArgs[++i])
    } else {
      // Bare tokens are dropped too: on resume they would be parsed as the positional SESSION_ID.
      dropped.push(token)
      if (takesValue && i + 1 < baseArgs.length) dropped.push(baseArgs[++i])
    }
  }
  return { kept, dropped }
}

const codex = {
  label: 'Codex CLI',

  buildArgs({ baseArgs, prompt, resumeMessage, resumeId, onWarn }) {
    // `codex exec` is the non-interactive entry point. Drop a literal `exec` the config already
    // supplied so `"command": "codex exec --foo"` doesn't spawn `codex exec exec --foo`.
    const args = baseArgs[0] === 'exec' ? baseArgs.slice(1) : baseArgs
    // Unlike Claude, codex takes the prompt (and the session id on resume) as positional
    // arguments, so every flag has to be emitted before them.
    if (!resumeId) return ['exec', ...args, '--json', prompt]
    const { kept, dropped } = filterCodexResumeArgs(args)
    if (dropped.length && typeof onWarn === 'function') {
      onWarn(`codex exec resume does not accept ${dropped.join(' ')} — dropped for this resumed turn`)
    }
    return ['exec', 'resume', ...kept, '--json', resumeId, resumeMessage]
  },

  // codex --json is JSONL only; there is no single-blob mode, so codex always streams.
  createConsumer() {
    let sessionId = null
    let resultText = null
    let usage = null
    let mcpToolCalls = 0

    return createNdjsonConsumer({
      onEvent(event) {
        // Emitted before any model work, so it survives a run killed early.
        if (event.type === 'thread.started' && event.thread_id) sessionId = String(event.thread_id)
        // Last agent_message of the run is the final response for the turn.
        if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text != null) {
          resultText = String(event.item.text)
        }
        if (event.type === 'item.completed' && event.item?.type === 'mcp_tool_call' && isQalatraToolName(event.item.server ?? event.item.name)) {
          mcpToolCalls++
        }
        if (event.type === 'turn.completed') usage = normalizedUsage(event.usage) ?? usage
      },
      finalize({ tail, eventCount }) {
        return { result: resultText ?? (eventCount ? '' : tail.trim()), sessionId, usage, mcpToolCalls }
      },
    })
  },
}

// ── OpenCode ──────────────────────────────────────────────────────────────────

const opencode = {
  label: 'OpenCode',

  buildArgs({ baseArgs, prompt, resumeMessage, resumeId }) {
    // `opencode run` is the non-interactive entry point; drop a `run` the config already supplied.
    const args = baseArgs[0] === 'run' ? baseArgs.slice(1) : baseArgs
    const format = args.includes('--format') ? [] : ['--format', 'json']
    // `--` ends the options, so a message that starts with a dash is still the message.
    return ['run', ...args, ...format, ...(resumeId ? ['--session', resumeId] : []), '--', resumeId ? resumeMessage : prompt]
  },

  // `--format json` is one event per line; every event carries the session id.
  createConsumer() {
    let sessionId = null
    let lastMessage = null
    let texts = []
    let error = null
    let mcpToolCalls = 0

    return createNdjsonConsumer({
      onEvent(event) {
        if (!sessionId && event.sessionID) sessionId = String(event.sessionID)
        const part = event.part ?? {}
        if (event.type === 'text' && part.text) {
          // The reply is the text of the last assistant message; earlier ones narrate tool steps.
          if (part.messageID !== lastMessage) { lastMessage = part.messageID; texts = [] }
          texts.push(String(part.text))
        }
        if (event.type === 'tool_use' && isQalatraToolName(part.tool)) mcpToolCalls++
        if (event.type === 'error') error = String(event.error?.data?.message ?? event.error?.name ?? 'OpenCode reported an error')
      },
      finalize({ tail, eventCount }) {
        const said = texts.length ? texts.join('\n\n') : (error ? `OpenCode error: ${error}` : '')
        return { result: said || (eventCount ? '' : tail.trim()), sessionId, usage: null, mcpToolCalls }
      },
    })
  },
}

// ── Raw ───────────────────────────────────────────────────────────────────────

const raw = {
  label: 'raw command',
  // Runs the configured command untouched and treats stdout as the result. For wrapper scripts and
  // dispatch commands that aren't a coding CLI and have no session to resume.
  buildArgs({ baseArgs }) { return [...baseArgs] },
  createConsumer() {
    return createBufferedConsumer(stdout => ({ result: String(stdout ?? '').trim(), sessionId: null, usage: null, mcpToolCalls: null }))
  },
}

const RUNTIMES = { claude, codex, opencode, raw }

export function isKnownRuntime(name) {
  return typeof name === 'string' && Object.hasOwn(RUNTIMES, name)
}

export function runtimeNames() {
  return Object.keys(RUNTIMES)
}

/** Runtimes that can be inferred from a command's binary name. `raw` is only ever set explicitly. */
const INFERABLE_BINARIES = { claude: 'claude', codex: 'codex', opencode: 'opencode' }

/**
 * The executable a command will run: the first argv element, or the first word of a shell string
 * after any leading `NAME=value` environment assignments. Returned as a basename with surrounding
 * quotes and a Windows executable extension removed, so `/usr/local/bin/claude`, `"claude"` and
 * `codex.cmd` all name their CLI. Null when the command has no usable first word.
 */
export function commandBinary(command) {
  let token
  if (Array.isArray(command)) {
    token = command[0]
  } else if (typeof command === 'string') {
    token = command.trim().split(/\s+/).find(word => word && !/^[A-Za-z_]\w*=/.test(word))
  }
  if (typeof token !== 'string') return null
  const unquoted = token.trim().replace(/^(['"])(.*)\1$/, '$2')
  const base = unquoted.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '')
  return base || null
}

/**
 * Picks the runtime for a prompt-mode command that declares none. Before this, an absent runtime
 * always meant `claude`, so `defaultAgentCommand: "codex --yolo"` was spawned with Claude's
 * `-p … --output-format stream-json --verbose` appended and codex rejected every job. Any other
 * binary keeps `claude`, with a warning: a wrapper script (or `node wrapper.js`) that forwards its
 * args to claude relies on those flags, and switching it to raw would silently drop the prompt and
 * resume. An explicit `runtime` in agent.config always wins; template-mode commands never reach it.
 */
export function inferRuntime(command, { onWarn = console.warn } = {}) {
  const binary = commandBinary(command)
  const name = binary ? INFERABLE_BINARIES[binary.toLowerCase()] : undefined
  if (name) return name
  const shown = Array.isArray(command) ? JSON.stringify(command) : String(command ?? '')
  onWarn(`command ${shown}: binary "${binary ?? ''}" is not a recognised runtime (known: ${Object.keys(INFERABLE_BINARIES).join(', ')}); Claude's prompt flags will be appended. If that is wrong, set "runtime": "raw" (or "codex") in agent.config.`)
  return DEFAULT_RUNTIME
}

/** Unknown or absent names resolve to the default so a typo degrades to today's behavior. */
export function getRuntime(name) {
  return RUNTIMES[isKnownRuntime(name) ? name : DEFAULT_RUNTIME]
}
