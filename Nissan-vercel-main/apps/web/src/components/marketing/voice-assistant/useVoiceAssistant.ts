import { useCallback, useEffect, useRef, useState } from 'react'
import {
  runVoiceTurn, generateCampaignPlan, createCampaignFromPlan, getMediaAssets,
  generatePosterImage, approveCampaign, getChannelStatus, publishGroupToConnected,
  getDuckCampaignDays, campaignAssetUrls,
} from '#/lib/marketing'
import type { VoiceSlots, VoiceTurnResponse } from '#/lib/marketing'
import type { CampaignPlanInput, SelectedAsset, MediaAsset } from '#/lib/types'
import { getVoiceProvider, detectVoiceSupport, DEFAULT_VOICE_LANG } from '../voiceInput'
import type { VoiceSession } from '../voiceInput'
import { startMicVolumeSampler } from './micVolume'
import type { MicVolumeSession } from './micVolume'
import { speak, cancelSpeech } from './ttsSpeak'

export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking'

export type AssistantPhase =
  | 'idle'
  | 'collecting'
  | 'confirming'
  | 'selecting_vehicle'
  | 'generating'
  | 'previewing'
  | 'publishing'
  | 'done'
  | 'cancelled'
  | 'error'
  | 'unsupported'

export interface ChatMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface PreviewState {
  campaignId: string
  campaignType: string
  dayCount: number
  readyDays: number
  day1Date: string
  day1Num: number
  day1: {
    theme: string
    headline: string
    caption: string
    hashtags: string[]
    posterUrl: string | null
    posterStatus: 'ready' | 'failed'
  }
}

export interface PublishOutcome {
  perChannel: Record<string, { success: number; skipped: number; error: number; message: string | null }>
  postCount: number
}

const emptySlots = (): VoiceSlots => ({
  campaign_type: null, vehicles: [], start_date: null, end_date: null,
  posting_time: null, goal: null, campaign_name: null, notes: null,
})

// Client-side mirror of the backend's yes/no matcher (app/agents/voice_assistant.py
// is_affirmative/is_negative) — used for the approval turn and as an escape
// hatch out of vehicle selection, where a plain regex match is enough and
// doesn't need an LLM round-trip.
const AFFIRMATIVE_RE = /\b(yes|yeah|yep|sure|go ahead|okay|ok|confirm|approve|post it|do it|correct|right|podunga|seri)\b/i
const NEGATIVE_RE = /\b(no|nope|cancel|stop|don'?t|wait|hold on|not now)\b/i
const isAffirmative = (text: string) => AFFIRMATIVE_RE.test(text) && !NEGATIVE_RE.test(text)
const isNegative = (text: string) => NEGATIVE_RE.test(text)

// ── Vehicle selection against the Media Library ──────────────────────────────
//
// Every campaign's car photo is chosen from the Media Library's own vehicle
// list, always — never auto-picked from the spoken/STT-transcribed name (see
// resolveVehiclesThenGenerate below), because a mis-hear used to silently
// substitute a different car's photo (e.g. showing the Tekton when "Magnite"
// was asked for). matchAgainstNames below is still used, but only to
// interpret which of the *shown* options a spoken reply picked — exact name,
// or a shared whole word that's actually specific to one option (a word
// shared by every option, like a common brand prefix, never counts on its
// own, or every option would falsely "match").

const normalizeVehicleName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

const tokenize = (name: string): string[] =>
  name.split(/[^a-zA-Z0-9]+/).map(normalizeVehicleName).filter(Boolean)

function levenshtein(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prevDiag = dp[0]
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j]
      dp[j] = a[i - 1] === b[j - 1]
        ? prevDiag
        : 1 + Math.min(prevDiag, dp[j], dp[j - 1])
      prevDiag = temp
    }
  }
  return dp[b.length]
}

/** Confident (non-guessing) match against a list of real candidate names, or undefined. */
function matchAgainstNames(spoken: string, candidateNames: string[]): string | undefined {
  const target = normalizeVehicleName(spoken)
  if (!target) return undefined

  for (const name of candidateNames) {
    if (normalizeVehicleName(name) === target) return name
  }

  const spokenTokens = new Set(tokenize(spoken))
  const perName = candidateNames.map((name) => ({ name, tokens: tokenize(name) }))
  const tokenCounts = new Map<string, number>()
  for (const { tokens } of perName) {
    for (const tok of new Set(tokens)) tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1)
  }
  const isDiscriminating = (tok: string) => (tokenCounts.get(tok) ?? 0) === 1

  for (const { name, tokens } of perName) {
    if (tokens.includes(target) && isDiscriminating(target)) return name
    if (tokens.some((tok) => spokenTokens.has(tok) && isDiscriminating(tok))) return name
  }
  return undefined
}

/** Closest-first ordering for the "which of these" option list. */
function rankVehicleOptions(spoken: string, names: string[]): string[] {
  const target = normalizeVehicleName(spoken)
  return [...names].sort(
    (a, b) => levenshtein(normalizeVehicleName(a), target) - levenshtein(normalizeVehicleName(b), target),
  )
}

const MAX_SPOKEN_OPTIONS = 6
const RATE_LIMIT_PACE_MS = 12_000 // /marketing/poster/banner is capped at 5/minute

function summarizePublishResult(res: PublishOutcome): string {
  const entries = Object.entries(res.perChannel)
  if (entries.length === 0) return 'Approved. No channels are connected yet, so nothing was posted.'
  const parts = entries.map(([channel, r]) => {
    if (r.error > 0) return `${channel} failed`
    if (r.success > 0) return `${channel} posted`
    return `${channel} skipped`
  })
  return `Done — ${parts.join(', ')}.`
}

/**
 * Orchestrates the voice campaign assistant: STT -> /marketing/voice/turn ->
 * TTS loop while collecting slots, then (once every named vehicle resolves
 * to a real Media Library car, asking the user to pick if it doesn't) the
 * existing plan -> create -> poster -> approve -> publish pipeline. No new
 * backend calls beyond the single conversational turn endpoint — everything
 * past "ready" is the same server functions the manual wizard already uses.
 */
export function useVoiceAssistant() {
  const [phase, setPhase] = useState<AssistantPhase>('idle')
  const [orbState, setOrbState] = useState<OrbState>('idle')
  const [volume, setVolume] = useState(0)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [interim, setInterim] = useState('')
  const [slots, setSlots] = useState<VoiceSlots>(emptySlots())
  const [vehicleOptions, setVehicleOptions] = useState<string[]>([])
  const [vehicleQuery, setVehicleQuery] = useState('')
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [publishResult, setPublishResult] = useState<PublishOutcome | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [turnCount, setTurnCount] = useState(0)

  const phaseRef = useRef<AssistantPhase>('idle')
  const slotsRef = useRef<VoiceSlots>(emptySlots())
  const historyRef = useRef<Array<{ role: 'user' | 'assistant'; text: string }>>([])
  const priorStatusRef = useRef<VoiceTurnResponse['status'] | null>(null)
  const sessionIdRef = useRef<string>('')
  const connectedPlatformsRef = useRef<string[]>([])
  const lastGenerationContextRef = useRef<{
    input: CampaignPlanInput
    campaignId: string
    day1: { date: string; day_num: number; theme: string; vehicle?: string; headline?: string } | undefined
  } | null>(null)
  // Vehicle-selection working state (see resolveVehiclesThenGenerate / askForNextVehicle).
  const vehicleAssetsRef = useRef<MediaAsset[]>([])
  const pendingVehiclesRef = useRef<string[]>([])
  const resolvedVehiclesRef = useRef<string[]>([])
  const vehicleOptionsRef = useRef<string[]>([])
  const voiceSessionRef = useRef<VoiceSession | null>(null)
  const micVolumeSessionRef = useRef<MicVolumeSession | null>(null)
  const listeningRef = useRef(false)
  // Bridges provider.start()'s callback object (captured once per listen
  // session) to whichever turn handler is current — the handler itself
  // depends on generation/publish helpers declared later in this hook, so a
  // ref indirection avoids a circular useCallback declaration order.
  const finalTranscriptRef = useRef<(text: string) => void>(() => {})

  const setPhaseSynced = useCallback((p: AssistantPhase) => {
    phaseRef.current = p
    setPhase(p)
  }, [])

  const setSlotsSynced = useCallback((s: VoiceSlots) => {
    slotsRef.current = s
    setSlots(s)
  }, [])

  const setVehicleOptionsSynced = useCallback((opts: string[]) => {
    vehicleOptionsRef.current = opts
    setVehicleOptions(opts)
  }, [])

  const pushMessage = useCallback((role: ChatMessage['role'], text: string) => {
    setMessages((m) => [...m, { role, text }])
  }, [])

  // ── Mic session lifecycle ──────────────────────────────────────────────

  const stopListening = useCallback(() => {
    voiceSessionRef.current?.stop()
    voiceSessionRef.current = null
    micVolumeSessionRef.current?.stop()
    micVolumeSessionRef.current = null
    listeningRef.current = false
    setVolume(0)
    setOrbState((s) => (s === 'listening' ? 'idle' : s))
  }, [])

  const startListening = useCallback(() => {
    if (listeningRef.current) return
    listeningRef.current = true
    setInterim('')
    setOrbState('listening')

    void startMicVolumeSampler((v) => setVolume(v)).then((session) => {
      // Listening may already have been stopped by the time the mic
      // permission prompt resolves — don't leave an orphaned stream open.
      if (listeningRef.current) micVolumeSessionRef.current = session
      else session.stop()
    })

    const provider = getVoiceProvider('browser')
    voiceSessionRef.current = provider.start(
      { lang: DEFAULT_VOICE_LANG },
      {
        onInterim: (text) => setInterim(text),
        onFinal: (text) => {
          setInterim('')
          finalTranscriptRef.current(text)
        },
        onError: (code) => {
          if (code === 'no-speech' || code === 'aborted') return
          stopListening()
          setError(`Mic error: ${code}`)
        },
        onEnd: () => {
          listeningRef.current = false
        },
      },
    )
  }, [stopListening])

  // ── Reset / start a fresh conversation ─────────────────────────────────

  const resetConversation = useCallback(() => {
    stopListening()
    cancelSpeech()
    setSlotsSynced(emptySlots())
    setVehicleOptionsSynced([])
    setVehicleQuery('')
    historyRef.current = []
    priorStatusRef.current = null
    connectedPlatformsRef.current = []
    vehicleAssetsRef.current = []
    pendingVehiclesRef.current = []
    resolvedVehiclesRef.current = []
    setMessages([])
    setPreview(null)
    setPublishResult(null)
    setError(null)
    setTurnCount(0)
    setPhaseSynced('idle')
    setOrbState('idle')
  }, [stopListening, setSlotsSynced, setVehicleOptionsSynced, setPhaseSynced])

  const start = useCallback(() => {
    resetConversation()
    if (detectVoiceSupport().level === 'none') {
      setPhaseSynced('unsupported')
      return
    }
    sessionIdRef.current =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Date.now())
    setPhaseSynced('collecting')
    const greeting = "Hi! Tell me about the campaign you'd like to create."
    historyRef.current = [{ role: 'assistant', text: greeting }]
    pushMessage('assistant', greeting)
    setOrbState('speaking')
    void speak(greeting).then(() => {
      setOrbState('idle')
      startListening()
    })
  }, [resetConversation, setPhaseSynced, pushMessage, startListening])

  const pause = useCallback(() => {
    stopListening()
    cancelSpeech()
  }, [stopListening])

  const resumeListeningIfActive = useCallback(() => {
    const p = phaseRef.current
    if (p === 'collecting' || p === 'confirming' || p === 'previewing' || p === 'selecting_vehicle') startListening()
  }, [startListening])

  // ── Campaign generation pipeline (reuses the existing manual-wizard calls) ─
  //
  // By the time this runs, slotsRef.current.vehicles holds only confidently-
  // resolved Media Library names (resolveVehiclesThenGenerate below already
  // ran) — so this does a plain exact match, no fuzzy guessing needed here.

  const buildCampaignPlanInput = useCallback(async (): Promise<CampaignPlanInput> => {
    const s = slotsRef.current
    const vehicles = s.vehicles.length ? s.vehicles : ['Magnite']

    let vehicleAssets = vehicleAssetsRef.current
    if (vehicleAssets.length === 0) {
      try {
        vehicleAssets = await getMediaAssets({ data: { asset_type: 'vehicle' } })
      } catch {
        vehicleAssets = []
      }
    }

    const selectedAssets: SelectedAsset[] = []
    for (const vehicle of vehicles) {
      const matches = vehicleAssets.filter((a) => (a.vehicle || a.name) === vehicle)
      if (matches.length > 0) {
        for (const a of matches) {
          selectedAssets.push({ vehicle, asset_id: a.id, asset_name: a.name, file_url: a.file_url })
        }
      } else {
        selectedAssets.push({ vehicle, asset_id: '', asset_name: vehicle, file_url: null })
      }
    }

    let selectedLogo: SelectedAsset | null = null
    let selectedLogo2: SelectedAsset | null = null
    try {
      const picked = await getMediaAssets({ data: { campaign_selected: true } })
      const logos = picked
        .filter((a) => a.asset_type === 'logo')
        .sort((a, b) => (a.campaign_selected_at ?? '').localeCompare(b.campaign_selected_at ?? ''))
      const toLogo = (a: (typeof logos)[number]): SelectedAsset => (
        { vehicle: '__logo__', asset_id: a.id, asset_name: a.name, file_url: a.file_url }
      )
      selectedLogo = logos[0] ? toLogo(logos[0]) : null
      selectedLogo2 = logos[1] ? toLogo(logos[1]) : null
    } catch {
      // Posters just generate without a logo overlay.
    }

    return {
      campaign_name: s.campaign_name || `${vehicles[0]} ${s.campaign_type ?? 'Campaign'}`,
      campaign_type: (s.campaign_type ?? 'Event Campaign') as CampaignPlanInput['campaign_type'],
      start_date: s.start_date ?? '',
      end_date: s.end_date ?? s.start_date ?? '',
      posting_time: s.posting_time ?? '10:00',
      vehicles,
      goal: (s.goal ?? 'Brand Awareness') as CampaignPlanInput['goal'],
      notes: s.notes ?? '',
      campaign_color: '#C3002F',
      selected_assets: selectedAssets,
      selected_logo: selectedLogo,
      selected_logo_2: selectedLogo2,
    }
  }, [])

  const generateRemainingPosters = useCallback(
    async (campaignId: string, input: CampaignPlanInput, remainingDays: Array<{ date: string; day_num: number; theme: string; vehicle?: string; headline?: string }>) => {
      const asCampaign = { selected_assets: input.selected_assets }
      for (const day of remainingDays) {
        await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_PACE_MS))
        try {
          await generatePosterImage({
            data: {
              kind: 'day',
              campaign_id: campaignId,
              day_date: day.date,
              day_num: day.day_num,
              title: input.campaign_name,
              theme: day.theme,
              headline: day.headline || day.theme,
              vehicle: day.vehicle,
              asset_urls: campaignAssetUrls(asCampaign, day.vehicle),
              logo_url: input.selected_logo?.file_url ?? null,
              logo_url_2: input.selected_logo_2?.file_url ?? null,
            },
          })
          setPreview((p) => (p ? { ...p, readyDays: p.readyDays + 1 } : p))
        } catch (e) {
          // One day's poster failing shouldn't block the rest of the campaign.
          console.error('[voice-assistant] background poster generation failed:', e)
        }
      }
    },
    [],
  )

  const runGenerationPipeline = useCallback(async () => {
    setPhaseSynced('generating')
    setOrbState('thinking')
    try {
      const input = await buildCampaignPlanInput()
      const plan = await generateCampaignPlan({ data: input })
      const { campaign_id, day_count } = await createCampaignFromPlan({ data: plan })

      const allDays = await getDuckCampaignDays()
      const days = allDays
        .filter((d) => d.campaign_id === campaign_id)
        .sort((a, b) => a.day_num - b.day_num)
      const day1 = days[0]

      lastGenerationContextRef.current = { input, campaignId: campaign_id, day1 }

      let day1PosterUrl: string | null = null
      if (day1) {
        try {
          const res = await generatePosterImage({
            data: {
              kind: 'day',
              campaign_id,
              day_date: day1.date,
              day_num: day1.day_num,
              title: input.campaign_name,
              theme: day1.theme,
              headline: day1.headline || day1.theme,
              vehicle: day1.vehicle,
              asset_urls: campaignAssetUrls({ selected_assets: input.selected_assets }, day1.vehicle),
              logo_url: input.selected_logo?.file_url ?? null,
              logo_url_2: input.selected_logo_2?.file_url ?? null,
            },
          })
          day1PosterUrl = res.url
        } catch (e) {
          // Preview still shows caption/hashtags without an image — the user
          // can retry from the panel once the underlying issue is fixed.
          console.error('[voice-assistant] day1 poster generation failed:', e)
        }
      }

      setPreview({
        campaignId: campaign_id,
        campaignType: input.campaign_type,
        dayCount: day_count,
        readyDays: day1PosterUrl ? 1 : 0,
        day1Date: day1?.date ?? '',
        day1Num: day1?.day_num ?? 1,
        day1: {
          theme: day1?.theme ?? '',
          headline: day1?.headline ?? '',
          caption: day1?.caption ?? '',
          hashtags: day1?.hashtags ?? [],
          posterUrl: day1PosterUrl,
          posterStatus: day1PosterUrl ? 'ready' : 'failed',
        },
      })

      const channels = await getChannelStatus()
      const connected = channels.filter((c) => c.status === 'connected').map((c) => c.channel)
      connectedPlatformsRef.current = connected
      const platformsLabel = connected.length ? connected.join(', ') : 'no connected channels yet'
      const confirmText = day_count > 1
        ? `Here's Day 1 of your ${day_count}-day ${input.campaign_type}. I'll post to ${platformsLabel}. Should I go ahead?`
        : `Here's your ${input.campaign_type}. I'll post to ${platformsLabel}. Should I go ahead?`

      setPhaseSynced('previewing')
      pushMessage('assistant', confirmText)
      setOrbState('speaking')
      await speak(confirmText)
      setOrbState('idle')
      startListening()

      if (days.length > 1) void generateRemainingPosters(campaign_id, input, days.slice(1))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not generate the campaign — please try again.')
      setPhaseSynced('error')
      setOrbState('idle')
    }
  }, [buildCampaignPlanInput, startListening, generateRemainingPosters, setPhaseSynced, pushMessage])

  // ── Vehicle selection — always pick from the Media Library, never guess ──
  //
  // Runs once slot-filling reaches "ready", before any generation call. Every
  // named vehicle is resolved by explicit selection from the Media Library's
  // real car names, every time — the spoken name is only used to order the
  // options (closest guess first), never to silently auto-pick one.

  const askForNextVehicle = useCallback(async () => {
    const spoken = pendingVehiclesRef.current[0]
    if (spoken === undefined) {
      setSlotsSynced({ ...slotsRef.current, vehicles: resolvedVehiclesRef.current })
      await runGenerationPipeline()
      return
    }

    const distinctNames = [...new Set(vehicleAssetsRef.current.map((a) => a.vehicle || a.name).filter(Boolean))]
    if (distinctNames.length === 0) {
      // Nothing to offer — proceed with the spoken name, no photo, but say so.
      resolvedVehiclesRef.current.push(spoken)
      pendingVehiclesRef.current = pendingVehiclesRef.current.slice(1)
      const msg = `I don't have any car photos in the Media Library yet — I'll generate "${spoken}" without one.`
      pushMessage('assistant', msg)
      setOrbState('speaking')
      await speak(msg)
      setOrbState('idle')
      await askForNextVehicle()
      return
    }

    const ranked = rankVehicleOptions(spoken, distinctNames)
    const shown = ranked.slice(0, MAX_SPOKEN_OPTIONS)
    setVehicleOptionsSynced(shown)
    setVehicleQuery(spoken)
    setPhaseSynced('selecting_vehicle')
    const msg = `Which car model should I use for the poster — ${shown.join(', ')}?`
    pushMessage('assistant', msg)
    setOrbState('speaking')
    await speak(msg)
    setOrbState('idle')
    startListening()
  }, [runGenerationPipeline, setSlotsSynced, setVehicleOptionsSynced, setPhaseSynced, pushMessage, startListening])

  const resolveVehiclesThenGenerate = useCallback(async () => {
    setOrbState('thinking')
    let vehicleAssets: MediaAsset[] = []
    try {
      vehicleAssets = await getMediaAssets({ data: { asset_type: 'vehicle' } })
    } catch {
      // No Media Library access — askForNextVehicle handles the empty-library case.
    }
    vehicleAssetsRef.current = vehicleAssets

    resolvedVehiclesRef.current = []
    pendingVehiclesRef.current = slotsRef.current.vehicles.length ? slotsRef.current.vehicles : ['Magnite']
    await askForNextVehicle()
  }, [askForNextVehicle])

  const selectVehicleInner = useCallback(async (name: string) => {
    resolvedVehiclesRef.current = [...resolvedVehiclesRef.current, name]
    pendingVehiclesRef.current = pendingVehiclesRef.current.slice(1)
    setVehicleOptionsSynced([])
    setVehicleQuery('')
    await askForNextVehicle()
  }, [askForNextVehicle, setVehicleOptionsSynced])

  const selectVehicle = useCallback((name: string) => {
    stopListening()
    void selectVehicleInner(name)
  }, [stopListening, selectVehicleInner])

  const retryDay1Poster = useCallback(async () => {
    const ctx = lastGenerationContextRef.current
    if (!ctx?.day1) return
    const { input, campaignId, day1 } = ctx
    try {
      const res = await generatePosterImage({
        data: {
          kind: 'day',
          campaign_id: campaignId,
          day_date: day1.date,
          day_num: day1.day_num,
          title: input.campaign_name,
          theme: day1.theme,
          headline: day1.headline || day1.theme,
          vehicle: day1.vehicle,
          asset_urls: campaignAssetUrls({ selected_assets: input.selected_assets }, day1.vehicle),
          logo_url: input.selected_logo?.file_url ?? null,
          logo_url_2: input.selected_logo_2?.file_url ?? null,
          force_regenerate: true,
        },
      })
      setPreview((p) => (p ? {
        ...p,
        readyDays: p.day1.posterStatus === 'failed' ? p.readyDays + 1 : p.readyDays,
        day1: { ...p.day1, posterUrl: res.url, posterStatus: 'ready' },
      } : p))
    } catch (e) {
      console.error('[voice-assistant] day1 poster retry failed:', e)
      setError('Poster generation failed again — check the API logs (likely a missing/invalid Gemini key).')
    }
  }, [])

  // ── Approve / publish (voice "yes" or a tap both land here) ─────────────

  const runPublishFlow = useCallback(async () => {
    if (!preview) return
    setPhaseSynced('publishing')
    setOrbState('thinking')
    try {
      await approveCampaign({ data: { campaign_id: preview.campaignId } })
      const platforms = connectedPlatformsRef.current
      const res: PublishOutcome = platforms.length
        ? await publishGroupToConnected({ data: { kind: 'campaign', group_id: preview.campaignId, platforms } })
        : { perChannel: {}, postCount: 0 }
      setPublishResult(res)
      setPhaseSynced('done')
      const summary = summarizePublishResult(res)
      pushMessage('assistant', summary)
      setOrbState('speaking')
      await speak(summary)
      setOrbState('idle')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not publish — please try again.')
      setPhaseSynced('error')
      setOrbState('idle')
    }
  }, [preview, setPhaseSynced, pushMessage])

  const approve = useCallback(() => {
    stopListening()
    void runPublishFlow()
  }, [stopListening, runPublishFlow])

  const reject = useCallback(() => {
    stopListening()
    cancelSpeech()
    setPhaseSynced('cancelled')
    pushMessage('assistant', "No problem, I've cancelled that.")
  }, [stopListening, setPhaseSynced, pushMessage])

  // ── Slot-filling turn (server round-trip) ────────────────────────────────

  const handleSlotTurn = useCallback(async (utterance: string) => {
    stopListening()
    setOrbState('thinking')
    historyRef.current = [...historyRef.current, { role: 'user' as const, text: utterance }].slice(-10)
    setTurnCount((n) => n + 1)

    try {
      const today = new Date().toISOString().slice(0, 10)
      const res = await runVoiceTurn({
        data: {
          session_id: sessionIdRef.current,
          utterance,
          history: historyRef.current,
          slots: slotsRef.current,
          today,
          prior_status: priorStatusRef.current,
        },
      })
      setSlotsSynced(res.slots)
      priorStatusRef.current = res.status
      historyRef.current = [...historyRef.current, { role: 'assistant' as const, text: res.reply_text }].slice(-10)
      pushMessage('assistant', res.reply_text)

      if (res.status === 'cancelled') {
        setOrbState('speaking')
        await speak(res.reply_text)
        resetConversation()
        return
      }
      if (res.status === 'ready') {
        setOrbState('speaking')
        await speak(res.reply_text)
        await resolveVehiclesThenGenerate()
        return
      }
      setPhaseSynced(res.status)
      setOrbState('speaking')
      await speak(res.reply_text)
      setOrbState('idle')
      startListening()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong — please try again.')
      setPhaseSynced('error')
      setOrbState('idle')
    }
  }, [stopListening, startListening, resolveVehiclesThenGenerate, resetConversation, setSlotsSynced, setPhaseSynced, pushMessage])

  const handleFinalTranscript = useCallback((text: string) => {
    pushMessage('user', text)
    if (phaseRef.current === 'selecting_vehicle') {
      if (isNegative(text)) {
        reject()
        return
      }
      const matched = matchAgainstNames(text, vehicleOptionsRef.current)
      if (matched) selectVehicle(matched)
      else startListening() // didn't match any option — keep listening rather than guessing
      return
    }
    if (phaseRef.current === 'previewing') {
      if (isAffirmative(text)) approve()
      else if (isNegative(text)) reject()
      else startListening() // ambiguous — keep listening rather than guessing
      return
    }
    void handleSlotTurn(text)
  }, [approve, reject, selectVehicle, handleSlotTurn, startListening, pushMessage])

  useEffect(() => {
    finalTranscriptRef.current = handleFinalTranscript
  }, [handleFinalTranscript])

  useEffect(() => () => {
    stopListening()
    cancelSpeech()
  }, [stopListening])

  return {
    phase,
    orbState,
    volume,
    messages,
    interim,
    slots,
    vehicleOptions,
    vehicleQuery,
    preview,
    publishResult,
    error,
    turnCount,
    start,
    pause,
    resumeListeningIfActive,
    approve,
    reject,
    selectVehicle,
    resetConversation,
    retryDay1Poster,
  }
}
