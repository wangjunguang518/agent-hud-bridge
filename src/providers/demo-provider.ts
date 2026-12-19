/**
 * Interactive Demo simulator implementing the exact same AgentProvider contract so
 * users can test all 4 Even Terminal Mode states (Quiet Progress, Approval, A/B/C
 * Choice, Multi-Session Alert, TTS & Voice Routing) from a phone without needing
 * a laptop online.
 */

import { randomUUID } from 'node:crypto'
import type {
  AgentProvider,
  BridgeEventEmitter,
  HudAnnouncement,
  HudTailKind,
  HudTailLine,
  PendingPermission,
  PendingQuestion,
  PermissionDecision,
  ProviderInfo,
  QuestionAnswer,
  SessionSnapshot,
} from '../core/types.ts'

const MAX_TAIL_LINES = 20

export type DemoScenarioKind = 'multi-session' | 'approval' | 'question' | 'error'

interface DemoSessionState {
  snapshot: SessionSnapshot
  history: HudTailLine[]
  tailSeq: number
  abortFlag: boolean
  timers: Set<ReturnType<typeof setTimeout>>
  permissionResolver: ((decision: PermissionDecision) => void) | null
  questionResolver: ((answer: QuestionAnswer) => void) | null
}

export class DemoAgentProvider implements AgentProvider {
  readonly info: ProviderInfo = {
    id: 'demo',
    displayName: 'Demo Simulator',
    command: 'builtin',
    args: [],
    available: true,
    version: '0.1.0',
    transport: 'demo',
  }

  private readonly emit: BridgeEventEmitter
  private readonly defaultCwd: string
  private readonly stepDelayMs: number
  private readonly sessions = new Map<string, DemoSessionState>()
  private disposed = false

  constructor(emit: BridgeEventEmitter, options?: { cwd?: string; stepDelayMs?: number }) {
    this.emit = emit
    this.defaultCwd = options?.cwd ?? '/workspace/demo-app'
    this.stepDelayMs = options?.stepDelayMs ?? 800
    this.seedInitialSessions()
  }

  private seedInitialSessions(): void {
    const now = Date.now()
    const s1 = this.createEmptyState('demo-auth-fix', 'auth-fix (Codex 示例)', this.defaultCwd, now - 45_000)
    this.pushTail(s1, 'tool', 'read_file src/auth/session.ts')
    this.pushTail(s1, 'tool', 'grep "refreshTimeout" src/')
    this.pushTail(s1, 'thought', 'Found stale 30s timeout; updating retry backoff and running tests.')
    s1.snapshot = {
      ...s1.snapshot,
      phase: 'done',
      step: 4,
      turnStartedAt: now - 45_000,
      updatedAt: now - 10_000,
      lastSummary: '已修复登录超时重试逻辑，等待你下一步指令。',
    }
    this.sessions.set(s1.snapshot.id, s1)
  }

  private createEmptyState(id: string, title: string, cwd: string, now = Date.now()): DemoSessionState {
    return {
      snapshot: {
        id,
        providerId: 'demo',
        title,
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
      },
      history: [],
      tailSeq: 0,
      abortFlag: false,
      timers: new Set(),
      permissionResolver: null,
      questionResolver: null,
    }
  }

  private pushTail(state: DemoSessionState, kind: HudTailKind, text: string): void {
    const line: HudTailLine = { seq: ++state.tailSeq, time: Date.now(), kind, text }
    state.history.push(line)
    if (state.history.length > 200) state.history.splice(0, state.history.length - 200)
    state.snapshot = {
      ...state.snapshot,
      tail: state.history.slice(-MAX_TAIL_LINES),
      updatedAt: line.time,
    }
  }

  private publish(state: DemoSessionState): void {
    this.emit('session.upsert', state.snapshot, state.snapshot.id)
  }

  private announce(
    state: DemoSessionState,
    kind: HudAnnouncement['kind'],
    priority: HudAnnouncement['priority'],
    text: string,
  ): void {
    const payload: Omit<HudAnnouncement, 'seq'> & { seq?: number } = {
      time: Date.now(),
      sessionId: state.snapshot.id,
      sessionTitle: state.snapshot.title,
      kind,
      priority,
      text,
    }
    const ev = this.emit('announcement', payload, state.snapshot.id)
    payload.seq = ev.seq
  }

  private sleep(state: DemoSessionState, ms: number): Promise<boolean> {
    if (this.disposed || state.abortFlag) return Promise.resolve(false)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.timers.delete(timer)
        resolve(!this.disposed && !state.abortFlag)
      }, ms)
      state.timers.add(timer)
    })
  }

  private waitForPermission(state: DemoSessionState, perm: PendingPermission): Promise<PermissionDecision> {
    this.pushTail(state, 'system', `ACTION REQUIRED: ${perm.title}`)
    state.snapshot = {
      ...state.snapshot,
      phase: 'attention',
      pendingPermission: perm,
      currentAction: perm.command ? `${perm.title}: ${perm.command}` : perm.title,
      updatedAt: perm.createdAt,
    }
    this.publish(state)
    this.emit('permission.requested', perm, state.snapshot.id)
    this.announce(state, 'attention', 'high', `${state.snapshot.title} 需要确认执行：${perm.command ?? perm.title}`)
    return new Promise((resolve) => {
      state.permissionResolver = resolve
    })
  }

  private waitForQuestion(state: DemoSessionState, question: PendingQuestion): Promise<QuestionAnswer> {
    this.pushTail(state, 'system', `CHOICE REQUIRED: ${question.question}`)
    state.snapshot = {
      ...state.snapshot,
      phase: 'attention',
      pendingQuestion: question,
      currentAction: question.question,
      updatedAt: question.createdAt,
    }
    this.publish(state)
    this.emit('question.requested', question, state.snapshot.id)
    const spokenOptions = question.options.map(o => `${o.key} ${o.label}`).join('，')
    this.announce(state, 'attention', 'high', `${state.snapshot.title} 请选择：${question.question} ${spokenOptions}`)
    return new Promise((resolve) => {
      state.questionResolver = resolve
    })
  }

  async probe(): Promise<ProviderInfo> {
    return this.info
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

  async createSession(cwd: string, title?: string): Promise<SessionSnapshot> {
    const id = `demo-${randomUUID().slice(0, 8)}`
    const state = this.createEmptyState(id, title?.trim() || '新建演示任务', cwd || this.defaultCwd)
    this.sessions.set(id, state)
    this.publish(state)
    return state.snapshot
  }

  async sendPrompt(sessionId: string, text: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new Error(`Demo session not found: ${sessionId}`)
    state.abortFlag = false
    const now = Date.now()
    state.snapshot = {
      ...state.snapshot,
      title: state.snapshot.title === '新建演示任务' ? text.slice(0, 22) : state.snapshot.title,
      phase: 'thinking',
      step: 1,
      turnStartedAt: now,
      updatedAt: now,
      currentAction: '分析任务与代码上下文…',
      pendingPermission: null,
      pendingQuestion: null,
      lastError: null,
    }
    this.pushTail(state, 'system', `> ${text}`)
    this.publish(state)

    void this.runDemoTurn(state, text)
  }

  private async runDemoTurn(state: DemoSessionState, text: string): Promise<void> {
    if (!(await this.sleep(state, this.stepDelayMs))) return
    this.pushTail(state, 'tool', 'read_file src/auth/session.ts')
    state.snapshot = {
      ...state.snapshot,
      phase: 'executing',
      step: 2,
      currentAction: 'read_file src/auth/session.ts',
      updatedAt: Date.now(),
    }
    this.publish(state)

    if (!(await this.sleep(state, this.stepDelayMs))) return
    const perm: PendingPermission = {
      id: `perm-${randomUUID().slice(0, 6)}`,
      sessionId: state.snapshot.id,
      title: 'Run bash command',
      command: 'pnpm test src/auth.spec.ts',
      kind: 'execute',
      options: [
        { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
        { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
      ],
      createdAt: Date.now(),
    }
    const decision = await this.waitForPermission(state, perm)
    if (this.disposed || state.abortFlag) return
    if (decision === 'deny') {
      this.pushTail(state, 'system', '用户拒绝执行命令，已中止当前步骤。')
      state.snapshot = {
        ...state.snapshot,
        phase: 'aborted',
        pendingPermission: null,
        currentAction: null,
        lastSummary: '已按你的拒绝跳过测试执行。',
        updatedAt: Date.now(),
      }
      this.publish(state)
      this.announce(state, 'aborted', 'normal', `${state.snapshot.title} 已拒绝并中止`)
      return
    }

    if (!(await this.sleep(state, this.stepDelayMs))) return
    this.pushTail(state, 'tool', 'vitest: 14 passed, 0 failed')
    state.snapshot = {
      ...state.snapshot,
      phase: 'executing',
      step: 3,
      currentAction: '汇总变更方案…',
      updatedAt: Date.now(),
    }
    this.publish(state)

    const question: PendingQuestion = {
      id: `q-${randomUUID().slice(0, 6)}`,
      sessionId: state.snapshot.id,
      header: '部署策略',
      question: '下一步怎么处理这次改动？',
      options: [
        { key: 'A', label: '提交并推预览环境（推荐）', description: '创建独立 PR 并触发 Staging 部署，方便真机回归后再合并。' },
        { key: 'B', label: '仅保留本地分支', description: '提交到本地 feat 分支，不推送远程，等待你回到电脑查看 diff。' },
        { key: 'C', label: '顺便补 e2e 测试', description: '继续编写 Playwright 端到端测试后再汇报，预计多耗时 3 分钟。' },
      ],
      allowCustom: true,
      createdAt: Date.now(),
    }
    const answer = await this.waitForQuestion(state, question)
    if (this.disposed || state.abortFlag) return

    const chosenLabel = answer.selectedKey
      ? (question.options.find(o => o.key === answer.selectedKey)?.label ?? answer.selectedKey)
      : (answer.customText ?? '继续')
    this.pushTail(state, 'text', `收到选择「${chosenLabel}」，已完成：${text.slice(0, 36)}`)
    state.snapshot = {
      ...state.snapshot,
      phase: 'done',
      step: 4,
      pendingQuestion: null,
      currentAction: null,
      lastSummary: `已完成（${chosenLabel}）：${text.slice(0, 40)}`,
      updatedAt: Date.now(),
    }
    this.publish(state)
    this.announce(state, 'completed', 'normal', `${state.snapshot.title} 已完成，选择：${chosenLabel}`)
  }

  async triggerScenario(kind: DemoScenarioKind): Promise<SessionSnapshot> {
    if (kind === 'multi-session') {
      const api = this.createEmptyState('demo-api-refactor', 'api-refactor (Cursor 示例)', this.defaultCwd)
      this.pushTail(api, 'tool', 'edit src/routes/hud.ts')
      api.snapshot = {
        ...api.snapshot,
        phase: 'executing',
        step: 3,
        turnStartedAt: Date.now() - 25_000,
        currentAction: 'edit src/routes/hud.ts',
      }
      this.sessions.set(api.snapshot.id, api)
      this.publish(api)

      const agy = this.createEmptyState('demo-agy-check', 'ui-glasses-fix (Antigravity 示例)', this.defaultCwd)
      agy.snapshot = {
        ...agy.snapshot,
        phase: 'executing',
        step: 2,
        turnStartedAt: Date.now() - 12_000,
      }
      this.sessions.set(agy.snapshot.id, agy)
      const perm: PendingPermission = {
        id: `perm-${randomUUID().slice(0, 6)}`,
        sessionId: agy.snapshot.id,
        title: 'Run shell command',
        command: 'git push origin feat/hud-v2',
        kind: 'execute',
        options: [
          { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
          { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
        ],
        createdAt: Date.now(),
      }
      void this.waitForPermission(agy, perm).then((decision) => {
        if (this.disposed) return
        agy.snapshot = {
          ...agy.snapshot,
          phase: decision === 'allow' ? 'done' : 'aborted',
          pendingPermission: null,
          currentAction: null,
          lastSummary: decision === 'allow' ? '已推送 feat/hud-v2 分支。' : '已取消推送。',
          updatedAt: Date.now(),
        }
        this.publish(agy)
        this.announce(agy, decision === 'allow' ? 'completed' : 'aborted', 'normal', agy.snapshot.lastSummary ?? '')
      })
      return agy.snapshot
    }

    if (kind === 'approval') {
      const s = await this.createSession(this.defaultCwd, '审批卡点演示')
      const state = this.sessions.get(s.id)!
      const perm: PendingPermission = {
        id: `perm-${randomUUID().slice(0, 6)}`,
        sessionId: s.id,
        title: 'Delete build cache',
        command: 'rm -rf dist && pnpm build',
        kind: 'execute',
        options: [
          { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
          { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
        ],
        createdAt: Date.now(),
      }
      void this.waitForPermission(state, perm).then((decision) => {
        if (this.disposed) return
        state.snapshot = {
          ...state.snapshot,
          phase: decision === 'allow' ? 'done' : 'aborted',
          pendingPermission: null,
          currentAction: null,
          lastSummary: decision === 'allow' ? '已清理缓存并重新构建完成。' : '已拒绝清理缓存。',
          updatedAt: Date.now(),
        }
        this.publish(state)
      })
      return state.snapshot
    }

    if (kind === 'question') {
      const s = await this.createSession(this.defaultCwd, 'A/B/C 决策演示')
      const state = this.sessions.get(s.id)!
      const q: PendingQuestion = {
        id: `q-${randomUUID().slice(0, 6)}`,
        sessionId: s.id,
        header: '架构选型',
        question: '跨网连接优先采用哪套方案？',
        options: [
          { key: 'A', label: 'Tailscale 私有组网（推荐）', description: '零公网暴露、WireGuard 点对点加密，5 分钟跑通。' },
          { key: 'B', label: 'Cloudflare Tunnel', description: '不需要手机装 VPN 客户端，直接生成 HTTPS 域名。' },
          { key: 'C', label: '自建 Go 中继网关', description: '适合公司量产产品化，支持端到端加密与统一账号。' },
        ],
        allowCustom: true,
        createdAt: Date.now(),
      }
      void this.waitForQuestion(state, q).then((answer) => {
        if (this.disposed) return
        const label = answer.selectedKey
          ? (q.options.find(o => o.key === answer.selectedKey)?.label ?? answer.selectedKey)
          : (answer.customText ?? '自定义')
        state.snapshot = {
          ...state.snapshot,
          phase: 'done',
          pendingQuestion: null,
          currentAction: null,
          lastSummary: `已按「${label}」生成配置清单。`,
          updatedAt: Date.now(),
        }
        this.publish(state)
      })
      return state.snapshot
    }

    const s = await this.createSession(this.defaultCwd, '报错告警演示')
    const state = this.sessions.get(s.id)!
    this.pushTail(state, 'error', 'ERR_CONNECTION_REFUSED: database timeout after 5000ms')
    state.snapshot = {
      ...state.snapshot,
      phase: 'error',
      step: 2,
      lastError: '数据库连接超时（5s），请确认服务是否启动。',
      updatedAt: Date.now(),
    }
    this.publish(state)
    this.announce(state, 'error', 'high', `${state.snapshot.title} 出错：数据库连接超时`)
    return state.snapshot
  }

  async respondPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state || state.snapshot.pendingPermission?.id !== requestId) {
      throw new Error(`Pending permission not found: ${requestId}`)
    }
    const resolver = state.permissionResolver
    state.permissionResolver = null
    state.snapshot = {
      ...state.snapshot,
      pendingPermission: null,
      phase: decision === 'allow' ? 'executing' : 'aborted',
      updatedAt: Date.now(),
    }
    this.pushTail(state, 'system', decision === 'allow' ? '✓ 已允许' : '✕ 已拒绝')
    this.publish(state)
    this.emit('permission.resolved', { requestId, sessionId, decision }, sessionId)
    resolver?.(decision)
  }

  async respondQuestion(sessionId: string, requestId: string, answer: QuestionAnswer): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state || state.snapshot.pendingQuestion?.id !== requestId) {
      throw new Error(`Pending question not found: ${requestId}`)
    }
    const resolver = state.questionResolver
    state.questionResolver = null
    state.snapshot = {
      ...state.snapshot,
      pendingQuestion: null,
      phase: 'executing',
      updatedAt: Date.now(),
    }
    this.pushTail(state, 'system', `✓ 已选择: ${answer.selectedKey ?? answer.customText ?? ''}`)
    this.publish(state)
    this.emit('question.resolved', { requestId, sessionId, answer }, sessionId)
    resolver?.(answer)
  }

  async interrupt(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new Error(`Demo session not found: ${sessionId}`)
    state.abortFlag = true
    for (const t of state.timers) clearTimeout(t)
    state.timers.clear()
    state.permissionResolver?.('deny')
    state.permissionResolver = null
    state.questionResolver = null
    state.snapshot = {
      ...state.snapshot,
      phase: 'aborted',
      pendingPermission: null,
      pendingQuestion: null,
      currentAction: null,
      updatedAt: Date.now(),
    }
    this.pushTail(state, 'system', '已手动中止任务')
    this.publish(state)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const state of this.sessions.values()) {
      state.abortFlag = true
      for (const t of state.timers) clearTimeout(t)
      state.timers.clear()
      state.permissionResolver?.('deny')
      state.permissionResolver = null
      state.questionResolver = null
    }
  }
}
