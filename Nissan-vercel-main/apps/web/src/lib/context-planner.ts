/**
 * Context Planner API client — Server-side functions (Phase 1).
 * See docs/planner/01_CONTEXT_PLANNER.md.
 */
import { createServerFn } from '@tanstack/react-start'
import { agentFetchJson } from './agent-client'

export interface CreateContextInput {
  input_type: 'url' | 'manual'
  url?: string
  company_name?: string
  website?: string
  region?: string
  industry?: string
  products?: string
  services?: string
  description?: string
}

export interface ContextResult {
  context_id: string
  tenant_id: string
  input_type: 'url' | 'manual'
  status: 'pending' | 'ready' | 'invalid' | 'failed'
  url: string | null
  normalized_url: string | null
  company_name: string | null
  website: string | null
  region: string | null
  industry: string | null
  products: string | null
  services: string | null
  description: string | null
  errors: Array<string>
  created_at: string | null
  updated_at: string | null
}

export const createContext = createServerFn({ method: 'POST' })
  .validator((d: CreateContextInput) => d)
  .handler(async ({ data }): Promise<ContextResult> => {
    return agentFetchJson<ContextResult>('/context-planner/contexts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
  })

export const listContexts = createServerFn({ method: 'GET' })
  .validator((d: { limit?: number } | undefined) => d ?? {})
  .handler(async ({ data }): Promise<Array<ContextResult>> => {
    const params = new URLSearchParams({ limit: String(data.limit ?? 20) })
    try {
      return await agentFetchJson<Array<ContextResult>>(`/context-planner/contexts?${params}`)
    } catch {
      return []
    }
  })

// Added for Phase 4 (SEO Agent) — its dedicated report page needs to fetch a
// single context by id directly (e.g. after a page reload), which nothing
// before it needed since Phase 1-3's UI only ever showed a list.
export const getContext = createServerFn({ method: 'GET' })
  .validator((d: { context_id: string }) => d)
  .handler(async ({ data }): Promise<ContextResult | null> => {
    try {
      return await agentFetchJson<ContextResult>(`/context-planner/contexts/${data.context_id}`)
    } catch {
      return null
    }
  })
