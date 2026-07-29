import { useState } from 'react'
import { Mic } from 'lucide-react'
import { primeTTS } from './ttsSpeak'
import { useVoiceAssistant } from './useVoiceAssistant'
import { VoiceAssistantPanel } from './VoiceAssistantPanel'

/**
 * Always-mounted floating mic button (app-wide, per the product decision to
 * make this a widget rather than a dedicated page). Owns the one
 * useVoiceAssistant() instance for the whole app and the panel's open/closed
 * UI state.
 */
export function VoiceAssistantFAB() {
  const [open, setOpen] = useState(false)
  const assistant = useVoiceAssistant()

  const handleOpen = () => {
    // Both getUserMedia and speechSynthesis need to trace back to a user
    // gesture — prime TTS synchronously here, before any await, so every
    // later speak() call in this session works.
    primeTTS()
    setOpen(true)
    const inactivePhase = ['idle', 'done', 'cancelled', 'error', 'unsupported'].includes(assistant.phase)
    if (inactivePhase) assistant.start()
    else assistant.resumeListeningIfActive()
  }

  const handleClose = () => {
    setOpen(false)
    assistant.pause()
  }

  return (
    <>
      <button
        type="button"
        aria-label={open ? 'Close voice assistant' : 'Open voice campaign assistant'}
        onClick={() => (open ? handleClose() : handleOpen())}
        className="fixed bottom-6 right-6 z-50 flex h-14 w-14 items-center justify-center rounded-full bg-[#C3002F] text-white shadow-lg transition hover:bg-[#A3002A] focus:outline-none focus:ring-2 focus:ring-[#C3002F]/50 focus:ring-offset-2"
      >
        <Mic className="h-6 w-6" />
      </button>
      <VoiceAssistantPanel open={open} onClose={handleClose} assistant={assistant} />
    </>
  )
}
