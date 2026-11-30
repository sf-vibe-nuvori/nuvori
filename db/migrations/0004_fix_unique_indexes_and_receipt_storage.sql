-- ============================================================================
-- Nuvori 0004_fix_unique_indexes_and_receipt_storage.sql
-- ============================================================================
-- 목적:
--   1) 0003에서 만든 부분 유니크 인덱스(WHERE client_*_key IS NOT NULL)를
--      표준 비부분(non-partial) UNIQUE INDEX로 교체한다.
--      - 이유: PostgREST `upsert(..., { onConflict: "user_id,client_item_key" })`는
--        WHERE 조건 없는 `ON CONFLICT (user_id, client_item_key)`를 생성하는데,
--        PostgreSQL은 부분 유니크 인덱스를 매칭하지 못하고 42P10 오류를 반환한다.
--      - PostgreSQL 표준 UNIQUE INDEX는 기본적으로 NULL 값을 서로 다른 값으로
--        취급(NULLS DISTINCT)하므로 기존 NULL 행이 여러 개 있어도 안전하다.
--   2) 영수증 원본 이미지 저장을 위한 비공개(private) Supabase Storage 버킷
--      `receipts` 생성 및 사용자별(auth.uid() 폴더 격리) RLS 정책 설정.
--      - public = false (공개 URL 차단, 인증 사용자 본인만 Signed URL로 열람)
--      - file_size_limit = 5MB (5242880 bytes)
--      - allowed_mime_types = JPEG / PNG / WebP 만 허용
--      - 경로 규칙: <auth.uid()>/<unpredictable_random>.jpg (단일 폴더 깊이)
--
-- 무중단 / 100% 멱등(Idempotent): 여러 번 실행해도 안전하다.
-- 실행 위치: Supabase Dashboard -> SQL Editor
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. 표준 UNIQUE INDEX로 교체 (42P10 방지)
-- ----------------------------------------------------------------------------
drop index if exists public.inventory_items_user_client_key_uidx;
create unique index if not exists inventory_items_user_client_key_uidx
  on public.inventory_items (user_id, client_item_key);

drop index if exists public.receipts_user_client_key_uidx;
create unique index if not exists receipts_user_client_key_uidx
  on public.receipts (user_id, client_receipt_key);

-- ----------------------------------------------------------------------------
-- 2. 영수증 이미지 비공개(Private) Storage 버킷 생성
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'receipts',
  'receipts',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- ----------------------------------------------------------------------------
-- 3. storage.objects RLS — 본인 폴더(<auth.uid()>/<filename>)만 CRUD 허용
-- ----------------------------------------------------------------------------
drop policy if exists "receipts_storage_select_own" on storage.objects;
create policy "receipts_storage_select_own"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'receipts'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "receipts_storage_insert_own" on storage.objects;
create policy "receipts_storage_insert_own"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'receipts'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "receipts_storage_update_own" on storage.objects;
create policy "receipts_storage_update_own"
  on storage.objects
  for update
  to authenticated
  using (
    bucket_id = 'receipts'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'receipts'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "receipts_storage_delete_own" on storage.objects;
create policy "receipts_storage_delete_own"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'receipts'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
