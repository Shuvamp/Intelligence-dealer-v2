-- campaign_posts: voice-assistant fields. The AI Voice Marketing Assistant
-- (apps/api/app/agents/voice_assistant.py) creates standalone ad-hoc posts
-- (no campaign_id) and needs to persist the collected kind/purpose, plus a
-- provenance tag to distinguish assistant-authored rows from web-authored ones.
alter table public.campaign_posts
  add column if not exists kind    text,  -- CampaignType value, e.g. 'Vehicle Promotion'
  add column if not exists purpose text,  -- CampaignGoal value, e.g. 'Sales Promotion'
  add column if not exists source  text;  -- e.g. 'voice_assistant'; null = existing web-authored rows
