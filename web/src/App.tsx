import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { routeVoiceCommand } from '../../src/core/voice-router.ts'
import {
  sortSessionsForHud,
  type HudAnnouncement,
  type HudPhase,
  type ProviderInfo,
  type SessionSnapshot,
} from '../../src/core/types.ts'
import {
  connectBridgeEvents,
  createPrompt,
  interruptSession,
  respondPermission,
  respondQuestion,
  triggerDemoScenario,
} from './api.ts'
import {
  isSttSupported,
  isTtsSupported,
  speakText,
  startVoiceCapture,
  stopSpeaking,
  type VoiceCaptureHandle,
} from './voice.ts'

const STICKY_REPLY_MS = 15_000

function formatElapsed(startedAt: number | null, nowMs: number, fallbackEnd: number): string {
  if (startedAt === null) return '00:00'
  const sec = Math.max(0, Math.floor((Math.max(nowMs, fallbackEnd) - startedAt) / 1000))
  const m = String(Math.floor(sec / 60)).padStart(2, '0')
  const s = String(sec % 60).padStart(2, '0')
  return `${m}:${s}`
}

function phaseLabel(phase: HudPhase): string {
  switch (phase) {
    case 'idle': return 'IDLE'
    case 'thinking': return 'THINKING'
    case 'executing': return 'EXECUTING'
    case 'attention': return 'ACTION REQUIRED'
    case 'done': return 'DONE'
    case 'error': return 'ERROR'
    case 'aborted': return 'ABORTED'
  }
}

function phaseMarker(phase: HudPhase): string {
  switch (phase) {
    case 'attention': return '[!]'
    case 'error': return '[x]'
    case 'executing':
    case 'thinking': return '[●]'
    case 'done': return '[✓]'
    case 'aborted':
    case 'idle': return '[·]'
  }
}

export function App(): ReactNode {
  const [connStatus, setConnStatus] = useState<'live' | 'reconnecting'>('reconnecting')
  const [providers, setProviders] = useState<readonly ProviderInfo[]>([])
  const [sessionsMap, setSessionsMap] = useState<Record<string, SessionSnapshot>>({})
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [announcements, setAnnouncements] = useState<readonly HudAnnouncement[]>([])
  const [stickySessionId, setStickySessionId] = useState<string | null>(null)
  const stickyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [lensMode, setLensMode] = useState(false)
  const [autoTts, setAutoTts] = useState(true)
  const [speaking, setSpeaking] = useState(false)
  const [expandedChoiceKey, setExpandedChoiceKey] = useState<string | null>(null)

  const [showNewSession, setShowNewSession] = useState(false)
  const [newProviderId, setNewProviderId] = useState<string>('demo')
  const [draftText, setDraftText] = useState('')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [listening, setListening] = useState(false)
  const [liveTranscript, setLiveTranscript] = useState('')
  const captureRef = useRef<VoiceCaptureHandle | null>(null)
  const autoTtsRef = useRef(autoTts)
  autoTtsRef.current = autoTts
  const lastSpokenSeqRef = useRef<number>(0)

  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => { setNowMs(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [])

  useEffect(() => {
    return connectBridgeEvents({
      onStatus: setConnStatus,
      onSnapshot: (snapshot) => {
        setProviders(snapshot.providers)
        const nextMap: Record<string, SessionSnapshot> = {}
        for (const s of snapshot.sessions) nextMap[s.id] = s
        setSessionsMap(nextMap)
        lastSpokenSeqRef.current = Math.max(lastSpokenSeqRef.current, snapshot.currentSeq)
        const firstAvailable = snapshot.providers.find(p => p.available)
        if (firstAvailable) {
          setNewProviderId(prev => snapshot.providers.some(p => p.id === prev && p.available) ? prev : firstAvailable.id)
        }
        setSelectedId((prev) => {
          if (prev && nextMap[prev]) return prev
          return snapshot.sessions[0]?.id ?? null
        })
      },
      onEvent: (event) => {
        if (event.type === 'session.upsert') {
          const s = event.payload as SessionSnapshot
          setSessionsMap(prev => ({ ...prev, [s.id]: s }))
          setSelectedId(prev => prev ?? s.id)
        } else if (event.type === 'session.remove' && event.sessionId) {
          setSessionsMap((prev) => {
            const copy = { ...prev }
            delete copy[event.sessionId!]
            return copy
          })
        } else if (event.type === 'announcement') {
          const a = event.payload as HudAnnouncement
          const normalized: HudAnnouncement = { ...a, seq: event.seq }
          setAnnouncements(prev => [normalized, ...prev].slice(0, 6))
          if (event.seq > lastSpokenSeqRef.current) {
            lastSpokenSeqRef.current = event.seq
            if (autoTtsRef.current && isTtsSupported()) {
              speakText(normalized.text, setSpeaking)
            }
            setStickySessionId(normalized.sessionId)
            if (stickyTimerRef.current) clearTimeout(stickyTimerRef.current)
            stickyTimerRef.current = setTimeout(() => { setStickySessionId(null) }, STICKY_REPLY_MS)
          }
        }
      },
    })
  }, [])

  const sessions = useMemo(() => sortSessionsForHud(Object.values(sessionsMap)), [sessionsMap])
  const activeSession = selectedId ? sessionsMap[selectedId] : sessions[0]
  const stickySession = stickySessionId ? sessionsMap[stickySessionId] : undefined
  const hasDemoProvider = providers.some(p => p.id === 'demo' && p.available)

  const handleError = (err: unknown) => {
    setErrorMsg(err instanceof Error ? err.message : String(err))
    setTimeout(() => { setErrorMsg(null) }, 4500)
  }

  const executeTextOrVoice = async (text: string, targetOverride?: SessionSnapshot) => {
    const trimmed = text.trim()
    if (!trimmed) return
    const target = targetOverride ?? stickySession ?? activeSession
    const intent = routeVoiceCommand(trimmed, target)
    try {
      setErrorMsg(null)
      switch (intent.kind) {
        case 'noop':
          return
        case 'permission':
          await respondPermission({
            sessionId: intent.sessionId,
            requestId: intent.requestId,
            decision: intent.decision,
          })
          setStickySessionId(null)
          break
        case 'question':
          await respondQuestion({
            sessionId: intent.sessionId,
            requestId: intent.requestId,
            ...(intent.selectedKey ? { selectedKey: intent.selectedKey } : {}),
            ...(intent.customText ? { customText: intent.customText } : {}),
          })
          setStickySessionId(null)
          break
        case 'interrupt':
          await interruptSession(intent.sessionId)
          break
        case 'new_session': {
          const created = await createPrompt({
            providerId: newProviderId,
            text: intent.text,
          })
          setSelectedId(created.sessionId)
          setShowNewSession(false)
          break
        }
        case 'prompt': {
          if (showNewSession) {
            const created = await createPrompt({
              providerId: newProviderId,
              text: intent.text,
            })
            setSelectedId(created.sessionId)
            setShowNewSession(false)
          } else {
            await createPrompt({ sessionId: intent.sessionId, text: intent.text })
            setSelectedId(intent.sessionId)
          }
          break
        }
      }
      setDraftText('')
    } catch (err) {
      handleError(err)
    }
  }

  const toggleVoice = () => {
    if (listening) {
      captureRef.current?.stop()
      return
    }
    // Barge-in: stop TTS immediately when user taps Speak.
    stopSpeaking(setSpeaking)
    setLiveTranscript('')
    const handle = startVoiceCapture({
      onTranscript: (text) => { setLiveTranscript(text) },
      onEnd: (finalText) => {
        captureRef.current = null
        setListening(false)
        if (finalText.trim().length > 0) {
          void executeTextOrVoice(finalText)
        }
        setTimeout(() => { setLiveTranscript('') }, 1500)
      },
      onError: (msg) => {
        captureRef.current = null
        setListening(false)
        handleError(new Error(msg))
      },
    })
    if (handle) {
      captureRef.current = handle
      setListening(true)
    }
  }

  const isActivePhase = activeSession
    ? (activeSession.phase === 'executing' || activeSession.phase === 'thinking' || activeSession.phase === 'attention')
    : false
  const elapsed = activeSession
    ? formatElapsed(activeSession.turnStartedAt, isActivePhase ? nowMs : activeSession.updatedAt, activeSession.updatedAt)
    : '00:00'

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="brand-group">
          <span className={`brand-dot ${connStatus === 'reconnecting' ? 'reconnecting' : ''}`} />
          <span className="brand-title">EVEN-STYLE AGENT HUD</span>
        </div>
        <div className="top-actions">
          <button
            type="button"
            className={`chip-btn ${lensMode ? 'active' : ''}`}
            onClick={() => { setLensMode(v => !v) }}
          >
            {lensMode ? '退出 G2 镜片' : 'G2 镜片预览'}
          </button>
          <button
            type="button"
            className={`chip-btn ${autoTts ? 'active' : ''}`}
            onClick={() => {
              if (speaking) stopSpeaking(setSpeaking)
              setAutoTts(v => !v)
            }}
            disabled={!isTtsSupported()}
          >
            {speaking ? '停止播报' : (autoTts ? '语音播报: 开' : '语音播报: 关')}
          </button>
        </div>
      </header>

      {/* State 4: Multi-session strip */}
      <section className="session-strip">
        <div className="session-strip-header">
          <span>SESSIONS · {sessions.length} active</span>
          <button
            type="button"
            className={`chip-btn ${showNewSession ? 'active' : ''}`}
            onClick={() => { setShowNewSession(v => !v) }}
          >
            + 新会话
          </button>
        </div>
        <div className="session-list">
          {sessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`session-pill ${s.id === activeSession?.id ? 'selected' : ''} ${s.phase === 'attention' ? 'attention' : ''} ${s.phase === 'error' ? 'error' : ''}`}
              onClick={() => {
                setSelectedId(s.id)
                setShowNewSession(false)
              }}
            >
              <span className="session-pill-marker">{phaseMarker(s.phase)}</span>
              <span className="session-pill-title">{s.title}</span>
            </button>
          ))}
        </div>
      </section>

      {showNewSession && (
        <section className="new-session-panel">
          <div className="session-strip-header">
            <span>选择本机 Agent（通过 ACP 协议直连）</span>
          </div>
          <div className="provider-grid">
            {providers.map((p) => (
              <button
                key={p.id}
                type="button"
                disabled={!p.available}
                className={`provider-btn ${newProviderId === p.id ? 'selected' : ''}`}
                onClick={() => { setNewProviderId(p.id) }}
                title={p.available ? p.version : p.reason}
              >
                <strong>{p.displayName}</strong>
                <span className="provider-sub">{p.available ? (p.version ? 'ready' : p.transport) : '未安装'}</span>
              </button>
            ))}
          </div>
          <div className="demo-label">输入或说出新任务内容后，将用选中的 Agent 创建新会话。</div>
        </section>
      )}

      {stickySession && stickySession.id !== activeSession?.id && (
        <div className="sticky-banner">
          <span>刚刚播报：{stickySession.title}（接下来语音将优先回复它）</span>
          <button
            type="button"
            className="chip-btn active"
            onClick={() => {
              setSelectedId(stickySession.id)
              setStickySessionId(null)
            }}
          >
            切过去
          </button>
        </div>
      )}

      {errorMsg && <div className="toast-error">{errorMsg}</div>}

      {/* Main HUD area */}
      <main className={`hud-stage ${lensMode ? 'lens-mode' : ''}`}>
        {activeSession && lensMode ? (
          <div className="g2-lens-frame" aria-label="Even G2 576x288 HUD Preview">
            <div className="g2-lens-top">
              <span>{phaseMarker(activeSession.phase)} {phaseLabel(activeSession.phase)} · {activeSession.title}</span>
              <span>{elapsed}</span>
            </div>
            <div className="g2-lens-body">
              {listening ? (
                <>
                  <div className="g2-lens-dim">◉ LISTENING…</div>
                  <div>{liveTranscript || '“请说出你的指令、确认或选 A/B/C”'}</div>
                </>
              ) : activeSession.pendingPermission ? (
                <>
                  <div>▲ {activeSession.pendingPermission.title}</div>
                  <div>{activeSession.pendingPermission.command ?? ''}</div>
                  <div className="g2-lens-dim">[● 允许]  [●● 拒绝]  或语音说“确认/拒绝”</div>
                </>
              ) : activeSession.pendingQuestion ? (
                <>
                  <div>▲ {activeSession.pendingQuestion.question}</div>
                  {activeSession.pendingQuestion.options.slice(0, 3).map(o => (
                    <div key={o.key} className="g2-lens-dim">{o.key}. {o.label}</div>
                  ))}
                </>
              ) : (
                <>
                  {activeSession.tail.slice(-3).map(line => (
                    <div key={line.seq} className="g2-lens-dim">&gt; {line.text}</div>
                  ))}
                  {activeSession.lastSummary && <div>{activeSession.lastSummary}</div>}
                </>
              )}
            </div>
            <div className="g2-lens-bottom">
              <span>Step {activeSession.step}</span>
              <span>{activeSession.currentAction ?? (activeSession.phase === 'done' ? 'Ready for next command' : 'Idle')}</span>
            </div>
          </div>
        ) : activeSession ? (
          <>
            {/* State 2: Bright-green ACTION REQUIRED Card */}
            {activeSession.pendingPermission && (
              <section className="hud-card attention">
                <div className="card-header">
                  <span className="phase-badge attention">▲ ACTION REQUIRED · 权限审批</span>
                  <span className="elapsed">{elapsed}</span>
                </div>
                <div>{activeSession.pendingPermission.title}</div>
                {activeSession.pendingPermission.command && (
                  <div className="action-cmd">{activeSession.pendingPermission.command}</div>
                )}
                <div className="approval-buttons">
                  <button
                    type="button"
                    className="btn-allow"
                    onClick={() => {
                      void respondPermission({
                        sessionId: activeSession.id,
                        requestId: activeSession.pendingPermission!.id,
                        decision: 'allow',
                      }).catch(handleError)
                    }}
                  >
                    ● 允许 Allow
                  </button>
                  <button
                    type="button"
                    className="btn-deny"
                    onClick={() => {
                      void respondPermission({
                        sessionId: activeSession.id,
                        requestId: activeSession.pendingPermission!.id,
                        decision: 'deny',
                      }).catch(handleError)
                    }}
                  >
                    ●● 拒绝 Deny
                  </button>
                </div>
              </section>
            )}

            {activeSession.pendingQuestion && (
              <section className="hud-card attention">
                <div className="card-header">
                  <span className="phase-badge attention">
                    ▲ ACTION REQUIRED · {activeSession.pendingQuestion.header ?? '请选择'}
                  </span>
                  <span className="elapsed">{elapsed}</span>
                </div>
                <div>{activeSession.pendingQuestion.question}</div>
                <div className="choice-list">
                  {activeSession.pendingQuestion.options.map((opt) => {
                    const isExpanded = expandedChoiceKey === `${activeSession.pendingQuestion!.id}:${opt.key}`
                    return (
                      <div key={opt.key} className="choice-item">
                        <div className="choice-row">
                          <button
                            type="button"
                            className="choice-btn"
                            onClick={() => {
                              void respondQuestion({
                                sessionId: activeSession.id,
                                requestId: activeSession.pendingQuestion!.id,
                                selectedKey: opt.key,
                              }).catch(handleError)
                            }}
                          >
                            <span className="choice-key">{opt.key}</span>
                            <span className="choice-label">{opt.label}</span>
                          </button>
                          {opt.description && (
                            <button
                              type="button"
                              className="choice-detail-toggle"
                              onClick={() => {
                                setExpandedChoiceKey(isExpanded ? null : `${activeSession.pendingQuestion!.id}:${opt.key}`)
                                if (!isExpanded && autoTts && isTtsSupported()) {
                                  speakText(`${opt.key}：${opt.label}。${opt.description}`, setSpeaking)
                                }
                              }}
                            >
                              {isExpanded ? '收起' : '详情'}
                            </button>
                          )}
                        </div>
                        {isExpanded && opt.description && (
                          <p className="choice-description">{opt.description}</p>
                        )}
                      </div>
                    )
                  })}
                </div>
              </section>
            )}

            {/* State 1: Quiet Progress / Summary Card */}
            <section className={`hud-card ${activeSession.phase === 'error' ? 'error' : ''}`}>
              <div className="card-header">
                <span className={`phase-badge ${activeSession.phase}`}>
                  {phaseMarker(activeSession.phase)} {phaseLabel(activeSession.phase)} · Step {activeSession.step}
                </span>
                <span className="elapsed">{elapsed}</span>
              </div>
              <div className="tail-box">
                {activeSession.tail.length === 0 ? (
                  <div className="tail-line thought">等待任务输出…</div>
                ) : (
                  activeSession.tail.slice(-6).map(line => (
                    <div key={line.seq} className={`tail-line ${line.kind}`}>
                      &gt; {line.text}
                    </div>
                  ))
                )}
              </div>
              {activeSession.lastError && (
                <div className="action-cmd">{activeSession.lastError}</div>
              )}
              {activeSession.lastSummary && activeSession.phase === 'done' && (
                <div className="action-strip">
                  <span className="action-strip-text">{activeSession.lastSummary}</span>
                </div>
              )}
              {(activeSession.phase === 'executing' || activeSession.phase === 'thinking') && (
                <div className="action-strip">
                  <span className="action-strip-text">{activeSession.currentAction ?? 'Running…'}</span>
                  <button
                    type="button"
                    className="btn-stop"
                    onClick={() => { void interruptSession(activeSession.id).catch(handleError) }}
                  >
                    停止
                  </button>
                </div>
              )}
            </section>
          </>
        ) : (
          <section className="hud-card">
            <div>暂无活跃会话。点击上方「+ 新会话」或在下方输入/说出你的第一个任务。</div>
          </section>
        )}

        {hasDemoProvider && !lensMode && (
          <div className="demo-bar">
            <span className="demo-label">DEMO 快捷测试:</span>
            <button
              type="button"
              className="chip-btn"
              onClick={() => {
                void triggerDemoScenario('multi-session').then(r => setSelectedId(r.session.id)).catch(handleError)
              }}
            >
              多会话并发 + 告警
            </button>
            <button
              type="button"
              className="chip-btn"
              onClick={() => {
                void triggerDemoScenario('approval').then(r => setSelectedId(r.session.id)).catch(handleError)
              }}
            >
              触发审批卡点
            </button>
            <button
              type="button"
              className="chip-btn"
              onClick={() => {
                void triggerDemoScenario('question').then(r => setSelectedId(r.session.id)).catch(handleError)
              }}
            >
              触发 A/B/C 选择
            </button>
          </div>
        )}

        {announcements.length > 0 && !lensMode && (
          <section className="recent-log">
            <div className="session-strip-header"><span>最近播报</span></div>
            {announcements.slice(0, 3).map(a => (
              <div key={a.seq} className="recent-log-item">
                <span>{a.text}</span>
                {isTtsSupported() && (
                  <button
                    type="button"
                    className="choice-detail-toggle"
                    onClick={() => { speakText(a.text, setSpeaking) }}
                  >
                    重播
                  </button>
                )}
              </div>
            ))}
          </section>
        )}
      </main>

      {/* State 3: Voice Hold/Tap-to-Talk + Text Composer */}
      <footer className="composer-dock">
        {(listening || liveTranscript) && (
          <div className="transcript-bar">
            <span>◉ {liveTranscript || '正在聆听…（说完自动发送）'}</span>
            {listening && (
              <button type="button" className="choice-detail-toggle" onClick={() => { captureRef.current?.stop() }}>
                完成
              </button>
            )}
          </div>
        )}
        <form
          className="composer-row"
          onSubmit={(e) => {
            e.preventDefault()
            void executeTextOrVoice(draftText)
          }}
        >
          <input
            className="text-input"
            value={draftText}
            onChange={(e) => { setDraftText(e.target.value) }}
            placeholder={
              activeSession?.pendingPermission
                ? '输入“允许/拒绝”或补充说明…'
                : activeSession?.pendingQuestion
                  ? '输入“选A/B/C”或自定义回答…'
                  : '继续下指令，或“新对话 查…”'
            }
          />
          <button type="submit" className="btn-send">发送</button>
        </form>
        <button
          type="button"
          className={`btn-voice ${listening ? 'listening' : ''}`}
          onClick={toggleVoice}
        >
          {listening
            ? '◉ 正在听你说话… 点击结束并发送'
            : (isSttSupported() ? '🎙 点击说话（自动打断播报 · 确认/选A/新任务）' : '🎙 当前浏览器不支持语音识别，请使用上方输入框')}
        </button>
      </footer>
    </div>
  )
}
