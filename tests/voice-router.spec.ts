import { describe, expect, it } from 'vitest'
import { routeVoiceCommand } from '../src/core/voice-router.ts'
import type { SessionSnapshot } from '../src/core/types.ts'

const BASE: SessionSnapshot = {
  id: 's-1',
  providerId: 'demo',
  title: 'auth-fix',
  cwd: '/workspace',
  phase: 'idle',
  step: 0,
  turnStartedAt: null,
  updatedAt: 1,
  currentAction: null,
  tail: [],
  pendingPermission: null,
  pendingQuestion: null,
  lastSummary: null,
  lastError: null,
}

describe('routeVoiceCommand', () => {
  it('routes allow/deny phrases when permission approval is pending', () => {
    const session: SessionSnapshot = {
      ...BASE,
      phase: 'attention',
      pendingPermission: {
        id: 'p-1',
        sessionId: 's-1',
        title: 'Run bash',
        options: [],
        createdAt: 1,
      },
    }
    expect(routeVoiceCommand('确认', session)).toEqual({
      kind: 'permission',
      sessionId: 's-1',
      requestId: 'p-1',
      decision: 'allow',
    })
    expect(routeVoiceCommand('拒绝', session)).toEqual({
      kind: 'permission',
      sessionId: 's-1',
      requestId: 'p-1',
      decision: 'deny',
    })
  })

  it('routes A/B/C and ordinal phrases when a question is pending', () => {
    const session: SessionSnapshot = {
      ...BASE,
      phase: 'attention',
      pendingQuestion: {
        id: 'q-1',
        sessionId: 's-1',
        question: 'Choose strategy',
        options: [
          { key: 'A', label: 'Staging deploy' },
          { key: 'B', label: 'Keep local' },
          { key: 'C', label: 'Add tests' },
        ],
        allowCustom: true,
        createdAt: 1,
      },
    }
    expect(routeVoiceCommand('选 B', session)).toEqual({
      kind: 'question',
      sessionId: 's-1',
      requestId: 'q-1',
      selectedKey: 'B',
    })
    expect(routeVoiceCommand('第一个', session)).toEqual({
      kind: 'question',
      sessionId: 's-1',
      requestId: 'q-1',
      selectedKey: 'A',
    })
    expect(routeVoiceCommand('先不要推送，改一下超时', session)).toEqual({
      kind: 'question',
      sessionId: 's-1',
      requestId: 'q-1',
      customText: '先不要推送，改一下超时',
    })
  })

  it('routes new session prefix, interrupt, and plain prompts', () => {
    expect(routeVoiceCommand('新对话 查一下今天的天气', BASE)).toEqual({
      kind: 'new_session',
      text: '查一下今天的天气',
    })
    expect(routeVoiceCommand('停止', { ...BASE, phase: 'executing' })).toEqual({
      kind: 'interrupt',
      sessionId: 's-1',
    })
    expect(routeVoiceCommand('顺便跑一下 lint', { ...BASE, phase: 'done' })).toEqual({
      kind: 'prompt',
      sessionId: 's-1',
      text: '顺便跑一下 lint',
    })
  })
})
