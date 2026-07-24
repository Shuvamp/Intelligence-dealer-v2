"""Caller identity verification for FastAPI endpoints.

Supabase-issued access tokens do NOT carry custom tenant_id/role claims here —
[auth.hook.custom_access_token] is disabled in supabase/config.toml, so
public.tenant_id()/user_role() (the SQL functions RLS policies call) resolve
identity by joining auth.uid() against public.users instead. This module does
the equivalent lookup at the API layer: verify the JWT locally (fast, no
network), then resolve tenant_id/role with ONE PostgREST call made using the
caller's OWN token — which doubles as a live proof that Supabase itself
accepts the token, not just that it decodes.

There is no fallback identity anywhere in this module. Every failure mode
raises an HTTPException; nothing silently substitutes a default/demo tenant.
"""

from dataclasses import dataclass

import httpx
import jwt
from fastapi import Header, HTTPException, Query, Request

from app.config import SUPABASE_ANON_KEY, SUPABASE_JWT_SECRET, SUPABASE_URL
from slowapi.util import get_remote_address


@dataclass(frozen=True)
class AuthContext:
    user_id: str
    tenant_id: str
    role: str
    token: str  # raw bearer token — pass to app.supabase_client.rls_headers()


def _decode(token: str) -> dict:
    try:
        return jwt.decode(
            token,
            SUPABASE_JWT_SECRET,
            algorithms=["HS256"],
            audience="authenticated",
        )
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token expired")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="Invalid token")


async def get_current_user(
    authorization: str | None = Header(None),
    access_token: str | None = Query(
        None,
        description="Fallback for browser EventSource connections, which cannot "
        "set a custom Authorization header. Prefer the header everywhere else.",
    ),
) -> AuthContext:
    if authorization and authorization.startswith("Bearer "):
        token = authorization.removeprefix("Bearer ").strip()
    else:
        token = (access_token or "").strip()
    if not token:
        raise HTTPException(status_code=401, detail="Missing bearer token")

    claims = _decode(token)
    user_id = claims.get("sub")
    if not user_id:
        raise HTTPException(status_code=401, detail="Token missing subject claim")

    try:
        async with httpx.AsyncClient(base_url=SUPABASE_URL, timeout=10.0) as client:
            resp = await client.get(
                "/rest/v1/users",
                params={"id": f"eq.{user_id}", "select": "id,tenant_id,role"},
                headers={
                    "apikey": SUPABASE_ANON_KEY,
                    "Authorization": f"Bearer {token}",
                },
            )
    except httpx.HTTPError:
        raise HTTPException(status_code=401, detail="Could not verify caller identity")

    if resp.status_code != 200:
        raise HTTPException(status_code=401, detail="Could not verify caller identity")

    rows = resp.json()
    if not rows:
        raise HTTPException(status_code=403, detail="No user record for this account")

    row = rows[0]
    tenant_id = row.get("tenant_id")
    if not tenant_id:
        raise HTTPException(status_code=403, detail="Account has no tenant assigned")

    return AuthContext(
        user_id=user_id,
        tenant_id=tenant_id,
        role=row.get("role") or "",
        token=token,
    )


def rate_limit_key(request: Request) -> str:
    """Key function for slowapi (main.py). Keys by the caller's user_id when a
    token is present — a LOCAL decode only (no PostgREST round trip; unlike
    get_current_user this never resolves tenant_id, which would double the
    per-request auth cost). Never raises: an invalid/missing token just falls
    back to per-IP, same as slowapi's own default, since the real auth
    rejection is get_current_user's job, not the limiter's.

    Per-user rather than strictly per-tenant — multiple staff at one dealer
    get independent buckets, which is arguably the more useful behavior for
    abuse prevention anyway (one buggy client can't exhaust a whole tenant's
    budget), and avoids the extra network call on every single request."""
    authorization = request.headers.get("authorization", "")
    token = authorization.removeprefix("Bearer ").strip() if authorization.startswith("Bearer ") else ""
    if token:
        try:
            claims = jwt.decode(
                token, SUPABASE_JWT_SECRET, algorithms=["HS256"],
                audience="authenticated", options={"verify_exp": False},
            )
            user_id = claims.get("sub")
            if user_id:
                return f"user:{user_id}"
        except jwt.InvalidTokenError:
            pass
    return get_remote_address(request)
