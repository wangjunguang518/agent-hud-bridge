/** Browser Web Speech TTS broadcast and SpeechRecognition voice input helpers. */

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean
  readonly 0: SpeechRecognitionAlternativeLike
}

interface SpeechRecognitionEventLike {
  readonly results: ArrayLike<SpeechRecognitionResultLike>
}

interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: { error?: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike

function getRecognitionCtor(): SpeechRecognitionCtor | undefined {
  const w = globalThis as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition
}

export function isTtsSupported(): boolean {
  return typeof globalThis.speechSynthesis !== 'undefined'
    && typeof globalThis.SpeechSynthesisUtterance !== 'undefined'
}

export function isSttSupported(): boolean {
  return getRecognitionCtor() !== undefined
}

export function speakText(text: string, onSpeakingChange?: (speaking: boolean) => void): void {
  if (!isTtsSupported()) return
  const trimmed = text.trim()
  if (trimmed.length === 0) return
  const synth = globalThis.speechSynthesis
  synth.cancel()
  const utterance = new SpeechSynthesisUtterance(trimmed)
  utterance.lang = 'zh-CN'
  utterance.rate = 1.05
  utterance.onstart = () => { onSpeakingChange?.(true) }
  utterance.onend = () => { onSpeakingChange?.(false) }
  utterance.onerror = () => { onSpeakingChange?.(false) }
  onSpeakingChange?.(true)
  synth.speak(utterance)
}

export function stopSpeaking(onSpeakingChange?: (speaking: boolean) => void): void {
  if (isTtsSupported()) {
    globalThis.speechSynthesis.cancel()
  }
  onSpeakingChange?.(false)
}

export interface VoiceCaptureHandle {
  stop(): void
}

export function startVoiceCapture(callbacks: {
  onTranscript: (text: string, isFinal: boolean) => void
  onEnd: (finalText: string) => void
  onError: (message: string) => void
}): VoiceCaptureHandle | null {
  const Ctor = getRecognitionCtor()
  if (!Ctor) {
    callbacks.onError('当前浏览器不支持语音识别，可直接使用文字输入框')
    return null
  }
  const recognition = new Ctor()
  recognition.lang = 'zh-CN'
  recognition.continuous = false
  recognition.interimResults = true

  let latestText = ''
  let ended = false

  recognition.onresult = (event) => {
    let combined = ''
    let allFinal = true
    for (let i = 0; i < event.results.length; i++) {
      const res = event.results[i]
      if (res) {
        combined += res[0].transcript
        if (!res.isFinal) allFinal = false
      }
    }
    latestText = combined.trim()
    callbacks.onTranscript(latestText, allFinal)
  }

  recognition.onerror = (event) => {
    if (event.error && event.error !== 'no-speech' && event.error !== 'aborted') {
      callbacks.onError(`语音识别失败：${event.error}`)
    }
  }

  recognition.onend = () => {
    if (ended) return
    ended = true
    callbacks.onEnd(latestText)
  }

  recognition.start()

  return {
    stop: () => {
      try {
        recognition.stop()
      } catch (stopErr) {
        void stopErr
      }
    },
  }
}
