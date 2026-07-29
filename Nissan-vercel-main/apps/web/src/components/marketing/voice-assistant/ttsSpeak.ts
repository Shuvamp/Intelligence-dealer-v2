// ─── Text-to-speech (browser speechSynthesis) ──────────────────────────────
//
// No paid TTS vendor for V1 — free, built into the browser, zero setup.
// Voice quality is robotic and Tamil/Tanglish pronunciation is weak; accepted
// tradeoff (see the plan). `speechSynthesis.getVoices()` is async on first
// call in most browsers (fires 'voiceschanged'), so the preferred-voice list
// is cached lazily rather than read once at import time.

let cachedVoices: SpeechSynthesisVoice[] | null = null

function getVoices(): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === 'undefined' || !window.speechSynthesis) return Promise.resolve([])
  if (cachedVoices) return Promise.resolve(cachedVoices)

  const existing = window.speechSynthesis.getVoices()
  if (existing.length > 0) {
    cachedVoices = existing
    return Promise.resolve(existing)
  }

  return new Promise((resolve) => {
    const handle = () => {
      const voices = window.speechSynthesis.getVoices()
      if (voices.length > 0) {
        cachedVoices = voices
        window.speechSynthesis.removeEventListener('voiceschanged', handle)
        resolve(voices)
      }
    }
    window.speechSynthesis.addEventListener('voiceschanged', handle)
    // Some browsers never fire voiceschanged (or already had voices ready but
    // this environment's getVoices() call above raced it) — don't hang forever.
    setTimeout(() => {
      window.speechSynthesis.removeEventListener('voiceschanged', handle)
      resolve(window.speechSynthesis.getVoices())
    }, 1000)
  })
}

async function pickVoice(): Promise<SpeechSynthesisVoice | null> {
  const voices = await getVoices()
  if (voices.length === 0) return null
  return (
    voices.find((v) => v.lang?.toLowerCase().startsWith('en-in')) ??
    voices.find((v) => v.lang?.toLowerCase().startsWith('en')) ??
    voices[0]
  )
}

export function isTTSSupported(): boolean {
  return typeof window !== 'undefined' && !!window.speechSynthesis
}

/**
 * Unlocks speechSynthesis for the rest of the session. Chrome/Safari block
 * speak() before a user gesture — call this synchronously inside the FAB's
 * onClick handler (before any await) so every later speak() call works.
 */
export function primeTTS(): void {
  if (!isTTSSupported()) return
  const utter = new SpeechSynthesisUtterance('')
  window.speechSynthesis.speak(utter)
}

/** Speaks `text`, resolving once playback ends (or immediately if unsupported). */
export async function speak(text: string): Promise<void> {
  if (!isTTSSupported() || !text) return
  const voice = await pickVoice()
  return new Promise((resolve) => {
    const utter = new SpeechSynthesisUtterance(text)
    if (voice) utter.voice = voice
    utter.rate = 1
    utter.onend = () => resolve()
    utter.onerror = () => resolve()
    window.speechSynthesis.speak(utter)
  })
}

export function cancelSpeech(): void {
  if (isTTSSupported()) window.speechSynthesis.cancel()
}
