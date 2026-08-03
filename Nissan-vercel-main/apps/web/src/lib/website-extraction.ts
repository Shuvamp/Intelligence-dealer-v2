/**
 * Website Extraction API client — Server-side functions (Phase 2).
 * See docs/planner/02_WEBSITE_EXTRACTION_ENGINE.md.
 */
import { createServerFn } from '@tanstack/react-start'
import { agentFetchJson } from './agent-client'

export interface ExtractionResult {
  extraction_id: string
  tenant_id: string
  context_id: string
  url: string | null
  status: 'queued' | 'crawling' | 'parsing' | 'extracting' | 'building' | 'ready' | 'failed'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extraction_data: Record<string, any> | null
  errors: Array<string>
  created_at: string | null
  updated_at: string | null
  started_at: string | null
  completed_at: string | null
}

export const createExtraction = createServerFn({ method: 'POST' })
  .validator((d: { context_id: string }) => d)
  .handler(async ({ data }): Promise<ExtractionResult> => {
    return agentFetchJson<ExtractionResult>('/website-extraction/extractions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context_id: data.context_id }),
    })
  })

export const getExtraction = createServerFn({ method: 'GET' })
  .validator((d: { extraction_id: string }) => d)
  .handler(async ({ data }): Promise<ExtractionResult | null> => {
    try {
      return await agentFetchJson<ExtractionResult>(`/website-extraction/extractions/${data.extraction_id}`)
    } catch {
      return null
    }
  })

export const listExtractions = createServerFn({ method: 'GET' })
  .validator((d: { context_id?: string; limit?: number } | undefined) => d ?? {})
  .handler(async ({ data }): Promise<Array<ExtractionResult>> => {
    const params = new URLSearchParams({ limit: String(data.limit ?? 20) })
    if (data.context_id) params.set('context_id', data.context_id)
    try {
      return await agentFetchJson<Array<ExtractionResult>>(`/website-extraction/extractions?${params}`)
    } catch {
      return []
    }
  })
