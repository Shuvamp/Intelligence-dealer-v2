import { useEffect, useRef } from 'react'
import { cn } from '#/lib/utils'

export type VoiceOrbState = 'idle' | 'listening' | 'thinking' | 'speaking'

interface Props {
  state: VoiceOrbState
  /** Live mic amplitude, 0..1. Only meaningful while state === 'listening'. */
  volume: number
  size?: number
  className?: string
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t
}

const POINTS = 10
// Per-point phase offsets so each bump on the blob's edge moves
// independently instead of the whole outline pulsing in lockstep.
const PHASES = Array.from({ length: POINTS }, (_, i) => (i / POINTS) * Math.PI * 2 * 1.7)

/**
 * Isolated, reusable Canvas2D visual: a glossy liquid-blob orb (deep wine →
 * brand red → soft pink, with a specular highlight) whose edge organically
 * undulates. Canvas (not CSS) because the edge must react to a continuously
 * -updating scalar (mic volume while listening; a synthetic speech envelope
 * while speaking, since speechSynthesis exposes no real audio to sample) via
 * one imperative draw loop. Knows nothing about the mic/TTS/conversation —
 * just draws `{ state, volume }` every frame.
 */
export function VoiceOrb({ state, volume, size = 96, className }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stateRef = useRef(state)
  const volumeRef = useRef(volume)
  const displayVolumeRef = useRef(0)

  useEffect(() => {
    stateRef.current = state
  }, [state])

  useEffect(() => {
    volumeRef.current = volume
  }, [volume])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
    canvas.width = size * dpr
    canvas.height = size * dpr
    ctx.scale(dpr, dpr)

    let raf = 0
    const start = performance.now()

    const draw = (now: number) => {
      const t = (now - start) / 1000
      const cx = size / 2
      const cy = size / 2
      const base = size * 0.32
      ctx.clearRect(0, 0, size, size)

      const s = stateRef.current
      const targetVolume = s === 'listening' ? volumeRef.current : 0
      displayVolumeRef.current = lerp(displayVolumeRef.current, targetVolume, 0.25)
      const vol = displayVolumeRef.current

      // Wobble amplitude/speed + an overall scale pulse — the "movement"
      // knobs per state. Speaking gets the most motion, on purpose.
      let amp = 0.03 // idle: barely-there breathing
      let speed = 0.6
      let scalePulse = 0.02 * Math.sin(t * 1.1)
      if (s === 'listening') {
        amp = 0.05 + vol * 0.22
        speed = 1.2
        scalePulse = vol * 0.15
      } else if (s === 'thinking') {
        amp = 0.09
        speed = 1.6
      } else if (s === 'speaking') {
        // Synthetic "speech envelope" — a few summed sine waves at
        // speech-like rates, so the blob visibly ripples while talking.
        const envelope = 0.5 + 0.5 * (
          Math.sin(t * 9) * 0.5 + Math.sin(t * 13.7 + 1.3) * 0.3 + Math.sin(t * 21 + 2.1) * 0.2
        )
        amp = 0.10 + envelope * 0.14
        speed = 2.6
        scalePulse = envelope * 0.08
      }

      // Build the organic outline: POINTS points around a circle, each
      // radius perturbed by its own phase-shifted sine wave.
      const pts: Array<[number, number]> = []
      for (let i = 0; i < POINTS; i++) {
        const angle = (i / POINTS) * Math.PI * 2
        const wobble = Math.sin(t * speed + PHASES[i]) * amp
        const r = base * (1 + scalePulse + wobble)
        pts.push([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r])
      }

      // Smooth closed curve through the points (quadratic through the
      // midpoint of each pair) — an organic blob, not a jagged polygon.
      const blob = new Path2D()
      for (let i = 0; i < POINTS; i++) {
        const [x0, y0] = pts[i]
        const [x1, y1] = pts[(i + 1) % POINTS]
        const mx = (x0 + x1) / 2
        const my = (y0 + y1) / 2
        if (i === 0) blob.moveTo(mx, my)
        else blob.quadraticCurveTo(x0, y0, mx, my)
      }
      blob.closePath()

      // Ambient glow behind the blob, unclipped so it spreads past the edge.
      const glow = ctx.createRadialGradient(cx, cy, base * 0.6, cx, cy, base * 1.9)
      glow.addColorStop(0, 'rgba(195, 0, 47, 0.25)')
      glow.addColorStop(1, 'rgba(195, 0, 47, 0)')
      ctx.beginPath()
      ctx.arc(cx, cy, base * 1.9, 0, Math.PI * 2)
      ctx.fillStyle = glow
      ctx.fill()

      // Fill + highlights, clipped to the blob so nothing spills past the
      // wobbly edge. Deep wine → brand red → soft pink, light source
      // upper-left, mirroring a glossy liquid droplet.
      ctx.save()
      ctx.clip(blob)

      const fill = ctx.createRadialGradient(
        cx - base * 0.35, cy - base * 0.4, base * 0.1,
        cx, cy, base * 1.3,
      )
      fill.addColorStop(0, '#ffb8c9')
      fill.addColorStop(0.28, '#e8628a')
      fill.addColorStop(0.62, '#a30d3f')
      fill.addColorStop(1, '#3a0417')
      ctx.fillStyle = fill
      ctx.fill(blob)

      const hi1 = ctx.createRadialGradient(
        cx - base * 0.32, cy - base * 0.38, 0,
        cx - base * 0.32, cy - base * 0.38, base * 0.24,
      )
      hi1.addColorStop(0, 'rgba(255,255,255,0.85)')
      hi1.addColorStop(1, 'rgba(255,255,255,0)')
      ctx.beginPath()
      ctx.ellipse(cx - base * 0.32, cy - base * 0.38, base * 0.22, base * 0.13, -0.5, 0, Math.PI * 2)
      ctx.fillStyle = hi1
      ctx.fill()

      ctx.beginPath()
      ctx.ellipse(cx + base * 0.28, cy + base * 0.45, base * 0.09, base * 0.05, 0.4, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(255,255,255,0.55)'
      ctx.fill()

      ctx.restore()

      raf = requestAnimationFrame(draw)
    }

    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [size])

  return (
    <canvas
      ref={canvasRef}
      style={{ width: size, height: size }}
      className={cn('block', className)}
      aria-hidden="true"
    />
  )
}
