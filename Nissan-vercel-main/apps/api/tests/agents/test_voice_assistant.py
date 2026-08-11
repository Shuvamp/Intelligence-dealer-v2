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
    "message": None,
    "date": None,
    "end_date": None,
    "channel": None,
    "notes": None,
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
    slots = {**EMPTY_SLOTS, "kind": "Vehicle Promotion", "message": "New Magnite launch"}
    result = _turn("2026-08-20", slots, "collecting")
    assert result.status == "confirming"
    assert result.slots["date"] == "2026-08-20"
    assert result.missing_slots == []


def test_confirming_to_ready_on_affirmative():
    slots = {
        **EMPTY_SLOTS, "kind": "Vehicle Promotion",
        "message": "New Magnite launch", "date": "2026-08-20",
    }
    result = _turn("yes go ahead", slots, "confirming")
    assert result.status == "ready"
    assert result.slots["purpose"] == "Sales Promotion"  # defaulted from kind


def test_confirming_stays_confirming_without_affirmative():
    slots = {
        **EMPTY_SLOTS, "kind": "Vehicle Promotion",
        "message": "New Magnite launch", "date": "2026-08-20",
    }
    result = _turn("what do you think", slots, "confirming")
    assert result.status == "confirming"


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
