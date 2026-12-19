/** Monotonic event bus with bounded ring buffer for SSE replay after reconnect. */

import type { BridgeEvent, BridgeEventType } from './types.ts'

export type EventSubscriber = (event: BridgeEvent) => void

export class BridgeEventBus {
  private nextSeq = 1
  private readonly buffer: BridgeEvent[] = []
  private readonly subscribers = new Set<EventSubscriber>()
  private readonly maxBufferSize: number

  constructor(maxBufferSize = 500) {
    this.maxBufferSize = maxBufferSize
  }

  get currentSeq(): number {
    return this.nextSeq - 1
  }

  emit(type: BridgeEventType, payload: unknown, sessionId?: string): BridgeEvent {
    const event: BridgeEvent = {
      seq: this.nextSeq++,
      time: Date.now(),
      type,
      ...(sessionId === undefined ? {} : { sessionId }),
      payload,
    }
    this.buffer.push(event)
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize)
    }
    for (const sub of this.subscribers) {
      sub(event)
    }
    return event
  }

  replayAfter(lastEventId: number): BridgeEvent[] {
    if (!Number.isFinite(lastEventId) || lastEventId < 0) return []
    return this.buffer.filter(event => event.seq > lastEventId)
  }

  subscribe(listener: EventSubscriber): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }
}
