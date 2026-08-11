"""
REST endpoints for Supabase-backed campaign/marketing read/write operations.
Called server-to-server by TanStack Start server functions.
"""
from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from app.auth import AuthContext, get_current_user
from app.db import duckdb as db

router = APIRouter(prefix="/db", tags=["db"])


def _now_iso() -> str:
    # IST wall-clock — scheduled_at is authored in this zone (see duckdb.now_iso).
    return db.now_iso()


async def _ok_or_500(fn, *args, **kwargs) -> Any:
    try:
        return await fn(*args, **kwargs)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


# Shared by campaign-day and opportunity content updates — the exact allowed-
# fields set both duckdb.update_day_content/update_opportunity_content filter
# to internally (duckdb.py:166, 214). Only-set fields are forwarded, so a
# partial update (e.g. just `caption`) is a normal, supported call.
class ContentFields(BaseModel):
    headline: Optional[str] = None
    subheadline: Optional[str] = None
    caption: Optional[str] = None
    hashtags: Optional[list[str]] = None
    cta: Optional[str] = None
    offer: Optional[str] = None
    content_status: Optional[str] = None
    poster_url: Optional[str] = None
    video_url: Optional[str] = None


# ── Campaigns ─────────────────────────────────────────────────────────────────

class CampaignUpsert(BaseModel):
    campaign_id: str
    name: Optional[str] = None
    objective: Optional[str] = None
    status: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    post_count: int = 0
    published_count: int = 0
    channels: list[str] = []
    theme: Optional[str] = None
    campaign_color: Optional[str] = None
    campaign_hashtags: list[str] = []
    posting_time: Optional[str] = None
    vehicle: Optional[str] = None
    goal: Optional[str] = None
    selected_assets: Optional[Any] = None
    selected_logo: Optional[Any] = None


@router.get("/campaigns")
async def get_campaigns(auth: AuthContext = Depends(get_current_user)) -> list[dict]:
    return await _ok_or_500(db.list_campaigns, auth.tenant_id)


@router.post("/campaigns/upsert")
async def post_upsert_campaign(payload: CampaignUpsert, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.upsert_campaign, {**payload.model_dump(), "tenant_id": auth.tenant_id})
    return {"ok": True}


@router.post("/campaigns/upsert-batch")
async def post_upsert_campaigns(payload: list[CampaignUpsert], auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.upsert_campaigns, [{**row.model_dump(), "tenant_id": auth.tenant_id} for row in payload])
    return {"ok": True}


@router.delete("/campaigns/{campaign_id}")
async def delete_campaign(campaign_id: str, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.delete_campaign, campaign_id, auth.tenant_id)
    return {"ok": True}


# ── Campaign Days ─────────────────────────────────────────────────────────────

class CampaignDayUpsert(BaseModel):
    campaign_id: str
    day_date: str
    day_num: int = 0
    theme: str = ""
    vehicle: Optional[str] = None


class DayContentUpdate(ContentFields):
    campaign_id: str
    day_date: str


@router.get("/campaign-days")
async def get_campaign_days(auth: AuthContext = Depends(get_current_user)) -> list[dict]:
    return await _ok_or_500(db.list_all_campaign_days, auth.tenant_id)


@router.post("/campaign-days/upsert")
async def post_upsert_campaign_days(payload: list[CampaignDayUpsert], auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.upsert_campaign_days, [{**row.model_dump(), "tenant_id": auth.tenant_id} for row in payload])
    return {"ok": True}


@router.post("/campaign-days/update-content")
async def post_update_day_content(payload: DayContentUpdate, auth: AuthContext = Depends(get_current_user)) -> dict:
    fields = payload.model_dump(exclude={"campaign_id", "day_date"}, exclude_none=True)
    await _ok_or_500(db.update_day_content, payload.campaign_id, auth.tenant_id, payload.day_date, fields)
    return {"ok": True}


# ── Opportunities ─────────────────────────────────────────────────────────────

class OpportunityUpsert(BaseModel):
    id: str
    month: int = 0
    year: int = 0
    date: Optional[str] = None
    name: str = ""
    kind: Optional[str] = None
    theme: Optional[str] = None
    suggestion: Optional[str] = None


class OpportunityContentUpdate(ContentFields):
    id: str


@router.get("/opportunities")
async def get_opportunities(
    month: int = Query(...),
    year: int = Query(...),
    auth: AuthContext = Depends(get_current_user),
) -> list[dict]:
    return await _ok_or_500(db.list_opportunities, auth.tenant_id, month, year)


@router.post("/opportunities/upsert")
async def post_upsert_opportunities(payload: list[OpportunityUpsert], auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.upsert_opportunities, [{**row.model_dump(), "tenant_id": auth.tenant_id} for row in payload])
    return {"ok": True}


@router.post("/opportunities/update-content")
async def post_update_opportunity_content(payload: OpportunityContentUpdate, auth: AuthContext = Depends(get_current_user)) -> dict:
    fields = payload.model_dump(exclude={"id"}, exclude_none=True)
    await _ok_or_500(db.update_opportunity_content, payload.id, auth.tenant_id, fields)
    return {"ok": True}


# ── Publishing pipeline ───────────────────────────────────────────────────────

class CampaignActionRequest(BaseModel):
    campaign_id: str
    post_time: str = "10:00"
    channel_status: Optional[str] = None


class EventActionRequest(BaseModel):
    id: str
    post_time: str = "10:00"
    channel_status: Optional[str] = None


@router.post("/publishing/approve-campaign")
async def pub_approve_campaign(payload: CampaignActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.approve_campaign, payload.campaign_id, auth.tenant_id, payload.post_time)
    return {"ok": True}


@router.post("/publishing/reject-campaign")
async def pub_reject_campaign(payload: CampaignActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.reject_campaign, payload.campaign_id, auth.tenant_id)
    return {"ok": True}


@router.post("/publishing/publish-campaign")
async def pub_publish_campaign(payload: CampaignActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.publish_campaign, payload.campaign_id, auth.tenant_id, _now_iso(), payload.channel_status)
    return {"ok": True}


@router.post("/publishing/fail-campaign")
async def pub_fail_campaign(payload: CampaignActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    """Manual-publish path calls this when /api/publish's per-channel fan-out
    had zero successes, instead of silently marking the group Published."""
    await _ok_or_500(db.set_publish_status, "campaign", payload.campaign_id, auth.tenant_id, "failed")
    return {"ok": True}


@router.post("/publishing/approve-event")
async def pub_approve_event(payload: EventActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.approve_opportunity, payload.id, auth.tenant_id, payload.post_time)
    return {"ok": True}


@router.post("/publishing/reject-event")
async def pub_reject_event(payload: EventActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.reject_opportunity, payload.id, auth.tenant_id)
    return {"ok": True}


@router.post("/publishing/publish-event")
async def pub_publish_event(payload: EventActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.publish_opportunity, payload.id, auth.tenant_id, _now_iso(), payload.channel_status)
    return {"ok": True}


@router.post("/publishing/fail-event")
async def pub_fail_event(payload: EventActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    """See pub_fail_campaign — same idea, event/opportunity side."""
    await _ok_or_500(db.set_publish_status, "event", payload.id, auth.tenant_id, "failed")
    return {"ok": True}


@router.post("/publishing/reject-post")
async def pub_reject_post(payload: EventActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    """campaign_posts equivalent of pub_reject_campaign/pub_reject_event — see
    those for why the two DB tables are read as one unified queue."""
    await _ok_or_500(db.reject_post, payload.id, auth.tenant_id)
    return {"ok": True}


@router.post("/publishing/publish-post")
async def pub_publish_post(payload: EventActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.publish_post, payload.id, auth.tenant_id, _now_iso(), payload.channel_status)
    return {"ok": True}


@router.post("/publishing/fail-post")
async def pub_fail_post(payload: EventActionRequest, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.fail_post, payload.id, auth.tenant_id)
    return {"ok": True}


@router.get("/publishing")
async def pub_list(auth: AuthContext = Depends(get_current_user)) -> list[dict]:
    # Auto-publish is owned by the background scheduler (app.services.auto_publisher),
    # which also pushes to channels — so this read no longer flips statuses itself.
    return await _ok_or_500(db.list_publishing, auth.tenant_id)


# ── Analytics ─────────────────────────────────────────────────────────────────

@router.get("/analytics/objectives")
async def get_objective_breakdown(auth: AuthContext = Depends(get_current_user)) -> list[dict]:
    return await _ok_or_500(db.query_objective_breakdown, auth.tenant_id)


# ── Marketing Assets ──────────────────────────────────────────────────────────

class AssetUpsert(BaseModel):
    id: str
    name: Optional[str] = None
    asset_type: Optional[str] = None
    vehicle: Optional[str] = None
    sub_category: Optional[str] = None
    file_url: Optional[str] = None
    file_size: Optional[int] = None
    metadata: Optional[str] = None
    created_at: Optional[str] = None


@router.get("/assets")
async def get_assets(
    asset_type: Optional[str] = Query(None),
    vehicle: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    auth: AuthContext = Depends(get_current_user),
) -> list[dict]:
    return await _ok_or_500(db.list_assets, auth.tenant_id, asset_type, vehicle, search)


@router.post("/assets/upsert")
async def post_upsert_asset(payload: AssetUpsert, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.upsert_asset, {**payload.model_dump(), "tenant_id": auth.tenant_id})
    return {"ok": True}


@router.delete("/assets/{asset_id}")
async def delete_asset_endpoint(asset_id: str, auth: AuthContext = Depends(get_current_user)) -> dict:
    await _ok_or_500(db.delete_asset, asset_id, auth.tenant_id)
    return {"ok": True}
