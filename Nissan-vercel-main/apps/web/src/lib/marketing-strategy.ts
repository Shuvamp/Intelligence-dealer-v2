/**
 * Marketing Strategy Advisor API client — Context Planner sub-module.
 * Stateless: POST a context_id, get back Groq-generated growth strategies.
 */
import { createServerFn } from '@tanstack/react-start'
import { agentFetchJson } from './agent-client'

export type StrategyPriority = 'high' | 'medium' | 'low'

export interface MarketingStrategy {
  title: string
  category: string
  description: string
  reason: string
  expected_impact: string
  priority: StrategyPriority
}

export interface StrategyResult {
  context_id: string
  status: 'ready' | 'no_analysis'
  engine: 'groq' | 'deterministic' | null
  strategies: Array<MarketingStrategy>
  errors: Array<string>
}

export const suggestStrategies = createServerFn({ method: 'POST' })
  .validator((d: { context_id: string }) => d)
  .handler(async ({ data }): Promise<StrategyResult> => {
    return agentFetchJson<StrategyResult>('/marketing-strategy/suggest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context_id: data.context_id }),
    })
  })
