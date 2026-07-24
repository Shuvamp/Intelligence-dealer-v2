import { createServerFn } from '@tanstack/react-start'
import { getSupabaseServerClient } from './supabase.server'
import { derivePublishNotification } from './publish-notifications'
import type {
  Campaign,
  CampaignDay,
  CampaignObjective,
  CampaignPlanInput,
  CampaignPlanResult,
  CampaignPost,
  CampaignScorecard,
  CampaignStatus,
  CampaignSummary,
  ChannelConnection,
  ContentStatus,
  LinkedInProfileResult,
  MarketingOverview,
  MediaAsset,
  MonthOpportunity,
  MonthPlan,
  OpportunityKind,
  PublishingItem,
  PublishNotification,
  PublishStatus,
  PostChannel,
  PostStatus,
  PublishResult,
  RecommendedCampaign,
  SelectedAsset,
  YouTubeStatus,
} from './types'
// Type-only — erased at compile time, so the native duckdb module is still only
// ever reached through the existing dynamic import()s. See M3.
import type { DuckCampaignRow } from './analytics.duckdb'

const FASTAPI_URL = (() => {
  const raw = (
    (typeof process !== 'undefined' && process.env['FASTAPI_URL']) || 'http://localhost:8000'
  ).replace(/\/$/, '')
  // Tolerate a scheme-less env value (e.g. "host.up.railway.app"): fetch/new URL
  // require a protocol, so default a bare host to https://.
  return /^https?:\/\//.test(raw) ? raw : `https://${raw}`
})()

// Base URL baked into PERSISTED poster URLs only (Instagram's Graph API fetches
// the image server-side, so this must be publicly reachable — unlike FASTAPI_URL
// above, which is fine as localhost since those calls run server-to-server on
// this machine). Falls back to FASTAPI_URL when unset.
const POSTER_PUBLIC_URL = (() => {
  const raw = typeof process !== 'undefined' && process.env['POSTER_PUBLIC_URL']
  if (!raw) return FASTAPI_URL
  const trimmed = raw.replace(/\/$/, '')
  return /^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`
})()

// ── SSRF guard for server-side image fetches ────────────────────────────────
// generatePosterImage fetches image URLs (car photos, logos, a base poster to
// refine) that arrive from the client, then ships the bytes to Gemini. With no
// host allow-list an attacker could point those at cloud metadata
// (169.254.169.254), an internal service, or localhost and exfiltrate the
// response into a poster. Only our own storage + backend origins are ever legit:
// Supabase Storage (assets/logos), FastAPI (dev asset serving), and the public
// poster host (refine's base_poster_url is a persisted poster URL).
const FETCH_ALLOWED_HOSTS: ReadonlySet<string> = new Set(
  [
    (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? '',
    FASTAPI_URL,
    POSTER_PUBLIC_URL,
  ]
    .map((u) => {
      try { return new URL(u).host } catch { return '' }
    })
    .filter(Boolean),
)

// Throws unless `raw` is an http(s) URL on an allow-listed host. Callers invoke
// this immediately before fetch(); the existing per-image try/catch then treats a
// blocked URL like any other failed fetch (skip the image / fail the refine).
function assertAllowedImageUrl(raw: string): void {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Invalid image URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Refusing to fetch non-HTTP(S) URL: ${url.protocol}`)
  }
  if (!FETCH_ALLOWED_HOSTS.has(url.host)) {
    throw new Error(`Refusing to fetch image from disallowed host: ${url.host}`)
  }
}

const DEFAULT_CHANNELS = ['Instagram', 'Facebook', 'X']

type BatchItemIn = { idx: number; date?: string; theme?: string; vehicle?: string | null; offer?: string | null }
type BatchItemOut = { headline: string; subheadline: string; caption: string; hashtags: string[]; cta: string; ai: boolean }

// Server-side helper: one FastAPI call → AI content for many days/events.
// Returns [] on failure so callers can persist structure and let the user
// generate content later in Content Studio (never throws).
async function fetchBatchContent(
  brief: { campaign_name?: string; goal?: string; vehicles?: Array<string>; channels?: Array<string> },
  items: Array<BatchItemIn>,
): Promise<Array<BatchItemOut>> {
  if (items.length === 0) return []
  try {
    const res = await fetch(`${FASTAPI_URL}/marketing/content/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channels: DEFAULT_CHANNELS, ...brief, items }),
    })
    if (!res.ok) throw new Error(`batch ${res.status}`)
    const json = (await res.json()) as { items: Array<BatchItemOut> }
    return json.items ?? []
  } catch (e) {
    console.error('[fetchBatchContent] failed:', e)
    return []
  }
}

function toDateStr(v: unknown): string | null {
  if (!v) return null
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  }
  return String(v).substring(0, 10)
}

async function authCtx(supabase: ReturnType<typeof getSupabaseServerClient>) {
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) throw new Error('Not authenticated')
  const { data } = await supabase.from('users').select('tenant_id').eq('id', user.id).single()
  if (!data?.tenant_id) throw new Error('User has no tenant')
  return { userId: user.id, tenantId: data.tenant_id as string }
}

// =====================================================================
// AGENT 1 — Campaign Planning: festival / holiday / regional occasions.
// Fetches from Calendarific API (country=IN) using CALENDARIFIC_API_KEY.
// Returns empty opportunities on API failure.
// =====================================================================


const MONTH_LABEL = [
  '', 'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]


export const getMonthPlan = createServerFn({ method: 'GET' })
  .validator((d: { month: number; year: number }) => d)
  .handler(async ({ data }): Promise<MonthPlan> => {
    const month = Math.min(12, Math.max(1, data.month || 1))
    const year = data.year || new Date().getFullYear()
    try {
      const res = await fetch(`${FASTAPI_URL}/marketing/calendar/month-plan?month=${month}&year=${year}`)
      if (res.ok) {
        const json = await res.json() as { opportunities: MonthPlan['opportunities'] }
        return { month, label: MONTH_LABEL[month], opportunities: json.opportunities ?? [] }
      }
    } catch { /* fall through */ }
    return { month, label: MONTH_LABEL[month], opportunities: [] }
  })

// =====================================================================
// AGENT 2 — Marketing Strategy (basic): prioritized campaign ideas.
// Rule-based over a simple inventory/objective heuristic for V1.
// =====================================================================
export const getRecommendedCampaigns = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<RecommendedCampaign>> => {
    try {
      const res = await fetch(`${FASTAPI_URL}/marketing/campaigns/recommended`)
      if (res.ok) return res.json() as Promise<Array<RecommendedCampaign>>
    } catch { /* fall through */ }
    return []
  },
)

// =====================================================================
// Reads — campaigns, calendar, approval queue, scorecard, overview
// =====================================================================
export const getMarketingOverview = createServerFn({ method: 'GET' }).handler(
  async (): Promise<MarketingOverview> => {
    const supabase = getSupabaseServerClient()
    const [camps, posts, insights] = await Promise.all([
      supabase.from('campaigns').select('status'),
      supabase.from('campaign_posts').select('status, published_at'),
      supabase.from('campaign_insights').select('leads_generated, spend'),
    ])
    const postRows = posts.data ?? []
    const ins = insights.data ?? []
    const leads = ins.reduce((t: number, r: any) => t + (r.leads_generated ?? 0), 0)
    const spend = ins.reduce((t: number, r: any) => t + Number(r.spend ?? 0), 0)
    return {
      activeCampaigns: (camps.data ?? []).filter((c: any) => c.status === 'active').length,
      contentInPipeline: postRows.filter((p: any) => ['draft', 'pending_approval', 'approved'].includes(p.status)).length,
      pendingApproval: postRows.filter((p: any) => p.status === 'pending_approval').length,
      publishedThisMonth: postRows.filter((p: any) => p.status === 'published').length,
      leadsAttributed: leads,
      costPerLead: leads ? Math.round(spend / leads) : 0,
    }
  },
)

// =====================================================================
// Executive analytics dashboard — REAL DATA ONLY.
// Sources: campaign_insights (campaign-level reach/impressions/engagement/
// leads/spend/CPL/conversion), campaign_posts (real per-channel publish
// volume + activity), leads (CRM leads in range). Metrics with no real
// source (likes/comments/shares/page-views/CTR, per-channel reach, per-post
// engagement, audience growth) are returned null/empty — never fabricated.
// =====================================================================

export type AnalyticsPreset =
  | 'today' | 'last7' | 'last30' | 'this_month' | 'last_month' | 'this_year' | 'custom'

export interface AnalyticsRange {
  preset: AnalyticsPreset
  from?: string   // ISO date (custom)
  to?: string     // ISO date (custom)
  channel?: string  // 'all' | instagram | facebook | linkedin | google_business | whatsapp
}

export interface AnalyticsKpis {
  reach: number
  impressions: number
  engagement: number
  leads: number
  conversions: number
  spend: number
  costPerLead: number
  conversionRate: number   // %
  engagementRate: number   // % = engagement / impressions
  // Not tracked — no real source. UI renders these as "N/A".
  likes: number | null
  comments: number | null
  shares: number | null
  pageViews: number | null
  ctr: number | null
}

export interface AnalyticsTrendPoint {
  date: string             // YYYY-MM-DD
  reach: number
  impressions: number
  engagement: number
}

export interface AnalyticsCampaignRow {
  campaign_id: string
  name: string
  reach: number
  impressions: number
  engagement: number
  leads: number
  spend: number
  costPerLead: number
  conversionRate: number
}

export interface AnalyticsChannelVolume {
  channel: string
  total: number        // posts created in range
  published: number    // posts published in range
}

export interface AnalyticsActivityItem {
  id: string
  kind: 'published' | 'scheduled' | 'approved' | 'generated' | 'draft' | 'other'
  title: string
  channel: string | null
  campaign: string | null
  status: string
  at: string | null
}

export interface AnalyticsChannelCampaign {
  campaign_id: string
  name: string
  total: number       // posts on this channel created in range
  published: number   // posts on this channel published in range
}

export interface MarketingAnalytics {
  range: { preset: AnalyticsPreset; start: string; end: string }
  channel: string                       // 'all' or the scoped channel key
  kpis: AnalyticsKpis
  trend: Array<AnalyticsTrendPoint>
  leaderboard: Array<AnalyticsCampaignRow>
  channelVolume: Array<AnalyticsChannelVolume>
  channelCampaigns: Array<AnalyticsChannelCampaign>  // populated only when scoped
  roi: {
    spend: number
    leads: number
    costPerLead: number
    conversionRate: number
    conversions: number
    bestCampaign: { name: string; leads: number; reach: number } | null
  }
  activity: Array<AnalyticsActivityItem>
  totals: { campaigns: number; postsPublished: number; leadsCRM: number; insightRows: number }
  availability: {
    insights: boolean          // any campaign_insights rows in range
    scoped: boolean            // a single channel is selected (insight KPIs N/A)
    perChannelMetrics: false   // reach/engagement per channel not tracked
    perPostMetrics: false      // engagement per post not tracked
    audience: false            // followers / page views / visitors not tracked
  }
}

// Resolve a preset (+ optional custom range) to [start, end] Date bounds.
export function resolveAnalyticsRange(r: AnalyticsRange): { start: Date; end: Date } {
  const now = new Date()
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0)
  const endOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999)
  const minus = (days: number) => { const s = startOfDay(now); s.setDate(s.getDate() - days); return s }
  switch (r.preset) {
    case 'today':      return { start: startOfDay(now), end: endOfDay(now) }
    case 'last7':      return { start: minus(6), end: endOfDay(now) }
    case 'last30':     return { start: minus(29), end: endOfDay(now) }
    case 'this_month': return { start: new Date(now.getFullYear(), now.getMonth(), 1), end: endOfDay(now) }
    case 'last_month': return {
      start: new Date(now.getFullYear(), now.getMonth() - 1, 1),
      end: new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999),
    }
    case 'this_year':  return { start: new Date(now.getFullYear(), 0, 1), end: endOfDay(now) }
    case 'custom':     return {
      start: r.from ? new Date(`${r.from.substring(0, 10)}T00:00:00`) : minus(29),
      end: r.to ? new Date(`${r.to.substring(0, 10)}T23:59:59.999`) : endOfDay(now),
    }
    default:           return { start: minus(29), end: endOfDay(now) }
  }
}

const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0)) || 0
const round1 = (v: number): number => Math.round(v * 10) / 10

export const getMarketingAnalytics = createServerFn({ method: 'GET' })
  .validator((d: AnalyticsRange) => d)
  .handler(async ({ data }): Promise<MarketingAnalytics> => {
    const supabase = getSupabaseServerClient()
    const { start, end } = resolveAnalyticsRange(data)
    const startIso = start.toISOString()
    const endIso = end.toISOString()
    const inRange = (iso?: string | null) => !!iso && iso >= startIso && iso <= endIso

    // campaign_posts used to be fetched whole — every post the tenant has ever
    // had, on every dashboard load, twice (current + comparison period), only
    // to be thrown away by inRange() below. Push the same window into Postgres.
    // The OR mirrors the JS predicate exactly: every consumer of `posts` keeps a
    // row when either created_at or published_at lands in range, so narrowing on
    // one column alone would drop rows that currently count.
    const postWindow =
      `and(created_at.gte."${startIso}",created_at.lte."${endIso}"),` +
      `and(published_at.gte."${startIso}",published_at.lte."${endIso}")`
    const [campsRes, insRes, postsRes, leadsRes] = await Promise.all([
      // Deliberately unbounded: totals.campaigns is an all-time count, and this
      // also backs the campaign-name lookup for insights older than the window.
      supabase.from('campaigns').select('id, name, status, channels'),
      supabase.from('campaign_insights').select('*').gte('captured_at', startIso).lte('captured_at', endIso),
      supabase.from('campaign_posts')
        .select('id, title, campaign_id, channel, status, published_at, created_at, vehicle')
        .or(postWindow),
      supabase.from('leads').select('id, created_at').gte('created_at', startIso).lte('created_at', endIso),
    ])
    // This result's error was never inspected — a rejected query just produced an
    // empty post list and a silently blank Channel Performance / Recent Activity.
    // Still non-fatal (unchanged behavior), but no longer invisible.
    if (postsRes.error) console.error('[getMarketingAnalytics] campaign_posts query failed:', postsRes.error)

    const camps = (campsRes.data ?? []) as Array<{ id: string; name: string; status: string; channels: string[] | null }>
    const nameById = new Map(camps.map((c) => [c.id, c.name]))
    const ins = (insRes.data ?? []) as Array<Record<string, unknown>>
    const posts = (postsRes.data ?? []) as Array<{
      id: string; title: string | null; campaign_id: string | null; channel: string
      status: string; published_at: string | null; created_at: string; vehicle: string | null
    }>
    const leadsCRM = (leadsRes.data ?? []).length

    // ── KPIs (real, from insights) ──────────────────────────────────────────
    const sum = (k: string) => ins.reduce((t, r) => t + num(r[k]), 0)
    const reach = sum('reach')
    const impressions = sum('impressions')
    const engagement = sum('engagement')
    const leads = sum('leads_generated')
    const conversions = sum('conversions')
    const spend = sum('spend')
    const costPerLead = leads ? Math.round(spend / leads) : 0
    const conversionRate = leads ? round1((conversions / leads) * 100) : 0
    const engagementRate = impressions ? round1((engagement / impressions) * 100) : 0

    const kpis: AnalyticsKpis = {
      reach, impressions, engagement, leads, conversions, spend, costPerLead,
      conversionRate, engagementRate,
      likes: null, comments: null, shares: null, pageViews: null, ctr: null,
    }

    // ── Performance trend (real insights grouped by capture date) ───────────
    const byDay = new Map<string, AnalyticsTrendPoint>()
    for (const r of ins) {
      const day = String(r['captured_at'] ?? '').substring(0, 10)
      if (!day) continue
      const p = byDay.get(day) ?? { date: day, reach: 0, impressions: 0, engagement: 0 }
      p.reach += num(r['reach'])
      p.impressions += num(r['impressions'])
      p.engagement += num(r['engagement'])
      byDay.set(day, p)
    }
    const trend = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date))

    // ── Campaign leaderboard (real, aggregated per campaign) ────────────────
    const byCampaign = new Map<string, AnalyticsCampaignRow>()
    for (const r of ins) {
      const cid = String(r['campaign_id'] ?? '')
      if (!cid) continue
      const row = byCampaign.get(cid) ?? {
        campaign_id: cid, name: nameById.get(cid) ?? 'Unknown campaign',
        reach: 0, impressions: 0, engagement: 0, leads: 0, spend: 0, costPerLead: 0, conversionRate: 0,
      }
      row.reach += num(r['reach'])
      row.impressions += num(r['impressions'])
      row.engagement += num(r['engagement'])
      row.leads += num(r['leads_generated'])
      row.spend += num(r['spend'])
      byCampaign.set(cid, row)
    }
    const leaderboard = [...byCampaign.values()].map((r) => ({
      ...r,
      costPerLead: r.leads ? Math.round(r.spend / r.leads) : 0,
      conversionRate: r.impressions ? round1((r.engagement / r.impressions) * 100) : 0,
    })).sort((a, b) => b.reach - a.reach)

    const channelKey = data.channel && data.channel !== 'all' ? data.channel : null

    // ── Channel publish volume (REAL — post counts per channel) ─────────────
    const byChannel = new Map<string, AnalyticsChannelVolume>()
    for (const p of posts) {
      const createdIn = inRange(p.created_at)
      const publishedIn = p.status === 'published' && inRange(p.published_at)
      if (!createdIn && !publishedIn) continue
      const v = byChannel.get(p.channel) ?? { channel: p.channel, total: 0, published: 0 }
      if (createdIn) v.total += 1
      if (publishedIn) v.published += 1
      byChannel.set(p.channel, v)
    }
    // ── Recent activity feed (real posts in range) ──────────────────────────
    const statusKind = (s: string): AnalyticsActivityItem['kind'] =>
      s === 'published' ? 'published'
      : s === 'scheduled' ? 'scheduled'
      : s === 'approved' ? 'approved'
      : s === 'generated' || s === 'pending_approval' ? 'generated'
      : s === 'draft' ? 'draft' : 'other'
    let activity: Array<AnalyticsActivityItem> = posts
      .filter((p) => inRange(p.published_at) || inRange(p.created_at))
      .map((p) => ({
        id: p.id,
        kind: statusKind(p.status),
        title: p.title || p.vehicle || 'Untitled post',
        channel: p.channel ?? null,
        campaign: p.campaign_id ? (nameById.get(p.campaign_id) ?? null) : null,
        status: p.status,
        at: p.published_at ?? p.created_at,
      }))

    // ── Merge real Instagram account activity (organic + app-published) ────
    // campaign_posts only captures content created through this app's
    // Content Studio, but most dealers post to Instagram directly.
    // instagram_posts (synced by instagram_analytics_poller) tracks the whole
    // IG account, so Channel Performance / Recent Activity should reflect it
    // too. Organic media carries no campaign_id, so channelCampaigns
    // (campaign attribution) is correctly left untouched here.
    // ponytail: no dedup against campaign_posts by media_id — if the app ever
    // publishes IG posts through its own pipeline AND the poller backfills
    // the same media, it'll double-count. Add a media_id column to
    // campaign_posts and dedupe on it if/when that becomes real traffic.
    if (!channelKey || channelKey === 'instagram') {
      try {
        const { tenantId } = await authCtx(supabase)
        const qs = new URLSearchParams({ tenant_id: tenantId, date_from: startIso, date_to: endIso })
        const res = await fetch(`${FASTAPI_URL}/api/instagram/insights?${qs.toString()}`)
        if (res.ok) {
          const ig = (await res.json()) as { posts?: Array<{ mediaId: string; caption: string | null; at: string | null }> }
          const igPosts = (ig.posts ?? []).filter((p) => inRange(p.at))
          if (igPosts.length) {
            const v = byChannel.get('instagram') ?? { channel: 'instagram', total: 0, published: 0 }
            v.total += igPosts.length
            v.published += igPosts.length
            byChannel.set('instagram', v)
            activity.push(...igPosts.map((p) => ({
              id: p.mediaId,
              kind: 'published' as const,
              title: p.caption?.slice(0, 80) || 'Instagram post',
              channel: 'instagram',
              campaign: null,
              status: 'published',
              at: p.at,
            })))
          }
        }
      } catch (e) {
        console.error('[getMarketingAnalytics] instagram merge failed:', e)
      }
    }

    const channelVolume = [...byChannel.values()].sort((a, b) => b.total - a.total)
    activity = activity
      .sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
      .slice(0, 12)

    // ── ROI (real) ──────────────────────────────────────────────────────────
    const best = [...byCampaign.values()].sort((a, b) => b.leads - a.leads)[0]
    const postsPublished = posts.filter((p) => p.status === 'published' && inRange(p.published_at)).length

    // ── Channel scoping (real, post-level) ──────────────────────────────────
    // campaign_insights has no channel dimension, so when a single channel is
    // selected we only narrow what IS per-channel real: post volume, the
    // campaigns active on that channel, and the activity feed.
    let outChannelVolume = channelVolume
    let outActivity = activity
    let channelCampaigns: Array<AnalyticsChannelCampaign> = []
    if (channelKey) {
      outChannelVolume = channelVolume.filter((c) => c.channel === channelKey)
      outActivity = activity.filter((a) => a.channel === channelKey)
      const m = new Map<string, AnalyticsChannelCampaign>()
      for (const p of posts) {
        if (p.channel !== channelKey) continue
        const createdIn = inRange(p.created_at)
        const publishedIn = p.status === 'published' && inRange(p.published_at)
        if (!createdIn && !publishedIn) continue
        const cid = p.campaign_id ?? 'none'
        const row = m.get(cid) ?? { campaign_id: cid, name: cid === 'none' ? 'Unlinked posts' : (nameById.get(cid) ?? 'Unknown campaign'), total: 0, published: 0 }
        if (createdIn) row.total += 1
        if (publishedIn) row.published += 1
        m.set(cid, row)
      }
      channelCampaigns = [...m.values()].sort((a, b) => b.total - a.total)
    }

    return {
      range: { preset: data.preset, start: startIso, end: endIso },
      channel: channelKey ?? 'all',
      kpis,
      trend,
      leaderboard,
      channelVolume: outChannelVolume,
      channelCampaigns,
      roi: {
        spend, leads, costPerLead, conversionRate, conversions,
        bestCampaign: best ? { name: best.name, leads: best.leads, reach: best.reach } : null,
      },
      activity: outActivity,
      totals: { campaigns: camps.length, postsPublished, leadsCRM, insightRows: ins.length },
      availability: { insights: ins.length > 0, scoped: !!channelKey, perChannelMetrics: false, perPostMetrics: false, audience: false },
    }
  })

// LinkedIn insights — read from stored snapshots (written by the background
// analytics poller), proxied from FastAPI. Likes/comments/engagement work for
// any connected account (member API). Reach/impressions/shares/engagement
// rate/followers growth/profile views only populate once a Company Page is
// connected AND the LinkedIn Developer App has Marketing Developer Platform
// (MDP) access — until then `orgMetricsStatus`/`accountMetricsStatus` report
// "mdp_required" (org connected, blocked) or "unavailable" (no org yet).
export type LinkedInMetricsStatus = 'ok' | 'unavailable' | 'mdp_required' | 'error'

export interface LinkedInPostInsight {
  urn: string
  title: string
  caption: string | null
  imageUrl: string | null
  at: string | null
  likes: number | null
  comments: number | null
  shares: number | null
  impressions: number | null
  reach: number | null
  clicks: number | null
  engagementRate: number | null
  status: LinkedInMetricsStatus
}

export interface LinkedInInsights {
  connected: boolean
  handle: string | null
  last_sync: string | null
  analyticsAccess: 'member' | 'organization'
  postsTracked: number
  postsWithStats: number
  likes: number
  comments: number
  engagement: number
  avgEngagementPerPost: number
  reach: number | null
  impressions: number | null
  shares: number | null
  clicks: number | null
  engagementRate: number | null
  followersGrowth: number | null
  profileViews: number | null
  orgMetricsStatus: LinkedInMetricsStatus
  accountMetricsStatus: LinkedInMetricsStatus
  topPosts: Array<LinkedInPostInsight>
  posts: Array<LinkedInPostInsight>
}

export const getLinkedInInsights = createServerFn({ method: 'GET' })
  .validator((d: AnalyticsRange) => d)
  .handler(async ({ data }): Promise<LinkedInInsights> => {
    const empty: LinkedInInsights = {
      connected: false, handle: null, last_sync: null, analyticsAccess: 'member',
      postsTracked: 0, postsWithStats: 0,
      likes: 0, comments: 0, engagement: 0, avgEngagementPerPost: 0,
      reach: null, impressions: null, shares: null, clicks: null, engagementRate: null,
      followersGrowth: null, profileViews: null,
      orgMetricsStatus: 'unavailable', accountMetricsStatus: 'unavailable',
      topPosts: [], posts: [],
    }
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      if (!tenantId) return empty
      const { start, end } = resolveAnalyticsRange(data)
      const qs = new URLSearchParams({
        tenant_id: tenantId,
        date_from: start.toISOString(),
        date_to: end.toISOString(),
      })
      const res = await fetch(`${FASTAPI_URL}/api/linkedin/insights?${qs.toString()}`)
      if (!res.ok) return empty
      return (await res.json()) as LinkedInInsights
    } catch (e) {
      console.error('[getLinkedInInsights] failed:', e)
      return empty
    }
  })

export interface LinkedInOrganization {
  urn: string
  name: string
}

// Instagram's like_count isn't reliably returned for every media type/API
// version — "unavailable" covers that gracefully (comments still populate
// independently). No 'mdp_required' here — not applicable to Instagram.
export type InstagramMetricsStatus = 'ok' | 'unavailable' | 'expired_token' | 'rate_limited' | 'error'

export interface InstagramPostInsight {
  mediaId: string
  caption: string | null
  mediaType: string | null
  imageUrl: string | null
  permalink: string | null
  at: string | null
  likes: number | null
  comments: number | null
  reach: number | null
  impressions: number | null
  shares: number | null
  saved: number | null
  engagementRate: number | null
  campaign: string | null
  status: InstagramMetricsStatus
}

// One point per UTC day, from real follower snapshots taken by the analytics
// poller. `net` is the day-over-day delta — null on the very first snapshot,
// which has nothing to diff against.
export interface InstagramAudiencePoint {
  date: string
  followers: number
  net: number | null
}

export interface InstagramInsights {
  connected: boolean
  handle: string | null
  last_sync: string | null
  postsTracked: number
  postsWithStats: number
  likes: number
  comments: number
  engagement: number
  avgEngagementPerPost: number
  likesMetricsStatus: InstagramMetricsStatus
  topPosts: Array<InstagramPostInsight>
  posts: Array<InstagramPostInsight>
  audience: Array<InstagramAudiencePoint>
}

export const getInstagramInsights = createServerFn({ method: 'GET' })
  .validator((d: AnalyticsRange) => d)
  .handler(async ({ data }): Promise<InstagramInsights> => {
    const empty: InstagramInsights = {
      connected: false, handle: null, last_sync: null,
      postsTracked: 0, postsWithStats: 0,
      likes: 0, comments: 0, engagement: 0, avgEngagementPerPost: 0,
      likesMetricsStatus: 'unavailable',
      topPosts: [], posts: [], audience: [],
    }
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      if (!tenantId) return empty
      const { start, end } = resolveAnalyticsRange(data)
      const qs = new URLSearchParams({
        tenant_id: tenantId,
        date_from: start.toISOString(),
        date_to: end.toISOString(),
      })
      const res = await fetch(`${FASTAPI_URL}/api/instagram/insights?${qs.toString()}`)
      if (!res.ok) return empty
      return (await res.json()) as InstagramInsights
    } catch (e) {
      console.error('[getInstagramInsights] failed:', e)
      return empty
    }
  })

export interface InstagramComment {
  id: string
  text: string
  username: string
  timestamp: string
  replies?: Array<InstagramComment>
}

// On-demand comment text for one post (commenter, text, date/time, nested
// replies) — not batched into getInstagramInsights, fetched only when a user
// opens a post's comment breakdown, to avoid an N+1 Graph API call per post
// on every load. Always Instagram's current state, so replies posted from
// the app OR from Instagram itself both show up here.
export const getInstagramComments = createServerFn({ method: 'GET' })
  .validator((d: { mediaId: string }) => d)
  .handler(async ({ data }): Promise<Array<InstagramComment>> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const qs = new URLSearchParams({ tenant_id: tenantId, media_id: data.mediaId })
      const res = await fetch(`${FASTAPI_URL}/api/instagram/comments?${qs.toString()}`)
      if (!res.ok) return []
      const body = (await res.json()) as { comments: Array<InstagramComment> }
      return body.comments ?? []
    } catch (e) {
      console.error('[getInstagramComments] failed:', e)
      return []
    }
  })

// Reply to one Instagram comment — posts through the Graph API (Meta Business
// Suite-style), so it lands on the live Instagram post immediately, not just
// in this app. Throws on failure so the UI can show the reply didn't send.
export const replyToInstagramComment = createServerFn({ method: 'POST' })
  .validator((d: { commentId: string; message: string }) => d)
  .handler(async ({ data }): Promise<InstagramComment> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const res = await fetch(`${FASTAPI_URL}/api/instagram/comments/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: tenantId, comment_id: data.commentId, message: data.message }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { detail?: string }
      throw new Error(body.detail ?? `Reply failed: ${res.status}`)
    }
    return (await res.json()) as InstagramComment
  })

export const getLinkedInOrganizations = createServerFn({ method: 'GET' }).handler(
  async (): Promise<{ status: string; organizations: Array<LinkedInOrganization> }> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const res = await fetch(`${FASTAPI_URL}/api/linkedin/organizations?tenant_id=${tenantId}`)
      if (!res.ok) return { status: 'error', organizations: [] }
      return await res.json()
    } catch (e) {
      console.error('[getLinkedInOrganizations] failed:', e)
      return { status: 'error', organizations: [] }
    }
  },
)

export const selectLinkedInOrganization = createServerFn({ method: 'POST' })
  .validator((d: { orgUrn: string; orgName?: string }) => d)
  .handler(async ({ data }): Promise<{ status: string }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const res = await fetch(`${FASTAPI_URL}/api/linkedin/organizations/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: tenantId, org_urn: data.orgUrn, org_name: data.orgName }),
    })
    if (!res.ok) throw new Error(`Failed to select organization: ${res.statusText}`)
    return res.json()
  })

export const refreshLinkedInAnalytics = createServerFn({ method: 'POST' }).handler(
  async (): Promise<{ status: string }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const res = await fetch(`${FASTAPI_URL}/api/linkedin/analytics/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: tenantId }),
    })
    if (!res.ok) throw new Error(`Refresh failed: ${res.statusText}`)
    return res.json()
  },
)

export const refreshInstagramAnalytics = createServerFn({ method: 'POST' }).handler(
  async (): Promise<{ status: string }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const res = await fetch(`${FASTAPI_URL}/api/instagram/analytics/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: tenantId }),
    })
    if (!res.ok) throw new Error(`Refresh failed: ${res.statusText}`)
    return res.json()
  },
)

// Shared DuckDB row → CampaignSummary mapping. getCampaigns and getDuckCampaigns
// carried byte-identical copies of this block; the only difference is where the
// post counts come from (getCampaigns cross-queries live Supabase campaign_posts,
// getDuckCampaigns uses the row's own aggregate columns), so those are a param.
// The DuckCampaignRow import is type-only and erased at compile time — the native
// duckdb module stays out of the module graph exactly as before. See M3.
function duckRowToCampaign(
  r: DuckCampaignRow,
  counts: { postCount: number; publishedCount: number },
): CampaignSummary {
  const parsedAssets: SelectedAsset[] = r.selected_assets
    ? (() => { try { return JSON.parse(r.selected_assets) } catch { return [] } })()
    : []
  const parsedLogo: SelectedAsset | null = r.selected_logo
    ? (() => { try { return JSON.parse(r.selected_logo) } catch { return null } })()
    : null
  const parsedLogo2: SelectedAsset | null = r.selected_logo_2
    ? (() => { try { return JSON.parse(r.selected_logo_2) } catch { return null } })()
    : null
  return {
    id: r.campaign_id,
    tenant_id: r.tenant_id,
    location_id: null,
    name: r.name,
    theme: r.theme ?? null,
    objective: (r.objective as CampaignObjective) ?? 'awareness',
    status: (r.status as CampaignStatus) ?? 'draft',
    channels: r.channels ?? [],
    start_date: toDateStr(r.start_date),
    end_date: toDateStr(r.end_date),
    budget: null,
    color: r.campaign_color ?? null,
    campaign_hashtags: (r.campaign_hashtags as string[] | null) ?? [],
    created_at: '',
    updated_at: '',
    postCount: counts.postCount,
    publishedCount: counts.publishedCount,
    selected_assets: parsedAssets,
    selected_logo: parsedLogo,
    selected_logo_2: parsedLogo2,
    vehicles: parsedAssets.length > 0
      ? [...new Set(parsedAssets.map((a) => a.vehicle))]
      : (r.vehicle ? r.vehicle.split(',').filter(Boolean) : []),
    posting_time: r.posting_time ?? null,
    goal: r.goal ?? null,
  }
}

// getCampaigns: primary source is DuckDB (where Campaign Planner writes),
// with live post counts cross-queried from Supabase campaign_posts.
export const getCampaigns = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<CampaignSummary>> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)

    // Post counts from Supabase (real generated content)
    const { data: postRows } = await supabase
      .from('campaign_posts')
      .select('campaign_id, status')
    const byId = (postRows ?? []) as Array<{ campaign_id: string | null; status: PostStatus }>

    // Index the posts once. The old code ran two byId.filter() passes per
    // campaign (O(n·m)); this produces the same numbers in one pass. The key is
    // kept nullable so a null campaign_id groups exactly as the old === did. M3.
    const countIndex = new Map<string | null, { postCount: number; publishedCount: number }>()
    for (const p of byId) {
      const entry = countIndex.get(p.campaign_id) ?? { postCount: 0, publishedCount: 0 }
      entry.postCount += 1
      if (p.status === 'published') entry.publishedCount += 1
      countIndex.set(p.campaign_id, entry)
    }
    const countsFor = (id: string | null) =>
      countIndex.get(id) ?? { postCount: 0, publishedCount: 0 }

    try {
      const { listCampaigns } = await import('./analytics.duckdb')
      const rows = await listCampaigns(tenantId)
      if (rows.length > 0) {
        return rows.map((r) => duckRowToCampaign(r, countsFor(r.campaign_id)))
      }
    } catch { /* fall through to Supabase */ }

    // Supabase fallback (campaigns manually created via API)
    const { data: camps } = await supabase
      .from('campaigns').select('*').order('created_at', { ascending: false })
    return (camps ?? []).map((c: any) => ({
      ...c,
      ...countsFor(c.id),
    }))
  },
)

// Read campaigns from the persistent DuckDB file (.duckdb/analytics.duckdb).
// Returns [] on first run (empty DB) or if DuckDB is unavailable — caller falls back to Supabase.
export const getDuckCampaigns = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<CampaignSummary>> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      if (!tenantId) return []
      const { listCampaigns } = await import('./analytics.duckdb')
      const rows = await listCampaigns(tenantId)
      return rows.map((r) =>
        duckRowToCampaign(r, { postCount: r.post_count, publishedCount: r.published_count }),
      )
    } catch {
      return []
    }
  },
)

export const getDuckCampaignDays = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<CampaignDay>> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      if (!tenantId) return []
      const { listAllCampaignDays } = await import('./analytics.duckdb')
      const rows = await listAllCampaignDays(tenantId)
      return rows.map((r) => ({
        campaign_id: r.campaign_id,
        date: typeof r.day_date === 'string' ? r.day_date.substring(0, 10) : String(r.day_date).substring(0, 10),
        day_num: r.day_num,
        theme: r.theme,
        vehicle: r.vehicle ?? undefined,
        headline: r.headline ?? undefined,
        subheadline: r.subheadline ?? undefined,
        caption: r.caption ?? undefined,
        hashtags: r.hashtags ?? undefined,
        cta: r.cta ?? undefined,
        offer: r.offer ?? undefined,
        content_status: (r.content_status as ContentStatus) ?? 'pending',
        poster_url: r.poster_url ?? undefined,
        video_url: r.video_url ?? undefined,
      }))
    } catch {
      return []
    }
  },
)

// Direct post lookup by campaign_id — works for DuckDB-backed campaigns
// because it skips the Supabase campaigns table entirely.
export const getCampaignPosts = createServerFn({ method: 'GET' })
  .validator((d: { campaign_id: string }) => d)
  .handler(async ({ data }): Promise<Array<CampaignPost>> => {
    const supabase = getSupabaseServerClient()
    const { data: posts } = await supabase
      .from('campaign_posts')
      .select('*')
      .eq('campaign_id', data.campaign_id)
      .order('created_at', { ascending: false })
    return (posts ?? []) as Array<CampaignPost>
  })

export const getCampaign = createServerFn({ method: 'GET' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }): Promise<{ campaign: Campaign; posts: Array<CampaignPost>; scorecard: CampaignScorecard | null } | null> => {
    const supabase = getSupabaseServerClient()
    const { data: campaign } = await supabase.from('campaigns').select('*').eq('id', data.id).single()
    if (!campaign) return null
    const { data: posts } = await supabase.from('campaign_posts').select('*').eq('campaign_id', data.id).order('created_at', { ascending: false })
    const { data: ins } = await supabase.from('campaign_insights').select('*').eq('campaign_id', data.id).order('captured_at', { ascending: false }).limit(1).maybeSingle()
    return {
      campaign,
      posts: (posts ?? []) as Array<CampaignPost>,
      scorecard: ins ? ({ ...ins, campaign_name: campaign.name } as CampaignScorecard) : null,
    }
  })

export const getContentCalendar = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<CampaignPost>> => {
    const supabase = getSupabaseServerClient()
    const { data } = await supabase
      .from('campaign_posts')
      .select('*, campaign:campaigns(name)')
      .not('scheduled_at', 'is', null)
      .order('scheduled_at', { ascending: true })
    return (data ?? []).map((r: any) => {
      const { campaign, ...rest } = r
      return { ...rest, campaign_name: campaign?.name ?? null }
    })
  },
)

export const getApprovalQueue = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<CampaignPost>> => {
    const supabase = getSupabaseServerClient()
    const { data } = await supabase
      .from('campaign_posts')
      .select('*, campaign:campaigns(name)')
      .eq('status', 'pending_approval')
      .order('created_at', { ascending: true })
    return (data ?? []).map((r: any) => {
      const { campaign, ...rest } = r
      return { ...rest, campaign_name: campaign?.name ?? null }
    })
  },
)

export const getCampaignScorecard = createServerFn({ method: 'GET' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }): Promise<CampaignScorecard | null> => {
    const supabase = getSupabaseServerClient()
    const { data: ins } = await supabase.from('campaign_insights').select('*').eq('campaign_id', data.id).order('captured_at', { ascending: false }).limit(1).maybeSingle()
    if (!ins) return null
    const { data: c } = await supabase.from('campaigns').select('name').eq('id', data.id).single()
    return { ...ins, campaign_name: c?.name ?? 'Campaign' } as CampaignScorecard
  })

// =====================================================================
// AGENT 8 — Marketing Copilot (basic): rule-based NL recommendation.
// =====================================================================
export const marketingCopilot = createServerFn({ method: 'GET' })
  .validator((d: { question: string }) => d)
  .handler(async ({ data }): Promise<{ answer: string }> => {
    const supabase = getSupabaseServerClient()
    const { data: ins } = await supabase
      .from('campaign_insights')
      .select('campaign_id, leads_generated, conversion_rate, cost_per_lead, campaigns(name)')
      .order('leads_generated', { ascending: false })
    const rows = (ins ?? []) as any[]
    const q = data.question.toLowerCase()
    if (rows.length === 0) return { answer: 'No campaign performance data yet. Launch a campaign to see recommendations.' }
    const best = rows[0]
    const name = best.campaigns?.name ?? 'your top campaign'
    if (q.includes('best') || q.includes('perform')) {
      return { answer: `“${name}” performed best — ${best.leads_generated} leads at a ${Number(best.conversion_rate)}% conversion rate and ₹${best.cost_per_lead} cost per lead.` }
    }
    if (q.includes('next') || q.includes('should')) {
      return { answer: `Run a Magnite-focused festive campaign next — it’s your highest-intent vehicle. Mirror the structure of “${name}”, which delivered your best cost per lead.` }
    }
    if (q.includes('vehicle') || q.includes('promote')) {
      return { answer: 'Promote the Magnite (compact SUV) — it drives the most leads — and bundle the X-Trail for the premium SUV segment.' }
    }
    return { answer: `Your strongest campaign is “${name}” (${best.leads_generated} leads). Double down on that vehicle and festive timing.` }
  })

// =====================================================================
// Mutations — AGENTS 3,4,5,6 (Content / Poster / Compliance / Publishing)
// =====================================================================
export const createCampaign = createServerFn({ method: 'POST' })
  .validator((d: { name: string; theme?: string; objective?: string; channels?: Array<string>; start_date?: string; end_date?: string; budget?: number; color?: string; campaign_hashtags?: Array<string> }) => d)
  .handler(async ({ data }) => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { randomUUID } = await import('node:crypto')
    const id = randomUUID()
    const { upsertCampaign } = await import('./analytics.duckdb')
    await upsertCampaign({
      campaign_id: id, tenant_id: tenantId, name: data.name,
      objective: data.objective ?? 'awareness', status: 'draft',
      start_date: data.start_date ?? null, end_date: data.end_date ?? null,
      post_count: 0, published_count: 0, channels: data.channels ?? [],
      theme: data.theme ?? null, campaign_color: data.color ?? null,
      campaign_hashtags: data.campaign_hashtags ?? [],
      posting_time: null,
      vehicle: null,
      goal: null,
    })
    const campaign: CampaignSummary = {
      id, tenant_id: tenantId, location_id: null, name: data.name,
      theme: data.theme ?? null, objective: (data.objective ?? 'awareness') as CampaignObjective,
      status: 'draft', channels: data.channels ?? [],
      start_date: data.start_date ?? null, end_date: data.end_date ?? null,
      budget: data.budget ?? null, color: data.color ?? null,
      campaign_hashtags: data.campaign_hashtags ?? [],
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      postCount: 0, publishedCount: 0,
    }
    return { ok: true as const, campaign }
  })

export const deleteCampaignById = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { deleteCampaign } = await import('./analytics.duckdb')
    await deleteCampaign(data.id, tenantId)
    return { ok: true as const }
  })

// AGENT 3 — Content Generation: proxies to FastAPI /marketing/content/generate.
export const generateContent = createServerFn({ method: 'POST' })
  .validator((d: { campaign_id?: string; channel: PostChannel; vehicle: string; offer?: string; objective?: string; theme?: string }) => d)
  .handler(async ({ data }) => {
    const supabase = getSupabaseServerClient()
    const { tenantId, userId } = await authCtx(supabase)

    const theme = data.theme ?? 'New Arrival'
    let ai: { headline?: string; subheadline?: string; caption?: string; hashtags?: string[]; cta?: string } | null = null
    try {
      const res = await fetch(`${FASTAPI_URL}/marketing/content/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vehicle: data.vehicle, channel: data.channel, theme, offer: data.offer ?? null, objective: data.objective ?? null }),
      })
      if (res.ok) ai = await res.json()
    } catch { /* fall through to templates */ }

    const offerLine = data.offer ? ` ${data.offer}.` : ''
    const headline    = ai?.headline    ?? `Drive the Nissan ${data.vehicle}`
    const subheadline = ai?.subheadline ?? `Experience ${theme} today`
    const caption     = ai?.caption     ?? `🚗 The Nissan ${data.vehicle} is here.${offerLine} ${theme} — book your test drive today.`
    const hashtags    = ai?.hashtags    ?? ['#Nissan', `#Nissan${data.vehicle.replace(/\s+/g, '')}`, '#TestDrive', '#DriveNissan']
    const cta         = ai?.cta         ?? (data.objective === 'lead_gen' ? 'Book a Test Drive' : data.objective === 'offer' ? 'Claim This Offer' : 'Enquire Now')

    const { randomUUID } = await import('node:crypto')
    const postId = randomUUID()
    const { insertCampaignPost } = await import('./analytics.duckdb')
    await insertCampaignPost({
      post_id: postId,
      tenant_id: tenantId,
      campaign_id: data.campaign_id ?? null,
      title: headline,
      headline,
      subheadline,
      caption,
      cta,
      hashtags,
      channel: data.channel,
      status: 'draft',
      compliance: 'unchecked',
      vehicle: data.vehicle,
      offer: data.offer ?? null,
      created_by: userId,
    })
    return { ok: true as const, id: postId, headline, subheadline, caption, hashtags, cta }
  })

// AGENT 5 — Brand Compliance (basic rule checks).
export const runCompliance = createServerFn({ method: 'POST' })
  .validator((d: { post_id: string }) => d)
  .handler(async ({ data }) => {
    const supabase = getSupabaseServerClient()
    const { data: post } = await supabase.from('campaign_posts').select('caption, hashtags, offer').eq('id', data.post_id).single()
    const flags: Array<string> = []
    const caption = post?.caption ?? ''
    const tags = (post?.hashtags ?? []) as Array<string>
    if (!/nissan/i.test(caption) && !tags.some((t) => /nissan/i.test(t))) flags.push('Missing Nissan branding')
    if (caption.length > 280) flags.push('Caption too long for the channel')
    const compliance = flags.length ? 'flagged' : 'approved'
    await supabase.from('campaign_posts').update({ compliance, updated_at: new Date().toISOString() }).eq('id', data.post_id)
    return { ok: true as const, compliance, flags }
  })

async function setStatus(post_id: string, status: PostStatus, extra: Record<string, unknown> = {}) {
  const supabase = getSupabaseServerClient()
  await authCtx(supabase)
  await supabase.from('campaign_posts').update({ status, updated_at: new Date().toISOString(), ...extra }).eq('id', post_id)
  return { ok: true as const, status }
}

export const submitForApproval = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }) => setStatus(data.id, 'pending_approval'))

export const approvePost = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    const supabase = getSupabaseServerClient()
    const { userId } = await authCtx(supabase)
    return setStatus(data.id, 'approved', { approved_by: userId })
  })

export const rejectPost = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }) => setStatus(data.id, 'rejected'))

export const requestChangesPost = createServerFn({ method: 'POST' })
  .validator((d: { id: string; feedback?: string }) => d)
  .handler(async ({ data }) => setStatus(data.id, 'draft'))

export const schedulePost = createServerFn({ method: 'POST' })
  .validator((d: { id: string; scheduled_at: string }) => d)
  .handler(async ({ data }) => setStatus(data.id, 'scheduled', { scheduled_at: data.scheduled_at }))

// AGENT 6 — Publishing (MOCKED): marks published, no real channel push.
export const publishPost = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }) => setStatus(data.id, 'published', { published_at: new Date().toISOString() }))

export const getPublishingQueue = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<CampaignPost>> => {
    const supabase = getSupabaseServerClient()
    const { data } = await supabase
      .from('campaign_posts')
      .select('*, campaign:campaigns(name)')
      .in('status', ['approved', 'scheduled'])
      .order('created_at', { ascending: true })
    return (data ?? []).map((r: any) => {
      const { campaign, ...rest } = r
      return { ...rest, campaign_name: campaign?.name ?? null }
    })
  },
)

export const getPublishedLog = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<CampaignPost>> => {
    const supabase = getSupabaseServerClient()
    const { data } = await supabase
      .from('campaign_posts')
      .select('*, campaign:campaigns(name)')
      .eq('status', 'published')
      .order('published_at', { ascending: false })
      .limit(50)
    return (data ?? []).map((r: any) => {
      const { campaign, ...rest } = r
      return { ...rest, campaign_name: campaign?.name ?? null }
    })
  },
)

// =====================================================================
// Media Library — Supabase Postgres (marketing_assets table + Storage)
// =====================================================================

async function queryAssets(
  supabase: ReturnType<typeof getSupabaseServerClient>,
  tenantId: string,
  filters: { asset_type?: string; vehicle?: string; search?: string; trashed?: boolean; campaign_selected?: boolean },
): Promise<Array<MediaAsset>> {
  let query = supabase
    .from('marketing_assets')
    .select('*')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false })
  // Trashed rows stay in the table until purged, so every listing has to pick a side.
  query = filters.trashed ? query.not('deleted_at', 'is', null) : query.is('deleted_at', null)
  if (filters.asset_type) query = query.eq('asset_type', filters.asset_type)
  if (filters.vehicle) query = query.eq('vehicle', filters.vehicle)
  // Escape LIKE wildcards so a literal % or _ (or \) typed in the search box
  // matches literally instead of acting as a pattern. Postgres ILIKE uses \ as
  // its default escape char; the wrapping %…% stay as the actual wildcards.
  if (filters.search) {
    const term = filters.search.replace(/[\\%_]/g, (c) => `\\${c}`)
    query = query.ilike('name', `%${term}%`)
  }
  // Only `true` narrows. campaign_selected is nullable, so testing equality
  // against false would silently drop every row that has never been picked.
  if (filters.campaign_selected) query = query.eq('campaign_selected', true)
  const { data, error } = await query
  // Raw PostgREST text names tables, constraints and RLS policies, and these
  // messages are rendered verbatim in the UI — log the detail, return a stable
  // user-facing string. Same pattern as uploadAsset. See S4.
  if (error) {
    console.error('[marketing] listAssets failed', error)
    throw new Error('Could not load assets — please try again.')
  }
  return (data ?? []) as Array<MediaAsset>
}

export const getMediaAssets = createServerFn({ method: 'GET' })
  .validator((d: { asset_type?: string; vehicle?: string; search?: string; trashed?: boolean; campaign_selected?: boolean } | undefined) => d ?? {})
  .handler(async ({ data }): Promise<Array<MediaAsset>> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    return queryAssets(supabase, tenantId, data)
  })

// Trash / restore. Trashed assets are also dropped from the campaign selection so
// a deleted car can't keep showing up in generated posters.
export const setAssetTrashed = createServerFn({ method: 'POST' })
  .validator((d: { assetIds: Array<string>; trashed: boolean }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { error } = await supabase
      .from('marketing_assets')
      .update(
        data.trashed
          ? { deleted_at: new Date().toISOString(), campaign_selected: false, campaign_selected_at: null }
          : { deleted_at: null },
      )
      .in('id', data.assetIds)
      .eq('tenant_id', tenantId)
    if (error) {
      console.error('[marketing] trash update failed', error)
      throw new Error('Could not update trash — please try again.')
    }
    return { ok: true }
  })

// Upload limits. This is the enforcement point — the media-library client checks
// the same two values first, but only so the user gets immediate feedback.
// The ext also picks the stored Content-Type, so an unknown ext used to be stored
// as image/jpeg: a video or PDF went into a public bucket mislabelled as an image.
// SVG is excluded deliberately — it is an active document, not a picture.
const UPLOAD_CONTENT_TYPE: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
}
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024

export const uploadAsset = createServerFn({ method: 'POST' })
  .validator((d: {
    file_b64: string; filename: string; name: string
    asset_type: 'vehicle' | 'logo' | 'background' | 'brand_asset'
    vehicle?: string; sub_category?: string; file_size?: number
  }) => d)
  .handler(async ({ data }): Promise<MediaAsset> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { randomUUID } = await import('node:crypto')
    const ext = (data.filename.split('.').pop() ?? '').toLowerCase()
    const contentType = UPLOAD_CONTENT_TYPE[ext]
    if (!contentType) throw new Error('Unsupported file type — upload a PNG, JPG, WEBP or GIF image.')
    const bytes = Buffer.from(data.file_b64, 'base64')
    if (bytes.length > MAX_UPLOAD_BYTES) throw new Error('File is too large — the limit is 15MB.')

    const objectPath = `${tenantId}/${randomUUID()}.${ext}`
    const { error: upErr } = await supabase.storage
      .from('media')
      .upload(objectPath, bytes, { contentType, upsert: false })
    // AssetUploadDialog renders err.message verbatim, so the Supabase/Postgres text
    // (bucket, table, constraint and policy names) stays server-side.
    if (upErr) {
      console.error('[marketing] asset storage upload failed', upErr)
      throw new Error('Upload failed — please try again.')
    }
    const fileUrl = supabase.storage.from('media').getPublicUrl(objectPath).data.publicUrl

    const { data: row, error: insErr } = await supabase
      .from('marketing_assets')
      .insert({
        id: randomUUID(), tenant_id: tenantId, name: data.name,
        asset_type: data.asset_type, vehicle: data.vehicle ?? null,
        sub_category: data.sub_category ?? null,
        file_url: fileUrl, file_size: data.file_size ?? bytes.length,
      })
      .select('*')
      .single()
    if (insErr) {
      console.error('[marketing] asset row insert failed', insErr)
      throw new Error('Could not save the asset — please try again.')
    }
    return row as MediaAsset
  })

export const deleteAsset = createServerFn({ method: 'POST' })
  .validator((d: { assetId: string; file_url: string }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    // Delete the DB row first (tenant-scoped) and read back its own file_url, so
    // the Storage object path is derived from OUR record — never the client-supplied
    // data.file_url, which a caller could point at another tenant's object. No
    // .single(): a delete matching zero rows returns [] (idempotent), not an error.
    const { data: rows, error } = await supabase
      .from('marketing_assets')
      .delete()
      .eq('id', data.assetId)
      .eq('tenant_id', tenantId)
      .select('file_url')
    if (error) {
      console.error('[marketing] asset delete failed', error)
      throw new Error('Could not delete the asset — please try again.')
    }
    // Remove the underlying Storage object (best-effort; the row removal above is
    // the source of truth). File URLs are of the form
    // .../object/public/media/<objectPath>.
    const fileUrl = rows.length > 0 ? (rows[0].file_url as string | undefined) : undefined
    if (fileUrl) {
      try {
        const marker = '/media/'
        const idx = fileUrl.indexOf(marker)
        if (idx !== -1) {
          await supabase.storage.from('media').remove([fileUrl.slice(idx + marker.length)])
        }
      } catch {
        /* best-effort */
      }
    }
    return { ok: true }
  })

// Toggle whether an asset is picked for the campaign planner. Tenant-shared,
// durable. campaign_selected_at stamps pick order (first logo → poster top-left).
export const setAssetCampaignSelected = createServerFn({ method: 'POST' })
  .validator((d: { assetId: string; selected: boolean }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { error } = await supabase
      .from('marketing_assets')
      .update({
        campaign_selected: data.selected,
        campaign_selected_at: data.selected ? new Date().toISOString() : null,
      })
      .eq('id', data.assetId)
      .eq('tenant_id', tenantId)
    if (error) {
      console.error('[marketing] campaign selection update failed', error)
      throw new Error('Could not update the selection — please try again.')
    }
    return { ok: true }
  })

export const getAssets = createServerFn({ method: 'GET' })
  .validator((d: { vehicle?: string; asset_type?: string } | undefined) => d ?? {})
  .handler(async ({ data }): Promise<Array<MediaAsset>> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    return queryAssets(supabase, tenantId, data)
  })

// =====================================================================
// Connected Channels — OAuth integration for Instagram, Facebook, etc.
// =====================================================================
const MOCK_CHANNEL_STATUS: Array<ChannelConnection> = [
  { channel: 'instagram', status: 'disconnected', handle: null, last_sync: null },
  { channel: 'facebook', status: 'disconnected', handle: null, last_sync: null },
  { channel: 'google_business', status: 'disconnected', handle: null, last_sync: null },
  { channel: 'whatsapp', status: 'disconnected', handle: null, last_sync: null },
  { channel: 'linkedin', status: 'disconnected', handle: null, last_sync: null },
  { channel: 'x', status: 'disconnected', handle: null, last_sync: null },
  { channel: 'youtube', status: 'disconnected', handle: null, last_sync: null },
  { channel: 'telegram', status: 'disconnected', handle: null, last_sync: null },
  { channel: 'threads', status: 'disconnected', handle: null, last_sync: null },
]

/**
 * Fetch channel connection status from Supabase.
 * Maps database records to ChannelConnection format.
 */
export const getChannelStatus = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<ChannelConnection>> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)

      // Connections are persisted by the FastAPI backend in a local store
      // (no cloud Supabase needed for the connected-channels feature).
      const response = await fetch(`${FASTAPI_URL}/api/channels?tenant_id=${tenantId}`)
      if (!response.ok) {
        console.error('[getChannelStatus] backend error:', response.statusText)
        return MOCK_CHANNEL_STATUS
      }
      const connections = (await response.json()) as Array<ChannelConnection>
      return Array.isArray(connections) && connections.length > 0
        ? connections
        : MOCK_CHANNEL_STATUS
    } catch (e) {
      console.error('[getChannelStatus] Error (is the API on :8000?):', e)
      return MOCK_CHANNEL_STATUS
    }
  },
)

export const getInstagramConnectUrl = createServerFn({ method: 'GET' }).handler(
  async (): Promise<string> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    // Uses the /auth/instagram/login flow which returns full JSON payload
    // (facebook_user_id, page_id, instagram_business_account_id, access_token)
    // and stores it in localStorage via the callback HTML page.
    return `${FASTAPI_URL}/auth/instagram/login?tenant_id=${tenantId}`
  },
)

/**
 * Disconnect Instagram channel.
 */
export const disconnectInstagram = createServerFn({ method: 'POST' })
  .validator((d: { channel_id: string }) => d)
  .handler(async ({ data }): Promise<{ status: string; message: string }> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)

      // Call FastAPI endpoint to disconnect
      const response = await fetch(`${FASTAPI_URL}/api/instagram/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenant_id: tenantId,
          channel_id: data.channel_id,
        }),
      })

      if (!response.ok) {
        throw new Error(`Disconnect failed: ${response.statusText}`)
      }

      const result = await response.json()
      return result as { status: string; message: string }
    } catch (e) {
      console.error('[disconnectInstagram] Error:', e)
      throw new Error('Could not disconnect Instagram — please try again.')
    }
  },
)

export const syncChannelConnection = createServerFn({ method: 'POST' })
  .validator((d: { channel: string }) => d)
  .handler(async ({ data }): Promise<{ status: string; last_sync: string }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    // YouTube has no separate /sync endpoint — the caller (channels.tsx) uses
    // getYouTubeStatus() directly for that channel instead of this function,
    // since Google tokens don't need a manual resync trigger the way LinkedIn's does.
    const endpoint = data.channel === 'linkedin'
      ? `${FASTAPI_URL}/api/linkedin/sync`
      : `${FASTAPI_URL}/api/instagram/sync`
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: tenantId }),
    })
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as Record<string, string>
      throw new Error(body['detail'] ?? `Sync failed: ${response.statusText}`)
    }
    return response.json() as Promise<{ status: string; last_sync: string }>
  })

export const getLinkedInConnectUrl = createServerFn({ method: 'GET' }).handler(
  async (): Promise<string> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    return `${FASTAPI_URL}/auth/linkedin/login?tenant_id=${tenantId}`
  },
)

/**
 * Check LinkedIn connection + validate the stored token live.
 * Drives the "check before OAuth" flow: returns state + profile.
 */
export const getLinkedInProfile = createServerFn({ method: 'GET' }).handler(
  async (): Promise<LinkedInProfileResult> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const response = await fetch(`${FASTAPI_URL}/api/linkedin/profile?tenant_id=${tenantId}`)
      if (!response.ok) {
        return { state: 'error', profile: null }
      }
      return (await response.json()) as LinkedInProfileResult
    } catch (e) {
      console.error('[getLinkedInProfile] Error (is the API on :8000?):', e)
      return { state: 'error', profile: null }
    }
  },
)

export const disconnectLinkedIn = createServerFn({ method: 'POST' }).handler(
  async (): Promise<{ status: string; message: string }> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const response = await fetch(`${FASTAPI_URL}/api/linkedin/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenant_id: tenantId }),
      })
      if (!response.ok) {
        throw new Error(`Disconnect failed: ${response.statusText}`)
      }
      return response.json() as Promise<{ status: string; message: string }>
    } catch (e) {
      throw new Error('Could not disconnect LinkedIn — please try again.')
    }
  },
)

// ── YouTube (Google OAuth + Data API v3) ──────────────────────────────────

export const getYouTubeConnectUrl = createServerFn({ method: 'GET' }).handler(
  async (): Promise<string> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    return `${FASTAPI_URL}/api/youtube/connect?tenant_id=${tenantId}`
  },
)

export const getYouTubeStatus = createServerFn({ method: 'GET' }).handler(
  async (): Promise<YouTubeStatus> => {
    const empty: YouTubeStatus = { connected: false, handle: null, last_sync: null, channel_id: null, channel_name: null }
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const response = await fetch(`${FASTAPI_URL}/api/youtube/status?tenant_id=${tenantId}`)
      if (!response.ok) return empty
      return (await response.json()) as YouTubeStatus
    } catch (e) {
      console.error('[getYouTubeStatus] Error (is the API on :8000?):', e)
      return empty
    }
  },
)

export const disconnectYouTube = createServerFn({ method: 'POST' }).handler(
  async (): Promise<{ status: string; message: string }> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const response = await fetch(`${FASTAPI_URL}/api/youtube/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenant_id: tenantId }),
      })
      if (!response.ok) {
        throw new Error(`Disconnect failed: ${response.statusText}`)
      }
      return response.json() as Promise<{ status: string; message: string }>
    } catch (e) {
      throw new Error('Could not disconnect YouTube — please try again.')
    }
  },
)

export const getFacebookConnectUrl = createServerFn({ method: 'GET' }).handler(
  async (): Promise<string> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    return `${FASTAPI_URL}/api/facebook/connect?tenant_id=${tenantId}`
  },
)

export const disconnectFacebook = createServerFn({ method: 'POST' }).handler(
  async (): Promise<{ status: string; message: string }> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const response = await fetch(`${FASTAPI_URL}/api/facebook/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenant_id: tenantId }),
      })
      if (!response.ok) {
        throw new Error(`Disconnect failed: ${response.statusText}`)
      }
      return response.json() as Promise<{ status: string; message: string }>
    } catch (e) {
      throw new Error('Could not disconnect Facebook — please try again.')
    }
  },
)

// WhatsApp Business — manual-credential connect (no OAuth). Validates the creds
// against Meta Graph server-side, then persists to channel_store.
export const connectWhatsApp = createServerFn({ method: 'POST' })
  .validator((d: { phone_number_id: string; access_token: string; display_name?: string }) => d)
  .handler(async ({ data }): Promise<{ status: string; handle: string | null; verified_name: string | null }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const response = await fetch(`${FASTAPI_URL}/api/whatsapp-channel/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: tenantId, ...data }),
    })
    if (!response.ok) {
      const err = await response.json().catch(() => ({}))
      throw new Error((err as { detail?: string }).detail ?? `Connect failed: ${response.statusText}`)
    }
    return response.json()
  })

export const disconnectWhatsApp = createServerFn({ method: 'POST' }).handler(
  async (): Promise<{ status: string; message: string }> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const response = await fetch(`${FASTAPI_URL}/api/whatsapp-channel/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenant_id: tenantId }),
      })
      if (!response.ok) {
        throw new Error(`Disconnect failed: ${response.statusText}`)
      }
      return response.json() as Promise<{ status: string; message: string }>
    } catch (e) {
      throw new Error('Could not disconnect WhatsApp — please try again.')
    }
  },
)

// The server-side tenant context (authCtx) isn't reachable from a plain browser
// fetch, and YouTube's video upload needs a direct browser → FastAPI multipart
// request (same reasoning as uploadCallRecording in lib/calls.ts — streams the
// file straight through instead of buffering it in a Node server function).
// This exposes the caller's tenantId once so the client can supply it.
export const getCurrentTenantId = createServerFn({ method: 'GET' }).handler(
  async (): Promise<string | null> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    return tenantId ?? null
  },
)

// Direct browser → FastAPI multipart upload (CORS allows :3000, same pattern as
// uploadCallRecording). Returns the published video's id + URL.
export async function publishYouTubeVideo(
  tenantId: string,
  file: File,
  fields: { title: string; description?: string; tags?: string; privacy_status?: string },
): Promise<{ status: string; video_id?: string; video_url?: string; error?: string }> {
  const form = new FormData()
  form.append('tenant_id', tenantId)
  form.append('title', fields.title)
  form.append('description', fields.description ?? '')
  form.append('tags', fields.tags ?? '')
  form.append('privacy_status', fields.privacy_status ?? 'private')
  form.append('video', file)
  const res = await fetch(`${FASTAPI_URL}/api/youtube/publish`, { method: 'POST', body: form })
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { detail?: string }
    throw new Error(err.detail ?? `Publish failed: ${res.status}`)
  }
  return res.json() as Promise<{ status: string; video_id?: string; video_url?: string; error?: string }>
}

/**
 * Publish a creative to every connected channel (LinkedIn real; IG/FB graceful).
 * Returns a per-platform status map. One platform's failure does not block others.
 */
export const publishToConnectedChannels = createServerFn({ method: 'POST' })
  .validator((d: {
    caption: string
    image_url?: string
    image_base64?: string
    title?: string
    description?: string
    platforms?: Array<string>
    video_url?: string
    privacy_status?: string
  }) => d)
  .handler(async ({ data }): Promise<PublishResult> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const response = await fetch(`${FASTAPI_URL}/api/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: tenantId, ...data }),
    })
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as Record<string, string>
      throw new Error(body['detail'] ?? `Publish failed: ${response.statusText}`)
    }
    return (await response.json()) as PublishResult
  })

/**
 * Publish an approved group (a campaign = all its days, or one event) to the
 * caller's CONNECTED social channels via the FastAPI fan-out, then flip the
 * DuckDB publish status so the Publishing queue reflects it.
 *
 * - Loads the group's posts from the DuckDB publishing store.
 * - For each post, POST /api/publish with the selected platforms. The backend
 *   re-validates each channel's connection and skips disconnected ones, so a
 *   disconnected channel is never actually pushed to.
 * - Aggregates a per-channel success/skipped/error tally across all posts.
 * One platform failing never blocks the others or the status flip.
 */
export const publishGroupToConnected = createServerFn({ method: 'POST' })
  .validator((d: { kind: 'campaign' | 'event'; group_id: string; platforms: Array<string> }) => d)
  .handler(async ({ data }): Promise<{
    perChannel: Record<string, { success: number; skipped: number; error: number; message: string | null }>
    postCount: number
  }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)

    const { listPublishingDb, publishCampaignDb, publishEventDb } = await import('./analytics.duckdb')
    const all = await listPublishingDb(tenantId)
    const posts = all.filter((r) => r.kind === data.kind && r.group_id === data.group_id)

    const perChannel: Record<string, { success: number; skipped: number; error: number; message: string | null }> = {}
    const bump = (plat: string, key: 'success' | 'skipped' | 'error', msg?: string | null) => {
      perChannel[plat] ??= { success: 0, skipped: 0, error: 0, message: null }
      perChannel[plat][key] += 1
      // Keep the first error message / skip reason surfaced for this channel.
      if (!perChannel[plat].message && msg && key !== 'success') perChannel[plat].message = msg
    }

    for (const p of posts) {
      const poster = p.poster_url ?? null
      const body: Record<string, unknown> = {
        tenant_id: tenantId,
        caption: [p.caption, (p.hashtags ?? []).join(' ')].filter(Boolean).join('\n\n'),
        title: p.headline ?? p.theme ?? '',
        description: p.subheadline ?? '',
        platforms: data.platforms,
      }
      // Gemini posters are data: URLs (the backend can't fetch those) — send
      // them inline as base64; backend-hosted http(s) URLs go through image_url.
      if (poster?.startsWith('data:')) body['image_base64'] = poster
      else if (poster) body['image_url'] = poster
      // YouTube's videos.insert needs an actual file — resolved server-side
      // from this URL (see app/routers/publish.py's _local_video_path).
      if (p.video_url) body['video_url'] = p.video_url

      try {
        const res = await fetch(`${FASTAPI_URL}/api/publish`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!res.ok) {
          // The raw body can carry FastAPI tracebacks, file paths and Supabase
          // text, and this string is rendered verbatim in the publish banner —
          // log it, surface the status code only. See S4.
          const detail = await res.text().catch(() => res.statusText)
          console.error('[marketing] publish API error', res.status, detail)
          for (const plat of data.platforms) {
            bump(plat, 'error', `Publish failed (${res.status}) — please try again.`)
          }
          continue
        }
        const json = (await res.json()) as PublishResult
        for (const [plat, r] of Object.entries(json)) {
          const key = r.status === 'success' ? 'success' : r.status === 'error' ? 'error' : 'skipped'
          bump(plat, key, r.error ?? r.reason ?? null)
        }
      } catch (e) {
        // e.message here is transport-level (e.g. "ECONNREFUSED 127.0.0.1:8000")
        // and leaks the internal backend host/port to the browser.
        console.error('[marketing] publish API unreachable', e)
        for (const plat of data.platforms) {
          bump(plat, 'error', 'Could not reach the publish service — please try again.')
        }
      }
    }

    // Collapse the per-post tally into one PublishPlatformResult per channel, so
    // the queue and the notification bell can read a real outcome for a manual
    // publish (previously only the scheduled auto-publisher wrote this).
    // A channel with ANY error reads as error — a partial push is not a success.
    const channelStatus: PublishResult = {}
    for (const [channel, t] of Object.entries(perChannel)) {
      const status = t.error > 0 ? 'error' : t.success > 0 ? 'success' : 'skipped'
      channelStatus[channel] = {
        status,
        ...(status === 'error'
          ? { error: t.message ?? `${t.error}/${t.success + t.skipped + t.error} posts failed` }
          : {}),
        ...(status === 'skipped' && t.message ? { reason: t.message } : {}),
      }
    }
    const encoded = Object.keys(channelStatus).length > 0 ? JSON.stringify(channelStatus) : undefined

    // Move the group into the Published column regardless of per-channel outcome
    // (preserves the existing publishCampaign/publishEvent queue behaviour).
    if (data.kind === 'campaign') await publishCampaignDb(data.group_id, tenantId, encoded)
    else await publishEventDb(data.group_id, tenantId, encoded)

    return { perChannel, postCount: posts.length }
  })

// =====================================================================
// =====================================================================
// Campaign Planner Agent
// =====================================================================

const GOAL_TO_OBJECTIVE: Record<string, CampaignObjective> = {
  'Lead Generation': 'lead_gen',
  'Test Drive Booking': 'lead_gen',
  'Brand Awareness': 'awareness',
  'Sales Promotion': 'offer',
  'Service Promotion': 'awareness',
  'Customer Retention': 'awareness',
}

export const generateCampaignPlan = createServerFn({ method: 'POST' })
  .validator((d: CampaignPlanInput) => d)
  .handler(async ({ data }): Promise<CampaignPlanResult> => {
    const res = await fetch(`${FASTAPI_URL}/marketing/campaigns/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        campaign_name: data.campaign_name,
        campaign_type: data.campaign_type,
        vehicles: data.vehicles ?? [],
        goal: data.goal,
        start_date: data.start_date,
        end_date: data.end_date,
        posting_time: data.posting_time ?? null,
        notes: data.notes ?? null,
        selected_assets:
          data.selected_assets?.map((a) => ({
            vehicle: a.vehicle,
            asset_id: a.asset_id,
            file_url: a.file_url ?? null,
          })) ?? [],
      }),
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText)
      throw new Error(`[FastAPI] campaign plan failed: ${res.status} ${errText}`)
    }
    const json = (await res.json()) as {
      days: Array<{
        day_num: number
        date: string
        theme: string
        vehicle?: string | null
        asset_id?: string | null
      }>
    }
    return {
      campaign_name: data.campaign_name,
      campaign_type: data.campaign_type,
      vehicles: data.vehicles,
      goal: data.goal,
      start_date: data.start_date,
      end_date: data.end_date,
      posting_time: data.posting_time,
      campaign_color: data.campaign_color ?? null,
      selected_assets: data.selected_assets ?? [],
      selected_logo: data.selected_logo ?? null,
      selected_logo_2: data.selected_logo_2 ?? null,
      days: json.days.map((d) => ({
        date: d.date,
        day_num: d.day_num,
        theme: d.theme,
        vehicle: d.vehicle ?? undefined,
      })),
    }
  })

export const createCampaignFromPlan = createServerFn({ method: 'POST' })
  .validator((d: CampaignPlanResult) => d)
  .handler(async ({ data }): Promise<{ ok: true; campaign_id: string; day_count: number }> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      const { randomUUID } = await import('node:crypto')
      const campaignId = randomUUID()
      const { upsertCampaign, upsertCampaignDays } = await import('./analytics.duckdb')
      const vehicleList = data.selected_assets?.length
        ? [...new Set(data.selected_assets.map((a) => a.vehicle))]
        : (data.vehicles ?? [])
      await upsertCampaign({
        campaign_id: campaignId,
        tenant_id: tenantId,
        name: data.campaign_name,
        objective: GOAL_TO_OBJECTIVE[data.goal] ?? 'awareness',
        status: 'draft',
        start_date: data.start_date ?? null,
        end_date: data.end_date ?? null,
        post_count: data.days.length,
        published_count: 0,
        channels: [],
        theme: null,
        campaign_color: data.campaign_color ?? null,
        campaign_hashtags: [],
        posting_time: data.posting_time ?? null,
        vehicle: vehicleList.join(',') || null,
        goal: data.goal ?? null,
        selected_assets: data.selected_assets?.length
          ? JSON.stringify(data.selected_assets)
          : null,
        selected_logo: data.selected_logo
          ? JSON.stringify(data.selected_logo)
          : null,
        selected_logo_2: data.selected_logo_2
          ? JSON.stringify(data.selected_logo_2)
          : null,
      })
      if (data.days.length > 0) {
        await upsertCampaignDays(data.days.map((d2) => ({
          campaign_id: campaignId,
          tenant_id: tenantId,
          day_date: d2.date,
          day_num: Number(d2.day_num),
          theme: String(d2.theme),
          vehicle: d2.vehicle ?? null,
        })))

        // Batch-generate post content for every day in one move, then persist
        // it onto each campaign_day. Wizard waits for this to finish.
        const { updateDayContent } = await import('./analytics.duckdb')
        const content = await fetchBatchContent(
          { campaign_name: data.campaign_name, goal: data.goal, vehicles: vehicleList },
          data.days.map((d2, i) => ({
            idx: i,
            date: d2.date,
            theme: d2.theme,
            vehicle: d2.vehicle ?? null,
          })),
        )
        for (let i = 0; i < content.length; i++) {
          const c = content[i]
          const day = data.days[i]
          if (!c || !day) continue
          await updateDayContent(campaignId, tenantId, day.date, {
            headline: c.headline,
            subheadline: c.subheadline,
            caption: c.caption,
            hashtags: c.hashtags,
            cta: c.cta,
            content_status: 'generated',
          })
        }
      }
      return { ok: true, campaign_id: campaignId, day_count: data.days.length }
    } catch (e) {
      console.error('[createCampaignFromPlan] failed:', e)
      throw e
    }
  })

// =====================================================================
// Monthly Events — calendar opportunities + AI post content (auto on view).
// Fetches Calendarific opportunities, persists them, and batch-generates
// post content for any event still pending. Idempotent: already-generated
// events are skipped (no repeat Gemini spend).
// =====================================================================

export const getMonthEvents = createServerFn({ method: 'GET' })
  .validator((d: { month: number; year: number }) => d)
  .handler(async ({ data }): Promise<MonthPlan> => {
    const month = Math.min(12, Math.max(1, data.month || 1))
    const year = data.year || new Date().getFullYear()
    const empty: MonthPlan = { month, label: MONTH_LABEL[month], opportunities: [] }
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      if (!tenantId) return empty

      // 1. Live calendar opportunities (Calendarific via FastAPI)
      let live: Array<MonthOpportunity> = []
      try {
        const res = await fetch(`${FASTAPI_URL}/marketing/calendar/month-plan?month=${month}&year=${year}`)
        if (res.ok) {
          const json = (await res.json()) as { opportunities: Array<MonthOpportunity> }
          live = json.opportunities ?? []
        }
      } catch { /* fall back to persisted rows */ }

      const { upsertOpportunities, listOpportunities, updateOpportunityContent } = await import('./analytics.duckdb')
      const oppId = (o: { date: string; name: string }) => `${tenantId}_${o.date}_${o.name.replace(/\s+/g, '_')}`

      // 2. Persist metadata (idempotent; preserves existing content)
      if (live.length > 0) {
        await upsertOpportunities(live.map((o) => ({
          id: oppId(o), tenant_id: tenantId, month, year,
          date: o.date, name: o.name, kind: o.kind, theme: o.theme, suggestion: o.suggestion,
        })))
      }

      // 3. Read persisted rows (carry content + status)
      const rows = await listOpportunities(tenantId, month, year)
      if (rows.length === 0) return { ...empty, opportunities: live }

      // 4. Generate content for still-pending events — one batch call
      const pending = rows.filter((r) => (r.content_status ?? 'pending') === 'pending')
      if (pending.length > 0) {
        const content = await fetchBatchContent(
          { campaign_name: `${MONTH_LABEL[month]} Events`, goal: 'Brand Awareness' },
          pending.map((r, i) => ({ idx: i, date: r.date, theme: r.name, vehicle: null })),
        )
        for (let i = 0; i < content.length; i++) {
          const c = content[i]; const r = pending[i]
          if (!c || !r) continue
          await updateOpportunityContent(r.id, tenantId, {
            headline: c.headline, subheadline: c.subheadline, caption: c.caption,
            hashtags: c.hashtags, cta: c.cta, content_status: 'generated',
          })
          Object.assign(r, {
            headline: c.headline, subheadline: c.subheadline, caption: c.caption,
            hashtags: c.hashtags, cta: c.cta, content_status: 'generated',
          })
        }
      }

      // 5. Return merged opportunities (with content)
      return {
        month, label: MONTH_LABEL[month],
        opportunities: rows.map((r) => ({
          id: r.id,
          date: typeof r.date === 'string' ? r.date.substring(0, 10) : String(r.date).substring(0, 10),
          name: r.name,
          kind: (r.kind as OpportunityKind) ?? 'dealership',
          theme: r.theme,
          suggestion: r.suggestion,
          headline: r.headline ?? undefined,
          subheadline: r.subheadline ?? undefined,
          caption: r.caption ?? undefined,
          hashtags: r.hashtags ?? undefined,
          cta: r.cta ?? undefined,
          content_status: (r.content_status as ContentStatus) ?? 'pending',
          poster_url: r.poster_url ?? undefined,
          video_url: r.video_url ?? undefined,
        })),
      }
    } catch (e) {
      console.error('[getMonthEvents] failed:', e)
      return empty
    }
  })

// =====================================================================
// Content review — persist human edits + per-field AI suggestions.
// =====================================================================

export const saveDayContent = createServerFn({ method: 'POST' })
  .validator((d: {
    campaign_id: string; day_date: string
    headline?: string; subheadline?: string; caption?: string
    hashtags?: Array<string>; cta?: string; content_status?: ContentStatus
    selected_channels?: Array<string>
  }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { updateDayContent } = await import('./analytics.duckdb')
    await updateDayContent(data.campaign_id, tenantId, data.day_date, {
      headline: data.headline, subheadline: data.subheadline, caption: data.caption,
      hashtags: data.hashtags, cta: data.cta, content_status: data.content_status ?? 'edited',
      selected_channels: data.selected_channels,
    })
    return { ok: true }
  })

export const saveEventContent = createServerFn({ method: 'POST' })
  .validator((d: {
    id: string
    headline?: string; subheadline?: string; caption?: string
    hashtags?: Array<string>; cta?: string; content_status?: ContentStatus
    selected_channels?: Array<string>
  }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { updateOpportunityContent } = await import('./analytics.duckdb')
    await updateOpportunityContent(data.id, tenantId, {
      headline: data.headline, subheadline: data.subheadline, caption: data.caption,
      hashtags: data.hashtags, cta: data.cta, content_status: data.content_status ?? 'edited',
      selected_channels: data.selected_channels,
    })
    return { ok: true }
  })

// Direct browser → FastAPI multipart upload (same pattern as publishYouTubeVideo /
// uploadCallRecording — video files are too large to round-trip as base64 JSON).
// Returns an absolute Supabase Storage URL, ready to persist as video_url via
// saveContentVideoUrl.
export async function uploadContentVideo(
  tenantId: string,
  file: File,
): Promise<{ video_url: string }> {
  const form = new FormData()
  form.append('tenant_id', tenantId)
  form.append('video', file)
  const res = await fetch(`${FASTAPI_URL}/marketing/video/upload`, { method: 'POST', body: form })
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { detail?: string }
    throw new Error(err.detail ?? `Video upload failed: ${res.status}`)
  }
  const json = (await res.json()) as { video_url: string }
  return { video_url: json.video_url }
}

// Persist (or clear) a Content Studio video attachment. Kept separate from
// saveDayContent/saveEventContent because it's written the moment upload
// finishes, independent of the headline/caption edit-and-save cycle.
export const saveContentVideoUrl = createServerFn({ method: 'POST' })
  .validator((d: {
    kind: 'day' | 'event'
    campaign_id?: string; day_date?: string; event_id?: string
    video_url: string | null
  }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { updateDayContent, updateOpportunityContent } = await import('./analytics.duckdb')
    if (data.kind === 'day' && data.campaign_id && data.day_date) {
      await updateDayContent(data.campaign_id, tenantId, data.day_date, { video_url: data.video_url })
    } else if (data.kind === 'event' && data.event_id) {
      await updateOpportunityContent(data.event_id, tenantId, { video_url: data.video_url })
    }
    return { ok: true }
  })

// Upload a poster image from the user's device — fallback for when Gemini is
// over quota. Saved into the backend /posters folder (publicly reachable via
// tunnel, like generated posters) so Instagram can fetch it. Mirrors
// uploadContentVideo; returns the served path, persisted via saveContentPosterUrl.
export async function uploadContentPoster(
  file: File,
  routing: {
    kind: 'day' | 'event'
    campaign_id?: string; day_date?: string; day_num?: number; event_id?: string
    theme?: string; title?: string
  },
): Promise<{ path: string }> {
  const form = new FormData()
  form.append('file', file)
  form.append('kind', routing.kind === 'day' ? 'campaign' : 'event')
  if (routing.campaign_id) form.append('campaign_id', routing.campaign_id)
  if (routing.event_id) form.append('event_id', routing.event_id)
  if (routing.day_num != null) form.append('day_num', String(routing.day_num))
  if (routing.day_date) form.append('day_date', routing.day_date)
  if (routing.theme) form.append('theme', routing.theme)
  if (routing.title) form.append('title', routing.title)
  const res = await fetch(`${FASTAPI_URL}/marketing/poster/upload`, { method: 'POST', body: form })
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { detail?: string }
    throw new Error(err.detail ?? `Poster upload failed: ${res.status}`)
  }
  return (await res.json()) as { path: string }
}

// Persist an uploaded poster's path as poster_url with the public tunnel prefix
// (same POSTER_PUBLIC_URL generated posters use, so Instagram can fetch it).
export const saveContentPosterUrl = createServerFn({ method: 'POST' })
  .validator((d: {
    kind: 'day' | 'event'
    campaign_id?: string; day_date?: string; event_id?: string
    path: string
  }) => d)
  .handler(async ({ data }): Promise<{ ok: true; url: string }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    // data.path is an absolute Supabase Storage URL (poster_upload returns storage.upload's
    // public URL). Only legacy relative "/posters/..." paths need the public base prefixed.
    const base = /^https?:\/\//i.test(data.path) ? data.path : `${POSTER_PUBLIC_URL}${data.path}`
    const url = `${base}?v=${Date.now()}`
    const { updateDayContent, updateOpportunityContent } = await import('./analytics.duckdb')
    if (data.kind === 'day' && data.campaign_id && data.day_date) {
      await updateDayContent(data.campaign_id, tenantId, data.day_date, { poster_url: url })
    } else if (data.kind === 'event' && data.event_id) {
      await updateOpportunityContent(data.event_id, tenantId, { poster_url: url })
    }
    return { ok: true, url }
  })

export const suggestField = createServerFn({ method: 'POST' })
  .validator((d: {
    field: string; vehicle?: string; theme?: string
    channel?: string; campaign_name?: string; current?: string
  }) => d)
  .handler(async ({ data }): Promise<{ value: string | Array<string> }> => {
    const empty = data.field === 'hashtags' ? [] : ''
    try {
      const res = await fetch(`${FASTAPI_URL}/marketing/content/suggest-field`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          field: data.field,
          vehicle: data.vehicle ?? 'Nissan',
          theme: data.theme ?? '',
          channel: data.channel ?? 'social media',
          campaign_name: data.campaign_name ?? '',
          current: data.current ?? '',
        }),
      })
      if (!res.ok) return { value: empty }
      const json = (await res.json()) as { value: string | Array<string> }
      return { value: json.value ?? empty }
    } catch {
      return { value: empty }
    }
  })

// Generate (or regenerate) all content fields for ONE campaign day.
export const generateDayContent = createServerFn({ method: 'POST' })
  .validator((d: {
    campaign_id: string; day_date: string; theme?: string; vehicle?: string
    campaign_name?: string; goal?: string
  }) => d)
  .handler(async ({ data }): Promise<BatchItemOut | null> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const out = await fetchBatchContent(
      { campaign_name: data.campaign_name, goal: data.goal, vehicles: data.vehicle ? [data.vehicle] : [] },
      [{ idx: 0, date: data.day_date, theme: data.theme, vehicle: data.vehicle ?? null }],
    )
    const c = out[0]
    if (!c) return null
    const { updateDayContent } = await import('./analytics.duckdb')
    await updateDayContent(data.campaign_id, tenantId, data.day_date, {
      headline: c.headline, subheadline: c.subheadline, caption: c.caption,
      hashtags: c.hashtags, cta: c.cta, content_status: 'generated',
    })
    return c
  })

// Generate (or regenerate) all content fields for ONE calendar event.
export const generateEventContent = createServerFn({ method: 'POST' })
  .validator((d: { id: string; name?: string; date?: string }) => d)
  .handler(async ({ data }): Promise<BatchItemOut | null> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const out = await fetchBatchContent(
      { campaign_name: 'Monthly Events', goal: 'Brand Awareness' },
      [{ idx: 0, date: data.date, theme: data.name, vehicle: null }],
    )
    const c = out[0]
    if (!c) return null
    const { updateOpportunityContent } = await import('./analytics.duckdb')
    await updateOpportunityContent(data.id, tenantId, {
      headline: c.headline, subheadline: c.subheadline, caption: c.caption,
      hashtags: c.hashtags, cta: c.cta, content_status: 'generated',
    })
    return c
  })

// =====================================================================
// AI Poster — Gemini 3 image: real car photo composited on a festive scene.
// =====================================================================

export const generatePosterImage = createServerFn({ method: 'POST' })
  .validator((d: {
    kind: 'day' | 'event'
    campaign_id?: string; day_date?: string; day_num?: number; event_id?: string
    title?: string; theme: string; headline: string
    vehicle?: string; asset_url?: string | null
    asset_urls?: string[]             // every selected car photo — all are rendered
    logo_url?: string | null         // user-selected logo — passed as-is to Gemini
    logo_url_2?: string | null       // optional second logo (Nissan brand) — top-right
    instructions?: string            // extra user art-direction / refine comment
    mode?: 'create' | 'refine'
    base_poster_url?: string | null  // existing poster to edit when mode='refine'
    force_regenerate?: boolean       // skip FastAPI disk cache; always call Gemini
  }) => d)
  .handler(async ({ data }): Promise<{ ok: true; url: string; path: string }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)

    const mode = data.mode ?? 'create'
    let imageB64: string | null = null
    let imageMime = 'image/jpeg'
    // Every car photo for this poster, in render order (multi-vehicle campaigns).
    const carImages: Array<{ b64: string; mime: string }> = []
    let logoB64: string | null = null
    let logoMime = 'image/png'
    let logo2B64: string | null = null
    let logo2Mime = 'image/png'

    if (mode === 'refine' && data.base_poster_url) {
      // Refine: the input image is the EXISTING poster (served by FastAPI).
      try {
        assertAllowedImageUrl(data.base_poster_url)
        const res = await fetch(data.base_poster_url)
        if (res.ok) {
          imageB64 = Buffer.from(await res.arrayBuffer()).toString('base64')
          imageMime = res.headers.get('content-type')?.includes('png') ? 'image/png' : 'image/jpeg'
        }
      } catch (e) {
        console.warn('[generatePosterImage] base poster fetch failed:', e)
      }
      if (!imageB64) throw new Error('Could not load the existing poster to refine — regenerate it first.')
    } else {
      // Create: resolve the car photo — campaign asset for days; most recent
      // vehicle upload for events (and as day fallback). Assets live in
      // Supabase Storage, fetched over HTTP.
      let assetUrls = (data.asset_urls?.length ? data.asset_urls : [data.asset_url]).filter(
        (u): u is string => !!u,
      )
      if (assetUrls.length === 0) {
        try {
          const { listAssets } = await import('./analytics.duckdb')
          const assets = await listAssets(tenantId, { asset_type: 'vehicle' })
          assetUrls = assets[0]?.file_url ? [assets[0].file_url] : []
        } catch { /* generate without a car photo */ }
      }
      for (const url of assetUrls) {
        try {
          assertAllowedImageUrl(url)
          const assetRes = await fetch(url)
          if (assetRes.ok) {
            carImages.push({
              b64: Buffer.from(await assetRes.arrayBuffer()).toString('base64'),
              mime: url.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
            })
          }
        } catch (e) {
          console.warn('[generatePosterImage] asset fetch failed, skipping car photo:', e)
        }
      }
      imageB64 = carImages[0]?.b64 ?? null
      imageMime = carImages[0]?.mime ?? 'image/jpeg'

      // Load user-selected logo — highest priority branding, must arrive before car photo.
      const logoUrl = data.logo_url ?? null
      if (logoUrl) {
        try {
          assertAllowedImageUrl(logoUrl)
          const logoRes = await fetch(logoUrl)
          if (logoRes.ok) {
            logoB64 = Buffer.from(await logoRes.arrayBuffer()).toString('base64')
            logoMime = logoUrl.toLowerCase().endsWith('.jpg') || logoUrl.toLowerCase().endsWith('.jpeg')
              ? 'image/jpeg' : 'image/png'
          }
        } catch (e) {
          console.warn('[generatePosterImage] logo fetch failed, generating without logo:', e)
        }
      }

      // Optional second logo (e.g. Nissan brand mark) — rendered top-right.
      const logoUrl2 = data.logo_url_2 ?? null
      if (logoUrl2) {
        try {
          assertAllowedImageUrl(logoUrl2)
          const logo2Res = await fetch(logoUrl2)
          if (logo2Res.ok) {
            logo2B64 = Buffer.from(await logo2Res.arrayBuffer()).toString('base64')
            logo2Mime = logoUrl2.toLowerCase().endsWith('.jpg') || logoUrl2.toLowerCase().endsWith('.jpeg')
              ? 'image/jpeg' : 'image/png'
          }
        } catch (e) {
          console.warn('[generatePosterImage] second logo fetch failed, generating without it:', e)
        }
      }
    }

    // FastAPI generates + SAVES the poster under a structured backend folder.
    const res = await fetch(`${FASTAPI_URL}/marketing/poster/banner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: data.kind === 'day' ? 'campaign' : 'event',
        title: data.title ?? '',
        theme: data.theme,
        headline: data.headline,
        vehicle: data.vehicle ?? null,
        image_b64: imageB64,
        image_mime: imageMime,
        images_b64: carImages.map((i) => i.b64),
        images_mime: carImages.map((i) => i.mime),
        logo_b64: logoB64,
        logo_mime: logoMime,
        logo2_b64: logo2B64,
        logo2_mime: logo2Mime,
        instructions: data.instructions ?? null,
        mode,
        force_regenerate: data.force_regenerate ?? false,
        campaign_id: data.campaign_id ?? null,
        event_id: data.event_id ?? null,
        day_num: data.day_num ?? null,
        day_date: data.day_date ?? null,
      }),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText)
      throw new Error(`Poster generation failed: ${detail.slice(0, 200)}`)
    }
    const json = (await res.json()) as { image_b64: string; mime: string; path: string }

    // json.path is an absolute Supabase Storage URL — persisted on the row.
    // ?v= busts the browser cache when a refine overwrites the same file.
    const posterUrl = json.path ? `${json.path}?v=${Date.now()}` : ''
    if (posterUrl) {
      try {
        const { updateDayContent, updateOpportunityContent } = await import('./analytics.duckdb')
        if (data.kind === 'day' && data.campaign_id && data.day_date) {
          await updateDayContent(data.campaign_id, tenantId, data.day_date, { poster_url: posterUrl })
        } else if (data.kind === 'event' && data.event_id) {
          await updateOpportunityContent(data.event_id, tenantId, { poster_url: posterUrl })
        }
      } catch (e) {
        // DB write failed — poster is on disk, frontend cache still gets the data URL below
        console.warn('[generatePosterImage] poster_url DB write failed:', e)
      }
    }

    // Data URL for instant display; absolute path for persistence/reload.
    return { ok: true, url: `data:${json.mime};base64,${json.image_b64}`, path: posterUrl }
  })

// =====================================================================
// Publishing pipeline — approve (→ queue), reject, publish. DuckDB-backed.
// =====================================================================

// Normalise a stored posting time ("10:00 AM" / "22:00" / "9:5") → "HH:MM".
function parseTimeToHHMM(s?: string | null): string {
  if (!s) return '10:00'
  const t = s.trim()
  let m = t.match(/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])$/)
  if (m) {
    let h = parseInt(m[1], 10) % 12
    if (/[Pp]/.test(m[3])) h += 12
    return `${String(h).padStart(2, '0')}:${m[2]}`
  }
  m = t.match(/^(\d{1,2}):(\d{2})$/)
  if (m) return `${m[1].padStart(2, '0')}:${m[2]}`
  return '10:00'
}

export const approveCampaign = createServerFn({ method: 'POST' })
  .validator((d: { campaign_id: string }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { listCampaigns, approveCampaignDb } = await import('./analytics.duckdb')
    const camps = await listCampaigns(tenantId)
    const camp = camps.find((c) => c.campaign_id === data.campaign_id)
    const postTime = parseTimeToHHMM(camp?.posting_time)
    await approveCampaignDb(data.campaign_id, tenantId, postTime)
    return { ok: true }
  })

export const rejectCampaign = createServerFn({ method: 'POST' })
  .validator((d: { campaign_id: string }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { rejectCampaignDb } = await import('./analytics.duckdb')
    await rejectCampaignDb(data.campaign_id, tenantId)
    return { ok: true }
  })

export const publishCampaign = createServerFn({ method: 'POST' })
  .validator((d: { campaign_id: string }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { publishCampaignDb } = await import('./analytics.duckdb')
    await publishCampaignDb(data.campaign_id, tenantId)
    return { ok: true }
  })

export const approveEvent = createServerFn({ method: 'POST' })
  .validator((d: { id: string; post_time?: string }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { approveEventDb } = await import('./analytics.duckdb')
    await approveEventDb(data.id, tenantId, parseTimeToHHMM(data.post_time))
    return { ok: true }
  })

export const rejectEvent = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { rejectEventDb } = await import('./analytics.duckdb')
    await rejectEventDb(data.id, tenantId)
    return { ok: true }
  })

export const publishEvent = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }): Promise<{ ok: true }> => {
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const { publishEventDb } = await import('./analytics.duckdb')
    await publishEventDb(data.id, tenantId)
    return { ok: true }
  })

export const getPublishing = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<PublishingItem>> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      if (!tenantId) return []
      const { listPublishingDb } = await import('./analytics.duckdb')
      const rows = await listPublishingDb(tenantId)
      return rows.map((r) => ({
        kind: r.kind,
        group_id: r.group_id,
        title: r.title ?? (r.kind === 'event' ? 'Event' : 'Campaign'),
        day_num: r.day_num,
        date: typeof r.date === 'string' ? r.date.substring(0, 10) : String(r.date).substring(0, 10),
        theme: r.theme ?? undefined,
        vehicle: r.vehicle ?? undefined,
        headline: r.headline ?? null,
        caption: r.caption ?? null,
        hashtags: r.hashtags ?? null,
        cta: r.cta ?? null,
        scheduled_at: r.scheduled_at ?? null,
        publish_status: (r.publish_status as PublishStatus) ?? 'queued',
        published_at: r.published_at ?? null,
        channel_status: r.channel_status ?? null,
      }))
    } catch (e) {
      console.error('[getPublishing] failed:', e)
      return []
    }
  },
)

// Publish outcomes for the top-bar bell: what actually landed on each social
// channel, what failed, and which connected channels a post never reached.
// Derived from the publishing rows' channel_status JSON — nothing is stored.
export const getPublishNotifications = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Array<PublishNotification>> => {
    try {
      const supabase = getSupabaseServerClient()
      const { tenantId } = await authCtx(supabase)
      if (!tenantId) return []

      const { listPublishingDb } = await import('./analytics.duckdb')
      const [rows, connected] = await Promise.all([
        listPublishingDb(tenantId),
        fetch(`${FASTAPI_URL}/api/channels?tenant_id=${tenantId}`)
          .then((r) => (r.ok ? (r.json() as Promise<Array<ChannelConnection>>) : []))
          // Without the channel list we simply can't report "missing" channels.
          .catch(() => [] as Array<ChannelConnection>),
      ])
      const connectedChannels = connected
        .filter((c) => c.status === 'connected')
        .map((c) => c.channel)

      return rows
        .filter((r) => r.publish_status === 'published' || r.publish_status === 'failed')
        .map((r) => derivePublishNotification(r, connectedChannels))
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 20)
    } catch (e) {
      console.error('[getPublishNotifications] failed:', e)
      return []
    }
  },
)

// =====================================================================
// DuckDB Analytics — snapshot campaign planner page to analytical store
// =====================================================================

export const snapshotCampaignPlannerPage = createServerFn({ method: 'POST' })
  .validator((d: {
    month: number
    year: number
    campaigns: Array<{
      id: string; name: string; objective: string; status: string
      start_date: string | null; end_date: string | null
      postCount: number; publishedCount: number; channels: string[]
    }>
    opportunities: Array<{
      date: string; name: string; kind: string; theme: string; suggestion: string
    }>
  }) => d)
  .handler(async ({ data }) => {
    const { upsertCampaigns, upsertOpportunities } = await import('./analytics.duckdb')
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)

    await upsertCampaigns(
      data.campaigns.map((c) => ({
        campaign_id: c.id,
        tenant_id: tenantId,
        name: c.name,
        objective: c.objective,
        status: c.status,
        start_date: c.start_date ?? null,
        end_date: c.end_date ?? null,
        post_count: c.postCount,
        published_count: c.publishedCount,
        channels: c.channels ?? [],
        theme: null,
        campaign_color: null,
        campaign_hashtags: [],
        posting_time: null,
        vehicle: null,
        goal: null,
      })),
    )

    await upsertOpportunities(
      data.opportunities.map((o) => ({
        id: `${tenantId}_${o.date}_${o.name.replace(/\s+/g, '_')}`,
        tenant_id: tenantId,
        month: data.month,
        year: data.year,
        date: o.date,
        name: o.name,
        kind: o.kind,
        theme: o.theme,
        suggestion: o.suggestion,
      })),
    )

    return { ok: true, campaigns_saved: data.campaigns.length, opportunities_saved: data.opportunities.length }
  })

export const queryCampaignAnalytics = createServerFn({ method: 'GET' })
  .validator((d: { month?: number; year?: number }) => d)
  .handler(async () => {
    const { listCampaigns, queryObjectiveBreakdown } = await import('./analytics.duckdb')
    const supabase = getSupabaseServerClient()
    const { tenantId } = await authCtx(supabase)
    const [rows, breakdown] = await Promise.all([
      listCampaigns(tenantId),
      queryObjectiveBreakdown(tenantId),
    ])
    return { rows, breakdown }
  })

// ── Campaign wizard AI-suggest helpers (FastAPI / NVIDIA NIM) ────────────────

export const suggestCampaignDescription = createServerFn({ method: 'POST' })
  .validator((d: { campaign_name: string; campaign_type: string; occasion?: string; vehicles?: string[]; goal?: string }) => d)
  .handler(async ({ data }): Promise<string | null> => {
    try {
      const res = await fetch(`${FASTAPI_URL}/marketing/campaign/suggest-description`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaign_name: data.campaign_name,
          campaign_type: data.campaign_type,
          occasion: data.occasion ?? '',
          vehicles: data.vehicles ?? [],
          goal: data.goal ?? '',
        }),
      })
      if (!res.ok) return null
      const json = await res.json() as { description: string | null }
      return json.description ?? null
    } catch {
      return null
    }
  })

export const suggestCampaignHashtags = createServerFn({ method: 'POST' })
  .validator((d: { campaign_name: string; campaign_type: string; region?: string; occasion?: string }) => d)
  .handler(async ({ data }): Promise<string[] | null> => {
    try {
      const res = await fetch(`${FASTAPI_URL}/marketing/campaign/suggest-hashtags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaign_name: data.campaign_name,
          campaign_type: data.campaign_type,
          region: data.region ?? 'Tamil Nadu',
          occasion: data.occasion ?? '',
        }),
      })
      if (!res.ok) return null
      const json = await res.json() as { hashtags: string[] }
      return Array.isArray(json.hashtags) ? json.hashtags : null
    } catch {
      return null
    }
  })
