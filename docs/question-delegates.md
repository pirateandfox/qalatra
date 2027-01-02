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

## Cards addressed to an agent

An agent that needs something another agent can do (enter data in a system it has no login
for, look something up in that agent's tools) asks with `addressed_to` set to that agent's
name, instead of writing "For Ivy:" in the title of a card for the person.

```json
{
  "title": "Enter the 32 categories in the shop admin",
  "context": "The list is in the linked sheet. This box has no login for the admin.",
  "addressed_to": "Ivy"
}
```

Use it when another agent can do the thing. Never use it to ask for an approval or a go-ahead.

- **Who can be named.** Only a delegate in this box's `QALATRA_DELEGATES`, matched by `name`
  without regard to case. If no configured delegate has that name the card goes to the person
  as before, and the tool result says so (`addressed_to: null` and a `note`). A box with no
  delegates therefore behaves exactly as it did.
- **Never for the person's own decisions.** `ask_question` refuses `addressed_to` together
  with a message approval or `requires_human`, and stores nothing. Whatever a row says, a
  message approval or a human-only card is always in the person's inbox.
- **Out of the person's way.** An addressed card is left out of the person's inbox, the open
  count and badge, the per-agent "needs you" state and the chat's question count. The Questions
  screens list it in a closed **With Ivy** section below the inbox; the person can open it and
  answer from there. An app from before this change asks for the default list and simply does
  not receive these cards.
- **The addressee answers as itself.** On its verified delegate connection, Ivy calls
  `answer_question` with the card id and `text` (or `choices`). No `as_delegate` and no
  `reason` are needed for a card addressed to her. The answer is recorded as
  `answered_by: "delegate:Ivy"` with the same audit row as any delegate answer, and the asker
  collects it with `get_answers` as usual. Who is answering comes only from the key on the
  request: a caller that passes Ivy's name or folder without her key is refused.
- **No new permission.** Being the addressee only waives the reason on that card. A delegate
  still cannot answer a message approval, a human-only card, or a card it asked. Cards that are
  not addressed to it follow the rules under "Decide or relay".
- **Finding them.** `list_questions` returns addressed cards with `addressed_to` on every row,
  and `addressed_to: "Ivy"` (or `"me"` on Ivy's verified connection) lists her cards from
  every folder.
- **Nothing gets lost.** A card still open four hours after it was asked comes back to the
  person's inbox and count, marked as waiting on that agent. It comes back once, and the apps
  are told once. The addressee, or the agent that asked, can hand it over sooner with
  `hand_question_to_person` and a short note, which the card shows. A returned card stays
  addressed: either the person or the agent can still answer it.
- **Overrule.** The person can overrule the agent's answer from the With section like any
  delegate answer. The card then becomes human-only and moves to the person's inbox.

The owner API reads these cards with `GET /api/v1/questions?audience=agents` (`audience=all`
for both; the default is the person's). `GET /api/v1/questions/counts` adds `with_agents`.
Each question carries `addressed_to`, `returned_at`, `return_reason` (`timeout`, `handed` or
`overruled`), `return_note` and `for_person`.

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

## Failure cards the server addresses itself

Qalatra raises a card when an agent job fails (see [job-alerts.md](job-alerts.md)). With
`jobAlerts.agentFirst` set to a configured delegate's name, the server addresses those cards
to that delegate instead of the person, under the same rules as any addressed card: out of the
person's inbox, back after four hours, and handed over with `hand_question_to_person`. The
addressee answers with `run_again` or `dismiss`. `pause` is refused for every delegate, and a
login card is human-only. The setting is off by default, and an unknown name, a login, or the
delegate's own failed job all mean the person.

Run `npm run test:questions` with the matching Node native modules. In `qalatra-fleet`,
`python3 -m unittest discover -s tests -p 'test_*_gate.py'` exercises the real hook against
a temporary database. Neither test needs a fleet connection or a real key.
