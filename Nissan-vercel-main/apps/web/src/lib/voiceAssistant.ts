import { createServerFn } from '@tanstack/react-start'
import { agentFetchJson } from './agent-client'

export interface VoiceTurnMessage {
  role: 'assistant' | 'user'
  text: string
}

export interface VoiceSlots {
  content_type: 'poster'
  kind: string | null
  purpose: string | null
  vehicle: string | null
  message: string | null
  message_auto: boolean
  date: string | null
  end_date: string | null
  time: string | null
  channel: string | null
  notes: string | null
  // Set when the user picks an existing Media Library photo instead of
  // describing the poster — used server-side as a Gemini reference image.
  selected_media_url: string | null
}

export interface VoicePublishResult {
  status: 'success' | 'error' | 'skipped' | 'blocked'
  reason?: string
  error?: string
  post_id?: string
  flags?: Array<string>
}

export interface VoiceGenerationResult {
  headline: string
  subheadline: string
  caption: string
  hashtags: Array<string>
  cta: string
  poster_url: string | null
  compliance: 'approved' | 'flagged' | 'unchecked'
  compliance_flags: Array<string>
  post_id: string | null
  publish_results: Record<string, VoicePublishResult> | null
}

// reviewing = poster generated, awaiting publish approval.
// published/rejected = terminal outcomes of that approval.
export type VoiceTurnStatus =
  | 'collecting'
  | 'confirming'
  | 'reviewing'
  | 'published'
  | 'rejected'
  | 'cancelled'

export interface VoiceTurnResponse {
  reply_text: string
  slots: VoiceSlots
  missing_slots: Array<string>
  status: VoiceTurnStatus
  result: VoiceGenerationResult | null
}

export interface VoiceTurnInput {
  session_id: string
  utterance: string
  history: Array<VoiceTurnMessage>
  slots: VoiceSlots
  today: string
  prior_status: VoiceTurnStatus
  // Echoed back once a poster has been generated — the server needs it on the
  // "reviewing" follow-up turn (publish/reject) since turns are stateless.
  result: VoiceGenerationResult | null
}

export const EMPTY_VOICE_SLOTS: VoiceSlots = {
  content_type: 'poster',
  kind: null,
  purpose: null,
  vehicle: null,
  message: null,
  message_auto: false,
  date: null,
  end_date: null,
  time: null,
  channel: null,
  notes: null,
  selected_media_url: null,
}

// Runs the Python LangGraph AI Voice Marketing Assistant (apps/api) for one
// conversation turn. Stateless resend: the caller sends the full slot state +
// history every turn, the server only computes the delta for this utterance.
export const runVoiceTurn = createServerFn({ method: 'POST' })
  .validator((d: VoiceTurnInput) => d)
  .handler(async ({ data }): Promise<VoiceTurnResponse> => {
    return agentFetchJson<VoiceTurnResponse>('/marketing/voice/turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
  })
