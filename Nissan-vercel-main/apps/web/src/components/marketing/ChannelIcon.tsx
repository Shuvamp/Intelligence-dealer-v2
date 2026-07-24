import { cn } from '#/lib/utils'
import { CHANNEL_META, type ChannelKey } from '#/lib/channels'

// Real brand-logo glyphs for each publishing channel, rendered as inline SVG
// inside a rounded tile. lucide-react dropped brand marks, so we hand-roll the
// paths here. Keep the tile sizing here — callers just pass `channel`.
// Tile background colors come from the shared CHANNEL_META (#/lib/channels)
// so they can't drift from the other 5 places that render channel chips/cards
// — this previously had Instagram at #DD2A7B while everywhere else used
// #E1306C.

export function ChannelIcon({
  channel,
  className,
}: {
  channel: string
  className?: string
}) {
  const tile = cn(
    'flex h-12 w-12 shrink-0 items-center justify-center rounded-[14px] shadow-sm',
    className,
  )

  switch (channel as ChannelKey) {
    case 'instagram':
      return (
        <div className={tile} style={{ background: CHANNEL_META.instagram.color }}>
          <svg viewBox="0 0 24 24" className="h-6 w-6" aria-hidden>
            <defs>
              <linearGradient id="ig-grad" x1="0" y1="1" x2="1" y2="0">
                <stop offset="0%" stopColor="#F58529" />
                <stop offset="45%" stopColor="#DD2A7B" />
                <stop offset="100%" stopColor="#8134AF" />
              </linearGradient>
              <clipPath id="ig-clip">
                <rect width="24" height="24" rx="6" />
              </clipPath>
            </defs>
            <g clipPath="url(#ig-clip)">
              <rect width="24" height="24" fill="url(#ig-grad)" />
              <g fill="none" stroke="#fff" strokeWidth="1.6">
                <rect x="5" y="5" width="14" height="14" rx="4.4" />
                <circle cx="12" cy="12" r="3.4" />
              </g>
              <circle cx="16.4" cy="7.6" r="1.05" fill="#fff" />
            </g>
          </svg>
        </div>
      )

    case 'linkedin':
      return (
        <div className={tile} style={{ background: CHANNEL_META.linkedin.color }}>
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="#fff" aria-hidden>
            <path d="M4.98 3.5A2.5 2.5 0 1 0 5 8.5a2.5 2.5 0 0 0-.02-5ZM3 9.5h4V21H3V9.5Zm6.5 0h3.8v1.57h.05c.53-.95 1.82-1.95 3.75-1.95 4 0 4.75 2.5 4.75 5.75V21h-4v-5.1c0-1.22-.02-2.8-1.7-2.8-1.7 0-1.96 1.32-1.96 2.7V21h-4V9.5Z" />
          </svg>
        </div>
      )

    case 'facebook':
      return (
        <div className={tile} style={{ background: CHANNEL_META.facebook.color }}>
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="#fff" aria-hidden>
            <path d="M14 8.5V6.8c0-.8.2-1.3 1.4-1.3H17V2.3C16.6 2.2 15.6 2 14.5 2 11.9 2 10.3 3.6 10.3 6.4v2.1H8V12h2.3v9H14v-9h2.6l.4-3.5H14Z" />
          </svg>
        </div>
      )

    case 'google_business':
      return (
        <div className={cn(tile, 'border border-border')} style={{ background: '#fff' }}>
          <svg viewBox="0 0 24 24" className="h-6 w-6" aria-hidden>
            <path fill="#4285F4" d="M23 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.2a5.3 5.3 0 0 1-2.3 3.48v2.9h3.72C21.78 18.9 23 15.9 23 12.27Z" />
            <path fill="#34A853" d="M12 23c3.1 0 5.7-1.03 7.6-2.79l-3.72-2.89c-1.03.69-2.35 1.1-3.88 1.1-2.98 0-5.5-2.01-6.4-4.72H1.76v2.98A11.5 11.5 0 0 0 12 23Z" />
            <path fill="#FBBC05" d="M5.6 13.7a6.9 6.9 0 0 1 0-4.4V6.32H1.76a11.5 11.5 0 0 0 0 10.36L5.6 13.7Z" />
            <path fill="#EA4335" d="M12 4.58c1.68 0 3.19.58 4.38 1.71l3.28-3.28C17.7 1.14 15.1 0 12 0A11.5 11.5 0 0 0 1.76 6.32L5.6 9.3C6.5 6.59 9.02 4.58 12 4.58Z" />
          </svg>
        </div>
      )

    case 'whatsapp':
      return (
        <div className={tile} style={{ background: CHANNEL_META.whatsapp.color }}>
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="#fff" aria-hidden>
            <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2 22l5.25-1.38a9.9 9.9 0 0 0 4.79 1.22h.01c5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2Zm5.8 14.13c-.24.68-1.42 1.32-1.95 1.36-.5.05-.98.24-3.36-.7-2.84-1.12-4.63-4-4.77-4.19-.14-.19-1.14-1.52-1.14-2.9s.72-2.06.98-2.34c.24-.28.53-.35.71-.35l.5.01c.16 0 .38-.06.59.45.24.58.79 2 .86 2.14.07.14.12.31.02.5-.1.19-.14.31-.29.48-.14.19-.3.42-.43.56-.14.14-.29.3-.13.58.16.28.72 1.19 1.55 1.93 1.07.95 1.96 1.24 2.24 1.38.28.14.44.12.6-.07.16-.19.69-.8.88-1.08.19-.28.37-.23.62-.14.25.09 1.6.76 1.87.9.28.14.46.21.53.33.07.12.07.68-.17 1.36Z" />
          </svg>
        </div>
      )

    case 'x':
      return (
        <div className={tile} style={{ background: CHANNEL_META.x.color }}>
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="#fff" aria-hidden>
            <path d="M18.24 2.25h3.31l-7.23 8.26 8.5 11.24h-6.66l-5.21-6.82-5.97 6.82H1.66l7.73-8.84L1.25 2.25h6.83l4.71 6.23 5.45-6.23Zm-1.16 17.52h1.83L7.02 4.13H5.05l12.03 15.64Z" />
          </svg>
        </div>
      )

    case 'youtube':
      return (
        <div className={tile} style={{ background: CHANNEL_META.youtube.color }}>
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="#fff" aria-hidden>
            <path d="M23.5 6.5a3 3 0 0 0-2.11-2.12C19.5 3.85 12 3.85 12 3.85s-7.5 0-9.39.53A3 3 0 0 0 .5 6.5 31.4 31.4 0 0 0 0 12a31.4 31.4 0 0 0 .5 5.5 3 3 0 0 0 2.11 2.12c1.89.53 9.39.53 9.39.53s7.5 0 9.39-.53a3 3 0 0 0 2.11-2.12A31.4 31.4 0 0 0 24 12a31.4 31.4 0 0 0-.5-5.5ZM9.6 15.6V8.4l6.2 3.6-6.2 3.6Z" />
          </svg>
        </div>
      )

    case 'telegram':
      return (
        <div className={tile} style={{ background: CHANNEL_META.telegram.color }}>
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="#fff" aria-hidden>
            <path d="M21.94 4.6 18.6 20.3c-.25 1.1-.9 1.38-1.83.86l-5.05-3.72-2.44 2.35c-.27.27-.5.5-1 .5l.36-5.13 9.34-8.44c.4-.36-.09-.56-.63-.2L5.55 13.2.6 11.65c-1.08-.34-1.1-1.08.22-1.6L20.55 2.4c.9-.34 1.68.2 1.39 2.2Z" />
          </svg>
        </div>
      )

    case 'threads':
      return (
        <div className={tile} style={{ background: CHANNEL_META.threads.color }}>
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="#fff" aria-hidden>
            <path d="M16.5 11.2c-.08-.04-.17-.08-.25-.11-.15-2.75-1.65-4.33-4.18-4.34h-.03c-1.51 0-2.77.65-3.54 1.82l1.39.95c.58-.87 1.48-1.06 2.15-1.06h.02c.84 0 1.47.25 1.88.72.3.35.5.83.6 1.44-.72-.12-1.5-.16-2.32-.11-2.32.13-3.81 1.49-3.71 3.37.05.96.53 1.78 1.34 2.31.69.45 1.57.67 2.49.62 1.22-.07 2.17-.53 2.84-1.38.51-.65.83-1.49.98-2.55.6.36 1.05.84 1.29 1.42.42.98.44 2.6-.87 3.9-1.15 1.15-2.53 1.64-4.62 1.66-2.31-.02-4.06-.76-5.2-2.21C4.19 15.9 3.63 14 3.6 12c.03-2 .59-3.9 1.66-5.26C6.4 5.29 8.15 4.55 10.46 4.53c2.33.02 4.1.76 5.27 2.22.57.72 1 1.62 1.29 2.68l1.62-.43c-.34-1.3-.88-2.43-1.63-3.37C15.06 3.73 12.86 2.8 10.05 2.78h-.01c-2.8.02-4.98.96-6.47 2.79C1.86 8.61 1.6 10.75 1.6 12v.01c0 1.25.26 3.39 1.97 5.42 1.49 1.83 3.67 2.77 6.47 2.79h.01c2.49-.02 4.24-.67 5.68-2.11 1.89-1.88 1.83-4.24 1.21-5.69-.45-1.04-1.3-1.89-2.45-2.46Zm-4.4 4.15c-1.02.06-2.08-.4-2.13-1.36-.04-.71.51-1.51 2.19-1.6.19-.02.38-.02.57-.02.61 0 1.18.06 1.7.17-.19 2.42-1.33 2.75-2.33 2.81Z" />
          </svg>
        </div>
      )

    default:
      return <div className={cn(tile, 'bg-muted')} aria-hidden />
  }
}
