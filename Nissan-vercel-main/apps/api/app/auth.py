"""Caller identity verification for FastAPI endpoints.

Supabase-issued access tokens do NOT carry custom tenant_id/role claims here —
[auth.hook.custom_access_token] is disabled in supabase/config.toml, so
public.tenant_id()/user_role() (the SQL functions RLS policies call) resolve
identity by joining auth.uid() against public.users instead. This module does
the equivalent lookup at the API layer: verify the JWT locally (fast, no
network for HS256; one cached JWKS fetch for ES256/RS256 — see below), then
resolve tenant_id/role with ONE PostgREST call made using the caller's OWN
token — which doubles as a live proof that Supabase itself accepts the token,
not just that it decodes.

Two token shapes exist in the wild: legacy static keys (SUPABASE_ANON_KEY /
SUPABASE_SERVICE_KEY) are HS256, signed with the shared SUPABASE_JWT_SECRET.
Real user session tokens, once a project has "JWT Signing Keys" enabled in
Supabase, are ES256 (or RS256) instead — asymmetric, verified against
Supabase's own published public keys (JWKS), not the shared secret. Picking
the wrong verifier for a given token's `alg` fails closed (PyJWT rejects an
algorithm it wasn't told to allow), so _decode branches on the token's own
declared algorithm rather than guessing.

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


# Supabase's public signing-key set for asymmetric (ES256/RS256) session
# tokens. PyJWKClient fetches once and caches by kid, so this costs one
# network round trip total per process lifetime (per new kid), not per request.
_jwks_client = jwt.PyJWKClient(f"{SUPABASE_URL}/auth/v1/.well-known/jwks.json")


def _decode(token: str, *, verify_exp: bool = True) -> dict:
    try:
        alg = jwt.get_unverified_header(token).get("alg")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="Invalid token")

    try:
        if alg == "HS256":
            # Legacy shared-secret tokens (the static anon/service keys).
            key = SUPABASE_JWT_SECRET
        else:
            # Real user session tokens on a project with asymmetric JWT
            # signing keys enabled (ES256/RS256) — verify against Supabase's
            # own published public key for this token's kid.
            key = _jwks_client.get_signing_key_from_jwt(token).key
        return jwt.decode(
            token,
            key,
            algorithms=[alg] if alg else ["HS256"],
            audience="authenticated",
            options={"verify_exp": verify_exp},
        )
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token expired")
    except jwt.PyJWKClientError:
        raise HTTPException(status_code=401, detail="Could not verify caller identity")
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
            claims = _decode(token, verify_exp=False)
            user_id = claims.get("sub")
            if user_id:
                return f"user:{user_id}"
        except HTTPException:
            pass
    return get_remote_address(request)
