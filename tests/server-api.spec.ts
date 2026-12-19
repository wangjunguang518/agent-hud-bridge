import { describe, expect, it } from 'vitest'
import { BridgeEventBus } from '../src/core/event-bus.ts'
import type { SessionSnapshot } from '../src/core/types.ts'
import { DemoAgentProvider } from '../src/providers/demo-provider.ts'
import { createBridgeApp } from '../src/server/app.ts'

async function waitFor(fn: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Bridge HTTP/SSE API', () => {
  const TOKEN = 'test-secret-token'

  function setup() {
    const bus = new BridgeEventBus()
    const demo = new DemoAgentProvider(
      (type, payload, sessionId) => bus.emit(type, payload, sessionId),
      { stepDelayMs: 25 },
    )
    const providers = new Map([['demo', demo]])
    const app = createBridgeApp({
      token: TOKEN,
      defaultCwd: '/workspace',
      bus,
      providers,
    })
    const auth = { authorization: `Bearer ${TOKEN}` }
    return { app, bus, demo, auth }
  }

  it('rejects unauthenticated /api/* requests with 401 and sets auth cookie on /?token=...', async () => {
    const { app, demo } = setup()
    try {
      const res = await app.request('/api/sessions')
      expect(res.status).toBe(401)

      const headerRes = await app.request('/api/sessions', {
        headers: { 'x-bridge-token': TOKEN },
      })
      expect(headerRes.status).toBe(200)

      const htmlRes = await app.request(`/?token=${TOKEN}`)
      expect(htmlRes.status).toBe(200)
      const setCookieHeader = htmlRes.headers.get('set-cookie') ?? ''
      expect(setCookieHeader).toContain(`hud_bridge_token=${TOKEN}`)
    } finally {
      await demo.dispose()
    }
  })

  it('runs a full demo prompt -> approval -> A/B/C question -> done flow and replays SSE events', async () => {
    const { app, bus, demo, auth } = setup()
    try {
      const providersRes = await app.request('/api/providers', { headers: auth })
      expect(providersRes.status).toBe(200)
      const providersJson = await providersRes.json() as { providers: Array<{ id: string; available: boolean }> }
      expect(providersJson.providers.some(p => p.id === 'demo' && p.available)).toBe(true)

      const startSeq = bus.currentSeq

      const promptRes = await app.request('/api/prompt', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ providerId: 'demo', text: 'Fix login timeout' }),
      })
      expect(promptRes.status).toBe(201)
      const { sessionId } = await promptRes.json() as { sessionId: string }

      // Wait for permission pause.
      await waitFor(() => demo.getSession(sessionId)?.pendingPermission !== null)
      const perm = demo.getSession(sessionId)!.pendingPermission!

      const permRes = await app.request('/api/permission-response', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, requestId: perm.id, decision: 'allow' }),
      })
      expect(permRes.status).toBe(200)

      // Wait for A/B/C question pause.
      await waitFor(() => demo.getSession(sessionId)?.pendingQuestion !== null)
      const question = demo.getSession(sessionId)!.pendingQuestion!
      expect(question.options.length).toBe(3)

      const qRes = await app.request('/api/question-response', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, requestId: question.id, selectedKey: 'A' }),
      })
      expect(qRes.status).toBe(200)

      await waitFor(() => demo.getSession(sessionId)?.phase === 'done')
      const finalSession = demo.getSession(sessionId) as SessionSnapshot
      expect(finalSession.lastSummary).toContain('提交并推预览环境')

      // Verify monotonic replay buffer contains every missed transition.
      const replayed = bus.replayAfter(startSeq)
      expect(replayed.some(e => e.type === 'permission.requested')).toBe(true)
      expect(replayed.some(e => e.type === 'permission.resolved')).toBe(true)
      expect(replayed.some(e => e.type === 'question.requested')).toBe(true)
      expect(replayed.some(e => e.type === 'question.resolved')).toBe(true)

      // Verify SSE snapshot endpoint returns valid event stream framing.
      const sseRes = await app.request(`/api/events?afterSeq=${startSeq}`, { headers: auth })
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
      const reader = sseRes.body!.getReader()
      const firstChunk = await reader.read()
      const text = new TextDecoder().decode(firstChunk.value)
      expect(text).toContain('event: snapshot')
      await reader.cancel()
    } finally {
      await demo.dispose()
    }
  })

  it('supports interrupt on an active demo session', async () => {
    const { app, demo, auth } = setup()
    try {
      const res = await app.request('/api/demo/scenario', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'approval' }),
      })
      const { session } = await res.json() as { session: SessionSnapshot }
      const stopRes = await app.request('/api/interrupt', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: session.id }),
      })
      expect(stopRes.status).toBe(200)
      expect(demo.getSession(session.id)?.phase).toBe('aborted')
    } finally {
      await demo.dispose()
    }
  })
})
