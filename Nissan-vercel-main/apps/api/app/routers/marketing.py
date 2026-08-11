from fastapi import APIRouter, Depends, HTTPException, Request, UploadFile, File, Form
from pydantic import BaseModel
from typing import Optional
from pathlib import Path
from datetime import datetime, timezone
import asyncio
import base64
import logging
import mimetypes
import re
import uuid
import httpx

from app.auth import AuthContext, get_current_user
from app.rate_limit import limiter
from app import storage
from app.config import CALENDARIFIC_API_KEY, SUPABASE_POSTERS_BUCKET, SUPABASE_VIDEOS_BUCKET, SUPABASE_URL
from app.poster_prompt import build_poster_prompt
from app.supabase_client import rls_headers

logger = logging.getLogger(__name__)

_ALLOWED_VIDEO_EXT = {".mp4", ".mov", ".webm", ".avi", ".mkv"}
_MAX_VIDEO_BYTES = 500 * 1024 * 1024  # 500MB — generous for a dealer-made promo clip
_ALLOWED_IMAGE_EXT = {".png", ".jpg", ".jpeg"}  # jpg/png only — Instagram-safe
_MAX_IMAGE_BYTES = 20 * 1024 * 1024  # 20MB
from app.gemini import gemini_image, has_gemini_key
from app.llm import llm_json, has_llm
from app.agents.content_generation import content_agent, generate_batch, suggest_field
from app.agents.campaign_planning import campaign_planning_agent
from app.agents.brand_compliance import compliance_agent
from app.agents.marketing_copilot import copilot_agent
from app.agents.publishing import publishing_agent
from app.agents.voice_assistant import derive_vehicle, generate_voice_copy, run_turn
from app.routers.publish import publish as publish_channels, PublishRequest as ChannelPublishRequest

router = APIRouter()

BRAND_SYSTEM_PROMPT = (
    'You are the marketing agent for "Dealer Intelligence OS", a Nissan dealership marketing platform in India (Tamil Nadu). '
    'Brand voice: Nissan — confident, aspirational, friendly. Indian audience; ₹ for prices. '
    'Model lineup for reference only (do NOT recite the whole list — name a model ONLY when the '
    'specific request features it): Tekton (all-new flagship), Magnite (compact SUV), X-Trail (premium SUV), '
    'Kicks, Terrano, Sunny. '
    'Always return ONLY the requested JSON. No preamble, no markdown.'
)


# ── Request / Response models ────────────────────────────────────────────────

class ContentRequest(BaseModel):
    vehicle: str
    channel: str
    theme: str
    offer: Optional[str] = None
    objective: Optional[str] = None

class ContentResponse(BaseModel):
    headline: str
    subheadline: str
    caption: str
    hashtags: list[str]
    cta: str


class CampaignPlanRequest(BaseModel):
    campaign_name: str
    campaign_type: str
    vehicles: list[str] = []
    goal: str
    start_date: str
    end_date: str
    posting_time: Optional[str] = None
    notes: Optional[str] = None
    selected_assets: list[dict] = []

class CampaignDay(BaseModel):
    day_num: int
    date: str
    theme: str
    vehicle: Optional[str] = None
    asset_id: Optional[str] = None

class CampaignPlanResponse(BaseModel):
    days: list[CampaignDay]


class PublishRequest(BaseModel):
    post_id: str
    campaign_id: str
    channel: str
    scheduled_at: str = ""
    content: dict = {}

class PublishResponse(BaseModel):
    published: bool
    platform_post_id: Optional[str] = None
    channel: Optional[str] = None
    published_at: Optional[str] = None
    error: Optional[str] = None


class ComplianceRequest(BaseModel):
    caption: str
    hashtags: list[str]
    channel: str
    offer: Optional[str] = None

class ComplianceResponse(BaseModel):
    compliance: str  # "approved" | "flagged"
    flags: list[str]


class PosterRequest(BaseModel):
    vehicle: str
    channel: str
    offer: Optional[str] = None
    theme: Optional[str] = None

class PosterResponse(BaseModel):
    poster_prompt: str
    headline: str
    offer_badge: Optional[str] = None
    poster_image_url: Optional[str] = None


class CopilotRequest(BaseModel):
    question: str
    campaign_context: list[dict] = []
    snapshot_context: str = ""

class CopilotResponse(BaseModel):
    answer: str


class SuggestDescriptionRequest(BaseModel):
    campaign_name: str
    campaign_type: str
    occasion: str = ""
    vehicles: list[str] = []
    goal: str = ""

class SuggestDescriptionResponse(BaseModel):
    description: Optional[str] = None


class SuggestHashtagsRequest(BaseModel):
    campaign_name: str
    campaign_type: str
    region: str = "Tamil Nadu"
    occasion: str = ""

class SuggestHashtagsResponse(BaseModel):
    hashtags: list[str] = []


# ── Content Generation (Agent 3) ─────────────────────────────────────────────

@router.post("/content/generate", response_model=ContentResponse)
@limiter.limit("15/minute")
def generate_content(request: Request, req: ContentRequest, auth: AuthContext = Depends(get_current_user)):
    result = content_agent.invoke({
        "vehicle": req.vehicle,
        "channel": req.channel,
        "offer": req.offer,
        "objective": req.objective,
        "theme": req.theme,
        "result": None,
    })
    data: dict = result.get("result") or {}
    return ContentResponse(
        headline=data.get("headline", f"Drive the Nissan {req.vehicle}"),
        subheadline=data.get("subheadline", f"Experience {req.theme} today"),
        caption=data.get("caption", ""),
        hashtags=data.get("hashtags", []),
        cta=data.get("cta", "Enquire Now"),
    )


# ── Batch Content Generation (campaign days + monthly events) ─────────────────

class BatchItem(BaseModel):
    idx: int
    date: str = ""
    theme: str = ""
    vehicle: Optional[str] = None
    offer: Optional[str] = None

class BatchContentRequest(BaseModel):
    campaign_name: str = "Nissan campaign"
    goal: str = ""
    vehicles: list[str] = []
    channels: list[str] = []
    items: list[BatchItem]

class BatchContentItem(BaseModel):
    headline: str = ""
    subheadline: str = ""
    caption: str = ""
    hashtags: list[str] = []
    cta: str = "Enquire Now"
    ai: bool = False

class BatchContentResponse(BaseModel):
    items: list[BatchContentItem]


@router.post("/content/batch", response_model=BatchContentResponse)
@limiter.limit("10/minute")
def content_batch(request: Request, req: BatchContentRequest, auth: AuthContext = Depends(get_current_user)):
    results = generate_batch(
        {
            "campaign_name": req.campaign_name,
            "goal": req.goal,
            "vehicles": req.vehicles,
            "channels": req.channels,
        },
        [it.model_dump() for it in req.items],
    )
    return BatchContentResponse(items=[BatchContentItem(**r) for r in results])


class SuggestFieldRequest(BaseModel):
    field: str
    vehicle: str = "Nissan"
    theme: str = ""
    channel: str = "social media"
    campaign_name: str = ""
    current: str = ""

class SuggestFieldResponse(BaseModel):
    value: str | list[str] = ""


@router.post("/content/suggest-field", response_model=SuggestFieldResponse)
def content_suggest_field(req: SuggestFieldRequest, auth: AuthContext = Depends(get_current_user)):
    value = suggest_field(req.field, {
        "vehicle": req.vehicle,
        "theme": req.theme,
        "channel": req.channel,
        "campaign_name": req.campaign_name,
        "current": req.current,
    })
    return SuggestFieldResponse(value=value)


# ── Campaign Planning (Agent 1) ───────────────────────────────────────────────

@router.post("/campaigns/plan", response_model=CampaignPlanResponse)
@limiter.limit("15/minute")
def plan_campaign(request: Request, req: CampaignPlanRequest, auth: AuthContext = Depends(get_current_user)):
    result = campaign_planning_agent.invoke({
        "campaign_name": req.campaign_name,
        "campaign_type": req.campaign_type,
        "vehicles": req.vehicles,
        "goal": req.goal,
        "start_date": req.start_date,
        "end_date": req.end_date,
        "posting_time": req.posting_time,
        "notes": req.notes,
        "selected_assets": req.selected_assets,
        "detected_events": [],
        "themes": [],
        "result": None,
    })
    days_raw: list[dict] = result.get("result") or []
    fallback_vehicle = (req.selected_assets[0].get("vehicle") if req.selected_assets else None) or (req.vehicles[0] if req.vehicles else "Magnite")
    days = [
        CampaignDay(
            day_num=d.get("day_num", i + 1),
            date=d.get("date", ""),
            theme=d.get("theme", f"Day {i + 1}"),
            vehicle=d.get("vehicle") or fallback_vehicle,
            asset_id=d.get("asset_id"),
        )
        for i, d in enumerate(days_raw)
    ]
    return CampaignPlanResponse(days=days)


# ── /agents/* endpoints ───────────────────────────────────────────────────────

@router.post("/agents/campaign-planner", response_model=CampaignPlanResponse)
def agents_campaign_planner(request: Request, req: CampaignPlanRequest, auth: AuthContext = Depends(get_current_user)):
    return plan_campaign(request, req, auth)


@router.post("/agents/content-studio", response_model=ContentResponse)
def agents_content_studio(request: Request, req: ContentRequest, auth: AuthContext = Depends(get_current_user)):
    return generate_content(request, req, auth)


@router.post("/agents/compliance", response_model=ComplianceResponse)
def agents_compliance(req: ComplianceRequest, auth: AuthContext = Depends(get_current_user)):
    return check_compliance(req, auth)


@router.post("/agents/publish", response_model=PublishResponse)
def agents_publish(req: PublishRequest, auth: AuthContext = Depends(get_current_user)):
    result = publishing_agent.invoke({
        "post_id": req.post_id,
        "campaign_id": req.campaign_id,
        "channel": req.channel,
        "scheduled_at": req.scheduled_at,
        "content": req.content,
        "result": None,
    })
    data: dict = result.get("result") or {}
    return PublishResponse(
        published=data.get("published", False),
        platform_post_id=data.get("platform_post_id"),
        channel=data.get("channel"),
        published_at=data.get("published_at"),
        error=data.get("error"),
    )


# ── Brand Compliance (Agent 5) ────────────────────────────────────────────────

@router.post("/compliance/check", response_model=ComplianceResponse)
def check_compliance(req: ComplianceRequest, auth: AuthContext = Depends(get_current_user)):
    result = compliance_agent.invoke({
        "caption": req.caption,
        "hashtags": req.hashtags,
        "offer": req.offer,
        "channel": req.channel,
        "result": None,
    })
    data: dict = result.get("result") or {}
    return ComplianceResponse(
        compliance=data.get("compliance", "unchecked"),
        flags=data.get("flags", []),
    )


# ── Poster Generation (Agent 4) ──────────────────────────────────────────────

@router.post("/poster/generate", response_model=PosterResponse)
def generate_poster(req: PosterRequest, auth: AuthContext = Depends(get_current_user)):
    """Craft a poster prompt + headline via Gemini. Image generation is disabled —
    no working image provider is available with the current credentials, so
    poster_image_url is always None (Content Studio renders text only)."""
    poster_prompt = (
        f"Cinematic Nissan {req.vehicle} automotive marketing poster, "
        f"dramatic studio lighting, car positioned dynamically"
        + (f" with {req.theme} theme" if req.theme else "")
        + ", Nissan red accent color, dark luxury background, "
        "professional commercial photography, 8K resolution, highly detailed, no text overlay"
    )
    headline = f"Drive the Nissan {req.vehicle}"
    offer_badge: Optional[str] = req.offer or None

    if has_llm():
        lm_data = llm_json(
            (
                f'Design a social poster for the Nissan {req.vehicle} on {req.channel}.'
                + (f' Occasion/theme: {req.theme}.' if req.theme else '')
                + (f' Offer: {req.offer}.' if req.offer else '')
                + ' Return JSON: {"headline":"2-5 word poster headline","offer_badge":"short badge or empty string",'
                '"poster_prompt":"vivid image-generation prompt (composition, lighting, Nissan red accent, dealership branding, social-ready)"}'
            ),
            system="You are a creative director. Respond ONLY with valid JSON, no markdown.",
            temperature=0.8,
            max_tokens=400,
        )
        if lm_data:
            if lm_data.get("poster_prompt"):
                poster_prompt = lm_data["poster_prompt"]
            if lm_data.get("headline"):
                headline = lm_data["headline"]
            if str(lm_data.get("offer_badge", "")).strip():
                offer_badge = str(lm_data["offer_badge"]).strip()

    return PosterResponse(
        poster_prompt=poster_prompt,
        headline=headline,
        offer_badge=offer_badge,
        poster_image_url=None,
    )


# ── Poster Banner (Gemini 3 image — real car photo composited on festive scene) ─

class BannerRequest(BaseModel):
    kind: str = "campaign"          # "campaign" | "event"
    title: str = ""                 # campaign name or event name
    theme: str = ""                 # day theme / event name
    headline: str = ""              # greeting headline rendered on the poster
    vehicle: Optional[str] = None
    offer: Optional[str] = None
    channel: Optional[str] = None
    image_b64: Optional[str] = None # single car photo (create) OR existing poster (refine), base64
    image_mime: str = "image/jpeg"
    # Multi-car campaigns: every selected car photo, base64, in render order.
    # Takes precedence over image_b64 when non-empty.
    images_b64: list[str] = []
    images_mime: list[str] = []
    logo_b64: Optional[str] = None  # user-selected logo, base64 — MUST be used as-is
    logo_mime: str = "image/png"
    logo2_b64: Optional[str] = None  # optional second logo (e.g. Nissan brand) — top-right
    logo2_mime: str = "image/png"
    instructions: Optional[str] = None  # extra user art-direction / refine comment
    mode: str = "create"            # "create" | "refine"
    force_regenerate: bool = False  # skip disk cache; always call Gemini
    # routing — where to file the saved poster
    campaign_id: Optional[str] = None
    event_id: Optional[str] = None
    day_num: Optional[int] = None
    day_date: Optional[str] = None  # YYYY-MM-DD

class BannerResponse(BaseModel):
    image_b64: str
    mime: str
    path: str                       # served path, e.g. /posters/campaigns/<id>/day01_2026-06-12.png


def _safe(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "_", s or "")[:80] or "x"


def _event_stem(req: "BannerRequest") -> str:
    """Clean filename stem for event posters: YYYY-MM-DD_EventName."""
    date_part = _safe(req.day_date or "undated")
    name_part = _safe(req.theme or req.title or "event")
    return f"{date_part}_{name_part}"


def _save_poster(req: "BannerRequest", data: bytes, ext: str) -> str:
    """Upload the poster under a structured object key and return its public Storage URL."""
    if req.kind == "campaign" and req.campaign_id:
        rel = Path("campaigns") / _safe(req.campaign_id) / f"day{(req.day_num or 0):02d}_{_safe(req.day_date or 'date')}.{ext}"
    elif req.kind == "event":
        ym = (req.day_date or "")[:7] or "undated"
        rel = Path("events") / ym / f"{_event_stem(req)}.{ext}"
    else:
        rel = Path("misc") / f"{uuid.uuid4().hex}.{ext}"
    mime = "image/png" if ext == "png" else "image/jpeg"
    return storage.upload(SUPABASE_POSTERS_BUCKET, rel.as_posix(), data, mime)


def _find_existing_poster(req: "BannerRequest") -> "str | None":
    """Return the Storage object key of an existing poster for this request, or None."""
    if req.kind == "campaign" and req.campaign_id:
        stem = f"day{(req.day_num or 0):02d}_{_safe(req.day_date or 'date')}"
        parent = f"campaigns/{_safe(req.campaign_id)}"
    elif req.kind == "event":
        ym = (req.day_date or "")[:7] or "undated"
        stem = _event_stem(req)
        parent = f"events/{ym}"
    else:
        return None
    for ext in ("jpg", "png"):
        candidate = f"{parent}/{stem}.{ext}"
        if storage.exists(SUPABASE_POSTERS_BUCKET, candidate):
            return candidate
    return None


@router.post("/poster/banner", response_model=BannerResponse)
@limiter.limit("5/minute")
def poster_banner(request: Request, req: BannerRequest, auth: AuthContext = Depends(get_current_user)):
    # For create mode: return existing file if already on disk (avoids Gemini re-call
    # when the DB write failed or the user re-opens the campaign).
    # force_regenerate=True bypasses this cache entirely and deletes the old file.
    if req.mode == "create" and not req.force_regenerate:
        existing = _find_existing_poster(req)
        if existing:
            data = storage.download(SUPABASE_POSTERS_BUCKET, existing)
            if data is not None:
                b64 = base64.b64encode(data).decode()
                ext = existing.rsplit(".", 1)[-1]
                mime = "image/png" if ext == "png" else "image/jpeg"
                path = storage.public_url(SUPABASE_POSTERS_BUCKET, existing)
                logger.info("[poster] cached in storage → %s", path)
                return BannerResponse(image_b64=b64, mime=mime, path=path)
            logger.warning("[poster] storage download failed for %s — regenerating", existing)
    elif req.force_regenerate:
        existing = _find_existing_poster(req)
        if existing:
            storage.remove(SUPABASE_POSTERS_BUCKET, existing)
            logger.info("[poster] force_regenerate — deleted cached %s", existing)

    # Car photos, in render order. images_b64 carries every car the user selected;
    # image_b64 stays the single-image path (and the existing poster on refine).
    if req.images_b64:
        images = [
            (b64, req.images_mime[i] if i < len(req.images_mime) else "image/jpeg")
            for i, b64 in enumerate(req.images_b64)
        ]
    elif req.image_b64:
        images = [(req.image_b64, req.image_mime)]
    else:
        images = []

    # Master prompt assembled in app/poster_prompt.py (single source of truth).
    prompt = build_poster_prompt(
        kind=req.kind, title=req.title, theme=req.theme, headline=req.headline,
        vehicle=req.vehicle, offer=req.offer, channel=req.channel,
        car_image_count=len(images), has_logo=bool(req.logo_b64),
        has_logo2=bool(req.logo2_b64),
        instructions=req.instructions, mode=req.mode,
    )
    result = gemini_image(
        prompt, images,
        req.logo_b64, req.logo_mime, req.logo2_b64, req.logo2_mime,
    )
    if not result:
        raise HTTPException(status_code=502, detail="Image generation failed — check Gemini key/quota (see API logs).")
    b64, mime = result
    ext = "png" if "png" in mime else "jpg"
    try:
        path = _save_poster(req, base64.b64decode(b64), ext)
        logger.info("[poster] saved → %s", path)
    except Exception as exc:
        logger.warning("[poster] save failed (%s) — returning b64 only", exc)
        path = ""
    return BannerResponse(image_b64=b64, mime=mime, path=path)


@router.post("/poster/regenerate", response_model=BannerResponse)
@limiter.limit("5/minute")
def poster_regenerate(request: Request, req: BannerRequest, auth: AuthContext = Depends(get_current_user)):
    """Force-regenerate a poster, ignoring any cached file in Storage."""
    req.force_regenerate = True
    return poster_banner(request, req, auth)


# ── Content Studio video attachment (YouTube publish needs a real video file,
# unlike the image/text channels — see app/routers/publish.py's youtube branch
# and app/services/youtube.py's upload_video) ────────────────────────────────

class VideoUploadResponse(BaseModel):
    video_url: str   # public Supabase Storage URL


@router.post("/video/upload", response_model=VideoUploadResponse)
async def video_upload(video: UploadFile = File(...), auth: AuthContext = Depends(get_current_user)):
    """Upload a Content Studio video attachment to Supabase Storage and return
    its public URL. Mirrors _save_poster's role for images — the returned URL
    is what gets persisted as campaign_days.video_url / opportunities.video_url."""
    tenant_id = auth.tenant_id
    ext = Path(video.filename or "").suffix.lower()
    if ext not in _ALLOWED_VIDEO_EXT:
        raise HTTPException(status_code=400, detail=f"Unsupported video format '{ext}'. Allowed: {sorted(_ALLOWED_VIDEO_EXT)}")

    contents = await video.read()
    if not contents:
        raise HTTPException(status_code=400, detail="Empty file")
    if len(contents) > _MAX_VIDEO_BYTES:
        raise HTTPException(status_code=413, detail=f"File exceeds {_MAX_VIDEO_BYTES // (1024 * 1024)} MB limit")

    object_key = f"{_safe(tenant_id)}/{uuid.uuid4().hex}{ext}"
    content_type = mimetypes.guess_type(object_key)[0] or "application/octet-stream"
    try:
        video_url = storage.upload(SUPABASE_VIDEOS_BUCKET, object_key, contents, content_type)
    except Exception as exc:
        logger.error("[video:upload] tenant=%s storage upload failed (%s)", tenant_id, exc)
        raise HTTPException(status_code=502, detail="Video upload to storage failed") from exc

    logger.info("[video:upload] tenant=%s saved → %s (%d bytes)", tenant_id, video_url, len(contents))
    return VideoUploadResponse(video_url=video_url)


# ── Content Studio poster upload (fallback when Gemini is over quota — the user
# supplies their own poster image, still published like a generated one) ───────

class PosterUploadResponse(BaseModel):
    path: str   # served path, e.g. /posters/campaigns/<id>/day01_<date>.png


@router.post("/poster/upload", response_model=PosterUploadResponse)
async def poster_upload(
    file: UploadFile = File(...),
    kind: str = Form("campaign"),
    campaign_id: Optional[str] = Form(None),
    event_id: Optional[str] = Form(None),
    day_num: Optional[int] = Form(None),
    day_date: Optional[str] = Form(None),
    theme: str = Form(""),
    title: str = Form(""),
    auth: AuthContext = Depends(get_current_user),
):
    """Save a user-uploaded poster under the same structured /posters folder as
    generated posters (served by main.py, publicly reachable via tunnel) so it
    can be published when Gemini is unavailable. Returns the served path, which
    the web app persists as poster_url via saveContentPosterUrl."""
    ext = Path(file.filename or "").suffix.lower()
    if ext not in _ALLOWED_IMAGE_EXT:
        raise HTTPException(status_code=400, detail=f"Unsupported image format '{ext}'. Allowed: {sorted(_ALLOWED_IMAGE_EXT)}")
    contents = await file.read()
    if not contents:
        raise HTTPException(status_code=400, detail="Empty file")
    if len(contents) > _MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail=f"File exceeds {_MAX_IMAGE_BYTES // (1024 * 1024)} MB limit")

    req = BannerRequest(
        kind=kind, campaign_id=campaign_id, event_id=event_id,
        day_num=day_num, day_date=day_date, theme=theme, title=title,
    )
    # Drop any prior poster at this stem so display/publish use the upload.
    # _find_existing_poster returns a Storage object key (str), removed via storage.remove.
    existing = _find_existing_poster(req)
    if existing:
        storage.remove(SUPABASE_POSTERS_BUCKET, existing)

    save_ext = "jpg" if ext in (".jpg", ".jpeg") else ext.lstrip(".")
    path = _save_poster(req, contents, save_ext)
    logger.info("[poster:upload] kind=%s saved → %s (%d bytes)", kind, path, len(contents))
    return PosterUploadResponse(path=path)


# ── AI Voice Marketing Assistant (Agent 9) ────────────────────────────────────
# Turn-by-turn voice Q&A → poster + copy. Poster only for v1 (content_type is
# always "poster" — see docs/AI-VOICE-MARKETING-ASSISTANT.md for the spec this
# implements, and app/agents/voice_assistant.py for the state machine).

class VoiceTurnMessage(BaseModel):
    role: str            # "assistant" | "user"
    text: str

class VoiceSlots(BaseModel):
    content_type: str = "poster"
    kind: Optional[str] = None
    purpose: Optional[str] = None
    vehicle: Optional[str] = None
    message: Optional[str] = None
    message_auto: bool = False
    date: Optional[str] = None
    end_date: Optional[str] = None
    time: Optional[str] = None
    channel: Optional[str] = None
    notes: Optional[str] = None
    # Set client-side when the user picks an existing Media Library photo
    # instead of describing the poster — used as a Gemini reference image.
    selected_media_url: Optional[str] = None

class VoiceGenerationResult(BaseModel):
    headline: str
    subheadline: str
    caption: str
    hashtags: list[str]
    cta: str
    poster_url: Optional[str] = None
    compliance: str = "unchecked"
    compliance_flags: list[str] = []
    post_id: Optional[str] = None
    # Raw per-platform result from POST /api/publish, e.g.
    # {"instagram": {"status": "success", "post_id": "..."}, "facebook": {"status": "skipped", "reason": "not_connected"}}
    publish_results: Optional[dict] = None

class VoiceTurnRequest(BaseModel):
    session_id: str
    utterance: str
    history: list[VoiceTurnMessage] = []
    slots: VoiceSlots
    today: str
    prior_status: str = "collecting"
    # Echoed back from the previous turn's response once a poster has been
    # generated — needed on the "reviewing" follow-up turns (publish/reject
    # decision) since the turn contract is stateless (spec §5).
    result: Optional[VoiceGenerationResult] = None

class VoiceTurnResponse(BaseModel):
    reply_text: str
    slots: VoiceSlots
    missing_slots: list[str]
    status: str          # "collecting" | "confirming" | "reviewing" | "published" | "rejected" | "cancelled"
    result: Optional[VoiceGenerationResult] = None


def _fetch_selected_media(url: Optional[str]) -> list[tuple[str, str]]:
    """Fetch a user-picked Media Library photo (public Storage URL) and base64-encode
    it as a Gemini reference image, same shape as Content Studio's images_b64 path."""
    if not url:
        return []
    try:
        resp = httpx.get(url, timeout=20)
        if resp.status_code == 200:
            mime = resp.headers.get("content-type", "image/jpeg").split(";")[0]
            return [(base64.b64encode(resp.content).decode(), mime)]
        logger.warning("[voice] selected media fetch failed: %s %s", resp.status_code, url)
    except Exception:
        logger.exception("[voice] selected media fetch failed")
    return []


def _generate_voice_content(slots: dict, auth: AuthContext) -> VoiceGenerationResult:
    vehicle = slots.get("vehicle") or derive_vehicle(slots.get("message"), slots.get("notes"))
    copy = generate_voice_copy(slots, vehicle)

    poster_url: Optional[str] = None
    poster_prompt: Optional[str] = None
    try:
        images = _fetch_selected_media(slots.get("selected_media_url"))
        # Include the user's own description in the theme text too, not just
        # `kind` — festive_scene() keys off occasion words like "independence"
        # or "diwali", which a category like "Brand Awareness Campaign" never
        # contains, so the actual described occasion would otherwise never
        # match and the background silently fell back to a generic showroom.
        occasion = f"{slots.get('message') or ''} {slots.get('kind') or ''}".strip()
        poster_prompt = build_poster_prompt(
            kind="voice", theme=occasion, headline=copy.get("headline") or "",
            vehicle=vehicle, offer=slots.get("notes"), channel=slots.get("channel") or "instagram",
            car_image_count=len(images),
            instructions=None if slots.get("message_auto") else slots.get("message"),
            mode="create",
        )
        result = gemini_image(poster_prompt, images)
        if result:
            b64, mime = result
            ext = "png" if "png" in mime else "jpg"
            poster_url = _save_poster(BannerRequest(kind="voice", title=(copy.get("headline") or "")[:80]),
                                       base64.b64decode(b64), ext)
    except Exception:
        # Never hard-fail the turn over a poster failure — copy is still returned,
        # the user can attach a poster manually via the existing /poster/upload flow.
        logger.exception("[voice] poster generation failed — returning copy-only result")

    compliance = compliance_agent.invoke({
        "caption": copy.get("caption") or "", "hashtags": copy.get("hashtags") or [],
        "offer": slots.get("notes"), "channel": slots.get("channel") or "instagram", "result": None,
    })["result"]

    post_id: Optional[str] = None
    try:
        resp = httpx.Client(base_url=SUPABASE_URL, timeout=15).post(
            "/rest/v1/campaign_posts",
            headers=rls_headers(auth.token),
            json={
                "id": str(uuid.uuid4()),
                "tenant_id": auth.tenant_id,
                "title": copy.get("headline"), "headline": copy.get("headline"),
                "subheadline": copy.get("subheadline"), "caption": copy.get("caption"),
                "cta": copy.get("cta"), "hashtags": copy.get("hashtags"),
                "channel": slots.get("channel") or "instagram", "status": "draft",
                "compliance": compliance.get("compliance"), "vehicle": vehicle,
                "offer": slots.get("notes"), "poster_url": poster_url, "poster_prompt": poster_prompt,
                "poster_provider": "gemini" if poster_url else None,
                "rejection_reason": "; ".join(compliance.get("flags") or []) or None,
                "kind": slots.get("kind"), "purpose": slots.get("purpose"), "source": "voice_assistant",
                "created_by": auth.user_id,
            },
        )
        if resp.status_code < 300:
            rows = resp.json()
            post_id = rows[0]["id"] if rows else None
        else:
            logger.warning("[voice] campaign_posts insert failed: %s %s", resp.status_code, resp.text[:300])
    except Exception:
        logger.exception("[voice] campaign_posts insert failed — returning generated content without a post_id")

    return VoiceGenerationResult(
        headline=copy.get("headline") or "", subheadline=copy.get("subheadline") or "",
        caption=copy.get("caption") or "", hashtags=copy.get("hashtags") or [], cta=copy.get("cta") or "",
        poster_url=poster_url, compliance=compliance.get("compliance") or "unchecked",
        compliance_flags=compliance.get("flags") or [], post_id=post_id,
    )


def _patch_campaign_post(post_id: str, auth: AuthContext, fields: dict) -> None:
    try:
        resp = httpx.Client(base_url=SUPABASE_URL, timeout=15).patch(
            "/rest/v1/campaign_posts",
            headers={**rls_headers(auth.token), "Prefer": "return=minimal"},
            params={"id": f"eq.{post_id}"},
            json=fields,
        )
        if resp.status_code >= 300:
            logger.warning("[voice] campaign_posts patch failed: %s %s", resp.status_code, resp.text[:300])
    except Exception:
        logger.exception("[voice] campaign_posts patch failed")


def _get_campaign_post_status(post_id: str, auth: AuthContext) -> Optional[str]:
    try:
        resp = httpx.Client(base_url=SUPABASE_URL, timeout=15).get(
            "/rest/v1/campaign_posts",
            headers=rls_headers(auth.token),
            params={"id": f"eq.{post_id}", "select": "status", "limit": "1"},
        )
        rows = resp.json() if resp.status_code < 300 else []
        return rows[0]["status"] if rows else None
    except Exception:
        logger.exception("[voice] campaign_posts status lookup failed")
        return None


def _publish_voice_content(prior: VoiceGenerationResult, auth: AuthContext) -> VoiceGenerationResult:
    """User approved the generated poster while reviewing — fan it out to every
    connected channel via the real POST /api/publish (app/routers/publish.py).
    Called in-process (same app), not a self-HTTP-call. That endpoint is
    `async def`; this endpoint is sync (see voice_turn's docstring reasoning),
    so it's run via asyncio.run() — safe here since FastAPI executes sync
    `def` handlers in a worker thread with no event loop of its own.

    Idempotency: if the client resends the same "yes, post it" turn (dropped
    response, retry, etc.), re-publishing would post the same content twice to
    real social accounts. Before publishing, re-check the row's current
    status — if it's already "published", skip the fan-out entirely and
    report success without posting again. This is a check-then-act guard, not
    a transactional lock, so it doesn't cover truly concurrent duplicate
    requests — but the client already disables the submit control while a
    turn is in flight, so the actual risk this closes is a dropped-response
    retry, not a race."""
    if prior.post_id and _get_campaign_post_status(prior.post_id, auth) == "published":
        logger.info("[voice] post %s already published — skipping duplicate publish", prior.post_id)
        return prior.model_copy(update={"publish_results": {"_idempotent": {"status": "skipped", "reason": "already_published"}}})

    pub_req = ChannelPublishRequest(
        caption=prior.caption, image_url=prior.poster_url,
        title=prior.headline, description=prior.subheadline, platforms=None,
    )

    async def _do_publish() -> dict:
        return await publish_channels(pub_req, auth)

    try:
        publish_results = asyncio.run(_do_publish())
    except Exception:
        logger.exception("[voice] publish fan-out failed")
        publish_results = {}

    any_success = any(isinstance(r, dict) and r.get("status") == "success" for r in publish_results.values())
    if prior.post_id:
        _patch_campaign_post(prior.post_id, auth, {
            "status": "published" if any_success else "approved",
            "approved_by": auth.user_id,
            "published_at": datetime.now(timezone.utc).isoformat() if any_success else None,
        })

    return prior.model_copy(update={"publish_results": publish_results})


def _mark_voice_content_rejected(prior: Optional[VoiceGenerationResult], auth: AuthContext) -> None:
    if prior and prior.post_id:
        _patch_campaign_post(prior.post_id, auth, {"status": "rejected", "approved_by": auth.user_id})


@router.post("/voice/turn", response_model=VoiceTurnResponse)
@limiter.limit("20/minute")
def voice_turn(request: Request, req: VoiceTurnRequest, auth: AuthContext = Depends(get_current_user)):
    turn = run_turn(req.utterance, [m.model_dump() for m in req.history], req.slots.model_dump(), req.today, req.prior_status)

    if turn.status == "ready":
        # Generation just fired — settle into "reviewing" once the poster+copy
        # are in hand, and ask for publish approval instead of the agent's own
        # transient "creating your poster now" line.
        result = _generate_voice_content(turn.slots, auth)
        status = "reviewing"
        reply_text = "Here's your poster — should I go ahead and post it to your connected channels?"
    elif turn.status == "publish_requested":
        if req.result:
            result = _publish_voice_content(req.result, auth)
            status = "published"
            pub = result.publish_results or {}
            if "_idempotent" in pub:
                reply_text = "This one's already posted — no need to post it again!"
            else:
                successes = [p for p, r in pub.items() if r.get("status") == "success"]
                blocked = {p: r.get("flags", []) for p, r in pub.items() if r.get("status") == "blocked"}
                if successes:
                    reply_text = f"Posted to {', '.join(successes)}!"
                elif blocked:
                    flag_text = "; ".join({f for flags in blocked.values() for f in flags}) or "brand guidelines"
                    reply_text = (
                        f"I couldn't post this — it doesn't meet brand guidelines ({flag_text}). "
                        "The draft is saved so you can revise it."
                    )
                else:
                    reply_text = (
                        "I couldn't post — none of your channels are connected yet. The draft is saved, "
                        "so you can publish it manually once a channel is connected."
                    )
        else:
            # Defensive: client lost the generated result somehow (fresh page
            # load mid-conversation) — nothing to publish.
            result, status = None, "reviewing"
            reply_text = "I've lost track of the generated poster — could you say that again?"
    elif turn.status == "rejected":
        _mark_voice_content_rejected(req.result, auth)
        result, status, reply_text = req.result, "rejected", turn.reply_text
    elif turn.status == "reviewing":
        # Ambiguous reply to the publish question — keep showing the poster.
        result, status, reply_text = req.result, "reviewing", turn.reply_text
    else:
        result, status, reply_text = None, turn.status, turn.reply_text

    return VoiceTurnResponse(
        reply_text=reply_text, slots=VoiceSlots(**turn.slots),
        missing_slots=turn.missing_slots, status=status, result=result,
    )


# ── Marketing Copilot (Agent 8) ───────────────────────────────────────────────

@router.post("/copilot/ask", response_model=CopilotResponse)
@limiter.limit("15/minute")
def copilot_ask(request: Request, req: CopilotRequest, auth: AuthContext = Depends(get_current_user)):
    result = copilot_agent.invoke({
        "question": req.question,
        "campaign_context": req.campaign_context,
        "snapshot_context": req.snapshot_context,
        "result": None,
    })
    return CopilotResponse(answer=result.get("result") or "No answer available.")


# ── Month Plan / Calendar (Agent 1 data feed) ─────────────────────────────────

_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
_CALENDARIFIC_UA = _BROWSER_UA

# Google's public India holiday calendar — free, no key/OAuth, no rate limit,
# exact (incl. lunar) festival dates. Primary source for monthly events.
_GOOGLE_ICAL_URL = (
    "https://calendar.google.com/calendar/ical/"
    "en.indian%23holiday%40group.v.calendar.google.com/public/basic.ics"
)
# Cache the whole parsed calendar for the process lifetime (refresh after 12h).
_ical_cache: dict = {"fetched_at": 0.0, "events": []}  # events: [(YYYYMMDD, summary)]


def _classify_occasion(name: str) -> str:
    n = name.lower()
    if any(w in n for w in ["republic day", "independence day", "gandhi", "new year", "labour", "may day"]):
        return "holiday"
    if any(w in n for w in ["pongal", "onam", "ugadi", "gudi padwa", "puthandu", "tamil", "bihu", "vishu", "sankranti"]):
        return "regional"
    if any(w in n for w in [
        "diwali", "deepavali", "holi", "eid", "ramadan", "ramzan", "navratri", "dussehra",
        "ganesh", "janmashtami", "raksha", "shivaratri", "jayanti", "purnima", "panchami",
        "navami", "chaturthi", "christmas", "muharram", "ashura", "bakrid", "guru", "puja", "navaratri",
    ]):
        return "festival"
    return "dealership"


async def _fetch_google_ical(month: int, year: int) -> list[dict]:
    """India holidays from Google's public iCal feed. [] on failure."""
    import time
    import re
    try:
        if not _ical_cache["events"] or (time.monotonic() - _ical_cache["fetched_at"]) > 43200:
            async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                resp = await client.get(_GOOGLE_ICAL_URL, headers={"User-Agent": _BROWSER_UA})
            if resp.status_code != 200:
                logger.warning("[month-plan] Google iCal HTTP %s", resp.status_code)
                return []
            events: list[tuple[str, str]] = []
            for ev in re.findall(r"BEGIN:VEVENT.*?END:VEVENT", resp.text, re.S):
                d = re.search(r"DTSTART(?:;VALUE=DATE)?:(\d{8})", ev)
                s = re.search(r"SUMMARY:(.+)", ev)
                if d and s:
                    events.append((d.group(1), s.group(1).strip().replace("\\,", ",")))
            _ical_cache["events"] = events
            _ical_cache["fetched_at"] = time.monotonic()
            logger.info("[month-plan] Google iCal cached %d events", len(events))

        prefix = f"{year}{month:02d}"
        out: list[dict] = []
        for ymd, summary in _ical_cache["events"]:
            if ymd.startswith(prefix):
                iso = f"{ymd[:4]}-{ymd[4:6]}-{ymd[6:8]}"
                out.append({
                    "date": iso,
                    "name": summary,
                    "kind": _classify_occasion(summary),
                    "theme": summary,
                    "suggestion": f"{summary} — build a themed dealership campaign around this occasion.",
                })
        logger.info("[month-plan] Google iCal → %d events for %s", len(out), prefix)
        return out
    except Exception as exc:
        logger.warning("[month-plan] Google iCal failed (%s)", exc)
        return []


async def _fetch_calendarific(month: int, year: int) -> list[dict]:
    """Query Calendarific for India holidays. Returns mapped opportunities, or
    [] on any failure (no key, Cloudflare 403, rate-limit 429, future-year)."""
    if not CALENDARIFIC_API_KEY:
        logger.info("[month-plan] no CALENDARIFIC_API_KEY — using fallback calendar")
        return []
    url = (
        f"https://calendarific.com/api/v2/holidays"
        f"?api_key={CALENDARIFIC_API_KEY}&country=IN&year={year}&month={month}"
    )
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(url, headers={"User-Agent": _CALENDARIFIC_UA, "Accept": "application/json"})
        if resp.status_code != 200:
            logger.warning("[month-plan] Calendarific HTTP %s: %s — using fallback", resp.status_code, resp.text[:200])
            return []
        data = resp.json()
        holidays: list[dict] = data.get("response", {}).get("holidays", [])
        prefix = f"{year}-{str(month).zfill(2)}"
        filtered = [h for h in holidays if h.get("date", {}).get("iso", "").startswith(prefix)]
        logger.info("[month-plan] Calendarific returned %d holidays for %s", len(filtered), prefix)
        return [
            {
                "date": h["date"]["iso"][:10],
                "name": h["name"],
                "kind": _map_kind(h.get("type", [])),
                "theme": h["name"],
                "suggestion": h.get("description") or f"{h['name']} — great opportunity for dealership promotions.",
            }
            for h in filtered
        ]
    except Exception as exc:
        logger.warning("[month-plan] Calendarific call failed (%s) — using fallback", exc)
        return []


@router.get("/calendar/month-plan")
async def month_plan(month: int, year: int, auth: AuthContext = Depends(get_current_user)):
    from app.calendar_data import fallback_opportunities

    # Source priority: Google iCal (free, exact festivals) → Calendarific → none.
    opportunities = await _fetch_google_ical(month, year)
    source = "google-ical"
    if not opportunities:
        opportunities = await _fetch_calendarific(month, year)
        source = "calendarific"

    if not opportunities:
        # Fully offline: deterministic India/Tamil Nadu calendar.
        opportunities = fallback_opportunities(month, year)
        source = "fallback"
    else:
        # Merge dealer-marketing days the holiday feeds omit (Father's Day,
        # World Environment Day, June Solstice, Mother's/Children's Day, …).
        seen = {o["name"].lower() for o in opportunities}
        for o in fallback_opportunities(month, year):
            if o["kind"] == "dealership" and o["name"].lower() not in seen:
                opportunities.append(o)

    opportunities.sort(key=lambda o: o["date"])
    logger.info("[month-plan] %d-%02d → %d opportunities (source=%s)", year, month, len(opportunities), source)
    return {"month": month, "year": year, "opportunities": opportunities}


# ── Campaign wizard AI-suggest (NVIDIA NIM) ──────────────────────────────────

@router.post("/campaign/suggest-description", response_model=SuggestDescriptionResponse)
def suggest_campaign_description(req: SuggestDescriptionRequest, auth: AuthContext = Depends(get_current_user)):
    if not has_llm():
        return SuggestDescriptionResponse(description=None)
    vehicles = ", ".join(v for v in req.vehicles if v) or "the featured Nissan vehicles"
    data = llm_json(
        (
            f'Write a 2–3 sentence campaign description for a Nissan dealership campaign: "{req.campaign_name}". '
            f'Type: {req.campaign_type}. Occasion: {req.occasion or "general"}. '
            f'Featured vehicles: {vehicles}. Primary goal: {req.goal or "general awareness"}. '
            'Mention ONLY the featured vehicles listed above — do NOT invent or name any other Nissan model. '
            'Keep it concise and action-oriented for the marketing team. '
            'Return JSON: {"description": "..."}'
        ),
        system=BRAND_SYSTEM_PROMPT,
        temperature=0.7,
        max_tokens=300,
    )
    return SuggestDescriptionResponse(description=(data or {}).get("description"))


@router.post("/campaign/suggest-hashtags", response_model=SuggestHashtagsResponse)
def suggest_campaign_hashtags(req: SuggestHashtagsRequest, auth: AuthContext = Depends(get_current_user)):
    if not has_llm():
        return SuggestHashtagsResponse(hashtags=[])
    city = req.region.split()[0] if req.region else "Chennai"
    data = llm_json(
        (
            f'Generate 8 campaign hashtags for Nissan campaign "{req.campaign_name}". '
            f'Type: {req.campaign_type}. Region: {req.region} (city: {city}). '
            f'Occasion: {req.occasion or "general"}. '
            'Always include #Nissan and #NissanIndia. '
            f'Mix campaign-specific, vehicle, regional (#{city}), and occupation hashtags. '
            'Return JSON: {"hashtags": ["#tag1", "#tag2", ...]}'
        ),
        system=BRAND_SYSTEM_PROMPT,
        temperature=0.7,
        max_tokens=300,
    )
    hashtags = (data or {}).get("hashtags", [])
    return SuggestHashtagsResponse(hashtags=hashtags if isinstance(hashtags, list) else [])


def _map_kind(types: list[str]) -> str:
    joined = " ".join(types).lower()
    if any(t in joined for t in ["national", "public", "common local"]):
        return "holiday"
    if any(t in joined for t in ["local", "state", "observance"]):
        return "regional"
    if any(t in joined for t in ["religious", "hindu", "muslim", "christian", "jewish", "buddhist", "sikh"]):
        return "festival"
    return "dealership"


# ── Recommended Campaigns (Agent 2 — rule-based) ─────────────────────────────

@router.get("/campaigns/recommended")
def recommended_campaigns(auth: AuthContext = Depends(get_current_user)):
    return [
        {"title": "Push the Magnite this month", "rationale": "Magnite drives ~42% of your leads — double down with a dedicated SUV-compact campaign.", "priority": "high", "vehicle": "Magnite"},
        {"title": "Promote the SUV segment", "rationale": "Rising SUV demand in your region; bundle X-Trail + Magnite with festive finance.", "priority": "high", "vehicle": "X-Trail"},
        {"title": "Weekend test-drive drive", "rationale": "Walk-ins convert 3x better after a test drive — run a weekend booking campaign.", "priority": "medium", "vehicle": None},
        {"title": "Monsoon service & accessories", "rationale": "Seasonal service revenue + re-engagement of existing customers.", "priority": "low", "vehicle": None},
    ]
