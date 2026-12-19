/** Pure state-aware voice command router shared by the Web HUD and unit tests. */

import type { SessionSnapshot } from './types.ts'

export type VoiceIntent =
  | { kind: 'permission'; sessionId: string; requestId: string; decision: 'allow' | 'deny' }
  | { kind: 'question'; sessionId: string; requestId: string; selectedKey?: string; customText?: string }
  | { kind: 'new_session'; text: string }
  | { kind: 'interrupt'; sessionId: string }
  | { kind: 'prompt'; sessionId: string; text: string }
  | { kind: 'noop' }

const ALLOW_PATTERN = /^(确认|允许|同意|通过|批准|好|好的|可以|继续|allow|yes|approve|ok|okay|confirm)[。！!.,，]?$/i
const DENY_PATTERN = /^(拒绝|取消|不行|不要|不同意|不批准|deny|no|reject|cancel|nope)[。！!.,，]?$/i
const INTERRUPT_PATTERN = /^(停止|停下|打断|中止|别跑了|stop|abort|interrupt)[。！!.,，]?$/i
const NEW_SESSION_PATTERN = /^(新对话|新建任务|新建会话|开个新会话|new\s+session|new\s+task)[：:,，\s]+(.+)$/i

const ORDINAL_INDEX: ReadonlyArray<{ pattern: RegExp; index: number }> = [
  { pattern: /^(?:选|选择|第)?\s*a\s*(?:项|个|选项)?[。！!.,，]?$/i, index: 0 },
  { pattern: /^(?:选|选择)?\s*第一个?[。！!.,，]?$/i, index: 0 },
  { pattern: /^(?:选|选择)?\s*按?你?推荐(?:的|来|做)?[。！!.,，]?$/i, index: 0 },
  { pattern: /^(?:选|选择|第)?\s*b\s*(?:项|个|选项)?[。！!.,，]?$/i, index: 1 },
  { pattern: /^(?:选|选择)?\s*第二个?[。！!.,，]?$/i, index: 1 },
  { pattern: /^(?:选|选择|第)?\s*c\s*(?:项|个|选项)?[。！!.,，]?$/i, index: 2 },
  { pattern: /^(?:选|选择)?\s*第三个?[。！!.,，]?$/i, index: 2 },
  { pattern: /^(?:选|选择|第)?\s*d\s*(?:项|个|选项)?[。！!.,，]?$/i, index: 3 },
  { pattern: /^(?:选|选择)?\s*第四个?[。！!.,，]?$/i, index: 3 },
  { pattern: /^(?:option\s+)?1$/i, index: 0 },
  { pattern: /^(?:option\s+)?2$/i, index: 1 },
  { pattern: /^(?:option\s+)?3$/i, index: 2 },
]

export function routeVoiceCommand(rawText: string, session: SessionSnapshot | undefined): VoiceIntent {
  const text = rawText.trim()
  if (text.length === 0) return { kind: 'noop' }

  const newMatch = text.match(NEW_SESSION_PATTERN)
  if (newMatch && newMatch[2]?.trim()) {
    return { kind: 'new_session', text: newMatch[2].trim() }
  }

  if (session === undefined) {
    return { kind: 'new_session', text }
  }

  if (session.pendingPermission !== null) {
    if (ALLOW_PATTERN.test(text)) {
      return {
        kind: 'permission',
        sessionId: session.id,
        requestId: session.pendingPermission.id,
        decision: 'allow',
      }
    }
    if (DENY_PATTERN.test(text)) {
      return {
        kind: 'permission',
        sessionId: session.id,
        requestId: session.pendingPermission.id,
        decision: 'deny',
      }
    }
  }

  if (session.pendingQuestion !== null) {
    for (const rule of ORDINAL_INDEX) {
      if (rule.pattern.test(text)) {
        const option = session.pendingQuestion.options[rule.index]
        if (option) {
          return {
            kind: 'question',
            sessionId: session.id,
            requestId: session.pendingQuestion.id,
            selectedKey: option.key,
          }
        }
      }
    }
    const normalized = text.toLowerCase()
    const matchedByLabel = session.pendingQuestion.options.find(
      opt => opt.key.toLowerCase() === normalized || opt.label.toLowerCase() === normalized,
    )
    if (matchedByLabel) {
      return {
        kind: 'question',
        sessionId: session.id,
        requestId: session.pendingQuestion.id,
        selectedKey: matchedByLabel.key,
      }
    }
    if (session.pendingQuestion.allowCustom) {
      return {
        kind: 'question',
        sessionId: session.id,
        requestId: session.pendingQuestion.id,
        customText: text,
      }
    }
  }

  if ((session.phase === 'executing' || session.phase === 'thinking') && INTERRUPT_PATTERN.test(text)) {
    return { kind: 'interrupt', sessionId: session.id }
  }

  return { kind: 'prompt', sessionId: session.id, text }
}
