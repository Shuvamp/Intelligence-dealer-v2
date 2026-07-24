/**
 * SEO Agent API client — Server-side functions (Phase 4).
 * See docs/planner/04_SEO_AGENT.md.
 */
import { createServerFn } from '@tanstack/react-start'
import { agentFetchJson } from './agent-client'

export type SeoStatus = 'PASS' | 'WARNING' | 'FAIL'
export type Level = 'high' | 'medium' | 'low'

export interface SeoRecommendation {
  problem: string
  reason: string
  recommendation: string
  estimated_impact: Level
  priority: Level
  difficulty: Level
}

export interface SeoDimensionResult {
  dimension: string
  status: SeoStatus
  recommendations: Array<SeoRecommendation>
}

export interface SeoSummary {
  pass_count: number
  warning_count: number
  fail_count: number
  overall_score: number
  grade: 'A' | 'B' | 'C' | 'D' | 'F'
}

export interface SeoAnalysisData {
  dimensions: Array<SeoDimensionResult>
  summary: SeoSummary
}

export interface AnalysisResult {
  analysis_id: string
  tenant_id: string
  extraction_id: string
  context_id: string
  status: 'queued' | 'analyzing' | 'ready' | 'failed'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  analysis_data: SeoAnalysisData | Record<string, any> | null
  overall_score: number | null
  errors: Array<string>
  created_at: string | null
  updated_at: string | null
  started_at: string | null
  completed_at: string | null
}

export const createAnalysis = createServerFn({ method: 'POST' })
  .validator((d: { extraction_id: string }) => d)
  .handler(async ({ data }): Promise<AnalysisResult> => {
    return agentFetchJson<AnalysisResult>('/seo-agent/analyses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extraction_id: data.extraction_id }),
    })
  })

export const getAnalysis = createServerFn({ method: 'GET' })
  .validator((d: { analysis_id: string }) => d)
  .handler(async ({ data }): Promise<AnalysisResult | null> => {
    try {
      return await agentFetchJson<AnalysisResult>(`/seo-agent/analyses/${data.analysis_id}`)
    } catch {
      return null
    }
  })

export const listAnalyses = createServerFn({ method: 'GET' })
  .validator((d: { context_id?: string; extraction_id?: string; limit?: number } | undefined) => d ?? {})
  .handler(async ({ data }): Promise<Array<AnalysisResult>> => {
    const params = new URLSearchParams({ limit: String(data.limit ?? 20) })
    if (data.context_id) params.set('context_id', data.context_id)
    if (data.extraction_id) params.set('extraction_id', data.extraction_id)
    try {
      return await agentFetchJson<Array<AnalysisResult>>(`/seo-agent/analyses?${params}`)
    } catch {
      return []
    }
  })
