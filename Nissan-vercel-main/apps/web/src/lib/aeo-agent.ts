/**
 * AEO Agent API client — Server-side functions (Phase 5).
 * See docs/planner/05_AEO_AGENT.md.
 */
import { createServerFn } from '@tanstack/react-start'
import { agentFetchJson } from './agent-client'

export type AeoStatus = 'PASS' | 'WARNING' | 'FAIL'
export type Level = 'high' | 'medium' | 'low'

export interface AeoRecommendation {
  why_ai_may_fail: string
  how_to_improve: string
  expected_impact: Level
}

export interface AeoAgentResult {
  agent: string
  status: AeoStatus
  recommendations: Array<AeoRecommendation>
}

export interface AeoStrength {
  agent: string
  note: string
}

export interface AeoWeakness {
  agent: string
  recommendations: Array<AeoRecommendation>
}

export interface AeoSummary {
  pass_count: number
  warning_count: number
  fail_count: number
  aeo_score: number
}

export interface AeoAnalysisData {
  agents: Array<AeoAgentResult>
  strengths: Array<AeoStrength>
  weaknesses: Array<AeoWeakness>
  summary: AeoSummary
}

export interface AnalysisResult {
  analysis_id: string
  tenant_id: string
  extraction_id: string
  context_id: string
  status: 'queued' | 'analyzing' | 'ready' | 'failed'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  analysis_data: AeoAnalysisData | Record<string, any> | null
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
    return agentFetchJson<AnalysisResult>('/aeo-agent/analyses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extraction_id: data.extraction_id }),
    })
  })

export const getAnalysis = createServerFn({ method: 'GET' })
  .validator((d: { analysis_id: string }) => d)
  .handler(async ({ data }): Promise<AnalysisResult | null> => {
    try {
      return await agentFetchJson<AnalysisResult>(`/aeo-agent/analyses/${data.analysis_id}`)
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
      return await agentFetchJson<Array<AnalysisResult>>(`/aeo-agent/analyses?${params}`)
    } catch {
      return []
    }
  })
