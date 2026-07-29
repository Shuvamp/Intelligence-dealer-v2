import { useEffect, useRef, useState } from 'react'
import { Mic, MicOff, X, Loader2, CheckCircle2, AlertTriangle, RotateCw, Maximize2 } from 'lucide-react'
import { cn } from '#/lib/utils'
import type { CampaignPlanInput } from '#/lib/types'
import type { VoiceSlots } from '#/lib/marketing'
import { CampaignPlannerWizard } from '../CampaignPlannerWizard'
import { VoiceOrb } from './VoiceOrb'
import type { useVoiceAssistant } from './useVoiceAssistant'

interface Props {
  open: boolean
  onClose: () => void
  assistant: ReturnType<typeof useVoiceAssistant>
}

function slotsToPartialInput(slots: VoiceSlots): Partial<CampaignPlanInput> {
  const partial: Partial<CampaignPlanInput> = {}
  if (slots.campaign_name) partial.campaign_name = slots.campaign_name
  if (slots.campaign_type) partial.campaign_type = slots.campaign_type as CampaignPlanInput['campaign_type']
  if (slots.start_date) partial.start_date = slots.start_date
  if (slots.end_date) partial.end_date = slots.end_date
  if (slots.posting_time) partial.posting_time = slots.posting_time
  if (slots.vehicles.length) partial.vehicles = slots.vehicles
  if (slots.goal) partial.goal = slots.goal as CampaignPlanInput['goal']
  if (slots.notes) partial.notes = slots.notes
  return partial
}

/**
 * The expandable voice-assistant overlay. Hand-rolled (not the Radix `Dialog`
 * used elsewhere) — this is a persistent, glanceable widget anchored near the
 * FAB that the app underneath should stay visible/usable behind, not a
 * one-shot centered modal.
 */
export function VoiceAssistantPanel({ open, onClose, assistant }: Props) {
  const {
    phase, orbState, volume, messages, interim, slots, vehicleOptions, vehicleQuery,
    preview, publishResult, error, turnCount,
    approve, reject, selectVehicle, resetConversation, resumeListeningIfActive, pause, retryDay1Poster,
  } = assistant

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [formFallbackOpen, setFormFallbackOpen] = useState(false)
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null)
  const [retryingPoster, setRetryingPoster] = useState(false)

  const handleRetryPoster = async () => {
    setRetryingPoster(true)
    try {
      await retryDay1Poster()
    } finally {
      setRetryingPoster(false)
    }
  }

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (lightboxUrl) setLightboxUrl(null)
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, lightboxUrl])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages, interim])

  if (!open) return null

  const isMicPhase = phase === 'collecting' || phase === 'confirming' || phase === 'selecting_vehicle'
  const showEscapeHatch = turnCount >= 8 && (phase === 'collecting' || phase === 'confirming')
  const statusLabel =
    orbState === 'listening' ? 'Listening…' :
    orbState === 'thinking' ? 'Thinking…' :
    orbState === 'speaking' ? 'Speaking…' : 'Idle'

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Voice campaign assistant"
        className="fixed bottom-24 right-6 z-50 flex w-[360px] max-w-[calc(100vw-3rem)] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold text-foreground">Voice Assistant</span>
            {phase !== 'idle' && phase !== 'done' && phase !== 'cancelled' && (
              <span className="text-[11px] capitalize text-muted-foreground">{phase.replace('_', ' ')}</span>
            )}
          </div>
          <button
            type="button"
            aria-label="Close voice assistant"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center justify-center gap-4 border-b border-border bg-muted/30 px-4 py-5">
          <VoiceOrb state={orbState} volume={volume} size={84} />
          <div className="min-w-0 flex-1">
            <p className="text-[12px] text-muted-foreground">{statusLabel}</p>
            {interim && <p className="truncate text-[12px] italic text-foreground/70">&ldquo;{interim}&rdquo;</p>}
          </div>
        </div>

        <div ref={scrollRef} className="max-h-64 space-y-2 overflow-y-auto px-4 py-3">
          {messages.map((m, i) => (
            <div
              key={i}
              className={cn(
                'max-w-[85%] rounded-[10px] px-3 py-1.5 text-[12px]',
                m.role === 'assistant' ? 'bg-muted text-foreground' : 'ml-auto bg-[#C3002F] text-white',
              )}
            >
              {m.text}
            </div>
          ))}
        </div>

        {phase === 'selecting_vehicle' && vehicleOptions.length > 0 && (
          <div className="border-t border-border px-4 py-3">
            <p className="mb-2 text-[11px] text-muted-foreground">
              Pick the car model for the poster{vehicleQuery ? ` (you said "${vehicleQuery}")` : ''} — say or tap one:
            </p>
            <div className="flex flex-wrap gap-1.5">
              {vehicleOptions.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => selectVehicle(opt)}
                  className="rounded-full border border-border px-3 py-1.5 text-[12px] font-semibold text-foreground hover:border-[#C3002F] hover:bg-[#FFF8F8] hover:text-[#C3002F]"
                >
                  {opt}
                </button>
              ))}
            </div>
          </div>
        )}

        {phase === 'unsupported' && (
          <div className="border-t border-border px-4 py-3 text-[12px] text-muted-foreground">
            Voice isn't supported in this browser — try Chrome or Edge, or{' '}
            <button type="button" className="font-semibold text-[#C3002F] underline" onClick={() => setFormFallbackOpen(true)}>
              use the form instead
            </button>
            .
          </div>
        )}

        {preview && (phase === 'previewing' || phase === 'publishing' || phase === 'done') && (
          <div className="border-t border-border px-4 py-3">
            <div className="flex gap-3">
              {preview.day1.posterUrl ? (
                <button
                  type="button"
                  aria-label="View full-size poster"
                  onClick={() => setLightboxUrl(preview.day1.posterUrl)}
                  className="group relative h-16 w-16 shrink-0 overflow-hidden rounded-[8px] border border-border"
                >
                  <img src={preview.day1.posterUrl} alt="" className="h-full w-full object-cover" />
                  <span className="absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition group-hover:bg-black/40 group-hover:opacity-100">
                    <Maximize2 className="h-4 w-4 text-white" />
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleRetryPoster}
                  disabled={retryingPoster}
                  aria-label="Retry poster generation"
                  className="flex h-16 w-16 shrink-0 flex-col items-center justify-center gap-0.5 rounded-[8px] border border-dashed border-amber-400 bg-amber-50 text-amber-700 hover:bg-amber-100 disabled:opacity-60"
                >
                  {retryingPoster ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <>
                      <AlertTriangle className="h-3.5 w-3.5" />
                      <RotateCw className="h-3 w-3" />
                    </>
                  )}
                </button>
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-semibold text-foreground">
                  {preview.day1.headline || preview.day1.theme}
                </p>
                <p className="line-clamp-2 text-[11px] text-muted-foreground">{preview.day1.caption}</p>
                {!preview.day1.posterUrl && (
                  <p className="mt-1 text-[10px] font-semibold text-amber-700">
                    Poster failed to generate — tap to retry
                  </p>
                )}
                {preview.dayCount > 1 && (
                  <p className="mt-1 text-[10px] text-muted-foreground">
                    {preview.readyDays} of {preview.dayCount} day posters ready
                  </p>
                )}
              </div>
            </div>

            {phase === 'previewing' && (
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={reject}
                  className="flex-1 rounded-[10px] border border-border px-3 py-2 text-[12px] font-semibold text-muted-foreground hover:bg-muted"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={approve}
                  className="flex-1 rounded-[10px] bg-[#C3002F] px-3 py-2 text-[12px] font-semibold text-white hover:bg-[#A3002A]"
                >
                  Approve &amp; Publish
                </button>
              </div>
            )}

            {phase === 'publishing' && (
              <div className="mt-3 flex items-center justify-center gap-2 text-[12px] text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Publishing…
              </div>
            )}

            {phase === 'done' && publishResult && (
              <div className="mt-3 space-y-1">
                {Object.entries(publishResult.perChannel).map(([channel, r]) => (
                  <div key={channel} className="flex items-center gap-1.5 text-[11px]">
                    {r.error > 0 ? (
                      <AlertTriangle className="h-3 w-3 text-amber-600" />
                    ) : (
                      <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                    )}
                    <span className="capitalize text-foreground">{channel}</span>
                    <span className="text-muted-foreground">
                      {r.error > 0 ? (r.message ?? 'failed') : r.success > 0 ? 'posted' : 'skipped'}
                    </span>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={resetConversation}
                  className="mt-2 w-full rounded-[10px] border border-border px-3 py-2 text-[12px] font-semibold text-foreground hover:bg-muted"
                >
                  Start another campaign
                </button>
              </div>
            )}
          </div>
        )}

        {error && <div className="border-t border-border bg-rose-50 px-4 py-2 text-[11px] text-rose-700">{error}</div>}

        {isMicPhase && (
          <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
            <button
              type="button"
              aria-label={orbState === 'listening' ? 'Mute microphone' : 'Resume listening'}
              onClick={() => (orbState === 'listening' ? pause() : resumeListeningIfActive())}
              className="flex items-center gap-1.5 rounded-[10px] border border-border px-3 py-2 text-[12px] font-semibold text-foreground hover:bg-muted"
            >
              {orbState === 'listening' ? <Mic className="h-3.5 w-3.5" /> : <MicOff className="h-3.5 w-3.5" />}
              {orbState === 'listening' ? 'Listening' : 'Muted'}
            </button>
            {showEscapeHatch && (
              <button
                type="button"
                onClick={() => setFormFallbackOpen(true)}
                className="text-[11px] font-semibold text-[#C3002F] underline"
              >
                Switch to the form instead
              </button>
            )}
          </div>
        )}

        {(phase === 'cancelled' || phase === 'error') && (
          <div className="border-t border-border px-4 py-3">
            <button
              type="button"
              onClick={resetConversation}
              className="w-full rounded-[10px] border border-border px-3 py-2 text-[12px] font-semibold text-foreground hover:bg-muted"
            >
              Try again
            </button>
          </div>
        )}
      </div>

      <CampaignPlannerWizard
        open={formFallbackOpen}
        onOpenChange={setFormFallbackOpen}
        defaultValues={slotsToPartialInput(slots)}
      />

      {lightboxUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Poster full view"
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-8"
          onClick={() => setLightboxUrl(null)}
        >
          <button
            type="button"
            aria-label="Close full view"
            onClick={() => setLightboxUrl(null)}
            className="absolute right-6 top-6 rounded-full bg-white/10 p-2 text-white hover:bg-white/20"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxUrl}
            alt="Campaign poster, full size"
            className="max-h-[90vh] max-w-[90vw] rounded-lg object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </>
  )
}
