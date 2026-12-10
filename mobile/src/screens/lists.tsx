import { fetchBacklog, fetchCodingTasks, fetchReadingTasks } from '@qalatra/shared'
import { TaskListView } from '../components/TaskListView'

export function ReadingScreen({ showBack }: { showBack?: boolean }) {
  return (
    <TaskListView
      title="Reading"
      subtitle={() => 'Articles and links saved for later'}
      loader={fetchReadingTasks}
      emptyMessage="Nothing saved to read."
      emptyIcon="book-outline"
      showBack={showBack}
    />
  )
}

export function ReadingMoreScreen() {
  return <ReadingScreen showBack />
}

export function BacklogScreen() {
  return (
    <TaskListView
      title="Backlog"
      subtitle={() => 'Parked work, grouped by context'}
      loader={fetchBacklog}
      emptyMessage="Backlog is empty."
      emptyIcon="archive-outline"
      groupByContext
      showBack
    />
  )
}

export function CodeScreen() {
  return (
    <TaskListView
      title="Code"
      subtitle={() => 'Coding tasks across projects'}
      loader={fetchCodingTasks}
      emptyMessage="No coding tasks."
      emptyIcon="code-slash-outline"
      groupByContext
      showBack
    />
  )
}
