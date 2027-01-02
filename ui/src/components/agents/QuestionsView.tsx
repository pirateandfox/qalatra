import { useMemo, useState } from 'react'
import type { DirectoryAgent, Question } from '../../api'
import QuestionCard from './QuestionCard'
import QuestionFilters from './QuestionFilters'
import WithAgentsSection from './WithAgentsSection'
import { initialsFallback, hueFallback, getNudgeHours, NUDGE_CHOICES, NUDGE_KEY } from './agentIdentity'
import { minutesSince, useAgentDirectory, useArrivalOrder, useQuestions } from './useAgentWorkspace'
import './AgentWorkspace.css'

const ALL = '__all'
const questionKey = (q: Question) => q.id
const TAB_KEY = 'qalatra.questions.tab'

export default function QuestionsView({ onOpenConversation, onSelectTask }: {
  onOpenConversation?: (agentPath: string, conversationId: string) => void
  /** Opens a task: a failed-job card offers "Open the task" with it. */
  onSelectTask?: (taskId: string) => void
} = {}) {
  const { directory } = useAgentDirectory()
  const [showAnswered, setShowAnswered] = useState(false)
  const [delegate, setDelegate] = useState<string | null>(null)
  const { questions, delegates, error, refresh: refreshMine } = useQuestions({ status: showAnswered ? 'open,answered' : 'open', decidedByToday: delegate })
  // Cards addressed to another agent: not in the inbox or any count, shown closed at the bottom.
  const withAgents = useQuestions({ status: showAnswered ? 'open,answered' : 'open', audience: 'agents' })
  const refreshOthers = withAgents.refresh
  const refresh = () => { refreshMine(); refreshOthers() }
  const [nudge, setNudge] = useState(getNudgeHours)
  const [tab, setTab] = useState<string | null>(() => localStorage.getItem(TAB_KEY))

  const agents = useMemo(() => new Map((directory?.agents ?? []).map(a => [a.path, a])), [directory])
  const categories = directory?.categories ?? []
  const primary = categories.find(c => c.is_primary)?.id ?? ALL
  const activeTab = tab && (tab === ALL || categories.some(c => c.id === tab)) ? tab : primary

  // A question from a folder that isn't a scanned agent (a hand-started session) belongs to the
  // primary category: it's something the human started, not a background repo agent.
  const categoryOf = (q: Question) => agents.get(q.agent_path)?.category_id ?? primary
  const list = (questions ?? []).filter(q => activeTab === ALL || categoryOf(q) === activeTab)
  // Open questions keep their places while you're here; a new one joins at the end.
  const allOpen = useArrivalOrder(useMemo(() => (questions ?? []).filter(q => q.status === 'open'), [questions]), questionKey)
  const open = allOpen.filter(q => activeTab === ALL || categoryOf(q) === activeTab)
  const done = list.filter(q => q.status !== 'open')
  const counted = delegate ? (questions ?? []) : allOpen
  const late = allOpen.filter(q => minutesSince(q.created_at) >= nudge * 60).length

  function pickTab(t: string) { setTab(t); localStorage.setItem(TAB_KEY, t) }
  function pickNudge(h: number) { setNudge(h); localStorage.setItem(NUDGE_KEY, String(h)) }

  const card = (q: Question) => {
    const a: DirectoryAgent | undefined = agents.get(q.agent_path)
    const name = a?.name ?? q.agent_name ?? q.agent_path.split('/').filter(Boolean).pop() ?? 'Agent'
    return (
      <QuestionCard
        key={q.id}
        question={q}
        agentName={name}
        initials={a?.initials ?? initialsFallback(name)}
        hue={a?.hue ?? hueFallback(q.agent_path)}
        nudgeHours={nudge}
        onChanged={refresh}
        onSelectTask={onSelectTask}
        onOpenConversation={onOpenConversation && q.conversation_id ? () => onOpenConversation(q.agent_path, q.conversation_id!) : undefined}
        onOpenDiscussion={onOpenConversation ? c => onOpenConversation(c.agent_path, c.id) : undefined}
      />
    )
  }

  return (
    <div className="aw-page">
      <header className="aw-page-head">
        <div>
          <h1 className="aw-h1">Questions</h1>
          {delegate ? <p className="aw-lede">{questions ? `${list.length} decision${list.length === 1 ? '' : 's'} today` : 'Loading…'}</p> : <p className="aw-lede">
            {allOpen.length === 0 ? 'Nothing waiting on you.' : `${allOpen.length} waiting`}
            {late > 0 && ` · ${late} past your ${nudge}-hour nudge`}
            {allOpen.length > 0 && ' · blocking and oldest first; new ones join at the end'}
          </p>}
        </div>
        <div className="aw-head-controls">
          <QuestionFilters delegates={delegates} selected={delegate} onSelect={setDelegate}
            showAnswered={showAnswered} onShowAnswered={setShowAnswered} />
          <label className="aw-inline-field">
            Nudge me after
            <select className="aw-input" value={nudge} onChange={e => pickNudge(Number(e.target.value))}>
              {NUDGE_CHOICES.map(h => <option key={h} value={h}>{h === 24 ? '1 day' : `${h} hour${h === 1 ? '' : 's'}`}</option>)}
            </select>
          </label>
        </div>
      </header>

      <div className="aw-tabrow">
        <div className="aw-tabs" role="tablist" aria-label="Agent categories">
          {categories.map(c => {
            const n = counted.filter(q => categoryOf(q) === c.id).length
            return (
              <button key={c.id} type="button" role="tab" aria-selected={activeTab === c.id}
                className={`aw-tab${activeTab === c.id ? ' is-on' : ''}`} onClick={() => pickTab(c.id)}>
                {c.is_primary && <span className="aw-star" title="Primary category">★</span>}
                {c.name}<span className="aw-tab-count">{n}</span>
              </button>
            )
          })}
          <button type="button" role="tab" aria-selected={activeTab === ALL}
            className={`aw-tab${activeTab === ALL ? ' is-on' : ''}`} onClick={() => pickTab(ALL)}>
            All<span className="aw-tab-count">{counted.length}</span>
          </button>
        </div>
      </div>

      {error && <div className="aw-error" role="alert">Could not load questions: {error}</div>}
      {!questions && !error && <div className="aw-empty">Loading questions…</div>}
      {delegate && questions && !list.length && <div className="aw-empty">No decisions by {delegate} here today.</div>}
      {!delegate && questions && open.length === 0 && (
        <div className="aw-empty">
          {allOpen.length > 0 ? 'Nothing waiting in this category. Other categories have questions.' : 'No questions right now. When an agent asks you something, it lands here.'}
        </div>
      )}
      <div className="aw-question-grid">{(delegate ? list : open).map(card)}</div>
      {!delegate && done.length > 0 && (
        <>
          <h2 className="aw-h2">Answered</h2>
          <div className="aw-question-grid">{done.map(card)}</div>
        </>
      )}
      {!delegate && (
        <WithAgentsSection
          items={(withAgents.questions ?? []).filter(q => activeTab === ALL || categoryOf(q) === activeTab)}
          questionOf={q => q} card={card} />
      )}
    </div>
  )
}
