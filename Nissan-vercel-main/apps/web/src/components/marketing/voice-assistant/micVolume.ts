// ─── Mic volume sampler ─────────────────────────────────────────────────────
//
// SpeechRecognition (voiceInput.ts) doesn't expose its own audio stream or an
// AnalyserNode — it's a black box in Chromium. Driving the orb's amplitude
// during 'listening' therefore requires a second, concurrent getUserMedia
// acquisition purely for visualization. Browsers allow multiple concurrent
// audio consumers from one page/one permission grant, so this works fine
// alongside recognition — it's just a real second audio pipeline, a minor,
// accepted perf/battery cost.

export interface MicVolumeSession {
  stop: () => void
}

/**
 * Starts sampling live mic amplitude and reports a smoothed 0..1 value via
 * `onVolume` on every animation frame. Returns a handle to stop and release
 * the stream. Resolves to a no-op session (never calls onVolume) if mic
 * access fails or the browser lacks Web Audio APIs.
 */
export async function startMicVolumeSampler(
  onVolume: (volume: number) => void,
): Promise<MicVolumeSession> {
  const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext
  if (!AudioCtx || !navigator.mediaDevices?.getUserMedia) {
    return { stop: () => {} }
  }

  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch {
    return { stop: () => {} }
  }

  const audioCtx = new AudioCtx()
  const source = audioCtx.createMediaStreamSource(stream)
  const analyser = audioCtx.createAnalyser()
  analyser.fftSize = 256
  analyser.smoothingTimeConstant = 0.6
  source.connect(analyser)

  const data = new Uint8Array(analyser.frequencyBinCount)
  let raf = 0
  let stopped = false

  const tick = () => {
    if (stopped) return
    analyser.getByteTimeDomainData(data)
    // RMS of the time-domain waveform around its 128 midpoint, normalized.
    let sumSquares = 0
    for (let i = 0; i < data.length; i++) {
      const centered = (data[i] - 128) / 128
      sumSquares += centered * centered
    }
    const rms = Math.sqrt(sumSquares / data.length)
    onVolume(Math.min(1, rms * 4))
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)

  return {
    stop: () => {
      stopped = true
      cancelAnimationFrame(raf)
      source.disconnect()
      analyser.disconnect()
      stream.getTracks().forEach((track) => track.stop())
      void audioCtx.close().catch(() => {})
    },
  }
}
