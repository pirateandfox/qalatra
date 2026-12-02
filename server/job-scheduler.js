import { resolveMaxConcurrentJobs } from './settings.js'

/** One admission loop per server, including asynchronous claims and launch preparation. */
export function createJobScheduler({ launchJob, failJob, logger = console }) {
  let admittedJobs = 0
  let admitting = false
  let rerun = null
  let conversing = false
  let conversationRerun = null
  let lastState = ''
  const status = settings => {
    const maxConcurrentJobs = resolveMaxConcurrentJobs(settings, message => logger.error(message))
    return { maxConcurrentJobs, admittedJobs, paused: maxConcurrentJobs === 0 }
  }
  const report = settings => {
    const state = status(settings)
    const encoded = JSON.stringify(state)
    if (encoded !== lastState) logger.error(`[workers] admission ${encoded}`)
    lastState = encoded
    return state
  }
  const scheduler = {
    status,
    /**
     * Count a run re-adopted after a restart against the ceiling. It was admitted by the previous
     * instance and is still running, so it holds a slot exactly like one this instance launched.
     */
    adopt() {
      admittedJobs++
      let released = false
      return () => {
        if (released) return
        released = true
        admittedJobs--
      }
    },
    /**
     * Conversation turns: someone is watching the chat, and a turn is one Claude reply, not a build.
     * They start at once and never take a maxConcurrentJobs slot (a 0 "pause" does not hold them
     * either). One turn per conversation still holds: getQueuedJobs keys them per conversation.
     */
    async processConversations(ctx) {
      if (conversing) { conversationRerun = ctx; return }
      conversing = true
      try {
        const jobs = await ctx.dbCall('getQueuedJobs', 50, { which: 'conversations' })
        for (const job of jobs) {
          let claimed = false
          try {
            const claim = await ctx.dbCall('startAgentJob', job.id)
            if (claim?.claimed === false) continue
            claimed = true
            await launchJob({ ...ctx, job, settings: ctx.loadSettings(), release: () => {} })
          } catch (err) {
            logger.error(`[workers] ${claimed ? 'launch' : 'claim'} failed for conversation turn ${job.id}: ${err.message}`)
            if (claimed) await failJob(ctx, job, err)
          }
        }
      } finally {
        conversing = false
        if (conversationRerun) {
          const again = conversationRerun
          conversationRerun = null
          void scheduler.processConversations(again)
        }
      }
    },
    async process(ctx) {
      // A wake that lands mid-pass (a conversation turn queued while a batch launches) is not lost:
      // the pass runs once more when the current one ends.
      if (admitting) { rerun = ctx; return }
      admitting = true
      try {
        const { maxConcurrentJobs } = report(ctx.loadSettings())
        if (admittedJobs >= maxConcurrentJobs) return
        const jobs = await ctx.dbCall('getQueuedJobs', maxConcurrentJobs - admittedJobs)
        for (const job of jobs) {
          // Recheck after every await: a drain must also stop the rest of a slow batch.
          const settings = ctx.loadSettings()
          if (admittedJobs >= report(settings).maxConcurrentJobs) break
          admittedJobs++
          let released = false
          const release = () => {
            if (released) return
            released = true
            admittedJobs--
            report(ctx.loadSettings())
          }
          report(settings)
          let claimed = false
          let handedOff = false
          try {
            const claim = await ctx.dbCall('startAgentJob', job.id)
            if (claim?.claimed === false) continue
            claimed = true
            // A successful launch owns the slot until scope cleanup on its terminal event.
            handedOff = await launchJob({ ...ctx, job, settings, release }) === true
          } catch (err) {
            logger.error(`[workers] ${claimed ? 'launch' : 'claim'} failed for job ${job.id}: ${err.message}`)
            if (claimed) await failJob(ctx, job, err)
          } finally {
            if (!handedOff) release()
          }
        }
      } finally {
        admitting = false
        if (rerun) {
          const again = rerun
          rerun = null
          void scheduler.process(again)
        }
      }
    },
  }
  return scheduler
}
