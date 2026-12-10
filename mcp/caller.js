// Who is calling, as the agent's own environment says. A Qalatra job or chat sets
// QALATRA_JOB_ID / QALATRA_CONVERSATION_ID, and the MCP entry in ~/.claude.json forwards them as
// headers (`"X-Qalatra-Conversation-Id": "${QALATRA_CONVERSATION_ID:-}"`). Tools use these ahead of
// the ids the agent passes, so a question's answer reaches the chat that asked even when the agent
// forgets the id or passes another chat's. Read once at initialize: a session is one Claude
// process, and its environment does not change.
const CALLER_ID = /^[A-Za-z0-9_.:-]{1,128}$/
function headerId(req, name) {
  const raw = req.headers[name]
  const value = (Array.isArray(raw) ? raw[0] : raw ?? '').trim()
  return CALLER_ID.test(value) ? value : null
}
export function callerFromHeaders(req) {
  return {
    conversation_id: headerId(req, 'x-qalatra-conversation-id'),
    job_id: headerId(req, 'x-qalatra-job-id'),
  }
}

// The identity a questions/tasks tool acts as: the caller's headers win over the arguments.
export function withCaller(args, caller) {
  const out = { ...args }
  if (caller?.job_id) out.job_id = caller.job_id
  if (caller?.conversation_id) out.conversation_id = caller.conversation_id
  return out
}
