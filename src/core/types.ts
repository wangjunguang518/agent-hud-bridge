/** Shared domain types for the multi-agent HUD bridge and Web HUD client. */

export type BuiltinProviderId = 'antigravity' | 'cursor' | 'codex' | 'claude' | 'demo'
export type ProviderId = BuiltinProviderId | (string & {})

export interface ProviderInfo {
  readonly id: ProviderId
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly available: boolean
  readonly version?: string
  readonly reason?: string
  readonly transport: 'acp' | 'demo'
}

export type HudPhase =
  | 'idle'
  | 'thinking'
  | 'executing'
  | 'attention'
  | 'done'
  | 'error'
  | 'aborted'

export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'

export interface PendingPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: PermissionOptionKind
}

export interface PendingPermission {
  readonly id: string
  readonly sessionId: string
  readonly title: string
  readonly command?: string
  readonly kind?: string
  readonly options: readonly PendingPermissionOption[]
  readonly createdAt: number
}

export interface PendingQuestionOption {
  readonly key: string
  readonly label: string
  readonly description?: string
}

export interface PendingQuestion {
  readonly id: string
  readonly sessionId: string
  readonly header?: string
  readonly question: string
  readonly options: readonly PendingQuestionOption[]
  readonly allowCustom: boolean
  readonly createdAt: number
}

export type HudTailKind = 'thought' | 'tool' | 'text' | 'system' | 'error'

export interface HudTailLine {
  readonly seq: number
  readonly time: number
  readonly kind: HudTailKind
  readonly text: string
}

export type HudAnnouncementKind = 'attention' | 'completed' | 'error' | 'aborted'
export type HudAnnouncementPriority = 'normal' | 'high'

export interface HudAnnouncement {
  readonly seq: number
  readonly time: number
  readonly sessionId: string
  readonly sessionTitle: string
  readonly kind: HudAnnouncementKind
  readonly priority: HudAnnouncementPriority
  readonly text: string
}

export interface SessionSnapshot {
  readonly id: string
  readonly providerId: ProviderId
  readonly title: string
  readonly cwd: string
  readonly phase: HudPhase
  readonly step: number
  readonly turnStartedAt: number | null
  readonly updatedAt: number
  readonly currentAction: string | null
  readonly tail: readonly HudTailLine[]
  readonly pendingPermission: PendingPermission | null
  readonly pendingQuestion: PendingQuestion | null
  readonly lastSummary: string | null
  readonly lastError: string | null
}

export type BridgeEventType =
  | 'session.upsert'
  | 'session.remove'
  | 'permission.requested'
  | 'permission.resolved'
  | 'question.requested'
  | 'question.resolved'
  | 'announcement'

export interface BridgeEvent {
  readonly seq: number
  readonly time: number
  readonly type: BridgeEventType
  readonly sessionId?: string
  readonly payload: unknown
}

export type PermissionDecision = 'allow' | 'deny'

export interface QuestionAnswer {
  readonly selectedKey?: string
  readonly customText?: string
}

export interface AgentProvider {
  readonly info: ProviderInfo
  probe(): Promise<ProviderInfo>
  listSessions(): SessionSnapshot[]
  getSession(sessionId: string): SessionSnapshot | undefined
  getHistory(sessionId: string): HudTailLine[]
  createSession(cwd: string, title?: string): Promise<SessionSnapshot>
  sendPrompt(sessionId: string, text: string): Promise<void>
  respondPermission(sessionId: string, requestId: string, decision: PermissionDecision, optionId?: string): Promise<void>
  respondQuestion(sessionId: string, requestId: string, answer: QuestionAnswer): Promise<void>
  interrupt(sessionId: string): Promise<void>
  dispose(): Promise<void>
}

export type BridgeEventEmitter = (
  type: BridgeEventType,
  payload: unknown,
  sessionId?: string,
) => BridgeEvent

export function sortSessionsForHud(sessions: readonly SessionSnapshot[]): SessionSnapshot[] {
  const rank = (phase: HudPhase): number => {
    switch (phase) {
      case 'attention': return 0
      case 'error': return 1
      case 'executing':
      case 'thinking': return 2
      case 'idle': return 3
      case 'done':
      case 'aborted': return 4
    }
  }
  return [...sessions].sort((a, b) => {
    const dr = rank(a.phase) - rank(b.phase)
    if (dr !== 0) return dr
    return b.updatedAt - a.updatedAt
  })
}
