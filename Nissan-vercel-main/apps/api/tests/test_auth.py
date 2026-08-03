"""Unit tests for app/auth.py's get_current_user dependency.

Follows the same mocking convention as tests/agents/test_instagram_publish.py:
real httpx.Response objects via unittest.mock.patch("httpx.AsyncClient.get", ...),
no live network calls. JWTs are minted with pyjwt using a known test secret
patched onto app.auth.SUPABASE_JWT_SECRET (module-level, since that's the name
_decode() actually reads).
"""
from unittest.mock import AsyncMock, patch

import jwt
import pytest
from fastapi import HTTPException
from httpx import ConnectError, Response

from app import auth as auth_module
from app.auth import AuthContext, get_current_user

_TEST_SECRET = "test-secret-do-not-use-in-prod-needs-32-bytes-min"


def _make_token(sub: str = "user-1", exp_delta: int = 3600, **extra_claims) -> str:
    import time
    claims = {"sub": sub, "aud": "authenticated", "exp": int(time.time()) + exp_delta, **extra_claims}
    return jwt.encode(claims, _TEST_SECRET, algorithm="HS256")


@pytest.fixture(autouse=True)
def _patch_secret(monkeypatch):
    monkeypatch.setattr(auth_module, "SUPABASE_JWT_SECRET", _TEST_SECRET)
    monkeypatch.setattr(auth_module, "SUPABASE_ANON_KEY", "anon-key")
    monkeypatch.setattr(auth_module, "SUPABASE_URL", "https://test.supabase.co")


def _users_response(rows: list) -> Response:
    return Response(200, json=rows)


@pytest.mark.asyncio
async def test_valid_token_returns_auth_context():
    token = _make_token(sub="user-1")
    resp = _users_response([{"id": "user-1", "tenant_id": "tenant-A", "role": "sales_executive"}])
    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=resp)):
        ctx = await get_current_user(authorization=f"Bearer {token}")
    assert ctx == AuthContext(user_id="user-1", tenant_id="tenant-A", role="sales_executive", token=token)


@pytest.mark.asyncio
async def test_missing_authorization_header_401():
    # access_token must be passed explicitly here: calling the dependency
    # function directly (not through FastAPI's DI) skips its Query(...)
    # default resolution, unlike every other test below where the header
    # takes precedence and access_token's value is irrelevant.
    with pytest.raises(HTTPException) as exc:
        await get_current_user(authorization=None, access_token=None)
    assert exc.value.status_code == 401


@pytest.mark.asyncio
async def test_malformed_authorization_header_401():
    with pytest.raises(HTTPException) as exc:
        await get_current_user(authorization="NotBearer sometoken", access_token=None)
    assert exc.value.status_code == 401


@pytest.mark.asyncio
async def test_garbage_token_401():
    with pytest.raises(HTTPException) as exc:
        await get_current_user(authorization="Bearer not-a-real-jwt")
    assert exc.value.status_code == 401


@pytest.mark.asyncio
async def test_expired_token_401():
    token = _make_token(sub="user-1", exp_delta=-3600)  # expired 1 hour ago
    with pytest.raises(HTTPException) as exc:
        await get_current_user(authorization=f"Bearer {token}")
    assert exc.value.status_code == 401


@pytest.mark.asyncio
async def test_token_missing_subject_claim_401():
    import time
    claims = {"aud": "authenticated", "exp": int(time.time()) + 3600}  # no "sub"
    token = jwt.encode(claims, _TEST_SECRET, algorithm="HS256")
    with pytest.raises(HTTPException) as exc:
        await get_current_user(authorization=f"Bearer {token}")
    assert exc.value.status_code == 401


@pytest.mark.asyncio
async def test_postgrest_non_200_401():
    token = _make_token()
    resp = Response(500, json={"error": "internal"})
    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=resp)):
        with pytest.raises(HTTPException) as exc:
            await get_current_user(authorization=f"Bearer {token}")
    assert exc.value.status_code == 401


@pytest.mark.asyncio
async def test_network_error_resolving_identity_401():
    token = _make_token()
    with patch("httpx.AsyncClient.get", new=AsyncMock(side_effect=ConnectError("boom"))):
        with pytest.raises(HTTPException) as exc:
            await get_current_user(authorization=f"Bearer {token}")
    assert exc.value.status_code == 401


@pytest.mark.asyncio
async def test_no_user_row_403():
    token = _make_token(sub="ghost-user")
    resp = _users_response([])  # authenticated in Supabase Auth, but no public.users row
    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=resp)):
        with pytest.raises(HTTPException) as exc:
            await get_current_user(authorization=f"Bearer {token}")
    assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_null_tenant_id_403():
    token = _make_token(sub="user-1")
    resp = _users_response([{"id": "user-1", "tenant_id": None, "role": "sales_executive"}])
    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=resp)):
        with pytest.raises(HTTPException) as exc:
            await get_current_user(authorization=f"Bearer {token}")
    assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_access_token_query_param_fallback_for_eventsource():
    """EventSource can't set a custom Authorization header — get_current_user
    accepts ?access_token=... as a fallback (see main.py's followup_stream)."""
    token = _make_token(sub="user-1")
    resp = _users_response([{"id": "user-1", "tenant_id": "tenant-A", "role": "sales_executive"}])
    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=resp)):
        ctx = await get_current_user(authorization=None, access_token=token)
    assert ctx.tenant_id == "tenant-A"


@pytest.mark.asyncio
async def test_header_takes_precedence_over_query_param():
    header_token = _make_token(sub="header-user")
    query_token = _make_token(sub="query-user")
    resp = _users_response([{"id": "header-user", "tenant_id": "tenant-A", "role": "sales_executive"}])
    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=resp)):
        ctx = await get_current_user(authorization=f"Bearer {header_token}", access_token=query_token)
    assert ctx.user_id == "header-user"
