# Delegate answers in Questions

A delegate can decide routine questions. Each instance configures its own agents and
the people they represent. For example, when Ivy decides for Morgan, the inbox shows
**Answered by Ivy**, the choice and the reason. **Decided by Ivy today** appears after
the first decision and uses the viewer's local calendar day across servers. It includes decisions the owner later overruled.
Verbatim relays still say **Answered by Ivy for you** and quote the owner's words.

## Configure an instance

Install the updated clients before enabling delegation. Older clients can label unfamiliar
answer types as the owner's own answers.

1. Give each delegate a dedicated random key (32 random bytes encoded as base64url).
   Store it in a secret manager. Compute SHA-256 over the exact header value, without a trailing newline.
2. Set `QALATRA_DELEGATES` on the Qalatra Server service for each participating box. Use
   a JSON array like the following, replacing the placeholder with the 64 hex digits of
   the digest. The MCP child inherits this setting on restart.

   `[{"name":"Ivy","principal":"Morgan","sha256":"<hex digest>","agent_paths":[]}]`

   Add one entry per delegate. `name` is the agent shown on the card and `principal`
   identifies the person represented in the audit record. `agent_paths` is optional.
   Include absolute paths for alternate folders whose registered name and folder name
   differ from the delegate's name. These paths only restrict self-answers. Questions
   asked with the key also record the verified delegate's name.
   A missing or invalid configuration disables delegation. A duplicate digest invalidates
   the configuration. To revoke a key, remove its entry and restart the service.
3. Only on MCP connections dedicated to the delegate, add the header to the existing
   `headersHelper` command. Keep the ordinary authorization and job/chat headers.
   For example, with secret names chosen for the connection, use
   `mcp-header-secret 'Authorization=Bearer {QALATRA_MCP}' 'X-Qalatra-Delegate-Key={QALATRA_DELEGATE_KEY}'`.
   This helper prints credentials. Use it in the MCP configuration and keep its output
   out of logs. Limit access to the key and helper to the delegate's client environments.

The header is checked on each tool request, including on loopback. Use the existing
authenticated MCP endpoint and `QALATRA_MCP_AUTH=required` on tunneled boxes. The
delegate header grants no access by itself. The owner API continues to use its existing
full-access credentials. Keep agent access confined to MCP, since a full-access bearer
also works on the owner API if the caller can reach it.

## Decide or relay

For a routine decision, call `answer_question` with the following arguments.

```json
{
  "question_id": "<card id>",
  "as_delegate": true,
  "choices": ["a"],
  "reason": "The brief includes the latest design revisions."
}
```

Use `text` for free text or a note. The reason is required and limited to two lines and
600 characters. To relay a literal instruction, omit `as_delegate`, identify the relayer
as usual, and pass `relayed_from`. Neither mode can answer a message approval, a question
marked `requires_human`, the agent's own question or a closed card. Mark privileged
actions, sends, production changes and money decisions as human-only when asking.
Only `answered_by = 'human'` is authority for a gate.

## Overrule and review

**Overrule** reopens the card for the owner alone. The original answer and reason remain
in `answer_history`. The server cancels a still-queued local delivery of that decision.
An agent that already started may have acted. Overrule cannot undo that work.
**Send correction** records `answered_by: "human"` and `revised_by: "human"` and delivers
the replacement through the same chat, task follow-up or `get_answers` path. Agents
polling for answers should accept a revision even for an id they have seen before.

The SQLite table `question_delegate_answers` records the question id, principal,
`answered_by`, time, structured answer with `delegate_reason`, and `token_id` (first
16 hex digits of the digest). The answer and audit insert commit together. Normal MCP
metrics contain no decision text or keys.

Run `npm run test:questions` with the matching Node native modules. In `qalatra-fleet`,
`python3 -m unittest discover -s tests -p 'test_*_gate.py'` exercises the real hook against
a temporary database. Neither test needs a fleet connection or a real key.
