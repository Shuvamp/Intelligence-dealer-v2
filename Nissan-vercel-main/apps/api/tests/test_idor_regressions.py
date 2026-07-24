"""Cross-tenant IDOR regression tests for the highest-risk endpoints.

Uses fastapi.testclient.TestClient(app) with app.dependency_overrides to stub
a known AuthContext (no real JWT/network needed for the caller side — see
app/auth.py's own tests for that), then mocks each endpoint's own downstream
PostgREST call (unittest.mock.patch("httpx.AsyncClient...")) to simulate a
resource that belongs to a DIFFERENT tenant than the caller. Every case here
should be blocked (404, or correctly scoped to the caller's own tenant) —
these tests are meant to fail loudly if the corresponding tenant check is
ever removed or weakened.
"""
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

import main
from app.auth import AuthContext, get_current_user

client = TestClient(main.app)


def Response(status_code: int, json=None) -> httpx.Response:
    """httpx.Response(...) built by hand (not via an actual Client.send()) has
    no .request attached — several call sites in this codebase call
    .raise_for_status(), which needs it. Attach a dummy one so mocked
    responses behave like real ones for that call."""
    resp = httpx.Response(status_code, json=json if json is not None else {})
    resp.request = httpx.Request("GET", "http://test/")
    return resp

_CALLER = AuthContext(user_id="user-1", tenant_id="tenant-A", role="sales_executive", token="caller-token")


def _override_auth():
    main.app.dependency_overrides[get_current_user] = lambda: _CALLER


def _clear_auth_override():
    main.app.dependency_overrides.pop(get_current_user, None)


def teardown_function():
    _clear_auth_override()


# ── main.py: /followup/{lead_id} — the interim _require_lead_tenant check ──

def test_followup_cross_tenant_lead_returns_404_not_the_data():
    """The lead exists, but belongs to tenant-B — a tenant-A caller must not
    be able to tell the difference between 'not found' and 'not yours'."""
    _override_auth()
    lead_row = Response(200, json=[{"tenant_id": "tenant-B"}])
    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=lead_row)):
        resp = client.post("/followup/some-lead-id")
    assert resp.status_code == 404


def test_followup_own_tenant_lead_passes_the_ownership_check():
    """Own-tenant lead clears _require_lead_tenant (no 404) — whatever happens
    next (agent execution) is out of scope for this test; reaching past the
    ownership check is what we're proving here."""
    _override_auth()
    lead_row = Response(200, json=[{"tenant_id": "tenant-A"}])
    with patch("httpx.AsyncClient.get", new=AsyncMock(return_value=lead_row)):
        resp = client.post("/followup/some-lead-id")
    assert resp.status_code != 404


def test_followup_no_token_401():
    _clear_auth_override()  # use the REAL get_current_user, no stub
    resp = client.post("/followup/some-lead-id")
    assert resp.status_code == 401


# ── db.py: tenant_id is never a client-supplied param — confirm the outgoing
# PostgREST query is always scoped to the AUTHENTICATED caller's tenant, not
# anything a client could pass in (there's no field left for them to pass).

def test_db_campaigns_list_queries_the_callers_own_tenant_only():
    _override_auth()
    captured_params = {}

    async def _fake_get(self, url, params=None, **kwargs):
        captured_params.update(params or {})
        return Response(200, json=[])

    with patch("httpx.AsyncClient.get", new=_fake_get):
        resp = client.get("/db/campaigns")
    assert resp.status_code == 200
    assert captured_params.get("tenant_id") == "eq.tenant-A"


def test_db_campaigns_list_no_token_401():
    _clear_auth_override()
    resp = client.get("/db/campaigns")
    assert resp.status_code == 401


# ── channel_store-backed router: /api/instagram/status ──────────────────────

def test_instagram_status_scoped_to_callers_tenant():
    _override_auth()
    captured_params = {}

    async def _fake_get(self, url, params=None, **kwargs):
        captured_params.update(params or {})
        return Response(200, json=[])  # no connection row -> connected: False

    with patch("httpx.AsyncClient.get", new=_fake_get):
        resp = client.get("/api/instagram/status")
    assert resp.status_code == 200
    assert captured_params.get("tenant_id") == "eq.tenant-A"


def test_instagram_status_no_token_401():
    _clear_auth_override()
    resp = client.get("/api/instagram/status")
    assert resp.status_code == 401
