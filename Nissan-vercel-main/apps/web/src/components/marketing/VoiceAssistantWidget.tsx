import { useEffect, useRef, useState } from 'react'
import { Mic, Square, Send, RotateCcw, Loader2, CheckCircle2, AlertTriangle, X, MessageCircle, Volume2, VolumeX, Image as ImageIcon } from 'lucide-react'
import { Badge, Button } from '#/components/ui/kit'
import { cn } from '#/lib/utils'
import { getVoiceProvider } from './voiceInput'
import type { VoiceSession } from './voiceInput'
import { EMPTY_VOICE_SLOTS, runVoiceTurn } from '#/lib/voiceAssistant'
import type {
  VoiceGenerationResult,
  VoiceSlots,
  VoiceTurnMessage,
  VoiceTurnStatus,
} from '#/lib/voiceAssistant'
import { getMediaAssets } from '#/lib/marketing'
import type { MediaAsset } from '#/lib/types'

const OPENING_QUESTION =
  "What's this for — a vehicle promotion, service offer, event, festival, seasonal push, or brand awareness?"

// Mirrors the backend's conditional ask order (app/agents/voice_assistant.py
// _ask_order) — vehicle only appears for Vehicle Promotion campaigns.
function requiredSteps(kind: string | null): Array<{ key: string; label: string }> {
  const steps = [
    { key: 'kind', label: "What it's for" },
    { key: 'date', label: 'Date' },
  ]
  if (kind === 'Vehicle Promotion') steps.push({ key: 'vehicle', label: 'Model' })
  steps.push({ key: 'message', label: 'Poster' })
  return steps
}

const VOICE_ERROR_MESSAGES: Record<string, string> = {
  network: 'Speech recognition service is unreachable — try standalone Chrome or Edge.',
  'not-allowed': 'Microphone access denied. Allow microphone access in your browser settings and try again.',
  'audio-capture': 'No microphone found. Connect a microphone and try again.',
  'service-not-allowed': 'Speech recognition is not permitted on this page. Try using HTTPS.',
}
const SILENT_VOICE_ERRORS = new Set(['aborted', 'no-speech'])

function freshHistory(): Array<VoiceTurnMessage> {
  return [{ role: 'assistant', text: OPENING_QUESTION }]
}

// Floating mic icon (bottom-right, visible on every Marketing page — see
// routes/_authed/marketing.tsx) that pops up a small conversational panel.
// Same turn-by-turn voice flow as the backend's POST /marketing/voice/turn —
// this component owns only UI state, no business logic (state machine,
// extraction, generation all live server-side in apps/api).
export function VoiceAssistantWidget() {
  const [open, setOpen] = useState(false)

  const sessionIdRef = useRef('')
  if (!sessionIdRef.current) sessionIdRef.current = crypto.randomUUID()

  const [history, setHistory] = useState<Array<VoiceTurnMessage>>(freshHistory)
  const [slots, setSlots] = useState<VoiceSlots>(EMPTY_VOICE_SLOTS)
  const [status, setStatus] = useState<VoiceTurnStatus>('collecting')
  const [missing, setMissing] = useState<Array<string>>(['kind', 'message', 'date'])
  const [result, setResult] = useState<VoiceGenerationResult | null>(null)

  const [supported, setSupported] = useState(true)
  const [listening, setListening] = useState(false)
  const [interim, setInterim] = useState('')
  const [voiceMode, setVoiceMode] = useState(false)
  const [typedInput, setTypedInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [voiceOutputEnabled, setVoiceOutputEnabled] = useState(true)
  const [speaking, setSpeaking] = useState(false)
  const [mediaOptions, setMediaOptions] = useState<Array<MediaAsset>>([])

  const voiceSessionRef = useRef<VoiceSession | null>(null)
  const statusRef = useRef(status)
  statusRef.current = status
  // Voice-driven turns chain through callbacks (speak's onDone -> startListening
  // -> SpeechRecognition's onFinal -> submitUtterance) that get created once and
  // fire later, asynchronously — by closure rules they'd otherwise keep reading
  // whatever `slots`/`history`/`result` were at the moment that chain was first
  // set up, not the latest values after later re-renders. Refs sidestep that,
  // same reasoning as statusRef above. Typed answers don't need this (each send
  // is a fresh event handler off the latest render) but reuse the same path.
  const slotsRef = useRef(slots)
  slotsRef.current = slots
  const historyRef = useRef(history)
  historyRef.current = history
  const resultRef = useRef(result)
  resultRef.current = result
  const openRef = useRef(open)
  openRef.current = open
  const greetedRef = useRef(false)
  const transcriptRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setSupported(getVoiceProvider().isSupported())
  }, [])

  useEffect(() => {
    if (!open) {
      voiceSessionRef.current?.stop()
      window.speechSynthesis?.cancel()
      setSpeaking(false)
    } else if (!greetedRef.current && history.length === 1) {
      greetedRef.current = true
      speak(OPENING_QUESTION, () => {
        setVoiceMode(true)
        startListening()
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open) setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  useEffect(() => {
    transcriptRef.current?.scrollTo({ top: transcriptRef.current.scrollHeight })
  }, [history, interim, submitting, speaking])

  // Offer a Media Library photo picker once the assistant reaches the poster
  // question — an alternative to describing it or saying "you decide". Guard
  // on kind+date already being filled (not just "message" being in `missing`)
  // since that array starts as a placeholder before the first real turn.
  const onMessageStep = status === 'collecting' && missing.includes('message') && !!slots.kind && !!slots.date
  useEffect(() => {
    if (!open || !onMessageStep) {
      setMediaOptions([])
      return
    }
    let cancelled = false
    void getMediaAssets({
      data: { asset_type: 'vehicle', vehicle: slots.vehicle ?? undefined, trashed: false },
    })
      .then((assets) => {
        if (!cancelled) setMediaOptions(assets.slice(0, 8))
      })
      .catch(() => {
        if (!cancelled) setMediaOptions([])
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, onMessageStep, slots.vehicle])

  // Speaks the assistant's reply aloud (unless muted). Listening is only
  // restarted from `onDone` — never in parallel with speech — so the mic
  // never picks up the assistant's own voice as user input.
  const speak = (text: string, onDone?: () => void) => {
    if (!voiceOutputEnabled || typeof window === 'undefined' || !window.speechSynthesis) {
      onDone?.()
      return
    }
    window.speechSynthesis.cancel()
    const utter = new SpeechSynthesisUtterance(text)
    utter.lang = 'en-IN'
    utter.onstart = () => setSpeaking(true)
    utter.onend = () => {
      setSpeaking(false)
      if (openRef.current) onDone?.()
    }
    utter.onerror = () => {
      setSpeaking(false)
      if (openRef.current) onDone?.()
    }
    window.speechSynthesis.speak(utter)
  }

  const startListening = () => {
    const provider = getVoiceProvider()
    if (!provider.isSupported()) {
      setSupported(false)
      return
    }
    setError(null)
    setInterim('')
    setListening(true)
    voiceSessionRef.current = provider.start(
      { lang: 'en-IN' },
      {
        onInterim: (text) => setInterim(text),
        onFinal: (text) => {
          setInterim('')
          void submitUtterance(text)
        },
        onError: (code) => {
          setListening(false)
          if (!SILENT_VOICE_ERRORS.has(code)) {
            setError(VOICE_ERROR_MESSAGES[code] ?? `Speech recognition error: ${code}. Please try again.`)
          }
        },
        onEnd: () => setListening(false),
      },
    )
  }

  const stopListening = () => {
    voiceSessionRef.current?.stop()
    setListening(false)
  }

  // Reads slots/history/result from refs, not the closed-over state variables
  // — voice-driven turns run through a callback chain (see refs above) set up
  // once per assistant reply and invoked later, so those variables would
  // otherwise still hold whatever they were on the turn that chain started
  // from, silently discarding every turn's progress after the first spoken
  // answer. `slotsOverride` additionally lets a caller that just changed
  // slots this same tick (e.g. picking a Media Library photo) submit with
  // that exact value immediately, since even slotsRef.current won't reflect
  // a setSlots call until after the next render.
  const submitUtterance = async (utterance: string, slotsOverride?: VoiceSlots) => {
    const trimmed = utterance.trim()
    if (!trimmed || submitting) return
    setError(null)
    setSubmitting(true)
    const nextHistory = [...historyRef.current, { role: 'user' as const, text: trimmed }]
    setHistory(nextHistory)
    const effectiveSlots = slotsOverride ?? slotsRef.current
    try {
      const res = await runVoiceTurn({
        data: {
          session_id: sessionIdRef.current,
          utterance: trimmed,
          history: nextHistory,
          slots: effectiveSlots,
          today: new Date().toISOString().slice(0, 10),
          prior_status: statusRef.current,
          result: resultRef.current,
        },
      })
      setSlots(res.slots)
      setStatus(res.status)
      setMissing(res.missing_slots)
      setResult(res.result)
      setHistory([...nextHistory, { role: 'assistant', text: res.reply_text }])
      const terminal = res.status === 'published' || res.status === 'rejected' || res.status === 'cancelled'
      speak(res.reply_text, () => {
        if (!terminal && voiceMode) startListening()
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleMicTap = () => {
    if (submitting) return
    // Tapping the mic always lets the user barge in over the assistant.
    window.speechSynthesis?.cancel()
    setSpeaking(false)
    if (listening) {
      stopListening()
      return
    }
    setVoiceMode(true)
    startListening()
  }

  const handleTypedSend = () => {
    if (!typedInput.trim() || submitting) return
    window.speechSynthesis?.cancel()
    setSpeaking(false)
    setVoiceMode(false)
    const text = typedInput
    setTypedInput('')
    void submitUtterance(text)
  }

  // Picking a photo only attaches it as a reference image — it does NOT
  // answer the description question or submit a turn. The user still needs
  // to describe the poster or say "you decide"; the thumbnail strip stays
  // up so they can change their pick right up until they do.
  const handleMediaSelect = (asset: MediaAsset) => {
    if (submitting) return
    const alreadySelected = slots.selected_media_url === asset.file_url
    setSlots((prev) => ({ ...prev, selected_media_url: alreadySelected ? null : asset.file_url }))
    setHistory((h) => [
      ...h,
      {
        role: 'user',
        text: alreadySelected
          ? `Actually, don't use ${asset.name}.`
          : `I'll use this photo from my Media Library: ${asset.name}.`,
      },
    ])
  }

  const reset = () => {
    voiceSessionRef.current?.stop()
    window.speechSynthesis?.cancel()
    sessionIdRef.current = crypto.randomUUID()
    greetedRef.current = true // re-greet explicitly below, not via the `open` effect (open isn't changing)
    setHistory(freshHistory())
    setSlots(EMPTY_VOICE_SLOTS)
    setStatus('collecting')
    setMissing(['kind', 'message', 'date'])
    setResult(null)
    setListening(false)
    setInterim('')
    setSpeaking(false)
    setVoiceMode(false)
    setTypedInput('')
    setError(null)
    speak(OPENING_QUESTION, () => {
      setVoiceMode(true)
      startListening()
    })
  }

  const isDone = status === 'published' || status === 'rejected' || status === 'cancelled'
  const showSteps = status === 'collecting' || status === 'confirming'
  const showResult = (status === 'reviewing' || status === 'published' || status === 'rejected') && result

  return (
    <div className="fixed bottom-6 right-6 z-50">
      {open && (
        <div
          role="dialog"
          aria-label="Voice Marketing Assistant"
          className="fade-up absolute bottom-[calc(100%+12px)] right-0 flex h-[520px] w-[360px] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-foreground">Voice Marketing Assistant</div>
              {showSteps && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {requiredSteps(slots.kind).map((step) => (
                    <Badge key={step.key} tone={missing.includes(step.key) ? 'neutral' : 'emerald'}>
                      {missing.includes(step.key) ? null : <CheckCircle2 className="h-3 w-3" />}
                      {step.label}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setVoiceOutputEnabled((v) => {
                    if (v) {
                      window.speechSynthesis?.cancel()
                      setSpeaking(false)
                    }
                    return !v
                  })
                }}
                aria-label={voiceOutputEnabled ? 'Mute assistant voice' : 'Unmute assistant voice'}
                aria-pressed={voiceOutputEnabled}
                className="grid h-7 w-7 place-items-center rounded-lg text-muted-foreground transition hover:bg-muted hover:text-foreground"
              >
                {voiceOutputEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close voice assistant"
                className="grid h-7 w-7 place-items-center rounded-lg text-muted-foreground transition hover:bg-muted hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div ref={transcriptRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
            {history.map((m, i) => (
              <div key={i} className={cn('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}>
                <div
                  className={cn(
                    'max-w-[85%] rounded-[12px] px-3 py-1.5 text-[13px]',
                    m.role === 'user' ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground',
                  )}
                >
                  {m.text}
                </div>
              </div>
            ))}
            {interim && (
              <div className="flex justify-end">
                <div className="max-w-[85%] rounded-[12px] bg-primary/50 px-3 py-1.5 text-[13px] text-primary-foreground">
                  {interim}…
                </div>
              </div>
            )}
            {submitting && (
              <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {statusRef.current === 'confirming'
                  ? 'Creating your poster…'
                  : statusRef.current === 'reviewing'
                    ? 'Posting…'
                    : 'Thinking…'}
              </div>
            )}
            {speaking && (
              <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
                <Volume2 className="h-3.5 w-3.5 animate-pulse" />
                Speaking… (tap the mic to interrupt)
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {showResult && result && (
              <div className="space-y-2 rounded-lg border border-border p-2.5">
                {result.poster_url ? (
                  <img src={result.poster_url} alt={result.headline} className="w-full rounded-lg object-cover" />
                ) : (
                  <div className="rounded-lg border border-dashed border-border p-2 text-center text-[11px] text-muted-foreground">
                    Poster didn't generate — copy is still ready. Attach one manually in Content Studio.
                  </div>
                )}
                <div className="text-[13px] font-semibold text-foreground">{result.headline}</div>
                <div className="text-[12px] text-muted-foreground">{result.subheadline}</div>
                <div className="text-[12px] text-foreground">{result.caption}</div>
                <div className="flex flex-wrap gap-1">
                  {result.hashtags.map((tag) => (
                    <Badge key={tag} tone="brand">{tag}</Badge>
                  ))}
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-foreground">{result.cta}</span>
                  <Badge tone={result.compliance === 'approved' ? 'emerald' : 'amber'}>
                    {result.compliance === 'approved' ? 'Approved' : 'Flagged'}
                  </Badge>
                </div>
                {status === 'published' && result.publish_results && '_idempotent' in result.publish_results && (
                  <div className="border-t border-border pt-2 text-[12px] text-muted-foreground">
                    Already posted earlier — not posted again.
                  </div>
                )}
                {status === 'published' && result.publish_results && !('_idempotent' in result.publish_results) && (
                  <div className="flex flex-wrap gap-1 border-t border-border pt-2">
                    {Object.entries(result.publish_results).map(([platform, r]) => (
                      <Badge
                        key={platform}
                        tone={
                          r.status === 'success' ? 'emerald'
                            : r.status === 'error' || r.status === 'blocked' ? 'rose'
                              : 'neutral'
                        }
                      >
                        {platform}:{' '}
                        {r.status === 'success' ? 'Posted'
                          : r.status === 'blocked' ? `Blocked${r.flags?.length ? ` (${r.flags[0]})` : ''}`
                            : r.status === 'error' ? 'Failed'
                              : 'Not connected'}
                      </Badge>
                    ))}
                  </div>
                )}
                {status === 'rejected' && (
                  <div className="border-t border-border pt-2 text-[12px] text-muted-foreground">
                    Not posted — the draft is saved.
                  </div>
                )}
              </div>
            )}
          </div>

          {!isDone && mediaOptions.length > 0 && (
            <div className="border-t border-border px-3 py-2">
              <div className="mb-1.5 flex items-center gap-1 text-[11px] text-muted-foreground">
                <ImageIcon className="h-3 w-3" />
                {slots.selected_media_url
                  ? 'Reference photo selected — now describe the poster or say "you decide"'
                  : 'Optional: pick a reference photo from Media Library'}
              </div>
              <div className="flex gap-2 overflow-x-auto">
                {mediaOptions.map((asset) => {
                  const selected = slots.selected_media_url === asset.file_url
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      onClick={() => handleMediaSelect(asset)}
                      disabled={submitting}
                      aria-label={selected ? `Deselect ${asset.name}` : `Use ${asset.name} as a reference photo`}
                      aria-pressed={selected}
                      className={cn(
                        'relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border-2 transition disabled:cursor-not-allowed disabled:opacity-50',
                        selected ? 'border-[var(--brand)] ring-2 ring-[var(--brand)]' : 'border-border hover:ring-2 hover:ring-[var(--brand)]',
                      )}
                    >
                      <img src={asset.file_url} alt={asset.name} className="h-full w-full object-cover" />
                      {selected && (
                        <span className="absolute right-0.5 top-0.5 grid h-4 w-4 place-items-center rounded-full bg-[var(--brand)] text-white">
                          <CheckCircle2 className="h-3 w-3" />
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {isDone ? (
            <div className="flex justify-center border-t border-border px-4 py-3">
              <Button variant="brand" onClick={reset}>
                <RotateCcw className="h-4 w-4" />
                {status === 'cancelled' ? 'Start over' : 'Create another'}
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2 border-t border-border px-3 py-3">
              {supported && (
                <button
                  type="button"
                  onClick={handleMicTap}
                  disabled={submitting}
                  aria-label={listening ? 'Stop listening' : 'Start listening'}
                  className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-50',
                    listening ? 'brand-bg animate-pulse' : 'bg-muted text-foreground hover:bg-muted/70',
                  )}
                >
                  {listening ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                </button>
              )}
              <input
                type="text"
                value={typedInput}
                onChange={(e) => setTypedInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleTypedSend()
                }}
                disabled={submitting}
                placeholder={supported ? 'Type your answer…' : 'Voice unavailable — type here'}
                aria-label="Type your answer"
                className="h-9 flex-1 rounded-lg border border-border bg-background px-2.5 text-[13px] outline-none focus:ring-2 focus:ring-[var(--brand)]"
              />
              <button
                type="button"
                onClick={handleTypedSend}
                disabled={submitting || !typedInput.trim()}
                aria-label="Send"
                className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-foreground transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send className="h-4 w-4" />
              </button>
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={open ? 'Close voice assistant' : 'Open voice assistant'}
        className="brand-bg flex h-14 w-14 items-center justify-center rounded-full shadow-2xl transition hover:opacity-90"
      >
        {open ? <X className="h-5 w-5" /> : <MessageCircle className="h-5 w-5" />}
        {!open && listening && (
          <span className="absolute -right-0.5 -top-0.5 h-3.5 w-3.5 animate-pulse rounded-full bg-emerald-500 ring-2 ring-card" />
        )}
      </button>
    </div>
  )
}
