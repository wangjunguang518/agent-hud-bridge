/**
 * Real ACP v1 stdio client provider backed by `@agentclientprotocol/sdk` (`ClientApp` + `ndJsonStream`).
 * Works with any ACP-compatible local agent (`agy acp`, `agent acp`, `codex-acp`, `claude-agent-acp`, etc.).
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import {
  client as createAcpClient,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk'
import type {
  AgentProvider,
  BridgeEventEmitter,
  HudAnnouncement,
  HudTailKind,
  HudTailLine,
  PendingPermission,
  PermissionDecision,
  ProviderInfo,
  QuestionAnswer,
  SessionSnapshot,
} from '../core/types.ts'

const MAX_TAIL_LINES = 20
const MAX_SUMMARY_CHARS = 120
const KILL_GRACE_MS = 3_000

export interface AcpProviderOptions {
  readonly info: ProviderInfo
  readonly emit: BridgeEventEmitter
  readonly probeFn: () => Promise<ProviderInfo>
  readonly resolveCommand?: () => { command: string; args: readonly string[] }
}

interface PendingPermissionEntry {
  readonly request: PendingPermission
  readonly rawOptions: RequestPermissionRequest['options']
  readonly resolve: (response: RequestPermissionResponse) => void
}

interface AcpSessionState {
  snapshot: SessionSnapshot
  history: HudTailLine[]
  tailSeq: number
  textBuffer: string
  thoughtBuffer: string
  promptChain: Promise<void>
  activePromptAbort: boolean
}

function truncate(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars - 1)}…`
}

function extractCommandText(toolCall: ToolCallUpdate): string | undefined {
  const rawInput = toolCall.rawInput
  if (typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
    const record = rawInput as Record<string, unknown>
    for (const key of ['command', 'cmd', 'file_path', 'path']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim()
      }
    }
  }
  return undefined
}

function pickPermissionOptionId(
  options: RequestPermissionRequest['options'],
  decision: PermissionDecision,
  explicitOptionId?: string,
): string | undefined {
  if (explicitOptionId) {
    return options.some(o => o.optionId === explicitOptionId) ? explicitOptionId : undefined
  }
  if (decision === 'allow') {
    return (
      options.find(o => o.kind === 'allow_once')?.optionId
      ?? options.find(o => o.kind === 'allow_always')?.optionId
      ?? options[0]?.optionId
    )
  }
  return (
    options.find(o => o.kind === 'reject_once')?.optionId
    ?? options.find(o => o.kind === 'reject_always')?.optionId
  )
}

export class AcpAgentProvider implements AgentProvider {
  private _info: ProviderInfo
  private readonly emit: BridgeEventEmitter
  private readonly probeFn: () => Promise<ProviderInfo>
  private readonly resolveCommand?: () => { command: string; args: readonly string[] }

  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null
  private conn: ClientConnection | null = null
  private connectPromise: Promise<ClientConnection> | null = null
  private readonly sessions = new Map<string, AcpSessionState>()
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>()
  private disposed = false

  constructor(options: AcpProviderOptions) {
    this._info = options.info
    this.emit = options.emit
    this.probeFn = options.probeFn
    this.resolveCommand = options.resolveCommand
  }

  get info(): ProviderInfo {
    return this._info
  }

  async probe(): Promise<ProviderInfo> {
    const next = await this.probeFn()
    this._info = next
    return next
  }

  listSessions(): SessionSnapshot[] {
    return [...this.sessions.values()].map(s => s.snapshot)
  }

  getSession(sessionId: string): SessionSnapshot | undefined {
    return this.sessions.get(sessionId)?.snapshot
  }

  getHistory(sessionId: string): HudTailLine[] {
    return [...(this.sessions.get(sessionId)?.history ?? [])]
  }

  private pushTail(state: AcpSessionState, kind: HudTailKind, text: string): void {
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    const line: HudTailLine = {
      seq: ++state.tailSeq,
      time: Date.now(),
      kind,
      text: truncate(trimmed, 240),
    }
    state.history.push(line)
    if (state.history.length > 200) {
      state.history.splice(0, state.history.length - 200)
    }
    const tail = state.history.slice(-MAX_TAIL_LINES)
    state.snapshot = { ...state.snapshot, tail, updatedAt: line.time }
  }

  private publishSession(state: AcpSessionState): void {
    this.emit('session.upsert', state.snapshot, state.snapshot.id)
  }

  private emitAnnouncement(
    state: AcpSessionState,
    kind: HudAnnouncement['kind'],
    priority: HudAnnouncement['priority'],
    text: string,
  ): void {
    const announcement: Omit<HudAnnouncement, 'seq'> = {
      time: Date.now(),
      sessionId: state.snapshot.id,
      sessionTitle: state.snapshot.title,
      kind,
      priority,
      text,
    }
    const emitted = this.emit('announcement', announcement, state.snapshot.id)
    // Attach matching seq inside payload for downstream dedup convenience.
    ;(emitted.payload as { seq?: number }).seq = emitted.seq
  }

  private async ensureConnection(): Promise<ClientConnection> {
    if (this.disposed) {
      throw new Error(`Provider ${this._info.id} is disposed`)
    }
    if (this.conn !== null) return this.conn
    if (this.connectPromise !== null) return this.connectPromise

    this.connectPromise = this.spawnAndInitialize()
    try {
      const connection = await this.connectPromise
      this.conn = connection
      return connection
    } catch (error) {
      this.connectPromise = null
      throw error
    }
  }

  private async spawnAndInitialize(): Promise<ClientConnection> {
    const target = this.resolveCommand
      ? this.resolveCommand()
      : { command: this._info.command, args: this._info.args }

    const child = spawn(target.command, [...target.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })
    this.child = child

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text.length > 0 && process.env.HUD_DEBUG === '1') {
        process.stderr.write(`[${this._info.id}] ${text}\n`)
      }
    })

    child.once('exit', (code, signal) => {
      this.child = null
      this.conn = null
      this.connectPromise = null
      // Cancel any pending permission promises so callers never hang.
      for (const [reqId, pending] of this.pendingPermissions.entries()) {
        this.pendingPermissions.delete(reqId)
        pending.resolve({ outcome: { outcome: 'cancelled' } })
        const session = this.sessions.get(pending.request.sessionId)
        if (session) {
          session.snapshot = {
            ...session.snapshot,
            pendingPermission: null,
            phase: this.disposed ? 'aborted' : 'error',
            lastError: this.disposed ? null : `ACP process exited (code=${code}, signal=${signal})`,
            updatedAt: Date.now(),
          }
          this.publishSession(session)
        }
      }
    })

    const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>
    const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    const stream = ndJsonStream(output, input)

    const app = createAcpClient()
      .onNotification('session/update', (ctx) => {
        this.handleSessionUpdate(ctx.params)
      })
      .onRequest('session/request_permission', async (ctx) => {
        return this.handlePermissionRequest(ctx.params)
      })

    const connection = app.connect(stream)

    await connection.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'agent-hud-bridge', version: '0.1.0' },
    })

    return connection
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    const state = this.sessions.get(notification.sessionId)
    if (!state) return
    const update = notification.update
    const now = Date.now()

    switch (update.sessionUpdate) {
      case 'agent_thought_chunk': {
        if (update.content.type === 'text') {
          state.thoughtBuffer += update.content.text
          const lines = state.thoughtBuffer.split('\n')
          if (lines.length > 1) {
            for (const finished of lines.slice(0, -1)) {
              this.pushTail(state, 'thought', finished)
            }
            state.thoughtBuffer = lines[lines.length - 1] ?? ''
          }
          state.snapshot = {
            ...state.snapshot,
            phase: state.snapshot.pendingPermission ? 'attention' : 'thinking',
            currentAction: truncate(state.thoughtBuffer || 'Thinking…', 80),
            updatedAt: now,
          }
          this.publishSession(state)
        }
        break
      }

      case 'agent_message_chunk': {
        if (update.content.type === 'text') {
          state.textBuffer += update.content.text
          const excerpt = truncate(state.textBuffer, MAX_SUMMARY_CHARS)
          state.snapshot = {
            ...state.snapshot,
            lastSummary: excerpt.length > 0 ? excerpt : state.snapshot.lastSummary,
            updatedAt: now,
          }
          this.publishSession(state)
        }
        break
      }

      case 'tool_call': {
        const label = update.title || update.kind || 'tool_call'
        const cmd = extractCommandText(update)
        const action = cmd ? `${label}: ${truncate(cmd, 48)}` : truncate(label, 64)
        this.pushTail(state, 'tool', action)
        state.snapshot = {
          ...state.snapshot,
          phase: state.snapshot.pendingPermission ? 'attention' : 'executing',
          step: state.snapshot.step + 1,
          currentAction: action,
          updatedAt: now,
        }
        this.publishSession(state)
        break
      }

      case 'tool_call_update': {
        if (update.title) {
          const cmd = extractCommandText(update)
          const action = cmd ? `${update.title}: ${truncate(cmd, 48)}` : truncate(update.title, 64)
          state.snapshot = {
            ...state.snapshot,
            currentAction: action,
            updatedAt: now,
          }
          if (update.status === 'completed' || update.status === 'failed') {
            this.pushTail(state, update.status === 'failed' ? 'error' : 'tool', `${action} [${update.status}]`)
          }
          this.publishSession(state)
        }
        break
      }

      case 'session_info_update': {
        if (typeof update.title === 'string' && update.title.trim().length > 0) {
          state.snapshot = {
            ...state.snapshot,
            title: update.title.trim(),
            updatedAt: now,
          }
          this.publishSession(state)
        }
        break
      }

      default:
        break
    }
  }

  private async handlePermissionRequest(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const state = this.sessions.get(params.sessionId)
    if (!state) {
      return { outcome: { outcome: 'cancelled' } }
    }

    const requestId = randomUUID()
    const command = extractCommandText(params.toolCall)
    const title = params.toolCall.title || params.toolCall.kind || 'Permission required'
    const pending: PendingPermission = {
      id: requestId,
      sessionId: params.sessionId,
      title,
      ...(command ? { command } : {}),
      ...(params.toolCall.kind ? { kind: params.toolCall.kind } : {}),
      options: params.options.map(opt => ({
        optionId: opt.optionId,
        name: opt.name,
        kind: opt.kind,
      })),
      createdAt: Date.now(),
    }

    this.pushTail(state, 'system', `ACTION REQUIRED: ${command ? `${title} (${truncate(command, 60)})` : title}`)
    state.snapshot = {
      ...state.snapshot,
      phase: 'attention',
      pendingPermission: pending,
      currentAction: title,
      updatedAt: pending.createdAt,
    }
    this.publishSession(state)
    this.emit('permission.requested', pending, params.sessionId)
    this.emitAnnouncement(
      state,
      'attention',
      'high',
      `需要确认：${command ? `${title} ${truncate(command, 36)}` : title}`,
    )

    return new Promise<RequestPermissionResponse>((resolve) => {
      this.pendingPermissions.set(requestId, {
        request: pending,
        rawOptions: params.options,
        resolve,
      })
    })
  }

  async createSession(cwd: string, title?: string): Promise<SessionSnapshot> {
    const connection = await this.ensureConnection()
    const response = await connection.agent.request('session/new', {
      cwd,
      mcpServers: [],
    })
    const now = Date.now()
    const sessionId = response.sessionId
    const snapshot: SessionSnapshot = {
      id: sessionId,
      providerId: this._info.id,
      title: title?.trim() || `${this._info.displayName} session`,
      cwd,
      phase: 'idle',
      step: 0,
      turnStartedAt: null,
      updatedAt: now,
      currentAction: null,
      tail: [],
      pendingPermission: null,
      pendingQuestion: null,
      lastSummary: null,
      lastError: null,
    }
    const state: AcpSessionState = {
      snapshot,
      history: [],
      tailSeq: 0,
      textBuffer: '',
      thoughtBuffer: '',
      promptChain: Promise.resolve(),
      activePromptAbort: false,
    }
    this.sessions.set(sessionId, state)
    this.publishSession(state)
    return snapshot
  }

  async sendPrompt(sessionId: string, text: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    const connection = await this.ensureConnection()

    // Serialize prompts per session (ACP enforces one active prompt per session).
    const run = state.promptChain.then(async () => {
      state.textBuffer = ''
      state.thoughtBuffer = ''
      state.activePromptAbort = false
      const now = Date.now()
      state.snapshot = {
        ...state.snapshot,
        phase: 'thinking',
        step: 0,
        turnStartedAt: now,
        updatedAt: now,
        currentAction: 'Thinking…',
        lastError: null,
      }
      if (state.snapshot.title === `${this._info.displayName} session`) {
        state.snapshot = { ...state.snapshot, title: truncate(text, 28) }
      }
      this.pushTail(state, 'system', `> ${truncate(text, 120)}`)
      this.publishSession(state)

      try {
        const result = await connection.agent.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text }],
        })
        if (state.thoughtBuffer.trim().length > 0) {
          this.pushTail(state, 'thought', state.thoughtBuffer)
          state.thoughtBuffer = ''
        }
        if (state.textBuffer.trim().length > 0) {
          this.pushTail(state, 'text', state.textBuffer)
        }
        const summary = state.textBuffer.trim().length > 0
          ? truncate(state.textBuffer, MAX_SUMMARY_CHARS)
          : state.snapshot.lastSummary

        if (result.stopReason === 'cancelled' || state.activePromptAbort) {
          state.snapshot = {
            ...state.snapshot,
            phase: 'aborted',
            currentAction: null,
            pendingPermission: null,
            lastSummary: summary,
            updatedAt: Date.now(),
          }
          this.publishSession(state)
          this.emitAnnouncement(state, 'aborted', 'normal', `${state.snapshot.title} 已中止`)
        } else {
          state.snapshot = {
            ...state.snapshot,
            phase: 'done',
            currentAction: null,
            pendingPermission: null,
            lastSummary: summary,
            updatedAt: Date.now(),
          }
          this.publishSession(state)
          this.emitAnnouncement(
            state,
            'completed',
            'normal',
            summary ? `${state.snapshot.title} 已完成：${truncate(summary, 48)}` : `${state.snapshot.title} 已完成`,
          )
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.pushTail(state, 'error', message)
        state.snapshot = {
          ...state.snapshot,
          phase: 'error',
          currentAction: null,
          pendingPermission: null,
          lastError: message,
          updatedAt: Date.now(),
        }
        this.publishSession(state)
        this.emitAnnouncement(state, 'error', 'high', `${state.snapshot.title} 出错：${truncate(message, 48)}`)
      }
    })

    state.promptChain = run.catch((queueError) => {
      // Errors are recorded on the session snapshot above; keep the queue alive.
      void queueError
    })
    return run
  }

  async respondPermission(
    sessionId: string,
    requestId: string,
    decision: PermissionDecision,
    optionId?: string,
  ): Promise<void> {
    const entry = this.pendingPermissions.get(requestId)
    if (!entry || entry.request.sessionId !== sessionId) {
      throw new Error(`Pending permission not found: ${requestId}`)
    }
    this.pendingPermissions.delete(requestId)
    const selectedOptionId = pickPermissionOptionId(entry.rawOptions, decision, optionId)
    const response: RequestPermissionResponse = selectedOptionId
      ? { outcome: { outcome: 'selected', optionId: selectedOptionId } }
      : { outcome: { outcome: 'cancelled' } }

    const state = this.sessions.get(sessionId)
    if (state) {
      this.pushTail(state, 'system', `Permission ${decision}: ${entry.request.title}`)
      state.snapshot = {
        ...state.snapshot,
        pendingPermission: null,
        phase: 'executing',
        updatedAt: Date.now(),
      }
      this.publishSession(state)
    }
    this.emit('permission.resolved', { requestId, sessionId, decision, optionId: selectedOptionId }, sessionId)
    entry.resolve(response)
  }

  async respondQuestion(sessionId: string, requestId: string, answer: QuestionAnswer): Promise<void> {
    // Generic ACP v1 question responses are forwarded as a follow-up prompt when not using elicitation.
    const text = answer.customText ?? answer.selectedKey ?? ''
    if (text.trim().length > 0) {
      await this.sendPrompt(sessionId, text)
    }
    this.emit('question.resolved', { requestId, sessionId, answer }, sessionId)
  }

  async interrupt(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    state.activePromptAbort = true
    // Cancel any open permission request first so the agent prompt unwinds immediately.
    for (const [reqId, entry] of this.pendingPermissions.entries()) {
      if (entry.request.sessionId === sessionId) {
        this.pendingPermissions.delete(reqId)
        entry.resolve({ outcome: { outcome: 'cancelled' } })
        this.emit('permission.resolved', { requestId: reqId, sessionId, decision: 'deny' }, sessionId)
      }
    }
    if (this.conn !== null) {
      await this.conn.agent.notify('session/cancel', { sessionId })
    }
    state.snapshot = {
      ...state.snapshot,
      phase: 'aborted',
      pendingPermission: null,
      currentAction: null,
      updatedAt: Date.now(),
    }
    this.pushTail(state, 'system', 'Interrupted by user')
    this.publishSession(state)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const [reqId, entry] of this.pendingPermissions.entries()) {
      this.pendingPermissions.delete(reqId)
      entry.resolve({ outcome: { outcome: 'cancelled' } })
    }
    if (this.conn !== null) {
      this.conn.close()
      this.conn = null
    }
    const child = this.child
    if (child !== null) {
      this.child = null
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          resolve()
        }, KILL_GRACE_MS)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        child.kill('SIGTERM')
      })
    }
  }
}
