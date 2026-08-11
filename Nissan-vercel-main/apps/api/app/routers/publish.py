"""
Social publishing API — multi-platform fan-out.

POST /api/publish fans a single creative out to every connected channel for a
tenant. Each platform publishes independently: one platform's failure never
blocks the others. The response carries a per-platform status block.

  - LinkedIn : real UGC image/text publishing via app.services.linkedin
  - YouTube  : real video upload via app.services.youtube (videos.insert) —
    requires req.video_url; skipped with reason="video_required" if absent
  - Facebook : real Page post via app.services.facebook — /photos when an
    image is attached, /feed for text-only
  - Instagram : real post via app.services.instagram (media container +
    media_publish) — requires req.image_url (a publicly-reachable URL, not
    image_base64 — Instagram's Graph API fetches the image itself); skipped
    with reason="image_required"/"image_url_required" if unusable.
"""
import asyncio
import base64
import logging

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel

from app.agents.brand_compliance import compliance_agent
from app.auth import AuthContext, get_current_user
from app.services import channel_store, instagram_analytics_store, linkedin_analytics_store
from app.services.facebook import FacebookPublishError, publish_post as facebook_publish
from app.services.instagram import InstagramPublishError, publish_post as instagram_publish
from app.services.linkedin import LinkedInPublishError, publish_post as linkedin_publish
from app.services.youtube import publish_video_from_url as youtube_publish

logger = logging.getLogger(__name__)
router = APIRouter()

# Platforms attempted when the caller doesn't pin a subset.
_DEFAULT_PLATFORMS = ["instagram", "facebook", "linkedin", "youtube"]


class PublishRequest(BaseModel):
    caption: str
    image_url: str | None = None      # fetched server-side into bytes
    image_base64: str | None = None   # optional inline image (data-URI tolerated)
    title: str | None = None
    description: str | None = None
    platforms: list[str] | None = None  # default: all connected of _DEFAULT_PLATFORMS
    video_url: str | None = None        # required for youtube — Supabase Storage URL
    privacy_status: str = "private"     # youtube only: private | unlisted | public


async def _resolve_image_bytes(image_url: str | None, image_base64: str | None) -> bytes:
    if image_base64:
        payload = image_base64.split(",", 1)[-1]  # strip any data: URI prefix
        return base64.b64decode(payload)
    if image_url:
        async with httpx.AsyncClient(follow_redirects=True) as client:
            r = await client.get(image_url, timeout=30)
            r.raise_for_status()
            return r.content
    return b""


async def _publish_one(
    platform: str, req: PublishRequest, auth: AuthContext, tenant_id: str, image_bytes: bytes,
) -> tuple[str, dict]:
    """One platform's publish attempt — isolated so `publish()` can run every
    platform concurrently (asyncio.gather) instead of one at a time. Never
    raises: every failure mode is caught and returned as a result dict, same
    contract as before the parallelization."""
    row = await channel_store.get(tenant_id, platform, token=auth.token)
    connected = bool(row and row.get("status") == "connected" and row.get("access_token"))
    if not connected:
        return platform, {"status": "skipped", "reason": "not_connected"}

    # Brand compliance is enforced HERE — the actual publish choke point —
    # not just at content-generation time, so every caller of this endpoint
    # (Content Studio, the voice assistant, anything else) gets the same
    # guarantee: flagged content never reaches a real, connected account.
    compliance = compliance_agent.invoke({
        "caption": req.caption or "", "hashtags": [],
        "offer": None, "channel": platform, "result": None,
    })["result"]
    if compliance.get("compliance") == "flagged":
        logger.warning("[publish:%s] blocked by compliance: %s", platform, compliance.get("flags"))
        return platform, {"status": "blocked", "reason": "compliance", "flags": compliance.get("flags", [])}

    try:
        if platform == "linkedin":
            res = await linkedin_publish(
                row["access_token"],
                req.caption,
                image_bytes or None,
                title=req.title or "",
                description=req.description or "",
            )
            # Record the post URN so the analytics poller can later fetch its
            # metrics. Best-effort — never fail publish.
            urn = res.get("post_id") if isinstance(res, dict) else None
            if urn:
                try:
                    await linkedin_analytics_store.insert_post(
                        tenant_id, urn, req.caption or "", req.title or "",
                        org_urn=row.get("linkedin_org_urn"),
                        image_asset_urn=res.get("asset_urn"),
                    )
                except Exception:  # noqa: BLE001
                    logger.warning("[publish:linkedin] could not record URN %s", urn)
            return platform, res
        elif platform == "youtube":
            return platform, await youtube_publish(
                tenant_id, row, req.title or "", req.description or "",
                req.video_url, req.privacy_status,
            )
        elif platform == "facebook":
            page_id = row.get("page_id")
            page_token = row.get("access_token")
            logger.info(
                "[publish:facebook] tenant=%s page_id=%s page_name=%s caption_len=%d has_image=%s",
                tenant_id, page_id, row.get("page_name"), len(req.caption or ""), bool(image_bytes),
            )
            if not page_id:
                logger.error("[publish:facebook] tenant=%s missing page_id on connection row", tenant_id)
                return platform, {"status": "error", "error": "Facebook connection missing page_id — reconnect"}
            return platform, await facebook_publish(page_id, page_token, req.caption, image_bytes or None)
        elif platform == "instagram":
            ig_user_id = row.get("instagram_id")
            if not ig_user_id:
                logger.error("[publish:instagram] tenant=%s missing instagram_id on connection row", tenant_id)
                return platform, {"status": "error", "error": "Instagram connection missing instagram_id — reconnect"}
            if not req.image_url:
                # Instagram's Graph API fetches the image itself — a public
                # URL is required, image_base64 can't be used here.
                return platform, {"status": "skipped", "reason": "image_url_required" if req.image_base64 else "image_required"}
            logger.info(
                "[publish:instagram] tenant=%s ig_user_id=%s caption_len=%d",
                tenant_id, ig_user_id, len(req.caption or ""),
            )
            res = await instagram_publish(ig_user_id, row["access_token"], req.caption, req.image_url)
            # Record the media ID so the analytics poller can track this
            # post's likes/comments — best-effort, never fail publish.
            media_id = res.get("post_id") if isinstance(res, dict) else None
            if media_id:
                try:
                    await instagram_analytics_store.insert_post(
                        tenant_id, media_id, req.caption or "",
                        media_type="IMAGE", media_url=req.image_url,
                    )
                except Exception:  # noqa: BLE001
                    logger.warning("[publish:instagram] could not record media_id %s", media_id)
            return platform, res
        else:
            return platform, {"status": "skipped", "reason": "publishing_not_implemented"}
    except LinkedInPublishError as e:
        logger.error("[publish:%s] %s", platform, e)
        return platform, {"status": "error", "error": str(e)}
    except FacebookPublishError as e:
        logger.error("[publish:facebook] %s", e)
        return platform, {"status": "error", "error": str(e)}
    except InstagramPublishError as e:
        logger.error("[publish:instagram] %s", e)
        return platform, {"status": "error", "error": str(e)}
    except Exception as e:  # noqa: BLE001 — isolate per-platform failures
        logger.exception("[publish:%s] unexpected error", platform)
        return platform, {"status": "error", "error": str(e)}


@router.post("")
async def publish(req: PublishRequest, auth: AuthContext = Depends(get_current_user)):
    tenant_id = auth.tenant_id
    targets = req.platforms or _DEFAULT_PLATFORMS

    # Fetch the creative once; reuse across platforms. A fetch failure degrades
    # gracefully (LinkedIn falls back to a text-only share).
    image_bytes = b""
    try:
        image_bytes = await _resolve_image_bytes(req.image_url, req.image_base64)
    except Exception as e:  # noqa: BLE001 — log + continue, don't abort the whole request
        logger.warning("[publish] image fetch failed: %s", e)

    # Every platform runs concurrently — previously this awaited one at a
    # time, so a slow/hanging platform delayed every platform behind it.
    # _publish_one() never raises, so plain gather() (no return_exceptions)
    # is safe: nothing here can cancel a sibling task.
    pairs = await asyncio.gather(*(_publish_one(p, req, auth, tenant_id, image_bytes) for p in targets))
    return dict(pairs)
