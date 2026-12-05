/**
 * dsh-ide-ui — serves the editor panel's single-page chat UI from the harness
 * origin, streams one session's output to it, and turns the panel into the
 * approval answerer for the sessions it owns.
 *
 * Same-origin matters twice: the page inherits the browser authentication
 * cookie, so `/api/*` calls and the `/api/ide/stream` EventSource work without
 * passing a token around, and no CORS surface is opened.
 *
 * Streaming: the panel used to poll `session/page`, which cannot show tokens as
 * they arrive. This plugin instead subscribes to the Host's own event bus
 * (`session/event` for durable records, `agent/assistant-stream` for the dense
 * live frames the model adapter emits) and forwards both over one Server-Sent
 * Events response. SSE is deliberate: it reconnects by itself, needs no
 * hand-written framing, and the Host's HTTP bridge already streams a Response
 * body with backpressure.
 *
 * Approvals: `dsh-user-approval` asks a Cordis waterfall; whoever answers first
 * owns the decision. The Web UI's own answerer forwards each request to a
 * connected browser client, so a panel-only session would otherwise show its
 * permission prompt in the desktop window — or nowhere, if that window is
 * behind the IDE. This plugin prepends one listener that answers only for
 * sessions with a live panel subscription, and delegates everything else with
 * `next()`. Pending requests fail closed (`unavailable`) when the panel goes
 * away, matching the approval seam's own no-answerer behavior.
 *
 * Plan mode is enforced with `tools.guard` rather than prompt wording. A guard
 * runs after the pre-execute waterfall and can only deny, so once the panel
 * reports Plan mode, write and execute tools are refused outright — the model
 * cannot talk its way past it. (Cline's Plan mode relies on system-prompt text
 * alone, which its own issue tracker records as frequently ignored.)
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-ide-ui'

/** Panel page. */
const PAGE_PATH = '/api/ide-panel'

/** Plan-mode state toggle used by the panel. */
const PLAN_PATH = '/api/ide/plan-mode'

/** Resolves the workspace id for the panel's project directory. */
const CONTEXT_PATH = '/api/ide/context'

/** Live session feed (Server-Sent Events). */
const STREAM_PATH = '/api/ide/stream'

/** One-shot answer to a pending approval prompt. */
const APPROVAL_PATH = '/api/ide/approval'

/** Account balance for the panel's top bar. */
const BALANCE_PATH = '/api/ide/balance'

/**
 * Reads the OS clipboard for the panel.
 *
 * JCEF does not reliably forward clipboard images or copied files to the page
 * (`clipboardData.files` stays empty), so the panel asks the Host instead. Only
 * used on Windows and only from the same origin, so this stays a local read.
 */
const CLIPBOARD_PATH = '/api/ide/clipboard'

/**
 * The panel's answer to one `user-questions/request` batch.
 *
 * `ask_user_question` (and any other caller of `ctx.userQuestions.ask()`) blocks
 * the tool call until an answerer claims the waterfall. The desktop window's own
 * answerer only draws that card in the desktop UI, so a panel-only session would
 * wait forever; this plugin claims the request for panel-watched sessions and
 * returns the batch the panel posts here.
 */
const QUESTIONS_PATH = '/api/ide/questions'
const QUESTIONS_WATCH_PATH = '/api/ide/questions/watch'
/**
 * Open-one-file route for panel click-through.
 *
 * The IDE plugin (dsh-ide-bridge jar) runs an MCP relay on 64343 that forwards
 * to the IDE's own MCP server on 64342. Calls are JSON-RPC over Streamable HTTP;
 * the tool we need is `open_file_in_editor`.
 */
const OPEN_FILE_PATH = '/api/ide/open-file'
const MCP_RELAY_URL = 'http://127.0.0.1:64343/mcp'
const MCP_PROTOCOL_VERSION = '2025-06-18'
let mcpSessionId = null
let mcpRequestId = 1
/** A watched tab whose panel stopped heartbeating releases its claim. */
const WATCH_TTL_MS = 90_000

/** Reads and changes the panel session's permission preset. */
const PERMISSION_PATH = '/api/ide/permission'

/** Archived session ids of the workspace, used to hide them in the panel. */
const ARCHIVED_PATH = '/api/ide/archived'

/** Keeps an idle EventSource (and its Chromium socket) out of proxy timeouts. */
const HEARTBEAT_MS = 15_000

/**
 * How long a pending approval survives its panel disconnecting. An IDE refresh
 * or a reconnecting EventSource must not turn a live prompt into a failure, but
 * a closed panel must not keep a tool blocked forever either.
 */
const PANEL_GRACE_MS = 10_000

/** Where this module lives, so the HTML is found next to it. */
const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * Tools refused while Plan mode is on.
 *
 * A deny-list is used rather than an allow-list so ordinary read-only and
 * bookkeeping tools (read, glob, grep, todo, web) keep working without being
 * enumerated — a new read-only tool should not need a code change here.
 */
const WRITE_TOOLS = new Set([
  // Harness filesystem and shell
  'write',
  'edit',
  'ops_bash',
  'ops_replace',
  'pwsh',
  'apply_patch',
  'str_replace_editor',
  // IDE mutations and executions (MCP, prefixed by the tool bridge)
  'mcp__ide__apply_patch',
  'mcp__ide__create_new_file',
  'mcp__ide__rename_refactoring',
  'mcp__ide__reformat_file',
  'mcp__ide__execute_run_configuration',
  'mcp__ide__execute_terminal_command',
  'mcp__ide__build_project',
])

/** Sessions whose panel switched to Plan mode. Keyed by session id (`agent.id`). */
const planSessions = new Set()

/**
 * Clipboard reader run in its own PowerShell process.
 *
 * Windows PowerShell needs an STA thread for the clipboard, and a FileDropList
 * plus a bitmap cannot both be read from one apartment safely, so this writes
 * the bitmap to a file and reports paths; the caller moves the bytes out and
 * deletes the directory. Files win over a bitmap: copying files in Explorer
 * sometimes also puts a preview bitmap on the clipboard.
 *
 * @param OutDir - scratch directory the caller owns.
 */
const CLIPBOARD_SCRIPT = `
param([string]$OutDir)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$result = @{ kind = 'empty' }
for ($attempt = 0; $attempt -lt 5; $attempt++) {
  try {
    $paths = [System.Windows.Forms.Clipboard]::GetFileDropList()
    if ($paths -ne $null -and $paths.Count -gt 0) {
      $result = @{ kind = 'files'; paths = @($paths) }
      break
    }
  } catch {
  }
  try {
    $image = [System.Windows.Forms.Clipboard]::GetImage()
    if ($image -ne $null) {
      $png = Join-Path $OutDir 'clipboard.png'
      $image.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
      $result = @{ kind = 'image'; path = $png; width = $image.Width; height = $image.Height }
      $image.Dispose()
      break
    }
  } catch {
  }
  Start-Sleep -Milliseconds 120
}
$json = $result | ConvertTo-Json -Compress
# Written as UTF-8 without BOM: the console codepage would mangle non-ASCII paths.
[System.IO.File]::WriteAllText((Join-Path $OutDir 'result.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
$json
`

/**
 * Clipboard writer run in its own PowerShell process.
 *
 * The text arrives in a file, so no quoting, newline, or console-codepage
 * problem can corrupt it; `Set-Clipboard` writes the Windows clipboard that the
 * JCEF page may not be allowed to write from JavaScript.
 *
 * @param TextPath - UTF-8 file holding the exact text to copy.
 */
const CLIPBOARD_WRITE_SCRIPT = `
param([string]$TextPath)
$ErrorActionPreference = 'Stop'
$text = [System.IO.File]::ReadAllText($TextPath, [System.Text.Encoding]::UTF8)
# 剪贴板常被别的进程短暂占用，Set-Clipboard 会抛 ExternalException，重试几次即可。
for ($attempt = 0; $attempt -lt 8; $attempt++) {
  try {
    Set-Clipboard -Value $text
    Write-Output '{"ok":true}'
    exit 0
  } catch {
    Start-Sleep -Milliseconds 120
  }
}
throw 'clipboard write failed: clipboard is locked by another process'
`

/** Media types the panel accepts for clipboard files; anything else travels verbatim. */
const CLIPBOARD_MEDIA = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
}

/**
 * Run one clipboard script and collect its stdout.
 * @param scriptPath - script to execute.
 * @param scriptArgs - extra arguments appended after `-File <script>`.
 * @param timeoutMs - hard cap; a hung clipboard owner must not hang the panel.
 * @returns the JSON line the script printed.
 */
function runPowerShell(scriptPath, scriptArgs, timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...scriptArgs],
      { windowsHide: true },
    )
    const chunks = []
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('clipboard read timed out'))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error('powershell exited ' + code + (stderr === '' ? '' : ': ' + stderr.trim().slice(0, 300))))
        return
      }
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
}

function readPage() {
  return readFileSync(join(HERE, 'ui', 'index.html'), 'utf8')
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** The wire projection of one pending approval; keeps the settle closure private. */
function approvalView(entry) {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    toolName: entry.toolName,
    ...(entry.callId === undefined ? {} : { callId: entry.callId }),
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.displayReason === undefined ? {} : { displayReason: entry.displayReason }),
    createdAt: entry.createdAt,
  }
}

/** The wire projection of one pending question batch; keeps the settle closure private. */
function questionView(entry) {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    ...(entry.callId === undefined ? {} : { callId: entry.callId }),
    timed: entry.timed === true,
    questions: entry.questions,
    createdAt: entry.createdAt,
  }
}

/**
 * The answer a question settles with when nobody can answer it.
 *
 * There is no "unavailable" answer in this protocol, so every item is skipped
 * (`selected: []`), which the tool's contract documents as the user skipping.
 */
function skippedAnswer(questions) {
  return {
    answers: (Array.isArray(questions) ? questions : []).map((item) => ({
      id: String(item?.id ?? ''),
      selected: [],
    })),
  }
}

/**
 * Owns the panel connections and the approval prompts waiting on them.
 *
 * Both halves are keyed by session because a panel shows exactly one session:
 * an approval is only routed to (and only answered from) a session with a live
 * subscriber, and a subscriber that goes away fails its prompts closed after a
 * short grace period.
 */
function createPanelHub() {
  /** session id -> live SSE writers. */
  const subscribers = new Map()
  /** approval request id -> pending prompt (with its settling closure). */
  const pending = new Map()
  /** user-questions request id -> pending batch (with its settling closure). */
  const questionPending = new Map()
  /** session id -> timer that fails pending prompts after a disconnect. */
  const graces = new Map()
  /**
   * Sessions the panel keeps open in a tab.
   *
   * A background tab has no SSE subscriber, but the user still wants its
   * questions in the panel — switching away must not hand them to the desktop
   * window. The panel registers these ids and heartbeats them; an entry expires
   * once it stops, so a closed panel cannot swallow questions forever.
   */
  const watched = new Set()
  let watchedAt = 0
  /** 面板是否在前台（有焦点且没被隐藏）；审批只在前台时交给面板。 */
  let watchedVisible = false

  const broadcast = (sessionId, event, data) => {
    const writers = subscribers.get(sessionId)
    if (writers === undefined) return
    for (const write of writers) write(event, data)
  }

  const failSession = (sessionId) => {
    for (const entry of [...pending.values()]) {
      if (entry.sessionId === sessionId) entry.settle('unavailable')
    }
    for (const entry of [...questionPending.values()]) {
      if (entry.sessionId === sessionId) entry.settle(skippedAnswer(entry.questions))
    }
  }

  const cancelGrace = (sessionId) => {
    const timer = graces.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    graces.delete(sessionId)
  }

  return {
    /** Whether a panel is currently watching this session. */
    hasSubscriber(sessionId) {
      const writers = subscribers.get(sessionId)
      return writers !== undefined && writers.size > 0
    },

    /**
     * Take over the sessions the panel has open in tabs (heartbeat).
     *
     * An empty list means the panel is closing: nothing can answer its questions
     * any more, so those batches settle as skipped instead of blocking a turn
     * forever.
     *
     * @param sessionIds - panel tab sessions; replaces the previous set.
     */
    watch(sessionIds, visible) {
      watchedVisible = visible === true
      const ids = (Array.isArray(sessionIds) ? sessionIds : [])
        .filter((id) => typeof id === 'string' && id !== '')
      if (ids.length === 0) {
        for (const entry of [...questionPending.values()]) {
          if (!this.hasSubscriber(entry.sessionId)) entry.settle(skippedAnswer(entry.questions))
        }
        watched.clear()
        watchedAt = 0
        return
      }
      watched.clear()
      for (const id of ids) watched.add(id)
      watchedAt = Date.now()
    },

    /** 面板此刻是否在前台；失焦/隐藏时不接管审批，交给桌面端。 */
    panelVisible() {
      if (watchedAt === 0 || Date.now() - watchedAt > WATCH_TTL_MS) return false
      return watchedVisible === true
    },

    /** A watched tab whose heartbeat is stale stops claiming new questions. */
    isWatched(sessionId) {
      if (watchedAt === 0 || Date.now() - watchedAt > WATCH_TTL_MS) return false
      return watched.has(sessionId)
    },

    /** Pending question batches, for the panel's "waiting for an answer" dots. */
    pendingQuestions() {
      return [...questionPending.values()].map((entry) => ({
        sessionId: entry.sessionId,
        count: Array.isArray(entry.questions) ? entry.questions.length : 0,
        createdAt: entry.createdAt,
      }))
    },

    /** Register one SSE writer; returns its disposer. */
    subscribe(sessionId, write) {
      let writers = subscribers.get(sessionId)
      if (writers === undefined) {
        writers = new Set()
        subscribers.set(sessionId, writers)
      }
      writers.add(write)
      // A panel reconnecting inside the grace window keeps its pending prompts.
      cancelGrace(sessionId)
      return () => {
        const live = subscribers.get(sessionId)
        if (live !== undefined) {
          live.delete(write)
          if (live.size === 0) subscribers.delete(sessionId)
        }
        if (subscribers.has(sessionId)) return
        const timer = setTimeout(() => {
          graces.delete(sessionId)
          failSession(sessionId)
        }, PANEL_GRACE_MS)
        timer.unref?.()
        graces.set(sessionId, timer)
      }
    },

    /** Prompts that arrived before this subscriber connected. */
    pendingFor(sessionId) {
      return [...pending.values()]
        .filter((entry) => entry.sessionId === sessionId)
        .map(approvalView)
    },

    /**
     * Ask the panel and wait for its decision.
     *
     * @param sessionId - session whose panel should answer.
     * @param request - Host approval request (tool identity, reason, signal).
     * @returns the closed approval outcome; the signal settles `cancelled`.
     */
    ask(sessionId, request) {
      const id = randomUUID()
      return new Promise((resolve) => {
        const signal = request.signal
        let settled = false
        const settle = (outcome) => {
          if (settled) return
          settled = true
          pending.delete(id)
          if (signal !== undefined) signal.removeEventListener('abort', onAbort)
          resolve(outcome)
          broadcast(sessionId, 'approval-resolved', { id, outcome })
        }
        // Resolves the approval seam's race with the turn's abort signal; a
        // late decision from the panel is then simply unknown and dropped.
        const onAbort = () => settle('cancelled')
        const entry = {
          id,
          sessionId,
          toolName: typeof request.toolName === 'string' ? request.toolName : 'tool',
          callId: request.callId,
          reason: request.reason,
          displayReason: request.displayReason,
          createdAt: Date.now(),
          settle,
        }
        pending.set(id, entry)
        console.log('[dsh-ide-ui] approval asked', sessionId, entry.toolName, id)
        if (signal !== undefined) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }
        broadcast(sessionId, 'approval', approvalView(entry))
      })
    },

    /** Resolve one prompt from the panel. Unknown ids mean it already settled. */
    answer(id, outcome) {
      const entry = pending.get(id)
      if (entry === undefined) return undefined
      entry.settle(outcome)
      return outcome
    },

    /** Question batches that arrived before this subscriber connected. */
    questionsFor(sessionId) {
      return [...questionPending.values()]
        .filter((entry) => entry.sessionId === sessionId)
        .map(questionView)
    },

    /**
     * Forward one `user-questions/request` to the panel and wait for its answer.
     *
     * @param sessionId - session whose panel should answer.
     * @param request - the request payload (`questions`, optional `wait`, `signal`).
     * @returns the answer batch; an aborted request or a vanished panel settles
     *   as "every item skipped", which never grants anything.
     */
    askQuestion(sessionId, request) {
      const id = randomUUID()
      const questions = Array.isArray(request?.questions) ? request.questions : []
      return new Promise((resolve) => {
        const signal = request?.signal
        let settled = false
        const settle = (answer) => {
          if (settled) return
          settled = true
          questionPending.delete(id)
          if (signal !== undefined) signal.removeEventListener('abort', onAbort)
          resolve(answer)
          broadcast(sessionId, 'question-resolved', { id })
        }
        const onAbort = () => settle(skippedAnswer(questions))
        const entry = {
          id,
          sessionId,
          callId: request?.wait?.callId,
          timed: request?.wait?.timed === true,
          questions,
          createdAt: Date.now(),
          settle,
        }
        questionPending.set(id, entry)
        console.log('[dsh-ide-ui] question asked', sessionId, questions.length, id)
        if (signal !== undefined) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }
        broadcast(sessionId, 'question', questionView(entry))
      })
    },

    /** Resolve one question batch from the panel. Unknown ids are already settled. */
    answerQuestion(id, answers) {
      const entry = questionPending.get(id)
      if (entry === undefined) return undefined
      entry.settle({ answers })
      return answers
    },

    /** Plugin unload: no panel survives to answer, so fail everything closed. */
    dispose() {
      for (const sessionId of [...subscribers.keys()]) subscribers.delete(sessionId)
      for (const timer of graces.values()) clearTimeout(timer)
      graces.clear()
      for (const entry of [...pending.values()]) entry.settle('unavailable')
      for (const entry of [...questionPending.values()]) entry.settle(skippedAnswer(entry.questions))
    },
  }
}

/**
 * Resolve every service before `apply` runs.
 *
 * A static inject list makes the loader wait, instead of relying on the
 * `ctx.inject` callbacks being re-run when a service appears later (which,
 * under DSH 0.2.2's profile composition, could leave the routes unregistered).
 */
export const inject = ['tools', 'connection', 'workspaceRegistry', 'sessions']

export function apply(ctx) {
  // Enforce at the tool boundary: a denial here cannot be overridden later in
  // the pipeline, and the model sees the reason as the tool's failure.
  ctx.effect(() => {
    const dispose = ctx.tools.guard((execution) => {
        // Only the session whose panel is in Plan mode is restricted; other
        // sessions (and subagents without an agent) keep full access.
        const sessionId = execution.agent?.id
        if (sessionId === undefined || !planSessions.has(sessionId)) {
          return undefined
        }
        if (!WRITE_TOOLS.has(execution.name)) {
          return undefined
        }
        return '计划模式已开启：当前只允许只读操作。请先切回 Act 模式再执行写操作或命令。'
      })
    console.log('[dsh-ide-ui] plan-mode guard registered')
    return () => dispose()
  }, 'dsh-ide-ui: plan mode guard')

  const hub = createPanelHub()

  // Prepend: the approval seam runs listeners outermost-first, and the Web UI's
  // own answerer forwards every request to a connected browser. A panel-owned
  // session must be decided where its user is looking — the IDE — so this
  // listener claims it before that forwarding happens. Everything else falls
  // through with `next()`, keeping the desktop prompt for desktop sessions.
  ctx.on('approval/request', (request, next) => {
    const sessionId = request?.agent?.session?.id
    if (typeof sessionId !== 'string') return next()
    // 面板只有在前台（有焦点）时才接管审批：否则用户在桌面端干活时，
    // 确认框会跑到 IDEA 面板里，桌面端完全看不到。
    if (!hub.hasSubscriber(sessionId) || !hub.panelVisible()) return next()
    return hub.ask(sessionId, request)
  }, { prepend: true })

  // Same precedence for `ask_user_question`: the tool call blocks until an
  // answerer claims this waterfall, and the desktop answerer only draws its card
  // in the desktop window. A panel-watched session is answered where its user is
  // looking; everything else falls through with `next()`.
  ctx.on('user-questions/request', (request, next) => {
    const sessionId = request?.agent?.session?.id
    if (typeof sessionId !== 'string') return next()
    // A tab the panel keeps open counts even while the user looks elsewhere.
    if (!hub.hasSubscriber(sessionId) && !hub.isWatched(sessionId)) return next()
    return hub.askQuestion(sessionId, request)
  }, { prepend: true })

  ctx.effect(() => () => {
    hub.dispose()
    console.log('[dsh-ide-ui] panel hub disposed')
  }, 'dsh-ide-ui: panel approvals')

  const registry = ctx.workspaceRegistry
  const sessions = ctx.sessions

    const servePage = async () => new Response(readPage(), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    })

    /**
     * Resolves the workspace for a directory. `create` is idempotent — it
     * returns the existing record for a known path — so the panel can call it on
     * every boot and always get a stable id to create the session under.
     */
    const serveContext = async (request) => {
      const cwd = new URL(request.url).searchParams.get('cwd') ?? ''
      if (cwd.length === 0) {
        return json({ error: 'cwd required' }, 400)
      }
      try {
        const project = await registry.create(cwd)
        return json({ workspaceId: project?.id ?? null, path: project?.path ?? cwd })
      } catch (error) {
        console.error('[dsh-ide-ui] workspace resolve failed', error)
        return json({ error: String(error?.message ?? error) }, 500)
      }
    }

    /**
     * Archived session ids of the current workspace. The panel filters its
     * recent-session list with this, so sessions archived in the desktop UI are
     * hidden too — not just the ones archived from the panel.
     */
    const serveArchived = async () => json({
      archivedSessionIds: [...(registry.archivedSessionIds ?? [])],
    })

    const servePlan = async (request) => {      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'invalid body' }, 400)
      }
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : null
      if (sessionId === null) {
        return json({ error: 'sessionId required' }, 400)
      }
      if (body.enabled === true) {
        planSessions.add(sessionId)
      } else {
        planSessions.delete(sessionId)
      }
      console.log('[dsh-ide-ui] plan mode', sessionId, '=', planSessions.has(sessionId))
      return json({ sessionId, planMode: planSessions.has(sessionId) })
    }

    /**
     * One SSE response per open panel. The opening payload is the whole current
     * log (so a reconnect after a desktop restart rebuilds the transcript), then
     * durable records and live assistant frames follow until the socket closes.
     */
    const serveStream = (request) => {
      const sessionId = new URL(request.url).searchParams.get('sessionId') ?? ''
      const session = sessionId === '' ? undefined : sessions.get(sessionId)
      if (session === undefined) {
        return json({ error: 'unknown session', sessionId }, 404)
      }

      const encoder = new TextEncoder()
      let cleanup = () => {}
      const stream = new ReadableStream({
        start(controller) {
          let closed = false
          let heartbeat
          const disposers = []

          const write = (chunk) => {
            if (closed) return
            try {
              controller.enqueue(encoder.encode(chunk))
            } catch {
              // The peer vanished between the abort signal and this write.
              closed = true
            }
          }
          const send = (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)

          const stop = () => {
            if (closed) return
            closed = true
            clearInterval(heartbeat)
            for (const dispose of disposers) {
              try {
                dispose()
              } catch {
                // A disposer that already ran is the desired state.
              }
            }
            request.signal.removeEventListener('abort', stop)
            try {
              controller.close()
            } catch {
              // Closing twice is only a race with the transport teardown.
            }
          }
          cleanup = stop

          disposers.push(hub.subscribe(sessionId, send))
          disposers.push(ctx.on('session/event', (target, event) => {
            if (target.id !== sessionId) return
            send('event', event)
          }, { global: true }))
          disposers.push(ctx.on('agent/assistant-stream', ({ agent, frame }) => {
            if (agent?.session?.id !== sessionId) return
            send('assistant', frame)
          }, { global: true }))

          request.signal.addEventListener('abort', stop, { once: true })
          heartbeat = setInterval(() => write(': ping\n\n'), HEARTBEAT_MS)
          heartbeat.unref?.()

          let events = []
          try {
            events = session.snapshotEvents()
          } catch (error) {
            // The session was disposed between the lookup and this read; an
            // empty baseline still lets the live listeners take over.
            console.warn('[dsh-ide-ui] snapshot read failed', error)
          }
          send('snapshot', {
            sessionId,
            cursor: events.at(-1)?.seq ?? -1,
            events,
          })
          // A prompt may already be waiting (panel reloaded mid-turn).
          for (const view of hub.pendingFor(sessionId)) send('approval', view)
          // ... and so may a question batch waiting on an answer.
          for (const view of hub.questionsFor(sessionId)) send('question', view)

          if (request.signal.aborted) stop()
        },
        cancel() {
          cleanup()
        },
      })

      return new Response(stream, {
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          'x-accel-buffering': 'no',
        },
      })
    }

    /**
     * The panel's tab set, sent on every switch and then as a heartbeat.
     *
     * Registering background tabs here is what keeps their questions in the
     * panel: without it, switching away makes `hasSubscriber` false and the next
     * question goes to the desktop window, where the panel user never sees it.
     */
    const serveQuestionsWatch = async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'invalid body' }, 400)
      }
      hub.watch(Array.isArray(body?.sessionIds) ? body.sessionIds : [], body?.visible === true)
      return json({ ok: true, pending: hub.pendingQuestions() })
    }

    /**
     * One JSON-RPC call to the IDE MCP relay.
     *
     * @param method - JSON-RPC method (`initialize`, `tools/list`, `tools/call`).
     * @param params - method params.
     * @param timeoutMs - hard cap; a dead IDE must not hang the panel.
     */
    const mcpPost = async (method, params, timeoutMs = 8000) => {
      const body = { jsonrpc: '2.0', method }
      const isNotification = method.startsWith('notifications/')
      if (!isNotification) body.id = mcpRequestId++
      if (params !== undefined) body.params = params
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      }
      if (mcpSessionId !== null) headers['mcp-session-id'] = mcpSessionId
      const response = await fetch(MCP_RELAY_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const session = response.headers.get('mcp-session-id')
      if (session !== null && session.length > 0) mcpSessionId = session
      if (!response.ok) {
        const error = new Error('MCP relay HTTP ' + response.status)
        error.status = response.status
        throw error
      }
      if (isNotification) return undefined
      const contentType = response.headers.get('content-type') ?? ''
      let payload
      if (contentType.includes('text/event-stream')) {
        const text = await response.text()
        const line = text.split('\n').find((item) => item.startsWith('data:'))
        payload = JSON.parse(line.slice(5).trim())
      } else {
        payload = await response.json()
      }
      if (payload?.error !== undefined) throw new Error(payload.error.message ?? 'MCP error')
      return payload?.result
    }

    /** Handshake once; a 404 means the IDE restarted and wants a new session. */
    const mcpHandshake = async () => {
      mcpSessionId = null
      await mcpPost('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-ide-panel', version: '1.0.0' },
      })
      await mcpPost('notifications/initialized')
    }

    /**
     * Ask the IDE to open a file at a line.
     *
     * The tool schema differs between IDE builds, so the argument names are read
     * from `tools/list` instead of being hard-coded.
     */
    /**
     * Resolve a bare filename to a project-relative path.
     *
     * The IDE opens `foo.java` only if it can find it from the project root, so
     * references like `VioLog.java:399`（模型常这么写）必须先搜一次。
     *
     * @param fileName - plain file name without any directory part.
     * @returns every matching project-relative path (may be empty).
     */
    const resolveBySearch = async (fileName) => {
      const found = await mcpPost('tools/call', {
        name: 'search_file',
        arguments: { q: '**/' + fileName, limit: 10 },
      }, 12000)
      const collect = (items) => (Array.isArray(items) ? items : [])
        .map((item) => (typeof item?.filePath === 'string' ? item.filePath : null))
        .filter((item) => typeof item === 'string')
      const structured = collect(found?.structuredContent?.items)
      if (structured.length > 0) return structured
      // 有些 IDE 版本只把 JSON 塞进 content[].text
      for (const part of found?.content ?? []) {
        if (part?.type !== 'text' || typeof part.text !== 'string') continue
        try {
          const parsed = JSON.parse(part.text)
          const list = collect(parsed?.items)
          if (list.length > 0) return list
        } catch {
          // 不是 JSON 就跳过
        }
      }
      return []
    }

    /**
     * Where the IDE's MCP server thinks the project root is.
     *
     * The panel session and the IDE may belong to different workspaces (two IDEA
     * windows), in which case every relative path silently resolves to nothing.
     * Cached briefly so each click does not pay for a tree walk.
     */
    let ideProjectRoot = null
    let ideProjectRootAt = 0

    const currentIdeProjectRoot = async () => {
      if (ideProjectRoot !== null && Date.now() - ideProjectRootAt < 60_000) return ideProjectRoot
      try {
        const result = await mcpPost('tools/call', {
          name: 'list_directory_tree',
          arguments: { directoryPath: '', maxDepth: 1 },
        }, 8000)
        const text = (result?.content ?? []).find((part) => part?.type === 'text')?.text ?? ''
        const parsed = JSON.parse(text)
        const firstLine = String(parsed?.tree ?? '').split('\n')[0]?.trim() ?? ''
        const root = firstLine.replace(/[\\/]+$/, '')
        if (root !== '') {
          ideProjectRoot = root
          ideProjectRootAt = Date.now()
        }
      } catch {
        // 拿不到项目根就跳过校验，让 open 自己报错
      }
      return ideProjectRoot
    }

    /**
     * Append one line to the open-file log.
     *
     * The desktop shell swallows stdout, so a file next to bridge.json is the
     * only way to see what a panel click actually did.
     *
     * @param line - already formatted message.
     */
    const openFileLog = (line) => {
      try {
        const base = process.env.LOCALAPPDATA
          || join(process.env.USERPROFILE ?? process.env.HOME ?? '.', 'AppData', 'Local')
        mkdirSync(join(base, 'dsh-ide-bridge'), { recursive: true })
        appendFileSync(join(base, 'dsh-ide-bridge', 'open-file.log'), new Date().toISOString() + ' ' + line + '\n')
      } catch {
        // 日志失败不能影响打开文件
      }
    }

    /**
     * Try the companion IDE plugin first: it can navigate to a line, which the
     * MCP tool cannot. The plugin writes one state file per IDE instance
     * (`openfile-bridge-<pid>.json`) so several windows stay independent.
     *
     * @returns the opened {file, line}, or null when no plugin answered.
     */
    const openViaIdePlugin = async (path, line, cwd) => {
      let entries = []
      try {
        const base = process.env.LOCALAPPDATA
          || join(process.env.USERPROFILE ?? process.env.HOME ?? '.', 'AppData', 'Local')
        const dir = join(base, 'dsh-ide-bridge')
        for (const name of readdirSync(dir)) {
          if (!/^openfile-bridge-\d+\.json$/.test(name)) continue
          try {
            const state = JSON.parse(readFileSync(join(dir, name), 'utf8'))
            if (Number.isInteger(state?.port) && state.port > 0) entries.push(state)
          } catch {
            // 坏文件跳过
          }
        }
      } catch {
        return null
      }
      if (entries.length === 0) return null
      const strip = (value) => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      const wantedCwd = strip(cwd)
      const wantedPath = strip(path)
      const score = (state) => {
        let best = 0
        for (const project of state.projects ?? []) {
          const normalized = strip(project)
          if (normalized === '') continue
          if (wantedCwd !== '' && wantedCwd === normalized) best = Math.max(best, 3)
          if (wantedPath.startsWith(normalized + '/')) best = Math.max(best, 2)
        }
        return best
      }
      entries.sort((a, b) => score(b) - score(a))
      for (const state of entries.slice(0, 3)) {
        try {
          const url = 'http://127.0.0.1:' + state.port + '/open?path=' + encodeURIComponent(path)
            + (line === null ? '' : '&line=' + line)
            + (cwd === '' ? '' : '&cwd=' + encodeURIComponent(cwd))
          const response = await fetch(url, { signal: AbortSignal.timeout(2500) })
          const info = await response.json().catch(() => ({}))
          if (info?.ok === true) {
            return { file: String(info.file ?? path), line: Number.isFinite(Number(info.line)) ? Number(info.line) : (line ?? 1) }
          }
        } catch {
          // 插件没装、端口不通或该实例已退出
        }
      }
      return null
    }

    const serveOpenFile = async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'invalid body' }, 400)
      }
      const rawPath = typeof body?.path === 'string' ? body.path.trim() : ''
      if (rawPath === '') return json({ error: 'path required' }, 400)
      const line = Number.isFinite(Number(body?.line)) && Number(body.line) > 0 ? Math.floor(Number(body.line)) : null
      const sessionCwd = typeof body?.cwd === 'string' ? body.cwd.trim() : ''
      openFileLog('request path=' + rawPath + ' line=' + String(line) + ' cwd=' + sessionCwd)

      // 装了配套 IDE 插件时优先用它：能定位到行，且按项目窗口自行匹配
      const bridged = await openViaIdePlugin(rawPath, line, sessionCwd)
      if (bridged !== null) {
        openFileLog('bridged ok ' + bridged.file + ':' + String(bridged.line))
        return json({ ok: true, path: bridged.file, line: bridged.line })
      }

      try {
        if (mcpSessionId === null) await mcpHandshake()
        // 会话工作区与 IDE 项目不一致时，任何搜索都会落空；先明确告诉用户
        const root = await currentIdeProjectRoot()
        if (sessionCwd !== '' && root !== null) {
          const strip = (value) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
          if (strip(sessionCwd) !== strip(root)) {
            openFileLog('cwd mismatch session=' + sessionCwd + ' ide=' + root)
            return json({
              ok: false,
              error: '会话工作区是 ' + sessionCwd + '，但 IDEA 当前打开的是 ' + root + '；请在 IDEA 里打开对应项目，'
                + '或切到该项目的窗口',
            }, 409)
          }
        }
        // 绝对路径先确认落在 IDE 当前项目里；否则 open 只会给一个空壳的 not found 标签
        if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(rawPath)) {
          if (root !== null) {
            const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
            const rootNormalized = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
            if (!normalized.startsWith(rootNormalized + '/')) {
              return json({
                ok: false,
                error: 'IDEA 当前打开的项目是 ' + root + '，这个文件在另一个工作区；请在对应的 IDE 窗口操作',
              }, 409)
            }
          }
        }
        const listed = await mcpPost('tools/list')
        const tool = (listed?.tools ?? []).find((item) => item?.name === 'open_file_in_editor')
        if (tool === undefined) {
          return json({ ok: false, error: 'IDE 没有提供 open_file_in_editor 工具' }, 502)
        }
        const properties = tool.inputSchema?.properties ?? {}
        const pathKey = ['filePath', 'path', 'file', 'fileName'].find((key) => key in properties) ?? 'filePath'
        const lineKey = ['line', 'lineNumber', 'startLine', 'lineStart'].find((key) => key in properties)

        const openOne = async (target) => {
          const args = { [pathKey]: target }
          if (line !== null && lineKey !== undefined) args[lineKey] = line
          const result = await mcpPost('tools/call', { name: 'open_file_in_editor', arguments: args }, 12000)
          return result?.isError !== true
        }

        // 先定位再打开：直接拿原始路径试开会让 IDE 弹一个 "not found" 标签
        // （模型常写 `VioLog.java:399` 这种纯文件名，IDE 从项目根找不到）。
        const normalize = (value) => value.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()

        let relative = rawPath
        if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(rawPath)) {
          const root = await currentIdeProjectRoot()
          if (root !== null) {
            const normalizedRaw = normalize(rawPath)
            const normalizedRoot = normalize(root).replace(/\/+$/, '')
            if (!normalizedRaw.startsWith(normalizedRoot + '/')) {
              return json({
                ok: false,
                error: 'IDEA 当前打开的项目是 ' + root + '，这个文件在另一个工作区；请在对应的 IDE 窗口操作',
              }, 409)
            }
            relative = rawPath.slice(root.length).replace(/^[\\/]+/, '')
          }
        }

        const base = relative.split(/[\\/]/).pop() ?? relative
        const candidates = await resolveBySearch(base)
        if (candidates.length === 0) {
          return json({ ok: false, error: 'IDE 项目里找不到 ' + base }, 404)
        }
        const wanted = normalize(relative)
        const exact = candidates.find((item) => {
          const normalized = normalize(item)
          return normalized === wanted || normalized.endsWith('/' + wanted)
        })
        const target = exact ?? candidates[0]
        const opened = await openOne(target)
        if (!opened) {
          return json({ ok: false, error: 'IDE 打不开 ' + target + '（文件不在当前项目里？）' }, 404)
        }
        console.log('[dsh-ide-ui] opened in IDE', target + (line === null ? '' : ':' + line))
        return json({ ok: true, path: target })
      } catch (error) {
        mcpSessionId = null
        const status = error?.status === 502 ? 502 : 500
        const message = status === 502
          ? 'IDE 的 MCP Server 没开（IDEA: Settings | Tools | MCP Server），面板无法跳转文件'
          : String(error?.message ?? error)
        return json({ ok: false, error: message }, status)
      }
    }

    /** The panel's answer to one question batch. */
    const serveQuestionAnswer = async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'invalid body' }, 400)
      }
      const id = typeof body?.id === 'string' ? body.id : ''
      if (id === '') return json({ error: 'id required' }, 400)
      const raw = Array.isArray(body?.answers) ? body.answers : null
      if (raw === null) return json({ error: 'answers required' }, 400)
      const answers = raw.map((item) => ({
        id: String(item?.id ?? ''),
        selected: Array.isArray(item?.selected) ? item.selected.map((label) => String(label)) : [],
        ...(typeof item?.custom === 'string' && item.custom !== '' ? { custom: item.custom } : {}),
      }))
      const outcome = hub.answerQuestion(id, answers)
      if (outcome === undefined) return json({ error: 'no pending question' }, 404)
      console.log('[dsh-ide-ui] question answered', id, answers.length)
      return json({ ok: true })
    }

    /** The panel's one-shot approval decision. */
    const serveDecision = async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'invalid body' }, 400)
      }
      const requestId = typeof body?.requestId === 'string' ? body.requestId : ''
      const decision = body?.decision
      if (requestId === '' || (decision !== 'allow' && decision !== 'reject')) {
        return json({ error: 'requestId and decision required' }, 400)
      }
      const outcome = hub.answer(requestId, decision === 'allow' ? 'allowed-once' : 'rejected')
      if (outcome === undefined) {
        return json({ error: 'no pending approval' }, 404)
      }
      console.log('[dsh-ide-ui] approval answered', requestId, '=', outcome)
      return json({ ok: true, outcome })
    }

    /**
     * The panel's permission picker. Reading returns the preset catalog plus the
     * session's effective preset; writing switches it through the same service
     * the desktop UI uses, which appends the three durable knob events.
     */
    const servePermission = async (request) => {
      // Optional capability: a composition without the preset service keeps the
      // panel working, it just hides the picker (the route answers 501).
      const permissionPresets = ctx.get('permissionPresets')
      if (permissionPresets === undefined) {
        return json({ error: 'permission presets are not composed in this profile' }, 501)
      }
      const url = new URL(request.url)
      let sessionId = ''
      let preset = ''
      if (request.method === 'GET') {
        sessionId = url.searchParams.get('sessionId') ?? ''
      } else {
        let body
        try {
          body = await request.json()
        } catch {
          return json({ error: 'invalid body' }, 400)
        }
        sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
        preset = typeof body?.preset === 'string' ? body.preset : ''
      }
      const session = sessionId === '' ? undefined : sessions.get(sessionId)
      if (session === undefined) {
        return json({ error: 'unknown session', sessionId }, 404)
      }
      const catalog = permissionPresets.catalog()
      if (request.method === 'GET') {
        return json({
          current: permissionPresets.current(session),
          options: catalog.options,
          defaultPreset: catalog.defaultPreset,
        })
      }
      if (preset === '') {
        return json({ error: 'preset required' }, 400)
      }
      try {
        permissionPresets.set(session, preset)
      } catch (error) {
        return json({ error: String(error?.message ?? error) }, 400)
      }
      const option = catalog.options.find((item) => item.value === preset)
      console.log('[dsh-ide-ui] permission preset', sessionId, '=', preset)
      return json({ ok: true, current: permissionPresets.current(session), name: option?.name ?? preset })
    }

    /**
     * The top bar's balance chip: the signed-in DeepSeek account's wallets,
     * grouped the way the cost meter groups them (value = topped up,
     * bonusWallets = granted), preferring CNY when several currencies exist.
     *
     * The account service is optional; a profile without it hides the chip
     * instead of surfacing an error in the panel.
     */
    const serveBalance = async () => {
      const account = ctx.get('deepseekAccount')
      if (typeof account?.getBalance !== 'function') {
        return json({ status: 'unavailable' })
      }
      const walletsOf = (list) => {
        if (!Array.isArray(list)) return null
        const out = []
        for (const entry of list) {
          if (entry === null || typeof entry !== 'object') return null
          const currency = String(entry.currency ?? '').toUpperCase()
          const amount = Number(entry.balance)
          if (currency === '' || !Number.isFinite(amount)) return null
          out.push({ currency, amount })
        }
        return out
      }
      try {
        const details = await account.getBalance({
          version: '',
          locale: 'zh',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        })
        const toppedUp = walletsOf(details?.value)
        const granted = walletsOf(details?.bonusWallets)
        if (details === null || details?.status !== 'ready' || toppedUp === null || granted === null) {
          return json({ status: 'signed-out' })
        }
        const totals = new Map()
        for (const wallet of [...toppedUp, ...granted]) {
          totals.set(wallet.currency, (totals.get(wallet.currency) ?? 0) + wallet.amount)
        }
        const currency = totals.has('CNY') ? 'CNY' : [...totals.keys()][0]
        if (currency === undefined) return json({ status: 'empty' })
        const sum = (list) => list
          .filter((wallet) => wallet.currency === currency)
          .reduce((acc, wallet) => acc + wallet.amount, 0)
        return json({
          status: 'ok',
          currency,
          total: sum([...toppedUp, ...granted]),
          toppedUp: sum(toppedUp),
          granted: sum(granted),
          fetchedAt: Date.now(),
        })
      } catch (error) {
        console.warn('[dsh-ide-ui] balance query failed', error)
        return json({ status: 'error' })
      }
    }

    /**
     * The panel's clipboard fallback.
     *
     * Returns base64 bytes so the page can build a real `File` and reuse the
     * same attachment pipeline; `empty` means the clipboard holds neither files
     * nor a bitmap, which the page treats as "nothing to paste". Failures are
     * reported instead of thrown so a panel never breaks on a busy clipboard.
     */
    const serveClipboard = async () => {
      if (process.platform !== 'win32') {
        return json({ kind: 'unsupported' }, 501)
      }
      let dir
      try {
        dir = await mkdtemp(join(tmpdir(), 'dsh-ide-clip-'))
        const scriptPath = join(dir, 'read-clipboard.ps1')
        await writeFile(scriptPath, CLIPBOARD_SCRIPT, 'utf8')
        const stdout = await runPowerShell(scriptPath, ['-OutDir', dir]).catch((error) => {
          console.warn('[dsh-ide-ui] clipboard script failed', error)
          return ''
        })
        let parsed = {}
        try {
          // The script writes UTF-8 JSON beside the bitmap; stdout is the fallback.
          parsed = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'))
        } catch (error) {
          try {
            parsed = JSON.parse(stdout.trim() || '{}')
          } catch {
            parsed = {}
          }
        }
        if (parsed.kind === 'image' && typeof parsed.path === 'string') {
          const bytes = await readFile(parsed.path)
          return json({
            kind: 'image',
            mediaType: 'image/png',
            name: '剪贴板截图.png',
            bytes: bytes.byteLength,
            ...(Number.isFinite(parsed.width) ? { width: parsed.width } : {}),
            ...(Number.isFinite(parsed.height) ? { height: parsed.height } : {}),
            data: bytes.toString('base64'),
          })
        }
        if (parsed.kind === 'files' && Array.isArray(parsed.paths)) {
          const files = []
          for (const path of parsed.paths.slice(0, 10)) {
            try {
              const info = await stat(path)
              // Folders and oversized files are not clipboard payloads the panel sends.
              if (!info.isFile() || info.size > 40 * 1024 * 1024) continue
              const bytes = await readFile(path)
              files.push({
                name: basename(path),
                mediaType: CLIPBOARD_MEDIA[extname(path).toLowerCase()] ?? 'application/octet-stream',
                bytes: bytes.byteLength,
                data: bytes.toString('base64'),
              })
            } catch {
              // A path that vanished between listing and reading is not a clipboard failure.
            }
          }
          return json(files.length === 0 ? { kind: 'empty' } : { kind: 'files', files })
        }
        return json({ kind: 'empty' })
      } catch (error) {
        console.warn('[dsh-ide-ui] clipboard read failed', error)
        return json({ kind: 'error', message: String(error?.message ?? error) }, 500)
      } finally {
        if (dir !== undefined) rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }

    /**
     * Write one string to the OS clipboard.
     *
     * The panel's code-block copy button uses this when the page itself may not
     * write the clipboard (JCEF denies `navigator.clipboard` and sometimes
     * `execCommand`), so a click always ends up on the Windows clipboard.
     */
    const serveClipboardWrite = async (request) => {
      if (process.platform !== 'win32') {
        return json({ ok: false, error: 'unsupported' }, 501)
      }
      let body
      try {
        body = await request.json()
      } catch {
        return json({ ok: false, error: 'invalid body' }, 400)
      }
      const text = typeof body?.text === 'string' ? body.text : ''
      if (text === '') return json({ ok: false, error: 'text required' }, 400)
      if (text.length > 2_000_000) return json({ ok: false, error: 'too large' }, 413)
      let dir
      try {
        dir = await mkdtemp(join(tmpdir(), 'dsh-ide-clipw-'))
        const textPath = join(dir, 'text.txt')
        await writeFile(textPath, text, 'utf8')
        const scriptPath = join(dir, 'write-clipboard.ps1')
        await writeFile(scriptPath, CLIPBOARD_WRITE_SCRIPT, 'utf8')
        await runPowerShell(scriptPath, ['-TextPath', textPath])
        return json({ ok: true })
      } catch (error) {
        console.warn('[dsh-ide-ui] clipboard write failed', error)
        return json({ ok: false, error: String(error?.message ?? error) }, 500)
      } finally {
        if (dir !== undefined) rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }

    try {
      ctx.connection.registerFetchRoute(ctx, {
        path: PAGE_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: servePage,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: PLAN_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: servePlan,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: CONTEXT_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: serveContext,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: ARCHIVED_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: serveArchived,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: STREAM_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: serveStream,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: APPROVAL_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: serveDecision,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: PERMISSION_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: servePermission,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: BALANCE_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: serveBalance,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: CLIPBOARD_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: (request) => (request.method === 'POST' ? serveClipboardWrite(request) : serveClipboard()),
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: QUESTIONS_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: serveQuestionAnswer,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: QUESTIONS_WATCH_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: serveQuestionsWatch,
      })
      ctx.connection.registerFetchRoute(ctx, {
        path: OPEN_FILE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: serveOpenFile,
      })
      console.log('[dsh-ide-ui] routes registered:', PAGE_PATH, PLAN_PATH, CONTEXT_PATH, ARCHIVED_PATH, STREAM_PATH, APPROVAL_PATH, PERMISSION_PATH, BALANCE_PATH, CLIPBOARD_PATH, QUESTIONS_PATH, QUESTIONS_WATCH_PATH)
  } catch (error) {
    console.error('[dsh-ide-ui] route registration failed', error)
  }
}
