// Keeps the panel in step with the focused workspace, the task lists of Claude and Codex and the
// state of every agent Orca runs. The worker renders the body of the panel and posts it; the panel patches
// its DOM, so an update keeps the frame, the scroll position and a row's expansion.
import { watch } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  claudePaths,
  findListTranscript,
  currentGoal,
  isListRunning,
  readRunningSessionIds,
  readTasksFromTranscript,
  listRecentTaskLists,
  readPromptBeforeTask,
  readTaskList,
  readTranscriptHead,
  createPendingReader,
  createChatReplyReader,
  pendingCall,
  turnEnded,
  lastReply,
  pendingQuestion
} from './claude-sessions.mjs'
import { readCodexProgress } from './codex-progress.mjs'
import { buildModel, withPairedFocus } from './model.mjs'
import { createChatReader } from './chat-reply.mjs'
import { createNextSender, readPaneScreen, readTerminalScreen } from './next-actions.mjs'
import { createLaunchInfoReader, createLaunchReader, createRestarter } from './restart.mjs'
import { createGrantAccess } from './turn-grant.mjs'
import { readWorkspaces, runOrca } from './orca-cli.mjs'
import { progressDir } from './progress-server.mjs'
import { createRemoteClient, statusUrl } from './remote.mjs'
import { renderBody } from './render.mjs'

const TASK_LIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
// Events say when the focus or an agent changes. This catches what they do not, such as a session
// that ended without one.
const SYNC_MS = 30_000
const DEBOUNCE_MS = 150
const REQUEST_RETRY_MS = 30_000
// How often the sessions of another Mac are read, as often as the iPhone app reads them.
const REMOTE_MS = 10_000
const REMOTE_LABEL = 'リモート'

export function createMilestoneWorker({
  orca,
  home,
  cli,
  readOrca = readWorkspaces,
  runCli = runOrca,
  now = Date.now,
  watchDir = (dir, onChange) => watch(dir, { recursive: true }, onChange),
  remote = createRemoteClient(),
  readSettings = async () => (await orca.host.call('settings.get')).settings ?? {},
  remoteMs = REMOTE_MS
}) {
  const paths = claudePaths(home)
  const { tasksRoot } = paths
  const progressRoot = progressDir(home)
  // Transcript heads never change once written; null entries are retried on the next refresh.
  const heads = new Map()
  // The request a list was made for, keyed by list and the subject of its first task.
  const requests = new Map()
  // Claude deletes a list's task files once every task is completed. The last tasks seen per
  // list keep a finished goal on screen as done instead of letting it vanish.
  const lastTasks = new Map()
  // Lists already replayed from a transcript, by list and the time it last changed.
  const replayed = new Map()
  let workspace = null
  // The focused workspace as Orca's `workspace.changed` gives it. A paired server's workspace is
  // only known this way.
  let context = null
  let agents = []
  let offers = []
  const runArgs = (args, timeout) => runCli(cli, args, timeout)
  // A question or a call waiting for permission is read from the transcript of Claude's session,
  // a Codex menu from the screen of its pane.
  const readLaunchInfo = createLaunchInfoReader(home)
  const grants = createGrantAccess(home)
  const readers = {
    readQuestion: createPendingReader(home, pendingQuestion),
    readCall: createPendingReader(home, pendingCall),
    // Orca calls an agent working while its background shells run, even after its turn.
    readTurnEnded: createPendingReader(home, turnEnded),
    readPane: (paneKey) => readPaneScreen(runArgs, paneKey),
    // A Claude session started with older instructions than the launch hook gives now.
    readLaunch: createLaunchReader(home, { readLaunchInfo }),
    readLaunchInfo,
    readAllowed: (sessionId) => grants.allowed(sessionId),
    // Orca keeps only the start of what an agent in its chat said, without the next block.
    readReply: createChatReader({ run: runArgs, fallback: createChatReplyReader(home) }),
    // Orca forgets what Claude last said when Claude Code starts its session again, as on /compact.
    readLastReply: createPendingReader(home, lastReply)
  }
  let lastHtml = null
  let started = null
  let timer = null
  let pendingFocus = false
  let running = null
  let rerun = false
  // The last state heard per pane. Agents repeat a state with every hook they fire.
  const paneStates = new Map()
  // The sessions of another Mac, `{ label, sessions }` or `{ label, error }`, and where they were
  // read; null while the settings name no daemon.
  let remoteView = null
  let remoteUrl = null
  let remoteRead = null
  let remoteTimer = null
  let settingsFailed = false

  async function headOf(listId) {
    if (heads.has(listId)) return heads.get(listId)
    const transcript = await findListTranscript(paths, listId)
    const head = transcript ? await readTranscriptHead(transcript).catch(() => null) : null
    if (head) heads.set(listId, { ...head, transcript })
    return heads.get(listId) ?? null
  }

  /**
   * What a list is for right now. A session moves on to new goals, so its first prompt is only
   * a last resort: the goal Claude wrote on the tasks comes first, then the request the first
   * task was created for.
   */
  async function goalOf(listId, head, tasks) {
    const current = currentGoal(tasks)
    if (current.goal) return current
    const key = `${listId}\n${tasks[0].subject}`
    let request = requests.get(key)
    // A miss is retried later: the transcript can trail the task files, and a teammate's tasks
    // are not in the lead's transcript at all, so a whole read is not repeated every refresh.
    if (!request || (request.prompt === null && now() - request.at > REQUEST_RETRY_MS)) {
      const prompt = await readPromptBeforeTask(head.transcript, tasks[0].subject).catch(() => null)
      request = { prompt, at: now() }
      requests.set(key, request)
    }
    return { goal: request.prompt ?? head.goal, tasks }
  }

  function isFinished(tasks) {
    return tasks.length > 0 && tasks.every((task) => task.status === 'completed')
  }

  /**
   * A finished list whose files Claude already deleted, replayed from its transcript. That
   * happens when the worker starts after the list was finished, as after a restart.
   */
  async function replayFinished(list) {
    const key = `${list.listId}\n${list.updatedAt}`
    if (replayed.has(key)) return
    replayed.set(key, true)
    // Only a list that ever had tasks keeps a high-water mark.
    if (!(await stat(join(list.dir, '.highwatermark')).catch(() => null))) return
    const head = await headOf(list.listId)
    if (!head?.transcript) return
    const tasks = await readTasksFromTranscript(head.transcript).catch(() => [])
    if (isFinished(tasks)) lastTasks.set(list.listId, tasks)
  }

  async function allSessions() {
    const running = await readRunningSessionIds(paths.sessionsRoot)
    const lists = await listRecentTaskLists(tasksRoot, { maxAgeMs: TASK_LIST_MAX_AGE_MS })
    const sessions = []
    for (const list of lists) {
      // A list shows only while its session runs: ending the session or removing its
      // workspace takes it off the panel.
      if (!isListRunning(list.listId, running)) {
        lastTasks.delete(list.listId)
        continue
      }
      const files = await readTaskList(list.dir)
      if (files.length === 0 && !lastTasks.has(list.listId)) await replayFinished(list)
      const tasks = currentTasks(list.listId, files)
      // A team creates its list when it starts, and most stay empty; they are not looked up.
      if (tasks.length === 0) continue
      const head = await headOf(list.listId)
      if (!head?.cwd) continue
      sessions.push({ ...list, cwd: head.cwd, ...(await goalOf(list.listId, head, tasks)) })
    }
    sessions.push(...(await readCodexProgress(progressRoot)))
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function currentTasks(listId, tasks) {
    if (tasks.length > 0) {
      lastTasks.set(listId, tasks)
      return tasks
    }
    const previous = lastTasks.get(listId) ?? []
    // A list emptied before it was finished was cleared on purpose; show nothing for it.
    return isFinished(previous) ? previous : []
  }

  function publish(html) {
    if (html === lastHtml) return
    lastHtml = html
    orca.panels.post('view.changed', { html })
  }

  /** What a panel shows when it opens; it starts the worker's refreshes if nothing has yet. */
  async function view() {
    await start()
    return { html: lastHtml ?? renderBody({ kind: 'no-workspace' }) }
  }

  /** Shows the workspace at a path. A pressed row may be stale by now, so a miss is only logged. */
  async function openWorkspace(path) {
    try {
      const { workspaces } = await orca.host.call('workspace.list')
      const target = workspaces.find((candidate) => candidate.path === path)
      if (!target) {
        orca.log(`milestone: no workspace to open at ${path}`)
        return { opened: false }
      }
      await orca.host.call('workspace.open', { workspaceId: target.id })
      return { opened: true }
    } catch (error) {
      orca.log(`milestone: could not open the workspace: ${error.message}`)
      return { opened: false }
    }
  }

  async function refreshOnce(askOrca) {
    if (askOrca || !workspace) {
      try {
        let found
        ;({ active: workspace, agents, offers: found } = await readOrca(cli, runCli, readers))
        offers = found ?? []
      } catch (error) {
        orca.log(`milestone: could not read the workspaces: ${error.message}`)
      }
    }
    const sessions = await allSessions()
    publish(renderBody(withPairedFocus(buildModel(workspace, sessions, agents, offers), context, remoteView)))
  }

  /** Reads the daemon the settings name, one read at a time, and redraws with what it has. */
  function readRemote() {
    remoteRead ??= (async () => {
      try {
        let settings = {}
        try {
          settings = await readSettings()
          settingsFailed = false
        } catch (error) {
          if (!settingsFailed) orca.log(`milestone: could not read the settings: ${error.message}`)
          settingsFailed = true
        }
        const url = statusUrl(settings.remoteUrl)
        const label = typeof settings.remoteLabel === 'string' && settings.remoteLabel.trim() ? settings.remoteLabel.trim() : REMOTE_LABEL
        const previous = remoteView
        remoteUrl = url
        // Its own quicker timer only while a daemon is named.
        if (url && !remoteTimer) remoteTimer = setInterval(() => void readRemote(), remoteMs)
        if (!url && remoteTimer) {
          clearInterval(remoteTimer)
          remoteTimer = null
        }
        remoteView = url ? { label, ...(await remote.read(url)) } : null
        if (JSON.stringify(previous) !== JSON.stringify(remoteView)) schedule()
      } finally {
        remoteRead = null
      }
    })()
    return remoteRead
  }

  /** Whether a pressed card is one of the other Mac's, which only its daemon can send. */
  function isRemoteOffer(offerId) {
    return Boolean(remoteUrl && remoteView?.sessions?.some((session) => session.offer?.id === offerId))
  }

  /** Runs refreshes one at a time; a request during a run starts one more afterwards. */
  async function refresh(focusChanged = false) {
    pendingFocus ||= focusChanged
    if (running) {
      rerun = true
      return running
    }
    running = (async () => {
      do {
        rerun = false
        const focus = pendingFocus
        pendingFocus = false
        try {
          await refreshOnce(focus)
        } catch (error) {
          orca.log(`milestone: refresh failed: ${error.message}`)
        }
      } while (rerun)
    })()
    try {
      await running
    } finally {
      running = null
    }
  }

  const sendOffer = createNextSender({
    readOffers: async () => (await readOrca(cli, runCli, readers)).offers ?? [],
    run: runArgs,
    grantRest: (sessionId) => grants.grant(sessionId),
    restart: createRestarter({ home, run: runArgs, readLaunch: readers.readLaunch, readScreen: (handle) => readTerminalScreen(runArgs, handle) })
  })

  /** Sends the prompt of a pressed button to its agent; the panel shows what went wrong. */
  async function sendNext(request) {
    if (isRemoteOffer(request?.offer)) {
      const result = await remote.press(remoteUrl, request)
      if (result.sent) void readRemote()
      return result
    }
    try {
      const result = await sendOffer(request)
      if (result.sent) schedule(true)
      return result
    } catch (error) {
      orca.log(`milestone: could not send the next step: ${error.message}`)
      return { sent: false, reason: 'failed' }
    }
  }

  function schedule(focusChanged = false) {
    pendingFocus ||= focusChanged
    clearTimeout(timer)
    timer = setTimeout(() => void refresh(), DEBOUNCE_MS)
  }

  /** Orca focused another workspace, here or on a paired server. */
  function focusChanged(focused) {
    context = focused ?? null
    schedule(true)
  }

  function agentChanged({ paneKey, state, mainAgent }) {
    const key = `${state}\n${mainAgent?.state ?? ''}`
    if (paneStates.get(paneKey) === key) return
    paneStates.set(paneKey, key)
    schedule(true)
  }

  function start() {
    started ??= (async () => {
      await mkdir(tasksRoot, { recursive: true })
      await mkdir(progressRoot, { recursive: true })
      watchDir(tasksRoot, (_event, name) => {
        if (name && !String(name).endsWith('.lock')) schedule()
      })
      watchDir(progressRoot, () => schedule())
      // The slow sync also notices a daemon named or cleared in the settings.
      setInterval(() => {
        schedule(true)
        void readRemote()
      }, SYNC_MS)
      // Not awaited: a daemon out of reach must not hold up the first view.
      void readRemote()
      await refresh(true)
    })()
    return started
  }

  return { start, refresh, schedule, focusChanged, agentChanged, view, openWorkspace, sendNext, readRemote }
}
