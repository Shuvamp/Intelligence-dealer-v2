"""Voice Campaign Assistant — conversational slot-filling for CampaignPlanInput.

Single-node LangGraph (same minimal shape as content_generation.py) that turns
one user utterance + running slot state into: newly-extracted slot values plus
a short spoken reply_text. Pinned to Groq (provider="grok") per product
decision — independent of whichever provider app/llm.py's default Claude→Grok
chain would otherwise pick for other agents.

The turn-by-turn state machine (missing-slot bookkeeping, collecting /
confirming / ready / cancelled transitions) is NOT decided here — it lives in
the router (app/routers/marketing.py) so it can be computed deterministically
in Python rather than trusted from the LLM's own opinion. This module only
answers "what did the user just tell us, and what should we say back".
"""
from __future__ import annotations

import logging
import re
from datetime import date, timedelta
from typing import Optional, TypedDict

from langgraph.graph import StateGraph, END

from app.llm import llm_json

logger = logging.getLogger(__name__)

# ── Closed sets (mirrors CAMPAIGN_TYPES / GOALS in CampaignPlannerWizard.tsx —
# no shared-constants mechanism exists between the TS and Python sides of this
# repo, so these two lists must be kept in sync by hand on future changes.) ──

CAMPAIGN_TYPES: list[str] = [
    "Event Campaign",
    "Festival Campaign",
    "Vehicle Promotion",
    "Service Promotion",
    "Seasonal Campaign",
    "Brand Awareness Campaign",
]

GOALS: list[str] = [
    "Lead Generation",
    "Test Drive Booking",
    "Sales Promotion",
    "Brand Awareness",
    "Service Promotion",
    "Customer Retention",
]

TYPE_TO_GOAL: dict[str, str] = {
    "Event Campaign": "Brand Awareness",
    "Festival Campaign": "Brand Awareness",
    "Vehicle Promotion": "Sales Promotion",
    "Service Promotion": "Service Promotion",
    "Seasonal Campaign": "Sales Promotion",
    "Brand Awareness Campaign": "Brand Awareness",
}

# Same lineup already hardcoded in marketing.py's BRAND_SYSTEM_PROMPT — used
# only by the no-LLM deterministic fallback; the LLM path is not restricted to
# this list since a dealer's real Media Library may hold other model names.
KNOWN_VEHICLES: list[str] = ["Tekton", "Magnite", "X-Trail", "Kicks", "Terrano", "Sunny"]

REQUIRED_SLOTS: list[str] = ["campaign_type", "vehicles", "start_date", "end_date"]

_WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]


# ── LLM prompt ────────────────────────────────────────────────────────────────

VOICE_AGENT_SYSTEM = (
    "You are a voice assistant helping a Nissan dealership marketing user create a "
    "social media ad campaign through spoken conversation (English, sometimes mixed "
    "with Tamil words — 'Tanglish').\n\n"
    f"Valid campaign_type values (use exactly one of these strings, or omit): {CAMPAIGN_TYPES}\n"
    f"Valid goal values (use exactly one of these strings, or omit): {GOALS}\n\n"
    "From the user's LATEST utterance — using the conversation history and today's date "
    "to resolve relative dates like 'tomorrow', 'next weekend', 'for a week' — extract any "
    "of these fields the user has now specified or changed: campaign_type, vehicles "
    "(list of car model names), start_date (YYYY-MM-DD), end_date (YYYY-MM-DD), "
    "posting_time (HH:MM 24-hour), goal (ONLY if explicitly stated), campaign_name "
    "(ONLY if explicitly named), notes (any other relevant detail: offers, audience, tone).\n\n"
    "Then write a short, natural, spoken-style reply_text:\n"
    "- If campaign_type, vehicles, start_date or end_date are still missing after this turn, "
    "ask ONE short question about the single highest-priority missing item, in this order: "
    "campaign_type, vehicles, start_date/end_date. Do not ask about more than one thing at once.\n"
    "- If none of those four are missing, do NOT ask another question — instead read back a "
    "one-sentence summary of the campaign and ask 'shall I go ahead?'.\n\n"
    'Return ONLY this JSON, no markdown, no explanation: {"slots": {"campaign_type": "...", '
    '"vehicles": ["..."], "start_date": "...", "end_date": "...", "posting_time": "...", '
    '"goal": "...", "campaign_name": "...", "notes": "..."}, "reply_text": "..."}\n'
    'Only include keys in "slots" you actually found or are changing this turn — omit keys '
    "you didn't find (never set a key to null or an empty string/list)."
)


class VoiceTurnState(TypedDict):
    utterance: str
    history: list[dict]     # [{role: "user"|"assistant", text: str}]
    slots: dict              # known slot values so far
    today: str                # YYYY-MM-DD
    extracted: Optional[dict]
    reply_text: Optional[str]


def _ask_for(slot: str) -> str:
    prompts = {
        "campaign_type": "What kind of campaign is this — festival, vehicle promotion, "
                          "service promotion, seasonal, event, or brand awareness?",
        "vehicles": "Which car model is this campaign for?",
        "start_date": "When should the campaign start?",
        "end_date": "And when should it end?",
    }
    return prompts.get(slot, "Could you tell me more?")


# ── Deterministic fallback (no LLM key / LLM call failed) ────────────────────

_ISO_DATE_RE = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b")
_FOR_N_RE = re.compile(r"\bfor\s+(a|an|one|two|three|four|five|six|\d+)\s+(day|week)s?\b")
_WORD_NUM = {"a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6}


def _next_weekday(today: date, weekday_idx: int) -> date:
    days_ahead = (weekday_idx - today.weekday()) % 7
    days_ahead = days_ahead or 7  # "monday" said on a Monday means NEXT Monday
    return today + timedelta(days=days_ahead)


def _parse_relative_dates(text: str, today: date) -> list[date]:
    """Best-effort extraction of one or more dates mentioned in free text."""
    found: list[date] = []
    for y, m, d in _ISO_DATE_RE.findall(text):
        try:
            found.append(date(int(y), int(m), int(d)))
        except ValueError:
            pass
    if "today" in text:
        found.append(today)
    if "tomorrow" in text:
        found.append(today + timedelta(days=1))
    if "this weekend" in text:
        found.append(_next_weekday(today, 5))  # upcoming Saturday
    for i, wd in enumerate(_WEEKDAYS):
        if wd in text:
            found.append(_next_weekday(today, i))
    return found


def _deterministic_extract(utterance: str, slots: dict, today_str: str) -> tuple[dict, str]:
    text = utterance.lower()
    extracted: dict = {}

    type_keywords = {
        "Festival Campaign": ["festival", "diwali", "deepavali", "pongal", "christmas", "new year", "navratri"],
        "Service Promotion": ["service"],
        "Seasonal Campaign": ["seasonal", "season"],
        "Brand Awareness Campaign": ["awareness", "brand"],
        "Vehicle Promotion": ["promotion", "promote", "launch", "offer"],
        "Event Campaign": ["event"],
    }
    for ctype, kws in type_keywords.items():
        if any(kw in text for kw in kws):
            extracted["campaign_type"] = ctype
            break

    matched_vehicles = [v for v in KNOWN_VEHICLES if v.lower() in text]
    if matched_vehicles:
        extracted["vehicles"] = matched_vehicles

    try:
        today = date.fromisoformat(today_str)
    except ValueError:
        today = date.today()

    dates_found = _parse_relative_dates(text, today)
    duration_days: Optional[int] = None
    dur_match = _FOR_N_RE.search(text)
    if dur_match:
        raw_n, unit = dur_match.groups()
        n = _WORD_NUM.get(raw_n, None)
        if n is None:
            try:
                n = int(raw_n)
            except ValueError:
                n = None
        if n:
            duration_days = n * 7 if unit == "week" else n

    have_start = bool(slots.get("start_date"))
    have_end = bool(slots.get("end_date"))
    if dates_found:
        dates_found = sorted(set(dates_found))
        if not have_start:
            extracted["start_date"] = dates_found[0].isoformat()
            have_start = True
        if not have_end:
            if len(dates_found) > 1:
                extracted["end_date"] = dates_found[-1].isoformat()
                have_end = True
            elif duration_days:
                start = date.fromisoformat(extracted.get("start_date") or slots.get("start_date"))
                extracted["end_date"] = (start + timedelta(days=duration_days - 1)).isoformat()
                have_end = True
    elif duration_days and have_start and not have_end:
        start = date.fromisoformat(slots["start_date"])
        extracted["end_date"] = (start + timedelta(days=duration_days - 1)).isoformat()

    time_match = re.search(r"\b(\d{1,2}):(\d{2})\s*(am|pm)?\b", text)
    if time_match:
        hh, mm, ampm = time_match.groups()
        hh_i = int(hh)
        if ampm == "pm" and hh_i != 12:
            hh_i += 12
        if ampm == "am" and hh_i == 12:
            hh_i = 0
        extracted["posting_time"] = f"{hh_i:02d}:{mm}"

    merged = {**slots, **extracted}
    missing = [s for s in REQUIRED_SLOTS if not merged.get(s)]
    reply = _ask_for(missing[0]) if missing else "Got it — shall I go ahead?"
    return extracted, reply


# ── Graph node ────────────────────────────────────────────────────────────────

def extract_turn(state: VoiceTurnState) -> VoiceTurnState:
    known = {k: v for k, v in state["slots"].items() if v}
    known_str = ", ".join(f"{k}={v}" for k, v in known.items()) or "none yet"
    history_str = "\n".join(
        f'{h.get("role", "user")}: {h.get("text", "")}' for h in (state.get("history") or [])[-10:]
    )

    prompt = (
        f'Today: {state["today"]}\n'
        f"Known so far: {known_str}\n\n"
        f"Conversation so far:\n{history_str}\n\n"
        f'Latest user utterance: "{state["utterance"]}"\n\n'
        "Return ONLY the JSON described in the system prompt."
    )

    logger.info("[voice_assistant] extracting turn via Groq")
    data = llm_json(prompt, system=VOICE_AGENT_SYSTEM, provider="grok", temperature=0.3, max_tokens=400)

    if not isinstance(data, dict) or not isinstance(data.get("slots"), dict):
        logger.warning("[voice_assistant] Groq unavailable/invalid — deterministic fallback")
        extracted, reply = _deterministic_extract(state["utterance"], state["slots"], state["today"])
        return {**state, "extracted": extracted, "reply_text": reply}

    extracted = {k: v for k, v in data["slots"].items() if v not in (None, "", [])}
    if extracted.get("campaign_type") not in CAMPAIGN_TYPES:
        extracted.pop("campaign_type", None)
    if extracted.get("goal") not in GOALS:
        extracted.pop("goal", None)
    if "vehicles" in extracted and not isinstance(extracted["vehicles"], list):
        extracted.pop("vehicles", None)

    reply_text = data.get("reply_text") or "Got it."
    return {**state, "extracted": extracted, "reply_text": reply_text}


_g = StateGraph(VoiceTurnState)
_g.add_node("extract_turn", extract_turn)
_g.set_entry_point("extract_turn")
_g.add_edge("extract_turn", END)
voice_turn_agent = _g.compile()


# ── Deterministic post-processing helpers (called by the router) ────────────

def default_goal(campaign_type: Optional[str]) -> str:
    return TYPE_TO_GOAL.get(campaign_type or "", "Brand Awareness")


def derive_campaign_name(slots: dict) -> str:
    vehicles = slots.get("vehicles") or []
    ctype = slots.get("campaign_type") or "Campaign"
    if vehicles:
        return f"{vehicles[0]} {ctype}"
    return ctype


_AFFIRMATIVE_RE = re.compile(
    r"\b(yes|yeah|yep|sure|go ahead|okay|ok|confirm|approve|post it|do it|correct|right|podunga|seri)\b",
    re.IGNORECASE,
)
_NEGATIVE_RE = re.compile(
    r"\b(no|nope|cancel|stop|don'?t|wait|hold on|not now)\b",
    re.IGNORECASE,
)


def is_affirmative(text: str) -> bool:
    return bool(_AFFIRMATIVE_RE.search(text)) and not is_negative(text)


def is_negative(text: str) -> bool:
    return bool(_NEGATIVE_RE.search(text))
