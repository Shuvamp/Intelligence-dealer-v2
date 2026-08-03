/**
 * Company Summary API client — Server-side functions (Phase 3).
 * See docs/planner/03_COMPANY_SUMMARY.md.
 */
import { createServerFn } from '@tanstack/react-start'
import { agentFetchJson } from './agent-client'

export interface SummaryResult {
  summary_id: string
  tenant_id: string
  extraction_id: string
  context_id: string
  status: 'pending' | 'ready' | 'failed'
  company_name: string | null
  website: string | null
  region: string | null
  industry: string | null
  products: Array<string>
  services: Array<string>
  description: string | null
  verdict: string | null
  errors: Array<string>
  created_at: string | null
  updated_at: string | null
}

// Synchronous — one bounded Groq call, unlike the async extraction endpoint.
// Synchronous — one bounded Groq call, unlike the async extraction endpoint.
export const createSummary = createServerFn({ method: 'POST' })
  .validator((d: { extraction_id: string }) => d)
  .handler(async ({ data }): Promise<SummaryResult> => {
    return agentFetchJson<SummaryResult>('/company-summary/summaries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extraction_id: data.extraction_id }),
    })
  })

export const getSummary = createServerFn({ method: 'GET' })
  .validator((d: { summary_id: string }) => d)
  .handler(async ({ data }): Promise<SummaryResult | null> => {
    try {
      return await agentFetchJson<SummaryResult>(`/company-summary/summaries/${data.summary_id}`)
    } catch {
      return null
    }
  })

export const listSummaries = createServerFn({ method: 'GET' })
  .validator((d: { context_id?: string; extraction_id?: string; limit?: number } | undefined) => d ?? {})
  .handler(async ({ data }): Promise<Array<SummaryResult>> => {
    const params = new URLSearchParams({ limit: String(data.limit ?? 20) })
    if (data.context_id) params.set('context_id', data.context_id)
    if (data.extraction_id) params.set('extraction_id', data.extraction_id)
    try {
      return await agentFetchJson<Array<SummaryResult>>(`/company-summary/summaries?${params}`)
    } catch {
      return []
    }
  })
