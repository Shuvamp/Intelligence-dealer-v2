/**
 * Shared authenticated fetch wrapper for calling the FastAPI agent service.
 * Attaches the caller's real Supabase session token as a Bearer header —
 * generalizes the pattern already proven in lib/assignments.ts::callAssignmentAPI.
 * FastAPI derives tenant_id from this token server-side (app/auth.py); it is
 * never sent as a client-supplied parameter.
 */
import { createServerFn, createServerOnlyFn } from '@tanstack/react-start'

const AGENT_BASE =
  (import.meta.env.VITE_AGENT_API_URL as string | undefined) ?? 'http://localhost:8000'

export const agentFetch = createServerOnlyFn(async function agentFetch(path: string, init?: RequestInit): Promise<Response> {
  const { getSupabaseServerClient } = await import('./supabase.server')
  const supabase = getSupabaseServerClient()
  const {
    data: { session },
  } = await supabase.auth.getSession()
  if (!session?.access_token) {
    throw new Error('Not authenticated')
  }
  // Don't force Content-Type: JSON callers set it themselves via init.headers
  // if needed, and FormData bodies (multipart uploads, e.g. YouTube publish)
  // need the browser to auto-set their own boundary — an explicit
  // Content-Type here would break that.
  return fetch(`${AGENT_BASE}${path}`, {
    ...init,
    headers: {
      ...init?.headers,
      Authorization: `Bearer ${session.access_token}`,
    },
  })
})

/**
 * For the rare direct browser → FastAPI calls that can't attach a header
 * (EventSource, top-level OAuth navigation, raw multipart uploads that need
 * their own Authorization value): fetch the caller's real session token once,
 * server-side, so the browser can pass it along explicitly.
 */
export const getAgentAccessToken = createServerFn({ method: 'GET' }).handler(
  async (): Promise<string> => {
    const { getSupabaseServerClient } = await import('./supabase.server')
    const supabase = getSupabaseServerClient()
    const {
      data: { session },
    } = await supabase.auth.getSession()
    if (!session?.access_token) throw new Error('Not authenticated')
    return session.access_token
  },
)

export async function agentFetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await agentFetch(path, init)
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    throw new Error((body['detail'] as string) ?? `Request failed: ${res.statusText}`)
  }
  return res.json() as Promise<T>
}
