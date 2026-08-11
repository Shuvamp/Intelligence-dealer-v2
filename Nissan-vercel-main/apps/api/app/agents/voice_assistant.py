"""Agent — AI Voice Marketing Assistant: turn-by-turn slot collection + copy generation.

Nissan-specific instantiation of docs/AI-VOICE-MARKETING-ASSISTANT.md. Poster-only
for v1 — content_type is always "poster" (pre-filled by the caller), video is not
offered. Status is always computed deterministically in code from the slot state,
never taken from the LLM's own opinion of whether the conversation is "done" —
the LLM (when available) is used ONLY to extract slot values from the utterance;
reply_text is always composed here, not read from the LLM's output.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Optional, TypedDict

from langgraph.graph import StateGraph, END

from app.llm import has_llm, llm_json

logger = logging.getLogger(__name__)

# ── Nissan closed sets — mirror apps/web/src/lib/types.ts:667-681 verbatim. ──
# Keep these two lists in sync with the frontend TS unions (CampaignType /
# CampaignGoal) — do not invent a different taxonomy here.
KIND_LIST = [
    "Event Campaign",
    "Festival Campaign",
    "Vehicle Promotion",
    "Service Promotion",
    "Seasonal Campaign",
    "Brand Awareness Campaign",
]
PURPOSE_LIST = [
    "Lead Generation",
    "Test Drive Booking",
    "Sales Promotion",
    "Brand Awareness",
    "Service Promotion",
    "Customer Retention",
]
# Matches the post_channel Postgres enum (0010_marketing.sql) — lowercase, no
# linkedin/youtube/x (those exist in Content Studio's picker but not this enum).
CHANNEL_LIST = ["facebook", "instagram", "google_business", "whatsapp"]
# From BRAND_SYSTEM_PROMPT in app/routers/marketing.py — the Nissan lineup.
VEHICLE_MODELS = ["Tekton", "Magnite", "X-Trail", "Kicks", "Terrano", "Sunny"]

KIND_TO_PURPOSE = {
    "Vehicle Promotion": "Sales Promotion",
    "Service Promotion": "Service Promotion",
    "Event Campaign": "Brand Awareness",
    "Festival Campaign": "Brand Awareness",
    "Seasonal Campaign": "Sales Promotion",
    "Brand Awareness Campaign": "Brand Awareness",
}

# content_type is pre-filled "poster" by the caller and never asked about —
# only kind/message/date are walked here (purpose is defaulted, not asked).
REQUIRED_ASK_ORDER = ["kind", "message", "date"]

AFFIRMATIVE = re.compile(
    r"\b(yes|yeah|yep|sure|go ahead|okay|ok|confirm|approve|do it|correct|right|aamaam|aama|seri"
    r"|post it|publish it|share it)\b",
    re.I,
)
NEGATIVE = re.compile(
    r"\b(no|nope|cancel|stop|don'?t|wait|hold on|not now|venaam|illa)\b",
    re.I,
)

_ISO_DATE_RE = re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")
_DURATION_RE = re.compile(r"\bfor (\d+)\s*(day|week)s?\b", re.I)
_WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]

_KIND_KEYWORDS: list[tuple[str, list[str]]] = [
    ("Vehicle Promotion", [m.lower() for m in VEHICLE_MODELS]
        + ["test drive", "new car", "launch", "vehicle promotion"]),
    ("Service Promotion", ["service", "maintenance", "repair", "amc", "checkup", "check-up"]),
    ("Festival Campaign", ["diwali", "pongal", "christmas", "eid", "new year", "navratri", "holi",
        "onam", "festival"]),
    ("Seasonal Campaign", ["monsoon", "summer", "winter", "season", "rainy"]),
    ("Event Campaign", ["event", "expo", "meet", "showcase", "exhibition"]),
    ("Brand Awareness Campaign", ["brand", "awareness"]),
]


def is_affirmative(text: str) -> bool:
    return bool(AFFIRMATIVE.search(text or "")) and not is_negative(text)


def is_negative(text: str) -> bool:
    return bool(NEGATIVE.search(text or ""))


class Slots(TypedDict, total=False):
    content_type: str
    kind: Optional[str]
    purpose: Optional[str]
    message: Optional[str]
    date: Optional[str]
    end_date: Optional[str]
    channel: Optional[str]
    notes: Optional[str]


@dataclass
class TurnResult:
    reply_text: str
    slots: dict
    missing_slots: list = field(default_factory=list)
    status: str = "collecting"


class VoiceState(TypedDict):
    utterance: str
    history: list
    slots: dict
    today: str
    prior_status: str
    route: str
    reply_text: str
    missing: list
    status: str


# ── Slot classification (deterministic, no LLM) ──────────────────────────────

def _classify_kind(text: str) -> Optional[str]:
    t = (text or "").lower()
    for kind, keywords in _KIND_KEYWORDS:
        if any(kw in t for kw in keywords):
            return kind
    return None


def _next_weekday(today: date, weekday_idx: int) -> date:
    days_ahead = (weekday_idx - today.weekday()) % 7
    days_ahead = days_ahead or 7  # "monday" said on a Monday means *next* Monday
    return today + timedelta(days=days_ahead)


def _parse_date_fallback(text: str, today: date) -> tuple[Optional[str], Optional[str]]:
    t = (text or "").lower()

    isos = _ISO_DATE_RE.findall(text or "")
    if isos:
        return isos[0], (isos[1] if len(isos) > 1 else None)

    start: Optional[date] = None
    # Bare relative-date words ("today"/"tomorrow"/weekday names/"this
    # weekend") are only trusted on short, direct answers (e.g. a reply of
    # just "tomorrow" to "When do you need this?"). A long caption/message
    # that happens to contain "today" as part of a CTA ("book a test drive
    # today") must NOT be misread as a date statement.
    if len(t.split()) <= 6:
        if "tomorrow" in t:
            start = today + timedelta(days=1)
        elif "today" in t:
            start = today
        elif "this weekend" in t or "weekend" in t:
            start = _next_weekday(today, 5)  # Saturday
        else:
            for i, wd in enumerate(_WEEKDAYS):
                if wd in t:
                    start = _next_weekday(today, i)
                    break

    dur = _DURATION_RE.search(t)
    if dur:
        n = int(dur.group(1))
        unit_days = 7 if dur.group(2) == "week" else 1
        base = start or today
        end = base + timedelta(days=n * unit_days - 1)
        return base.isoformat(), end.isoformat()

    return (start.isoformat(), None) if start else (None, None)


def _extract_fallback(utterance: str, today: str, known_slots: dict) -> dict:
    """Rule-based extractor — no LLM key needed, never breaks the conversation (spec §8)."""
    out: dict = {}

    kind = _classify_kind(utterance)
    if kind and not known_slots.get("kind"):
        out["kind"] = kind

    today_d = date.fromisoformat(today)
    d, end = _parse_date_fallback(utterance, today_d)
    if d and not known_slots.get("date"):
        out["date"] = d
    if end and not known_slots.get("end_date"):
        out["end_date"] = end

    # If nothing else matched this turn and message is still open, the raw
    # utterance IS the message (spec §8's final fallback rule).
    if not out and not known_slots.get("message"):
        trimmed = (utterance or "").strip()
        if trimmed:
            out["message"] = trimmed

    return out


# ── LLM extraction ────────────────────────────────────────────────────────────

def _build_extract_system() -> str:
    return (
        "You are a voice assistant helping a Nissan dealership marketing user create a "
        "poster through spoken conversation.\n\n"
        f"Valid kind values (use exactly one, or omit): {', '.join(KIND_LIST)}\n"
        f"Valid purpose values (use exactly one, or omit): {', '.join(PURPOSE_LIST)}\n"
        "Valid content_type value: \"poster\" only (video is not available yet — never "
        "propose or set content_type to \"video\").\n"
        f"Nissan models the dealership sells: {', '.join(VEHICLE_MODELS)} — mentioning one "
        "is a cue for the `message` field; there is no separate vehicle field.\n\n"
        "From the user's LATEST utterance — using conversation history and today's date to "
        "resolve relative dates like \"tomorrow\" or \"next weekend\" — extract any of these "
        "fields the user has now specified or changed: kind, purpose (ONLY if explicitly "
        "stated), message, date (YYYY-MM-DD), end_date (YYYY-MM-DD), channel, notes.\n\n"
        "Return ONLY this JSON, no markdown, no explanation:\n"
        '{"slots": {"kind": "...", "purpose": "...", "message": "...", "date": "...", '
        '"end_date": "...", "channel": "...", "notes": "..."}}\n\n'
        "Only include keys you actually found or are changing this turn — omit keys you "
        "didn't find (never set a key to null or an empty string)."
    )


def _extract_llm(utterance: str, history: list, slots: dict, today: str) -> Optional[dict]:
    known = ", ".join(f"{k}={v}" for k, v in slots.items() if v) or "none yet"
    convo = "\n".join(f'{h.get("role")}: {h.get("text")}' for h in (history or [])[-10:])
    prompt = (
        f"Today: {today}\n"
        f"Known so far: {known}\n\n"
        f"Conversation so far:\n{convo}\n\n"
        f'Latest user utterance: "{utterance}"\n\n'
        "Return ONLY the JSON described in the system prompt."
    )
    return llm_json(prompt, system=_build_extract_system(), temperature=0.3, max_tokens=400)


_ISO_DATE_FULL_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# Case-insensitive lookup back to the canonical KIND_LIST/PURPOSE_LIST casing —
# the LLM often echoes the user's own casing (e.g. "vehicle promotion") rather
# than the exact list casing ("Vehicle Promotion"), so an exact-match check
# would silently drop an otherwise-correct answer.
_KIND_LOOKUP = {k.lower(): k for k in KIND_LIST}
_PURPOSE_LOOKUP = {p.lower(): p for p in PURPOSE_LIST}


def _validate_extracted(data: Optional[dict]) -> dict:
    """Post-call validation per spec §7 — drop anything outside the closed sets."""
    if not isinstance(data, dict):
        return {}
    slots_in = data.get("slots")
    if not isinstance(slots_in, dict):
        return {}

    out: dict = {}
    kind_val = slots_in.get("kind")
    if isinstance(kind_val, str) and kind_val.strip().lower() in _KIND_LOOKUP:
        out["kind"] = _KIND_LOOKUP[kind_val.strip().lower()]
    purpose_val = slots_in.get("purpose")
    if isinstance(purpose_val, str) and purpose_val.strip().lower() in _PURPOSE_LOOKUP:
        out["purpose"] = _PURPOSE_LOOKUP[purpose_val.strip().lower()]
    if isinstance(slots_in.get("message"), str) and slots_in["message"].strip():
        out["message"] = slots_in["message"].strip()
    for key in ("date", "end_date"):
        v = slots_in.get(key)
        if isinstance(v, str) and _ISO_DATE_FULL_RE.match(v):
            out[key] = v
    ch = slots_in.get("channel")
    if isinstance(ch, str) and ch.strip().lower() in CHANNEL_LIST:
        out["channel"] = ch.strip().lower()
    if isinstance(slots_in.get("notes"), str) and slots_in["notes"].strip():
        out["notes"] = slots_in["notes"].strip()
    return out


def derive_vehicle(message: Optional[str], notes: Optional[str]) -> Optional[str]:
    text = f"{message or ''} {notes or ''}".lower()
    for model in VEHICLE_MODELS:
        if model.lower() in text:
            return model
    return None


# ── Question / summary text ───────────────────────────────────────────────────

_QUESTIONS = {
    "kind": "What's this for — a vehicle promotion, service offer, event, festival, "
            "seasonal push, or brand awareness?",
    "message": "What's the caption or key message you'd like on it?",
    "date": "When do you need this?",
}


def _next_question(missing: list) -> str:
    for slot in REQUIRED_ASK_ORDER:
        if slot in missing:
            return _QUESTIONS[slot]
    return "Got it — shall I go ahead?"


def _summary_and_confirm(slots: dict) -> str:
    kind = slots.get("kind") or "campaign"
    message = slots.get("message") or ""
    when = slots.get("date") or ""
    return f'Here\'s what I have: a {kind} poster — "{message}" — for {when}. Shall I go ahead?'


def _missing(slots: dict) -> list:
    return [s for s in REQUIRED_ASK_ORDER if not slots.get(s)]


# ── LangGraph: check (conditional edge: cancel / review / extract) → … ──────

def _check_node(state: VoiceState) -> VoiceState:
    if state["prior_status"] == "reviewing":
        # Poster already generated — this turn is purely a publish yes/no,
        # never slot extraction (there's nothing left to extract).
        route = "review"
    elif is_negative(state["utterance"]) and state["prior_status"] in ("collecting", "confirming"):
        route = "cancel"
    else:
        route = "extract"
    return {**state, "route": route}


def _route_turn(state: VoiceState) -> str:
    return state["route"]


def _cancel_node(state: VoiceState) -> VoiceState:
    return {
        **state,
        "status": "cancelled",
        "missing": [],
        "reply_text": "No problem — cancelled. Want to start a new one?",
    }


def _review_decision_node(state: VoiceState) -> VoiceState:
    """prior_status == "reviewing": the poster is already generated and shown —
    this turn decides whether to publish it. `publish_requested` and the actual
    `/api/publish` call are the router's job (app/routers/marketing.py), same
    split as `ready` triggering `_generate_voice_content` there."""
    utterance = state["utterance"]
    if is_affirmative(utterance):
        status, reply = "publish_requested", "Posting now…"
    elif is_negative(utterance):
        status, reply = "rejected", (
            "No problem — I won't post it. The draft is saved if you want to "
            "publish it manually later."
        )
    else:
        status, reply = "reviewing", "Should I go ahead and post it to your connected channels?"
    return {**state, "status": status, "missing": [], "reply_text": reply}


def _extract_node(state: VoiceState) -> VoiceState:
    utterance = state["utterance"]
    slots = dict(state["slots"])

    extracted: dict = {}
    if utterance.strip():
        if has_llm():
            extracted = _validate_extracted(_extract_llm(utterance, state["history"], slots, state["today"]))
        # Always run the deterministic extractor too, to backstop fields the
        # LLM missed (real LLM output is imperfect — e.g. it may catch `date`
        # but not notice a vehicle-model mention implies `kind`) — never
        # overrides what the LLM already found, only fills remaining gaps.
        # This is also what fires the conversation forward when there's no
        # LLM key at all (extracted starts empty in that case).
        for k, v in _extract_fallback(utterance, state["today"], {**slots, **extracted}).items():
            extracted.setdefault(k, v)

    # Merge — never let a previously-filled slot regress to empty (`extracted`
    # only ever contains truthy values, so this is a safe shallow merge).
    slots.update(extracted)
    return {**state, "slots": slots}


def _finalize_node(state: VoiceState) -> VoiceState:
    slots = dict(state["slots"])
    missing = _missing(slots)

    if missing:
        status = "collecting"
        reply = _next_question(missing)
    elif state["prior_status"] == "confirming" and is_affirmative(state["utterance"]):
        status = "ready"
        if not slots.get("purpose"):
            slots["purpose"] = KIND_TO_PURPOSE.get(slots.get("kind"))
            if not slots["purpose"]:
                # Defensive only — every KIND_LIST entry has a mapping today.
                missing = ["purpose"]
                status = "collecting"
                reply = "And what's the main goal — leads, test drives, sales, or brand awareness?"
        if status == "ready":
            reply = "Great — creating your poster now."
    else:
        status = "confirming"
        reply = _summary_and_confirm(slots)

    return {**state, "slots": slots, "missing": missing, "status": status, "reply_text": reply}


_g = StateGraph(VoiceState)
_g.add_node("check", _check_node)
_g.add_node("cancel", _cancel_node)
_g.add_node("review_decision", _review_decision_node)
_g.add_node("extract", _extract_node)
_g.add_node("finalize", _finalize_node)
_g.set_entry_point("check")
_g.add_conditional_edges("check", _route_turn, {"cancel": "cancel", "review": "review_decision", "extract": "extract"})
_g.add_edge("cancel", END)
_g.add_edge("review_decision", END)
_g.add_edge("extract", "finalize")
_g.add_edge("finalize", END)
voice_agent = _g.compile()


def run_turn(utterance: str, history: list, slots: dict, today: str, prior_status: str) -> TurnResult:
    """Entry point for the router. `slots` must already have content_type="poster"."""
    out = voice_agent.invoke({
        "utterance": utterance or "",
        "history": history or [],
        "slots": dict(slots or {}),
        "today": today,
        "prior_status": prior_status or "collecting",
        "route": "",
        "reply_text": "",
        "missing": [],
        "status": "collecting",
    })
    return TurnResult(
        reply_text=out["reply_text"],
        slots=out["slots"],
        missing_slots=out["missing"],
        status=out["status"],
    )


# ── Copy generation (spec §10.1) — sibling to content_generation.py's pattern,
# not an adapter onto it (ContentState has no kind/purpose/date fields). ────────

VOICE_COPY_SYSTEM = (
    "You are a marketing copywriter for a Nissan dealership in India (Tamil Nadu). "
    "Brand voice: confident, aspirational, friendly. Indian audience; ₹ for prices. "
    "Mention a specific Nissan model ONLY if one is given below — never invent one. "
    "Respond with valid JSON only, no markdown."
)

_PURPOSE_CTA = {
    "Lead Generation": "Book a Test Drive",
    "Test Drive Booking": "Book a Test Drive",
    "Sales Promotion": "Claim This Offer",
}


def generate_voice_copy(slots: dict, vehicle: Optional[str]) -> dict:
    if has_llm():
        prompt = (
            f'Kind: {slots.get("kind")}. Purpose: {slots.get("purpose")}. '
            f'Key message: {slots.get("message")}. Date: {slots.get("date")}.'
            + (f' Vehicle: {vehicle}.' if vehicle else '')
            + (f' Notes: {slots["notes"]}.' if slots.get("notes") else '')
            + (f' Channel: {slots["channel"]}.' if slots.get("channel") else '')
            + ' Return ONLY valid JSON: {"headline":"...","subheadline":"...","caption":"...",'
              '"hashtags":["#..."],"cta":"..."}'
        )
        result = llm_json(prompt, system=VOICE_COPY_SYSTEM, temperature=0.7, max_tokens=512)
        if isinstance(result, dict) and result.get("caption"):
            return result
        logger.warning("[voice_assistant] copy LLM empty/failed — using fallback")

    return _copy_fallback(slots, vehicle)


def _copy_fallback(slots: dict, vehicle: Optional[str]) -> dict:
    message = slots.get("message") or "Something new from Nissan"
    kind = slots.get("kind") or "Campaign"
    purpose = slots.get("purpose") or ""
    cta = _PURPOSE_CTA.get(purpose, "Enquire Now")
    v = vehicle or "Nissan"
    return {
        "headline": message if len(message) <= 40 else f"{kind} — {v}",
        "subheadline": f"{kind} at your Nissan dealership",
        "caption": f"🚗 {message} — {cta.lower()} today!",
        "hashtags": ["#Nissan", f"#Nissan{v.replace(' ', '')}", "#NissanIndia"],
        "cta": cta,
    }
