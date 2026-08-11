# AI Voice Marketing Assistant — Portable Spec

A standalone blueprint for a **voice-driven conversational assistant that creates
marketing content** (poster or video) through a short spoken Q&A. This is
generalized from a working dealership-specific implementation in this repo
(`apps/api/app/agents/voice_assistant.py` + `apps/api/app/routers/marketing.py`
`/voice/turn` endpoint) so it can be dropped into **any** marketing product —
not just cars. It is stack-agnostic; the reference implementation happens to
use FastAPI + LangGraph + Groq, but nothing here requires that.

---

## 1. Elevator pitch

The user talks to the assistant instead of filling out a form. Turn by turn,
the assistant asks one short question at a time, extracts whatever the user
just said into structured fields ("slots"), and once every required slot is
filled, reads back a summary and asks for confirmation. On "yes", it kicks off
generation: marketing copy (headline/caption/hashtags/CTA) plus **either a
poster image or a short video**, whichever the user asked for.

```
user speaks ──► extract slots from utterance ──► still missing something?
                                                     │
                                        yes ─────────┘── ask ONE question, repeat
                                                     │
                                                     no
                                                     ▼
                                        read back summary, ask "shall I go ahead?"
                                                     │
                                              user says "yes"
                                                     ▼
                                     generate caption/hashtags/CTA
                                                     │
                                   content_type == "poster" ──► generate poster image
                                   content_type == "video"  ──► generate video
                                                     ▼
                                              return asset + copy
```

---

## 2. Slots to collect

Five required slots, plus a couple of optional ones. This mirrors the
reference implementation's pattern of separating **kind** (what category of
content) from **purpose** (the marketing objective behind it) — two different
questions that shouldn't be merged into one.

| Slot | Type | Required | Description | Example |
|---|---|---|---|---|
| `content_type` | `"poster" \| "video"` | yes | Which asset to generate. Ask this explicitly — never assume. | `"poster"` |
| `kind` | closed set (per brand) | yes | Category of content/campaign. | `"Product Launch"`, `"Sale / Offer"`, `"Event"`, `"Seasonal / Festival"`, `"Brand Awareness"`, `"Announcement"` |
| `purpose` | closed set (per brand) | yes | The marketing objective/goal. Defaults from `kind` if the user never states it explicitly — see §6. | `"Lead Generation"`, `"Sales / Conversions"`, `"Brand Awareness"`, `"Engagement"` |
| `message` | free text | yes | The caption / key message / theme to build the copy and visual around. | `"Introducing our new summer collection"` |
| `date` | `YYYY-MM-DD` | yes | When the content is needed / should go live. Resolve relative phrases ("tomorrow", "next Friday", "for a week") against the caller's local date. | `"2026-08-15"` |
| `end_date` | `YYYY-MM-DD` | no | Only if the content covers a date range/campaign window rather than a single post. | `"2026-08-22"` |
| `channel` | closed set | no | Where it's posting (affects caption length limits — see §9). | `"Instagram"`, `"Facebook"`, `"WhatsApp"` |
| `notes` | free text | no | Anything else: offer details, audience, tone. | `"20% off, playful tone"` |

**Do not hardcode `kind` / `purpose` to any one brand's list** — that closed
set is the one thing every new project must define for itself (see §11).

---

## 3. Question order

Ask about **one missing slot per turn**, in this priority order:

1. `content_type` — "Would you like me to create a poster or a video?"
2. `kind` — "What's this for — a sale, a product launch, an event, or brand awareness?"
3. `message` — "What's the caption or key message you'd like on it?"
4. `date` — "When do you need this?"
5. `purpose` — only ask if it wasn't volunteered and can't be defaulted from `kind` (see §6)

Never ask about more than one slot in the same question. If the user's
utterance answers a slot you weren't currently asking about (e.g. they blurt
out the date while you were asking about content type), extract it anyway —
extraction and "what to ask next" are separate concerns.

---

## 4. Conversation state machine

Compute this **deterministically in code, never trust the LLM's own opinion**
of whether it's done. States:

- **`collecting`** — one or more required slots still missing. Reply asks for
  the single highest-priority missing one.
- **`confirming`** — all required slots filled, but the user hasn't said yes
  yet. Reply reads back a one-sentence summary + "shall I go ahead?".
- **`ready`** — user gave an affirmative reply while status was `confirming`.
  This is the trigger to start generation (§9).
- **`cancelled`** — user said something negative ("no", "cancel", "stop",
  "wait") while status was `collecting` or `confirming`. Check this *first*,
  before running extraction, so a cancellation short-circuits the turn.

```
collecting ──(all slots filled)──► confirming ──(affirmative)──► ready
    │                                    │
    └──────────(negative)────────────────┴──────────► cancelled
```

Transition rules, precisely:

```
if is_negative(utterance) and prior_status in (collecting, confirming):
    return status = cancelled   # short-circuit, skip extraction entirely

run extraction, merge new slot values into known slots
  (never let a previously-filled slot regress to empty just because
   this turn's extraction didn't mention it)

missing = required_slots not yet filled
if missing:
    status = collecting
elif prior_status == confirming and is_affirmative(utterance):
    status = ready
    fill purpose from kind if still empty (see §6)
else:
    status = confirming
```

---

## 5. Turn contract (stateless design)

No server-side session store is assumed. The **client resends the full
slot state + conversation history every turn**; the server only computes the
delta for this one utterance. This keeps the assistant trivially horizontally
scalable and crash-safe — there's nothing to lose.

**Request:**
```json
{
  "session_id": "uuid",
  "utterance": "make it a poster for our summer sale",
  "history": [
    {"role": "assistant", "text": "Would you like a poster or a video?"},
    {"role": "user", "text": "poster"}
  ],
  "slots": {
    "content_type": "poster",
    "kind": null,
    "purpose": null,
    "message": null,
    "date": null,
    "end_date": null,
    "channel": null,
    "notes": null
  },
  "today": "2026-08-10",
  "prior_status": "collecting"
}
```

**Response:**
```json
{
  "reply_text": "Got it — a sale. What's the caption or key message you'd like on it?",
  "slots": { "content_type": "poster", "kind": "Sale / Offer", "...": null },
  "missing_slots": ["message", "date"],
  "status": "collecting"
}
```

---

## 6. `kind` → `purpose` default map

Most users will state *what kind* of content this is but not the underlying
marketing objective. Rather than asking a sixth question, default it once all
other required slots are filled and only ask if you truly have no mapping:

| kind | default purpose |
|---|---|
| Product Launch | Lead Generation |
| Sale / Offer | Sales / Conversions |
| Event | Brand Awareness |
| Seasonal / Festival | Brand Awareness |
| Brand Awareness | Brand Awareness |
| Announcement | Engagement |

(Swap this table for whatever `kind`/`purpose` closed sets your project uses —
see §11.)

---

## 7. Slot-extraction prompt (LLM, copy-paste template)

One LLM call per turn: given the running slot state + last few turns of
history + the latest utterance, extract whatever changed **and** write the
next spoken reply in the same call (cheaper and more coherent than two calls).

```
SYSTEM:
You are a voice assistant helping a marketing user create a piece of content
(a poster or a video) through spoken conversation.

Valid `kind` values (use exactly one, or omit): {KIND_LIST}
Valid `purpose` values (use exactly one, or omit): {PURPOSE_LIST}
Valid `content_type` values: "poster", "video"

From the user's LATEST utterance — using conversation history and today's
date to resolve relative dates like "tomorrow" or "next weekend" — extract
any of these fields the user has now specified or changed: content_type,
kind, purpose (ONLY if explicitly stated), message, date (YYYY-MM-DD),
end_date (YYYY-MM-DD), channel, notes.

Then write a short, natural, spoken-style reply_text:
- If content_type, kind, message, or date are still missing after this turn,
  ask ONE short question about the single highest-priority missing item, in
  this order: content_type, kind, message, date. Never ask about more than
  one thing at once.
- If none of those are missing, do NOT ask another question — instead read
  back a one-sentence summary and ask "shall I go ahead?".

Return ONLY this JSON, no markdown, no explanation:
{"slots": {"content_type": "...", "kind": "...", "purpose": "...",
"message": "...", "date": "...", "end_date": "...", "channel": "...",
"notes": "..."}, "reply_text": "..."}

Only include keys in "slots" you actually found or are changing this turn —
omit keys you didn't find (never set a key to null or an empty string).

USER (per turn):
Today: {today}
Known so far: {comma-joined known slot=value pairs, or "none yet"}

Conversation so far:
{last ~10 turns, "role: text" per line}

Latest user utterance: "{utterance}"

Return ONLY the JSON described in the system prompt.
```

After the call, validate the LLM's output before trusting it:
- Drop `content_type` if it isn't exactly `"poster"` or `"video"`.
- Drop `kind` / `purpose` if not in your closed set.
- Drop `date` / `end_date` if not a parseable `YYYY-MM-DD`.
- Merge only non-empty extracted values into the running slot state — never
  overwrite a filled slot with an empty one.

---

## 8. Deterministic fallback (no LLM key / call failed)

Never let a missing API key break the conversation. Keep a small rule-based
extractor as a fallback path:

- **`content_type`** — keyword match: "poster"/"image"/"banner" → `poster`;
  "video"/"reel"/"clip" → `video`.
- **`kind`** — keyword match against each kind's trigger words (e.g. "sale",
  "offer", "discount" → Sale/Offer; "launch", "new" → Product Launch).
- **`date`** / **`end_date`** — parse ISO dates found in text (`\d{4}-\d{2}-\d{2}`),
  plus "today", "tomorrow", "this weekend", weekday names (resolved to the
  *next* occurrence of that weekday), and "for N days/weeks" duration phrases
  relative to a resolved start date.
- **`message`** — if nothing else matches and a slot is still open for it,
  fall back to the raw utterance text (trimmed) as the message.
- Next question = whichever required slot is still empty, walked in the §3
  priority order. If none are empty: `"Got it — shall I go ahead?"`.

## 9. Affirmative / negative detection

Simple regex is sufficient and avoids a second LLM round-trip just to
detect yes/no:

```
AFFIRMATIVE = /\b(yes|yeah|yep|sure|go ahead|okay|ok|confirm|approve|do it|correct|right)\b/i
NEGATIVE    = /\b(no|nope|cancel|stop|don't|wait|hold on|not now)\b/i

is_affirmative(text) = AFFIRMATIVE.test(text) and not is_negative(text)
is_negative(text)    = NEGATIVE.test(text)
```
(Extend the word lists with any code-switched/regional phrases your users
actually say — the reference implementation adds a couple of Tamil words here.)

---

## 10. Generation step (fires once, on entering `ready`)

1. **Copy generation** — one LLM call using `kind` + `purpose` + `message` +
   `date` (+ `notes`/`channel` if present) to produce:
   ```json
   {"headline": "...", "subheadline": "...", "caption": "...",
    "hashtags": ["#...", "#...", "#..."], "cta": "..."}
   ```
   Always have a deterministic template fallback here too (e.g.
   `"{message} — {cta}"` with a channel-appropriate CTA derived from
   `purpose`), so copy generation can never hard-fail the flow.

2. **Asset generation** — branch on `content_type`:
   - **`poster`** — build an image-generation prompt from `kind` + `message`
     + brand styling (colors/logo placement/tone), call your image model,
     store the result, return its URL.
   - **`video`** — build a video-generation prompt the same way. If your
     video model is image-to-video only, generate the poster first as the
     source frame, then animate it; if it's text-to-video, prompt directly.
     Video generation is typically slower/less reliable than poster
     generation — surface that as an async/polling step in the UI rather
     than blocking the voice turn on it.

3. Optionally run a **compliance pass** before returning: max caption length
   per channel, required brand hashtag present, no competitor/banned terms.
   Flag rather than silently rewrite — surface flags to the user/operator.

Return everything the caller needs to render/publish: copy fields + the
poster or video URL + the final slot values used to generate it.

---

## 11. Example end-to-end conversation

```
assistant: Would you like me to create a poster or a video?
user:      A poster
assistant: What's this for — a sale, a product launch, an event, or brand awareness?
user:      Product launch
assistant: What's the caption or key message you'd like on it?
user:      Introducing our new summer collection
assistant: When do you need this?
user:      August 15th
assistant: Here's what I have: a poster for a product launch — "Introducing
           our new summer collection" — for August 15. Shall I go ahead?
user:      Yes
assistant: Great — creating your poster now.
           [status: ready → generation runs → poster_url + caption returned]
```

State trail: `collecting → collecting → collecting → confirming → ready`.

---

## 12. Customization checklist for a new project

- [ ] Define your own `KIND_LIST` and `PURPOSE_LIST` closed sets (§2, §6) —
      these are the only domain-specific pieces of this spec.
- [ ] Write your own brand voice line for the copy-generation prompt (§10.1).
- [ ] Wire up an image-generation provider for posters and a video-generation
      provider for videos (§10.2) — any provider works, this spec doesn't
      assume one.
- [ ] Decide where slot state actually lives client-side between turns (this
      spec assumes stateless resend — §5 — but a session store works too).
- [ ] Add compliance rules specific to your brand/industry if needed (§10.3).
- [ ] Extend the affirmative/negative word lists for your users' languages
      (§9).

---

## Reference implementation (this repo)

If you want to see a working version of this pattern rather than build from
scratch: `apps/api/app/agents/voice_assistant.py` (extraction + fallback),
`apps/api/app/routers/marketing.py` (`POST /voice/turn` — the state machine,
`POST /poster/banner`, `POST /video/generate`), `apps/api/app/agents/content_generation.py`
(copy generation), `apps/api/app/agents/brand_compliance.py` (compliance
pass). That version is Nissan/dealership-specific (`kind` = campaign_type is
vehicle-promotion-flavored) — this document is the generalized version of
that same flow, with the automotive parts stripped out.
