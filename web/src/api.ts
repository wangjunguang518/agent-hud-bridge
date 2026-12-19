/** Typed HTTP + SSE client for the Even-compatible bridge API. */

import type {
  BridgeEvent,
  PermissionDecision,
  ProviderInfo,
  QuestionAnswer,
  SessionSnapshot,
} from '../../src/core/types.ts'

export interface SnapshotPayload {
  readonly providers: readonly ProviderInfo[]
  readonly sessions: readonly SessionSnapshot[]
  readonly currentSeq: number
}

function getQueryToken(): string | null {
  return new URLSearchParams(window.location.search).get('token')
}

function authHeaders(): HeadersInit {
  const token = getQueryToken()
  return token ? { authorization: `Bearer ${token}` } : {}
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      ...authHeaders(),
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status}: ${errText || res.statusText}`)
  }
  return res.json() as Promise<T>
}

export function createPrompt(input: {
  providerId?: string
  sessionId?: string
  cwd?: string
  title?: string
  text: string
}): Promise<{ ok: boolean; sessionId: string; providerId: string; session?: SessionSnapshot }> {
  return postJson('/api/prompt', input)
}

export function respondPermission(input: {
  sessionId: string
  requestId: string
  decision: PermissionDecision
  optionId?: string
}): Promise<{ ok: boolean }> {
  return postJson('/api/permission-response', input)
}

export function respondQuestion(input: {
  sessionId: string
  requestId: string
} & QuestionAnswer): Promise<{ ok: boolean }> {
  return postJson('/api/question-response', input)
}

export function interruptSession(sessionId: string): Promise<{ ok: boolean }> {
  return postJson('/api/interrupt', { sessionId })
}

export function triggerDemoScenario(kind: 'multi-session' | 'approval' | 'question' | 'error'): Promise<{
  ok: boolean
  session: SessionSnapshot
}> {
  return postJson('/api/demo/scenario', { kind })
}

export function connectBridgeEvents(handlers: {
  onStatus: (status: 'live' | 'reconnecting') => void
  onSnapshot: (snapshot: SnapshotPayload) => void
  onEvent: (event: BridgeEvent) => void
}): () => void {
  let closed = false
  let lastSeq = 0
  let source: EventSource | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  const open = () => {
    if (closed) return
    handlers.onStatus('reconnecting')
    const params = new URLSearchParams()
    const token = getQueryToken()
    if (token) params.set('token', token)
    if (lastSeq > 0) params.set('afterSeq', String(lastSeq))
    const qs = params.toString()
    source = new EventSource(`/api/events${qs ? `?${qs}` : ''}`, { withCredentials: true })

    source.onopen = () => {
      handlers.onStatus('live')
    }

    source.addEventListener('snapshot', (msg) => {
      try {
        const data = JSON.parse((msg as MessageEvent<string>).data) as SnapshotPayload
        if (data.currentSeq > lastSeq) lastSeq = data.currentSeq
        handlers.onStatus('live')
        handlers.onSnapshot(data)
      } catch (parseErr) {
        void parseErr
      }
    })

    const eventNames: BridgeEvent['type'][] = [
      'session.upsert',
      'session.remove',
      'permission.requested',
      'permission.resolved',
      'question.requested',
      'question.resolved',
      'announcement',
    ]
    for (const name of eventNames) {
      source.addEventListener(name, (msg) => {
        try {
          const event = JSON.parse((msg as MessageEvent<string>).data) as BridgeEvent
          if (event.seq > lastSeq) lastSeq = event.seq
          handlers.onEvent(event)
        } catch (parseErr) {
          void parseErr
        }
      })
    }

    source.onerror = () => {
      handlers.onStatus('reconnecting')
      source?.close()
      source = null
      if (!closed) {
        retryTimer = setTimeout(open, 1_500)
      }
    }
  }

  open()

  return () => {
    closed = true
    if (retryTimer) clearTimeout(retryTimer)
    source?.close()
    source = null
  }
}
