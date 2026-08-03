"""
Supabase-backed store for social channel connections.

Thin async REST client over PostgREST — same pattern as
app/services/linkedin_analytics_store.py. Table shape matches
supabase/migrations/0015 + 0016 + 0036 + 0037 + 0043:
  tenant_id, channel, handle, instagram_id, linkedin_id, page_id, page_name,
  email, picture, profile_url, access_token, token_type, status, last_sync,
  created_at, updated_at, linkedin_org_urn, linkedin_org_name,
  youtube_channel_id, youtube_channel_name, refresh_token, token_expires_at
Unique key: (tenant_id, channel)

Published LinkedIn post URNs and their metrics are NOT stored here — see
app/services/linkedin_analytics_store.py.

Dual-mode, like agents/assignment/database.py: every public function takes an
optional `token` — pass the caller's JWT (from a real user request, via
AuthContext.token) to get an RLS-respecting call, or omit it for the narrow
set of legitimately privileged callers with no caller session to derive a
token from: OAuth callback writes (instagram.py/facebook.py/youtube.py,
auth.py's linkedin callback — token exchange happens on a top-level redirect
from the provider, no app-issued Authorization header exists yet at that
instant), background pollers/auto-publisher (timer-driven, cross-tenant scans
by design), and the WhatsApp send agent (agents/whatsapp/nodes.py, invoked
from main.py's /whatsapp/send/{lead_id} with only tenant_id threaded through
today — deeper RLS-threading through that agent pipeline is a separate,
later fix, same as main.py's other lead-scoped endpoints).
"""
from __future__ import annotations

from datetime import datetime, timezone

import httpx

from app.config import SUPABASE_URL
from app.supabase_client import rls_headers, service_headers

_TABLE = "/rest/v1/social_channel_connections"

_COLUMNS = [
    "tenant_id", "channel", "handle", "instagram_id", "linkedin_id",
    "page_id", "page_name", "email", "picture", "profile_url", "access_token",
    "token_type", "status", "last_sync", "created_at", "updated_at",
    "linkedin_org_urn", "linkedin_org_name",
    "youtube_channel_id", "youtube_channel_name", "refresh_token", "token_expires_at",
]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _headers(token: str | None, prefer: str = "return=representation") -> dict:
    return rls_headers(token, prefer) if token else service_headers(prefer)


async def upsert(tenant_id: str, channel: str, token: str | None = None, **fields) -> None:
    """Insert or replace a connection row, preserving created_at on update."""
    now = _now()
    existing = await get(tenant_id, channel, token=token)
    created_at = existing["created_at"] if existing else now

    row = {c: None for c in _COLUMNS}
    row.update({
        "tenant_id": tenant_id,
        "channel": channel,
        "access_token": "",
        "token_type": "long_lived",
        "status": "connected",
        "last_sync": now,
        "created_at": created_at,
        "updated_at": now,
    })
    row.update({k: v for k, v in fields.items() if k in _COLUMNS})

    async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=15) as c:
        r = await c.post(
            _TABLE,
            params={"on_conflict": "tenant_id,channel"},
            json=row,
            headers=_headers(token, "resolution=merge-duplicates,return=minimal"),
        )
        r.raise_for_status()


async def get(tenant_id: str, channel: str, token: str | None = None) -> dict | None:
    async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=15) as c:
        r = await c.get(
            _TABLE,
            params={"tenant_id": f"eq.{tenant_id}", "channel": f"eq.{channel}", "limit": "1"},
            headers=_headers(token),
        )
        r.raise_for_status()
        rows = r.json()
        return rows[0] if rows else None


async def list_for_tenant(tenant_id: str, token: str | None = None) -> list[dict]:
    async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=15) as c:
        r = await c.get(_TABLE, params={"tenant_id": f"eq.{tenant_id}"}, headers=_headers(token))
        r.raise_for_status()
        return r.json()


async def list_connected(channel: str) -> list[dict]:
    """All tenants with a currently-connected row for one channel — used by
    background jobs (e.g. the LinkedIn analytics poller) that scan across
    tenants rather than operating within a single request's tenant scope.
    Always service-key: there is no single caller/tenant JWT for a cross-tenant
    scan by definition."""
    async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=15) as c:
        r = await c.get(
            _TABLE,
            params={"channel": f"eq.{channel}", "status": "eq.connected", "access_token": "neq."},
            headers=service_headers(),
        )
        r.raise_for_status()
        return r.json()


async def update(tenant_id: str, channel: str, token: str | None = None, **fields) -> bool:
    """Update specific fields. Returns False if the row does not exist."""
    allowed = {k: v for k, v in fields.items() if k in _COLUMNS}
    allowed["updated_at"] = _now()
    if not await get(tenant_id, channel, token=token):
        return False
    async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=15) as c:
        r = await c.patch(
            _TABLE,
            params={"tenant_id": f"eq.{tenant_id}", "channel": f"eq.{channel}"},
            json=allowed,
            headers=_headers(token, "return=minimal"),
        )
        r.raise_for_status()
        return True
