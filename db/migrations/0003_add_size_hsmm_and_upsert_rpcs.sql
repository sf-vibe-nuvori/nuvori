-- ============================================================================
-- Nuvori 0003_add_size_hsmm_and_upsert_rpcs.sql
-- ============================================================================
-- 대상: 실제 원격 Supabase DB (vapzxslqrcvuuyfmpljy) 의 정규화 스키마
--       (inventory_items / receipts / receipt_items / ingredients / stores)
--
-- 무중단 Expand 원칙 (100% Additive & Idempotent):
--   - 기존 테이블/컬럼/ENUM을 DROP하거나 변경하지 않는다.
--   - 모든 신규 컬럼은 ADD COLUMN IF NOT EXISTS + NULL 허용 또는 안전한 기본값.
--   - 공용 마스터 테이블(stores, ingredients)은 직접 INSERT RLS를 열지 않고,
--     인증 사용자 전용 SECURITY DEFINER RPC(ensure_store, ensure_ingredient)로만
--     정규화·중복 방지 upsert를 허용한다.
--
-- 적용 시점: PR 1 머지 후, PR 3(web UI 바인딩) 머지 전에 Supabase SQL Editor
--            또는 `supabase db push`로 실행한다.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. public.inventory_items — 수량/용량(size) + HSMM 예측 + 클라이언트 동기화 컬럼 추가
-- ----------------------------------------------------------------------------
alter table public.inventory_items
  add column if not exists unit                text          not null default 'ea',
  add column if not exists size_value          numeric(10,3),
  add column if not exists size_unit           text,
  add column if not exists cycle_days          integer       not null default 10,
  add column if not exists cycle_days_manual   boolean       not null default false,
  add column if not exists baseline_size_amount numeric(12,3),
  add column if not exists baseline_size_group text,
  add column if not exists last_price          numeric(10,2) not null default 0,
  add column if not exists last_store          text,
  add column if not exists manual_need_to_buy  boolean       not null default false,
  add column if not exists is_manually_added   boolean       not null default false,
  add column if not exists checked_for_order   boolean       not null default true,
  add column if not exists thumb_key           text,
  add column if not exists client_item_key     text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'inventory_items_cycle_days_pos'
  ) then
    alter table public.inventory_items
      add constraint inventory_items_cycle_days_pos check (cycle_days >= 1);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'inventory_items_size_value_nonneg'
  ) then
    alter table public.inventory_items
      add constraint inventory_items_size_value_nonneg check (size_value is null or size_value >= 0);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'inventory_items_size_unit_valid'
  ) then
    alter table public.inventory_items
      add constraint inventory_items_size_unit_valid check (
        size_unit is null or size_unit in (
          'g', 'kg', 'oz', 'lb', 'ml', 'l', 'fl_oz', 'gal', 'ea', 'pack', 'bunch'
        )
      );
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'inventory_items_baseline_group_valid'
  ) then
    alter table public.inventory_items
      add constraint inventory_items_baseline_group_valid check (
        baseline_size_group is null or baseline_size_group in ('weight_g', 'volume_ml', 'count')
      );
  end if;
end $$;

create unique index if not exists inventory_items_user_client_key_uidx
  on public.inventory_items (user_id, client_item_key)
  where client_item_key is not null;

create index if not exists inventory_items_user_purchased_idx
  on public.inventory_items (user_id, purchased_at desc);

-- ----------------------------------------------------------------------------
-- 2. public.receipts — 상점명 캐시 + 클라이언트 키 + 되돌리기(undo) 스냅샷 추가
-- ----------------------------------------------------------------------------
alter table public.receipts
  add column if not exists store_name         text,
  add column if not exists client_receipt_key text,
  add column if not exists undo_snapshot      jsonb not null default '{}'::jsonb;

create unique index if not exists receipts_user_client_key_uidx
  on public.receipts (user_id, client_receipt_key)
  where client_receipt_key is not null;

create index if not exists receipts_user_purchased_idx
  on public.receipts (user_id, purchased_at desc, created_at desc);

-- ----------------------------------------------------------------------------
-- 3. public.receipt_items — 1개당 용량(size) + 소비주기 + 라인 순서 추가
--    (기존 quantity, unit, unit_price, total_price, raw_name 컬럼은 유지)
-- ----------------------------------------------------------------------------
alter table public.receipt_items
  add column if not exists size_value      numeric(10,3),
  add column if not exists size_unit       text,
  add column if not exists cycle_days      integer,
  add column if not exists line_index      integer not null default 0,
  add column if not exists client_item_key text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'receipt_items_size_value_nonneg'
  ) then
    alter table public.receipt_items
      add constraint receipt_items_size_value_nonneg check (size_value is null or size_value >= 0);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'receipt_items_size_unit_valid'
  ) then
    alter table public.receipt_items
      add constraint receipt_items_size_unit_valid check (
        size_unit is null or size_unit in (
          'g', 'kg', 'oz', 'lb', 'ml', 'l', 'fl_oz', 'gal', 'ea', 'pack', 'bunch'
        )
      );
  end if;
end $$;

create index if not exists receipt_items_receipt_line_idx
  on public.receipt_items (receipt_id, line_index);

-- ----------------------------------------------------------------------------
-- 4. 공용 마스터 테이블(stores / ingredients) 안전 생성 RPC
--    - stores / ingredients는 SELECT-only RLS 유지 (직접 INSERT 차단).
--    - 인증된 사용자(auth.uid() IS NOT NULL)만 호출 가능한 좁은 창구.
--    - SECURITY DEFINER + SET search_path = '' + 명시적 권한 제한(authenticated).
-- ----------------------------------------------------------------------------
create or replace function public.ensure_store(p_name text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_id   bigint;
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_name = '' or char_length(v_name) > 120 then
    raise exception 'invalid store name' using errcode = '22023';
  end if;

  select s.id into v_id
    from public.stores s
   where lower(btrim(s.name)) = lower(v_name)
   limit 1;

  if v_id is not null then
    return v_id;
  end if;

  begin
    insert into public.stores (name)
    values (v_name)
    returning id into v_id;
    return v_id;
  exception when unique_violation then
    select s.id into v_id
      from public.stores s
     where lower(btrim(s.name)) = lower(v_name)
     limit 1;
    return v_id;
  end;
end;
$$;

revoke all on function public.ensure_store(text) from public;
revoke all on function public.ensure_store(text) from anon;
grant execute on function public.ensure_store(text) to authenticated;

create or replace function public.ensure_ingredient(
  p_name            text,
  p_default_unit    text default 'ea',
  p_shelf_life_days integer default null
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_unit text := coalesce(nullif(btrim(p_default_unit), ''), 'ea');
  v_days integer := case
    when p_shelf_life_days is not null and p_shelf_life_days >= 1 and p_shelf_life_days <= 3650
    then p_shelf_life_days
    else null
  end;
  v_id   bigint;
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_name = '' or char_length(v_name) > 120 then
    raise exception 'invalid ingredient name' using errcode = '22023';
  end if;
  if char_length(v_unit) > 24 then
    v_unit := 'ea';
  end if;

  select i.id into v_id
    from public.ingredients i
   where lower(btrim(i.name)) = lower(v_name)
   limit 1;

  if v_id is not null then
    return v_id;
  end if;

  begin
    insert into public.ingredients (name, default_unit, shelf_life_days)
    values (v_name, v_unit, v_days)
    returning id into v_id;
    return v_id;
  exception when unique_violation then
    select i.id into v_id
      from public.ingredients i
     where lower(btrim(i.name)) = lower(v_name)
     limit 1;
    return v_id;
  end;
end;
$$;

revoke all on function public.ensure_ingredient(text, text, integer) from public;
revoke all on function public.ensure_ingredient(text, text, integer) from anon;
grant execute on function public.ensure_ingredient(text, text, integer) to authenticated;
