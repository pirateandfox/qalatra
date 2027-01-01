// Questions inbox — MCP tools. Logic lives in server/questions.js (shared with db-worker.js).
//
// Any agent asks the human through these: Qalatra agent jobs (pass job_id = $QALATRA_JOB_ID) and
// interactive Claude sessions (pass agent = your absolute working directory). The human answers in
// the Qalatra app's Questions inbox; the agent collects answers with get_answers.

import { openDb } from '../db.js';
import path from 'node:path';
import { withCaller } from '../caller.js';
import {
  resolveQuestionAsker,
  askQuestion,
  listQuestions,
  getAnswers,
  withdrawQuestion,
  relayAnswer,
  delegateAnswer,
  getQuestion,
  readQuestionById,
  addressedToDelegate,
  handToPerson,
  ADDRESSED_RETURN_HOURS,
} from '../../server/questions.js';
import { askParent } from '../parent.js';
import { delegateNames } from '../delegates.js';

const IDENTITY = {
  job_id: {
    type: 'string',
    description: 'If you are running as a Qalatra agent job: the value of the QALATRA_JOB_ID environment variable. Takes precedence over agent.',
  },
  agent: {
    type: 'string',
    description: 'If you are not a Qalatra job (an interactive Claude session): your absolute working directory. Answers come back only to this folder.',
  },
  session_id: {
    type: 'string',
    description: 'Optional: your Claude session id (QALATRA_SESSION_ID when set), so parallel conversations with the same agent folder each get only their own answers.',
  },
  conversation_id: {
    type: 'string',
    description: 'Optional: the value of the QALATRA_CONVERSATION_ID environment variable when it is set (you are in a Qalatra conversation). The answer is then typed straight back into this conversation. If your MCP connection already sends it (X-Qalatra-Conversation-Id), that value is used instead of this one.',
  },
};

const OPTION = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Short stable id (defaults to a, b, c…). Answers name options by id.' },
    label: { type: 'string', description: 'What the human sees.' },
    description: { type: 'string', description: 'Optional one-line consequence of choosing it.' },
  },
  required: ['label'],
};

export const toolDefs = [
  {
    name: 'ask_question',
    description: [
      'Ask the human a question through the Qalatra Questions inbox, then keep working on whatever is not blocked.',
      'Use this for decisions that need the human, especially in long-running loops: the question waits in one inbox across every agent instead of scrolling away in your output.',
      'Make it self-contained — the human answers from the inbox without reading your transcript: a one-line title, context saying what is being decided and why, options, your recommendation, and what you will do if nobody answers.',
      'Afterwards call get_answers at the top of each loop iteration (or before finishing) and act on what came back.',
      'How the answer reaches you depends on where you run; check the environment first. QALATRA_CONVERSATION_ID set: you are in a Qalatra chat; pass it as conversation_id and the answer is typed back to you. QALATRA_JOB_ID set: you are a Qalatra job; pass it as job_id. Neither set (a terminal Qalatra did not start, such as Warp, iTerm or an IDE): pass your absolute working directory as agent; the answer is NOT pushed to you, so tell the human you asked in Qalatra, ask them to say when they have answered, then call get_answers.',
      'Not for FlightDesk tasks — those use FlightDesk\'s own ask_question.',
      `When another agent, not the human, can do the thing (enter data somewhere you have no login, look something up in its own tools), pass addressed_to with that agent's name instead of writing "For <agent>:" in the title. The card then stays out of the human's inbox and that agent answers it; if it is still open after ${ADDRESSED_RETURN_HOURS} hours it goes to the human. The name must be an agent this server is configured to verify; if it is not, the card goes to the human as usual and the result says so. Never use addressed_to to ask for an approval or a go-ahead: a message approval or a requires_human question with addressed_to is refused.`,
      'To get a message you drafted approved before sending it (an email, a Slack reply, any message someone asked you to check with them first), use answer_type "message_approval" with `message`: the last few messages you are replying to (oldest first) and your draft. The human sees them laid out like the real thread and answers Send, Send my edited version, Ask for changes or Don\'t send. Send only answer.message_text, exactly, and only after approval. After "Ask for changes", redraft and call ask_question again with replaces = the question id; send nothing meanwhile.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        ...IDENTITY,
        title: { type: 'string', description: 'One line: the question itself.' },
        context: { type: 'string', description: 'What is being decided, what you already know, and what it unblocks, in your own words: a few short paragraphs or bullets of Markdown, read on a phone as often as a desktop. Summarize what an email, notification or document says and link to it; never paste its body (an email converted to text brings layout debris and tracking links). For a reply that needs approving, use answer_type "message_approval", where the message thread has its own place.' },
        answer_type: { type: 'string', enum: ['single_choice', 'multi_choice', 'free_text', 'message_approval'], description: 'Default free_text (message_approval when `message` is given). message_approval has fixed answers; options and recommendation are ignored.' },
        message: {
          type: 'object',
          description: 'For message_approval: the message to approve and what it replies to.',
          required: ['draft'],
          properties: {
            channel: { type: 'string', enum: ['email', 'slack', 'other'], description: 'Sets how the thread is laid out. Default other.' },
            channel_label: { type: 'string', description: 'Where it goes: "#release-qa", "DM with Casey", "Gmail".' },
            send_as: { type: 'string', description: 'Who it sends as, e.g. "your Gmail".' },
            link: { type: 'string', description: 'Optional https link to the thread in its own app.' },
            thread: {
              type: 'array',
              description: 'Up to 10 messages being replied to, oldest first, quoted exactly.',
              items: {
                type: 'object',
                required: ['from', 'text'],
                properties: {
                  from: { type: 'string', description: 'Sender name (and address for email).' },
                  at: { type: 'string', description: 'When it was sent, as shown to people ("Today 9:12" or ISO).' },
                  subject: { type: 'string', description: 'Email subject.' },
                  text: { type: 'string' },
                },
              },
            },
            draft: {
              type: 'object',
              required: ['body'],
              properties: {
                to: { type: 'string' },
                cc: { type: 'string' },
                subject: { type: 'string' },
                body: { type: 'string', description: 'The exact text you will send.' },
              },
            },
          },
        },
        replaces: { type: 'string', description: 'For message_approval: the id of your question the human sent back with "Ask for changes". Your new draft replaces it in the same card.' },
        options: { type: 'array', items: OPTION, description: 'Required for single_choice / multi_choice (2–12). Strings are accepted as labels.' },
        recommendation: { type: 'string', description: 'Your recommended option (id or label), or a suggested answer for free_text.' },
        default_if_unanswered: { type: 'string', description: 'What you will do if nobody answers.' },
        blocking: { type: 'boolean', description: 'Does this stop work you would otherwise do? Default true. Blocking questions sort first.' },
        task_id: { type: 'string', description: 'Optional Qalatra task this question is about.' },
        idempotency_key: { type: 'string', description: 'Optional. Asking again with the same key returns the existing question instead of a duplicate — use it in loops that may retry.' },
        requires_human: { type: 'boolean', description: 'Default false. Set true when the answer is the human\'s own go-ahead for a privileged action (anything a gate acts on): another agent then cannot answer it with answer_question, only the human can, in the inbox.' },
        addressed_to: { type: 'string', description: 'Optional: the name of another agent that can do this, when the human is not needed. Leave it out to ask the human. Not allowed with answer_type "message_approval" or requires_human.' },
      },
    },
  },
  {
    name: 'answer_question',
    description: [
      'Answer another agent\'s open question. To relay the human\'s answer, identify yourself and pass their exact words in relayed_from.',
      'Only on a verified delegate connection, you may decide a routine question yourself with as_delegate=true and a short reason. Never pass a key as a tool argument. The card shows who decided and why. The asker receives the answer in either mode.',
      'A card addressed to you (addressed_to is your name in list_questions) you answer as yourself on that same verified connection: say what you did in text or pick an option; a reason is optional. A name you pass proves nothing, so without the verified connection it is refused. If it needs the human after all, call hand_question_to_person instead of answering.',
      'Refused for message approvals and for anything marked as needing the human (requires_human); those the human answers themselves. Also refused for your own questions and for questions that are no longer open.',
      'Find the question id and its options with list_questions.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      required: ['question_id'],
      properties: {
        ...IDENTITY,
        question_id: { type: 'string' },
        choices: { type: 'array', items: { type: 'string' }, description: 'Option ids (labels accepted) for single_choice / multi_choice questions.' },
        text: { type: 'string', description: 'The free-text answer, or a note that goes with the choice.' },
        relayed_from: { type: 'string', description: 'Required for relays only. The human\'s instruction exactly as they said it to you in chat.' },
        as_delegate: { type: 'boolean', description: 'Use your verified delegate identity and own judgment. Default false.' },
        reason: { type: 'string', maxLength: 600, description: 'Required for a delegate decision. Explain your choice in one or two lines.' },
      },
    },
  },
  {
    name: 'get_answers',
    description: 'Collect answers since you last checked, with choices, text and answered_by. Only answered_by="human" can authorize a gated action. A human correction (revised_by="human") supersedes the earlier delegate answer. override_reason, when set, is the human\'s one-tap reason for not taking your draft or recommendation (wrong_fact, wrong_call, wording, preference); it can be added after you collected the answer. Answers are returned once. Pass include_delivered to re-read. Only your own folder\'s questions are returned; to read a message approval another agent raised, use get_question.',
    inputSchema: {
      type: 'object',
      properties: {
        ...IDENTITY,
        question_ids: { type: 'array', items: { type: 'string' }, description: 'Optional: only these questions.' },
        include_delivered: { type: 'boolean', description: 'Also return answers you already collected. Default false.' },
      },
    },
  },
  {
    name: 'get_question',
    description: [
      'Read one question by its full id. Read only: it does not collect the answer, and the agent that asked still gets it from get_answers.',
      'Your own questions are returned in any state. A question another agent folder asked is returned only when it is a message approval: once answered, with the exact approved text (message_text), who answered, and the recipients, subject and channel; while open or withdrawn, only its status. Any other question from another folder is refused.',
      'Use it when you send a message another agent got approved. Send only when approved is true, and only message_text, exactly.',
      'Reading a question is not permission to send: whatever gate authorizes the send still decides, and only answered_by="human" can authorize a gated action.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      required: ['question_id'],
      properties: {
        ...IDENTITY,
        question_id: { type: 'string', description: 'The full question id. A partial id is never matched.' },
      },
    },
  },
  {
    name: 'list_questions',
    description: 'List questions in the Qalatra Questions inbox. With job_id or agent, lists only that agent\'s questions; without, lists all (for the human\'s own session). Default status "open"; use "answered", "withdrawn" or "all". Cards addressed to an agent are included, with addressed_to on each row (and returned_at once one has gone back to the human). Pass addressed_to to see one agent\'s cards from every folder: a name, or "me" on a verified delegate connection.',
    inputSchema: {
      type: 'object',
      properties: {
        ...IDENTITY,
        addressed_to: { type: 'string', description: 'Only cards addressed to this agent, whoever asked them. "me" means the verified delegate on this connection.' },
        status: { type: 'string', description: 'open (default), answered, withdrawn, all, or a comma list.' },
        task_id: { type: 'string' },
        limit: { type: 'number', description: 'Default 50, max 200.' },
      },
    },
  },
  {
    name: 'hand_question_to_person',
    description: `Hand a card that is addressed to an agent over to the human now, instead of leaving it until it goes to them by itself after ${ADDRESSED_RETURN_HOURS} hours. For the agent it is addressed to (on its verified delegate connection) when it cannot or should not do the thing, and for the agent that asked it. The card appears in the human's inbox marked as having been with that agent, with your note. It stays open: nothing is answered.`,
    inputSchema: {
      type: 'object',
      required: ['question_id'],
      properties: {
        ...IDENTITY,
        question_id: { type: 'string' },
        note: { type: 'string', description: 'One or two lines, shown to the human: why this needs them.' },
      },
    },
  },
  {
    name: 'withdraw_question',
    description: 'Withdraw one of your open questions when it no longer matters (you found the answer, the work changed). Keeps the inbox honest.',
    inputSchema: {
      type: 'object',
      required: ['question_id'],
      properties: {
        ...IDENTITY,
        question_id: { type: 'string' },
        reason: { type: 'string', description: 'One line, shown to the human.' },
      },
    },
  },
];

// The ids the agent's MCP connection sends (mcp/caller.js) win over the ones it passes. A job id
// from a header counts only when the job is on this server: an agent whose MCP points at another
// server still identifies itself by folder.
function asker(db, args, caller) {
  const localCaller = { ...caller };
  if (localCaller.job_id && !db.prepare('SELECT 1 FROM agent_jobs WHERE id = ?').get(localCaller.job_id)) localCaller.job_id = null;
  const id = withCaller(args, localCaller);
  return resolveQuestionAsker(db, { job_id: id.job_id, agent: id.agent, session_id: id.session_id, conversation_id: id.conversation_id });
}

// No folder is required to prove identity here. These hints only disqualify self-answers.
export function delegateActor(args, caller) {
  const { agent, job_id, conversation_id } = withCaller(args, caller);
  return { agent_path: typeof agent === 'string' && path.isAbsolute(agent.trim()) ? path.resolve(agent.trim()) : null, job_id, conversation_id };
}

export const handlers = {
  ask_question(args, { caller, delegate } = {}) {
    const db = openDb();
    const q = askQuestion(db, {
      asker: asker(db, args, caller),
      delegate,
      title: args.title,
      context: args.context ?? null,
      answer_type: args.answer_type ?? 'free_text',
      options: args.options ?? [],
      recommendation: args.recommendation ?? null,
      default_if_unanswered: args.default_if_unanswered ?? null,
      blocking: args.blocking ?? true,
      task_id: args.task_id ?? null,
      idempotency_key: args.idempotency_key ?? null,
      message: args.message ?? null,
      replaces: args.replaces ?? null,
      requires_human: !!args.requires_human,
      addressed_to: args.addressed_to ?? null,
      delegate_names: delegateNames(),
    });
    const wanted = typeof args.addressed_to === 'string' ? args.addressed_to.trim() : '';
    return {
      question_id: q.id,
      status: q.status,
      options: q.options,
      ...(q.addressed_to ? { addressed_to: q.addressed_to } : {}),
      // Asked for an agent this server cannot verify: say so, or the asker waits on the wrong reader.
      ...(wanted && !q.addressed_to ? {
        addressed_to: null,
        note: `No agent named "${wanted}" is configured on this server, so this card went to the human's inbox instead.`,
      } : {}),
      next: q.addressed_to
        ? `This card is with ${q.addressed_to}, not the human. Carry on with unblocked work and call get_answers to collect the answer. If it is still open after ${ADDRESSED_RETURN_HOURS} hours it goes to the human's inbox.`
        : 'Carry on with unblocked work. Call get_answers at the top of each loop iteration to collect the answer.',
    };
  },

  async answer_question(args, { caller, delegate } = {}) {
    const db = openDb();
    if (args.as_delegate !== undefined && typeof args.as_delegate !== 'boolean') {
      throw Object.assign(new Error('as_delegate must be a boolean'), { status: 400 });
    }
    if (args.as_delegate && args.relayed_from != null) {
      throw Object.assign(new Error('Choose either a delegate decision or a verbatim relay'), { status: 400 });
    }
    const input = { choices: args.choices ?? [], text: args.text ?? null };
    // The addressee answers its own card as itself. Who it is comes from the verified key alone.
    const asAddressee = args.relayed_from == null && addressedToDelegate(db, args.question_id, delegate);
    const answered = args.as_delegate || asAddressee
      ? delegateAnswer(db, args.question_id, { ...input, delegate, actor: delegateActor(args, caller), reason: args.reason })
      : relayAnswer(db, args.question_id, { ...input, relayer: asker(db, args, caller), relayed_from: args.relayed_from });
    // Delivering into a chat and waking a task run in Qalatra Server, as for the owner's own answer.
    const done = await askParent({ type: 'qalatra:question-answered', id: answered.id, revision: answered.revision });
    const question = getQuestion(db, answered.id);
    return {
      question_id: question.id,
      status: question.status,
      answer: question.answer,
      answered_by: question.answered_by,
      answered_at: question.answered_at,
      delivered: !!done?.delivered,
      woke_task: !!done?.woke_task,
      ...(done && !done.error ? {} : { note: done?.error ? `Recorded, but the server could not hand it on: ${done.error}. The asker can still read it with get_answers.` : 'Recorded. The server did not confirm delivery; the asker can still read it with get_answers.' }),
    };
  },

  get_answers(args, { caller } = {}) {
    const db = openDb();
    return getAnswers(db, {
      asker: asker(db, args, caller),
      question_ids: args.question_ids ?? null,
      include_delivered: !!args.include_delivered,
    });
  },

  get_question(args, { caller } = {}) {
    const db = openDb();
    return readQuestionById(db, args.question_id, { reader: asker(db, args, caller) });
  },

  list_questions(args, { caller, delegate } = {}) {
    const db = openDb();
    let addressedTo = typeof args.addressed_to === 'string' && args.addressed_to.trim() ? args.addressed_to.trim() : null;
    if (addressedTo?.toLowerCase() === 'me') {
      if (!delegate?.name) throw Object.assign(new Error('addressed_to "me" needs a verified delegate connection; pass the agent\'s name instead'), { status: 400 });
      addressedTo = delegate.name;
    }
    // One agent's cards come from every folder, so the asker's own folder does not narrow them.
    let who = !addressedTo && (args.job_id || args.agent) ? asker(db, args, caller) : null;
    // A verified delegate reviewing the inbox needs other agents' cards even in a named chat.
    if (!addressedTo && !who && !delegate && (caller?.job_id || caller?.conversation_id)) {
      try { who = asker(db, args, caller); } catch { who = null; }
    }
    const questions = listQuestions(db, {
      status: args.status ?? 'open',
      audience: 'all',
      addressed_to: addressedTo,
      agent_path: who?.agent_path ?? null,
      task_id: args.task_id ?? null,
      limit: args.limit ?? 50,
    });
    return {
      count: questions.length,
      questions: questions.map(q => ({
        id: q.id, agent: q.agent_name, agent_path: q.agent_path, title: q.title, answer_type: q.answer_type,
        options: q.options, recommendation: q.recommendation, blocking: q.blocking, status: q.status,
        answer: q.answer, task_id: q.task_id, created_at: q.created_at, answered_at: q.answered_at,
        answered_by: q.answered_by, override_reason: q.override_reason, ...(q.revised_by ? { revised_by: q.revised_by } : {}),
        ...(q.requires_human ? { requires_human: true } : {}),
        addressed_to: q.addressed_to,
        ...(q.returned_at ? { returned_at: q.returned_at, return_reason: q.return_reason } : {}),
      })),
    };
  },

  async hand_question_to_person(args, { caller, delegate } = {}) {
    const db = openDb();
    // The verified key is enough for the addressee; the asker is known by its folder.
    let actor = null;
    try { actor = asker(db, args, caller); } catch (err) { if (!delegate) throw err; }
    const q = handToPerson(db, args.question_id, { delegate, actor, note: args.note ?? null });
    if (!q.already) await askParent({ type: 'qalatra:question-changed', id: q.id, returned: true });
    return {
      question_id: q.id,
      status: q.status,
      addressed_to: q.addressed_to,
      returned_at: q.returned_at,
      return_reason: q.return_reason,
      note: q.already ? 'This card was already with the human.' : 'The card is now in the human\'s inbox. It is still open; they answer it there.',
    };
  },

  withdraw_question(args, { caller } = {}) {
    const db = openDb();
    return withdrawQuestion(db, args.question_id, { asker: asker(db, args, caller), reason: args.reason ?? null });
  },
};
