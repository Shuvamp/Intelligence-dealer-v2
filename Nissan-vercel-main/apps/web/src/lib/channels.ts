// Single source of truth for channel metadata (label/color/bg/description).
// Previously duplicated across 6 files with values that had already drifted:
//   - Instagram color: #E1306C (channels.tsx, publishing.tsx, ChannelFilter,
//     AnalyticsCharts) vs #DD2A7B (ChannelIcon's gradient) — #E1306C wins here,
//     it was the majority value.
//   - X/Twitter color: #000000 (channels.tsx, ChannelIcon) vs #111111
//     (AnalyticsCharts) — #000000 wins.
//   - WhatsApp label: "WhatsApp Business" (channels.tsx) vs bare "WhatsApp"
//     (everywhere else) — "WhatsApp Business" wins, it's the more complete one.
//   - X label: "X (Twitter)" (channels.tsx) vs bare "X" (analytics helpers) —
//     "X (Twitter)" wins.
// Coverage also varied — only channels.tsx and ChannelIcon knew about
// telegram/threads; this module covers all 9 everywhere.

export type ChannelKey =
  | 'instagram' | 'facebook' | 'linkedin' | 'google_business'
  | 'whatsapp' | 'x' | 'youtube' | 'telegram' | 'threads'

export interface ChannelMeta {
  label: string
  color: string
  bg: string
  description: string
}

// Keyed loosely by string (not ChannelKey) so callers with a plain
// `channel: string` field (e.g. ChannelConnection) can index directly,
// matching how every call site already worked before this was centralized.
export const CHANNEL_META: Record<string, ChannelMeta> = {
  instagram: {
    label: 'Instagram', color: '#E1306C', bg: '#FDF2F8',
    description: 'Post to Instagram Feed, Stories, and Reels automatically.',
  },
  facebook: {
    label: 'Facebook', color: '#1877F2', bg: '#EFF6FF',
    description: 'Publish posts and updates to your Facebook Business Page.',
  },
  linkedin: {
    label: 'LinkedIn', color: '#0A66C2', bg: '#EFF6FF',
    description: 'Share posts and updates to your LinkedIn Company Page.',
  },
  google_business: {
    label: 'Google Business', color: '#34A853', bg: '#F0FDF4',
    description: 'Publish updates to your Google Business Profile listing.',
  },
  whatsapp: {
    label: 'WhatsApp Business', color: '#25D366', bg: '#F0FDF4',
    description: 'Send campaign messages to opted-in customers via WhatsApp.',
  },
  x: {
    label: 'X (Twitter)', color: '#000000', bg: '#F4F4F5',
    description: 'Post updates and threads to your X (formerly Twitter) profile.',
  },
  youtube: {
    label: 'YouTube', color: '#FF0000', bg: '#FEF2F2',
    description: 'Publish video updates and community posts to your channel.',
  },
  telegram: {
    label: 'Telegram', color: '#229ED9', bg: '#EFF9FF',
    description: 'Broadcast campaign messages to your Telegram channel.',
  },
  threads: {
    label: 'Threads', color: '#000000', bg: '#F4F4F5',
    description: 'Share posts and updates to your Threads profile.',
  },
}

export function channelLabel(key: string): string {
  return CHANNEL_META[key as ChannelKey]?.label ?? (key.charAt(0).toUpperCase() + key.slice(1))
}

export function channelColor(key: string): string {
  return CHANNEL_META[key as ChannelKey]?.color ?? '#6b7280'
}
