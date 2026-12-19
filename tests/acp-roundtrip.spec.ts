import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { AcpAgentProvider } from '../src/acp/acp-provider.ts'
import { BridgeEventBus } from '../src/core/event-bus.ts'
import type { BridgeEvent } from '../src/core/types.ts'

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/mock-acp-agent.ts',
)

function createTestProvider() {
  const bus = new BridgeEventBus()
  const events: BridgeEvent[] = []
  bus.subscribe(ev => events.push(ev))
  const tsxBin = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../node_modules/.bin/tsx',
  )
  const provider = new AcpAgentProvider({
    info: {
      id: 'mock-acp',
      displayName: 'Mock ACP',
      command: tsxBin,
      args: [fixturePath],
      available: true,
      transport: 'acp',
    },
    emit: (type, payload, sessionId) => bus.emit(type, payload, sessionId),
    probeFn: async () => ({
      id: 'mock-acp',
      displayName: 'Mock ACP',
      command: tsxBin,
      args: [fixturePath],
      available: true,
      transport: 'acp',
    }),
  })
  return { provider, bus, events }
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = fn()
    if (val !== undefined) return val
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('AcpAgentProvider stdio roundtrip', () => {
  it('completes initialize, session/new, prompt updates, permission approval, and done state', async () => {
    const { provider, events } = createTestProvider()
    try {
      const session = await provider.createSession('/tmp', 'Auth test')
      expect(session.id).toBe('mock-session-1')
      expect(session.phase).toBe('idle')

      const promptPromise = provider.sendPrompt(session.id, 'Run unit tests')

      const waiting = await waitFor(() => {
        const snap = provider.getSession(session.id)
        return snap?.pendingPermission ? snap : undefined
      })
      expect(waiting.phase).toBe('attention')
      expect(waiting.pendingPermission?.command).toBe('pnpm test')
      expect(waiting.step).toBe(1)
      expect(events.some(e => e.type === 'permission.requested')).toBe(true)
      expect(events.some(e => e.type === 'announcement')).toBe(true)

      await provider.respondPermission(session.id, waiting.pendingPermission!.id, 'allow')
      await promptPromise

      const done = provider.getSession(session.id)
      expect(done?.phase).toBe('done')
      expect(done?.pendingPermission).toBeNull()
      expect(done?.lastSummary).toContain('allow_once')
    } finally {
      await provider.dispose()
    }
  })

  it('forwards interrupt as ACP session/cancel and settles as aborted', async () => {
    const { provider } = createTestProvider()
    try {
      const session = await provider.createSession('/tmp', 'Cancel test')
      const promptPromise = provider.sendPrompt(session.id, 'WAIT_CANCEL please')

      await waitFor(() => {
        const snap = provider.getSession(session.id)
        return snap?.phase === 'executing' ? snap : undefined
      })

      await provider.interrupt(session.id)
      await promptPromise

      const settled = provider.getSession(session.id)
      expect(settled?.phase).toBe('aborted')
    } finally {
      await provider.dispose()
    }
  })
})
