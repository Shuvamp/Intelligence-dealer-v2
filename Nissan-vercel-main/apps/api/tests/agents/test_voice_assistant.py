"""Unit tests for the AI Voice Marketing Assistant agent (app/agents/voice_assistant.py).

All tests force the deterministic fallback path (has_llm() patched False) — no
API keys needed. Covers the state machine transitions, purpose defaulting,
fallback slot extraction, affirmative/negative detection, vehicle derivation,
and the "never regress a filled slot" rule.
"""
import pytest

from app.agents import voice_assistant as va


EMPTY_SLOTS = {
    "content_type": "poster",
    "kind": None,
    "purpose": None,
    "vehicle": None,
    "message": None,
    "message_auto": False,
    "date": None,
    "end_date": None,
    "time": None,
    "channel": None,
    "notes": None,
    "selected_media_url": None,
}


@pytest.fixture(autouse=True)
def _no_llm(monkeypatch):
    monkeypatch.setattr(va, "has_llm", lambda: False)


def _turn(utterance, slots, prior_status):
    return va.run_turn(utterance, [], slots, "2026-08-11", prior_status)


# ── State machine transitions ────────────────────────────────────────────────

def test_collecting_partial_fill_stays_collecting():
    result = _turn("it's for a service offer", EMPTY_SLOTS, "collecting")
    assert result.status == "collecting"
    assert result.slots["kind"] == "Service Promotion"
    assert "message" in result.missing_slots


def test_collecting_to_confirming_when_all_required_filled():
    # Non-Vehicle-Promotion kind — no vehicle step in the way.
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "message": "New Magnite launch"}
    result = _turn("2026-08-20", slots, "collecting")
    assert result.status == "confirming"
    assert result.slots["date"] == "2026-08-20"
    assert result.missing_slots == []


def test_vehicle_promotion_requires_vehicle_before_confirming():
    slots = {
        **EMPTY_SLOTS, "kind": "Vehicle Promotion",
        "message": "New Magnite launch", "date": "2026-08-20",
    }
    result = _turn("Magnite", slots, "collecting")
    assert result.status == "confirming"
    assert result.slots["vehicle"] == "Magnite"


def test_non_vehicle_kind_never_asks_for_vehicle():
    slots = {**EMPTY_SLOTS, "kind": "Festival Campaign", "message": "Diwali offer"}
    result = _turn("2026-08-20", slots, "collecting")
    assert "vehicle" not in result.missing_slots
    assert result.status == "confirming"


def test_confirming_to_ready_on_affirmative():
    slots = {
        **EMPTY_SLOTS, "kind": "Vehicle Promotion", "vehicle": "Magnite",
        "message": "New Magnite launch", "date": "2026-08-20",
    }
    result = _turn("yes go ahead", slots, "confirming")
    assert result.status == "ready"
    assert result.slots["purpose"] == "Sales Promotion"  # defaulted from kind


def test_confirming_stays_confirming_without_affirmative():
    slots = {
        **EMPTY_SLOTS, "kind": "Vehicle Promotion", "vehicle": "Magnite",
        "message": "New Magnite launch", "date": "2026-08-20",
    }
    result = _turn("what do you think", slots, "confirming")
    assert result.status == "confirming"


def test_confirming_non_affirmative_revises_the_message():
    # Production bug repro: user reaches "confirming" with an auto-generated
    # message, then tries to describe the poster instead of just saying yes —
    # the description must actually be captured (and the summary regenerated
    # to reflect it), not silently discarded with the identical reply.
    slots = {
        **EMPTY_SLOTS, "kind": "Brand Awareness Campaign", "vehicle": "Tekton",
        "message_auto": True, "date": "2026-08-12", "end_date": "2026-08-14", "time": "10:00 a.m.",
    }
    description = "this car should have a city background and people walking, speaking about the brand"
    result = va.run_turn(description, [], slots, "2026-08-11", "confirming")
    assert result.status == "confirming"
    assert result.slots["message"] == description
    assert result.slots["message_auto"] is False
    assert description in result.reply_text


def test_confirming_with_missing_slot_does_not_misfile_yes_as_slot_data():
    # Defensive: even if a required slot were somehow left unfilled while
    # already "confirming" (shouldn't happen via normal turns), an affirmative
    # reply must never get misread as raw answer text for that slot.
    slots = {
        **EMPTY_SLOTS, "kind": "Vehicle Promotion",
        "message": "New Magnite launch", "date": "2026-08-20",
    }
    result = _turn("yes go ahead", slots, "confirming")
    assert result.slots["vehicle"] != "yes go ahead"


# ── post-generation review → publish/reject ──────────────────────────────────

def test_reviewing_affirmative_requests_publish(monkeypatch):
    called = {"extract": False}
    monkeypatch.setattr(va, "_extract_fallback", lambda *a, **k: called.__setitem__("extract", True) or {})
    result = _turn("yes, post it", EMPTY_SLOTS, "reviewing")
    assert result.status == "publish_requested"
    assert called["extract"] is False  # nothing left to extract while reviewing


@pytest.mark.parametrize("utterance", ["yes", "post it", "publish it", "share it", "go ahead"])
def test_reviewing_affirmative_phrases(utterance):
    result = _turn(utterance, EMPTY_SLOTS, "reviewing")
    assert result.status == "publish_requested"


def test_reviewing_negative_rejects():
    result = _turn("no, don't post it", EMPTY_SLOTS, "reviewing")
    assert result.status == "rejected"


def test_reviewing_ambiguous_stays_reviewing_and_reasks():
    result = _turn("what does it look like again", EMPTY_SLOTS, "reviewing")
    assert result.status == "reviewing"
    assert "post it" in result.reply_text.lower()


@pytest.mark.parametrize("prior_status", ["collecting", "confirming"])
def test_negative_short_circuits_to_cancelled_before_extraction(monkeypatch, prior_status):
    called = {"extract": False}
    monkeypatch.setattr(va, "_extract_fallback", lambda *a, **k: called.__setitem__("extract", True) or {})
    result = _turn("no, cancel this", EMPTY_SLOTS, prior_status)
    assert result.status == "cancelled"
    assert called["extract"] is False


def test_filled_slot_never_regresses():
    slots = {**EMPTY_SLOTS, "kind": "Vehicle Promotion", "message": "New Magnite launch"}
    result = _turn("2026-08-20", slots, "collecting")
    # This turn's utterance is just a date — kind/message must survive untouched.
    assert result.slots["kind"] == "Vehicle Promotion"
    assert result.slots["message"] == "New Magnite launch"


# ── purpose defaulting (all 6 kinds) ─────────────────────────────────────────

@pytest.mark.parametrize("kind,expected_purpose", list(va.KIND_TO_PURPOSE.items()))
def test_purpose_defaults_from_kind(kind, expected_purpose):
    slots = {**EMPTY_SLOTS, "kind": kind, "message": "msg", "date": "2026-08-20"}
    if kind == "Vehicle Promotion":
        slots["vehicle"] = "Magnite"
    result = _turn("yes", slots, "confirming")
    assert result.status == "ready"
    assert result.slots["purpose"] == expected_purpose


# ── fallback kind keyword classification ─────────────────────────────────────

@pytest.mark.parametrize("utterance,expected_kind", [
    ("we want to promote the new Magnite", "Vehicle Promotion"),
    ("book a test drive event", "Vehicle Promotion"),
    ("it's a service reminder for AMC", "Service Promotion"),
    ("something for Diwali", "Festival Campaign"),
    ("a monsoon season offer", "Seasonal Campaign"),
    ("we're hosting an expo", "Event Campaign"),
    ("just general brand awareness", "Brand Awareness Campaign"),
])
def test_fallback_kind_classification(utterance, expected_kind):
    result = _turn(utterance, EMPTY_SLOTS, "collecting")
    assert result.slots["kind"] == expected_kind


# ── fallback date parsing ─────────────────────────────────────────────────────

def test_fallback_date_iso():
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "message": "msg"}
    result = _turn("2026-09-01", slots, "collecting")
    assert result.slots["date"] == "2026-09-01"


def test_fallback_date_tomorrow():
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "message": "msg"}
    result = _turn("tomorrow", slots, "collecting")
    assert result.slots["date"] == "2026-08-12"  # today is 2026-08-11 (Tuesday)


def test_fallback_date_weekday_same_day_rolls_to_next_week():
    # 2026-08-11 is a Tuesday — saying "tuesday" should resolve to +7 days.
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "message": "msg"}
    result = _turn("tuesday", slots, "collecting")
    assert result.slots["date"] == "2026-08-18"


def test_fallback_date_this_weekend():
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "message": "msg"}
    result = _turn("this weekend", slots, "collecting")
    assert result.slots["date"] == "2026-08-15"  # next Saturday after Tue 2026-08-11


def test_fallback_date_duration_sets_end_date():
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "message": "msg"}
    result = _turn("starting tomorrow for 3 days", slots, "collecting")
    assert result.slots["date"] == "2026-08-12"
    assert result.slots["end_date"] == "2026-08-14"


# ── affirmative / negative detection ─────────────────────────────────────────

@pytest.mark.parametrize("text,expected", [
    ("yes", True), ("yeah sure", True), ("go ahead", True), ("correct", True),
    ("no thanks", False), ("yes but wait", False), ("hold on", False),
])
def test_affirmative_detection(text, expected):
    assert va.is_affirmative(text) is expected


@pytest.mark.parametrize("text,expected", [
    ("no", True), ("cancel", True), ("stop", True), ("yes", False), ("okay", False),
])
def test_negative_detection(text, expected):
    assert va.is_negative(text) is expected


# ── vehicle derivation ────────────────────────────────────────────────────────

def test_derive_vehicle_hit():
    assert va.derive_vehicle("launching the new Magnite", None) == "Magnite"


def test_derive_vehicle_miss():
    assert va.derive_vehicle("a general brand campaign", None) is None


# ── copy generation fallback ──────────────────────────────────────────────────

def test_generate_voice_copy_fallback_shape():
    slots = {
        "kind": "Vehicle Promotion", "purpose": "Sales Promotion",
        "message": "New Magnite launch", "date": "2026-08-20",
    }
    copy = va.generate_voice_copy(slots, "Magnite")
    assert copy["cta"] == "Claim This Offer"
    assert "headline" in copy and "caption" in copy and "hashtags" in copy


# ── regression: LLM's own casing must still match the closed sets ───────────
# (production bug — a lowercase "vehicle promotion" answer from Groq was
# silently dropped by an exact-match check, so the kind question re-asked
# forever even though the user answered correctly.)

def test_validate_extracted_normalizes_kind_casing():
    out = va._validate_extracted({"slots": {"kind": "vehicle promotion"}})
    assert out["kind"] == "Vehicle Promotion"


def test_validate_extracted_normalizes_purpose_casing():
    out = va._validate_extracted({"slots": {"purpose": "sales promotion"}})
    assert out["purpose"] == "Sales Promotion"


def test_validate_extracted_rejects_unknown_kind():
    assert va._validate_extracted({"slots": {"kind": "not a real kind"}}) == {}


def test_llm_lowercase_kind_answer_still_progresses(monkeypatch):
    """End-to-end repro of the production bug: LLM returns the closed-set
    value in the user's own casing — the turn must still advance past 'kind'."""
    monkeypatch.setattr(va, "has_llm", lambda: True)
    monkeypatch.setattr(va, "_extract_llm", lambda *a, **k: {"slots": {"kind": "vehicle promotion"}})
    result = _turn("vehicle promotion", EMPTY_SLOTS, "collecting")
    assert result.slots["kind"] == "Vehicle Promotion"
    assert "kind" not in result.missing_slots


# ── conditional vehicle step ──────────────────────────────────────────────────

def test_vehicle_question_only_for_vehicle_promotion():
    slots = {**EMPTY_SLOTS, "kind": "Vehicle Promotion", "date": "2026-08-20"}
    result = _turn("", slots, "collecting")
    assert "vehicle" in result.missing_slots
    assert "which model" in result.reply_text.lower()


def test_vehicle_free_text_answer_accepted_when_no_model_named():
    slots = {**EMPTY_SLOTS, "kind": "Vehicle Promotion", "date": "2026-08-20"}
    result = _turn("our whole SUV lineup", slots, "collecting")
    assert result.slots["vehicle"] == "our whole SUV lineup"


# ── "you decide" — skip describing the poster ────────────────────────────────

def test_auto_generate_skip_satisfies_message():
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "date": "2026-08-20"}
    result = _turn("you decide", slots, "collecting")
    assert result.slots["message_auto"] is True
    assert "message" not in result.missing_slots
    assert result.status == "confirming"


def test_auto_generate_does_not_also_set_literal_message():
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "date": "2026-08-20"}
    result = _turn("you decide", slots, "collecting")
    assert not result.slots.get("message")


# ── picking an existing Media Library photo is a reference image only —────
# it does NOT answer the description question by itself (a real message or
# an explicit "you decide" still has to follow).

def test_selected_media_url_alone_does_not_satisfy_message():
    slots = {
        **EMPTY_SLOTS, "kind": "Event Campaign", "date": "2026-08-20",
        "selected_media_url": "https://example.com/media/car.jpg",
    }
    assert "message" in va._missing(slots)


def test_selected_media_url_plus_message_auto_satisfies_message():
    slots = {
        **EMPTY_SLOTS, "kind": "Event Campaign", "date": "2026-08-20",
        "selected_media_url": "https://example.com/media/car.jpg", "message_auto": True,
    }
    assert "message" not in va._missing(slots)


# ── time-of-day fallback parsing ──────────────────────────────────────────────

@pytest.mark.parametrize("utterance,expected", [
    ("6 pm to 9 pm", "6 pm to 9 pm"),
    ("evening", "evening"),
    ("in the morning", "morning"),
])
def test_time_fallback_parsing(utterance, expected):
    assert va._parse_time_fallback(utterance) == expected


def test_time_is_not_required_to_progress():
    slots = {**EMPTY_SLOTS, "kind": "Event Campaign", "date": "2026-08-20", "message": "msg"}
    assert va._missing(slots) == []
