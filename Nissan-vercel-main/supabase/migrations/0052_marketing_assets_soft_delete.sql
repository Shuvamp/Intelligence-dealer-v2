-- Media Library "Trash" was client-memory-only (React state, never persisted) —
-- reloading the page silently un-deleted everything. Add a real soft-delete
-- column so trash/restore/purge all persist server-side.
--
-- Existing tenant RLS policy on marketing_assets (0043) already covers this
-- column via `using (tenant_id = public.tenant_id())` on `for all` — no RLS
-- change needed here.

alter table public.marketing_assets
  add column if not exists deleted_at timestamptz;

comment on column public.marketing_assets.deleted_at is
  'Soft-delete marker for the Media Library trash. NULL = active. Set by
   POST /db/assets/{id}/trash, cleared by POST /db/assets/{id}/restore.
   Hard delete (DELETE /db/assets/{id}) removes the row entirely regardless
   of this column.';
