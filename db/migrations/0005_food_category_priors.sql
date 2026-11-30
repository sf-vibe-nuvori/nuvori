-- ============================================================================
-- Nuvori 0005_food_category_priors.sql
-- ============================================================================
-- 목적:
--   1) 공용 식료품 카테고리 Prior 마스터 테이블(public.food_categories) 신설 및
--      47개 표준 카테고리 시딩 (USDA FoodKeeper + 식약처 소비기한 참고값 + 가구 섭취 기준).
--      - 미개봉 유통기한(unopened_shelf_life_days)과 실제 소비주기(base_cycle_days),
--        개봉 후 보관 상한(opened_shelf_life_days)을 명시적으로 분리 저장.
--      - 향후 익명 집계 보정용 observed_sample_count / observed_median_cycle_days 포함.
--   2) ingredients / inventory_items / receipt_items 에 nullable category_code 추가.
--   3) 인증 사용자 전용 SECURITY DEFINER RPC ensure_ingredient_with_category() 추가
--      (기존 0003의 ensure_ingredient(text, text, integer) 시그니처는 100% 하위호환 유지).
--   4) 관리자(service_role) 전용 익명 k-익명성(n >= 5명) 카테고리 주기 보정 함수
--      recompute_food_category_priors() 추가.
--
-- 무중단 / 100% 멱등(Idempotent): 여러 번 실행해도 안전하며 기존 실데이터를 덮어쓰지 않는다.
-- 실행 위치: Supabase Dashboard -> SQL Editor
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. public.food_categories — 공용 식료품 카테고리 Prior 마스터 (SELECT-only RLS)
-- ----------------------------------------------------------------------------
create table if not exists public.food_categories (
  code                       text primary key,
  label_ko                   text not null,
  default_storage            public.storage_location not null default 'fridge',
  base_cycle_days            integer not null check (base_cycle_days >= 1 and base_cycle_days <= 365),
  opened_shelf_life_days     integer not null check (opened_shelf_life_days >= 1 and opened_shelf_life_days <= 3650),
  unopened_shelf_life_days   integer check (unopened_shelf_life_days is null or (unopened_shelf_life_days >= 1 and unopened_shelf_life_days <= 3650)),
  default_pack_amount        numeric(12,3) check (default_pack_amount is null or default_pack_amount > 0),
  default_pack_group         text check (default_pack_group is null or default_pack_group in ('weight_g', 'volume_ml', 'count')),
  observed_sample_count      integer not null default 0 check (observed_sample_count >= 0),
  observed_median_cycle_days numeric(6,2) check (observed_median_cycle_days is null or (observed_median_cycle_days >= 1 and observed_median_cycle_days <= 365)),
  source_ref                 text not null default '',
  updated_at                 timestamptz not null default now(),
  constraint food_categories_code_format check (code ~ '^[a-z0-9_]{2,48}$')
);

alter table public.food_categories enable row level security;

drop policy if exists "food_categories_select_all" on public.food_categories;
create policy "food_categories_select_all"
  on public.food_categories
  for select
  to authenticated, anon
  using (true);

-- 클라이언트 역할(anon/authenticated)은 읽기 전용 — 쓰기는 마이그레이션/service_role 전용
revoke insert, update, delete on table public.food_categories from public, anon, authenticated;
grant select on table public.food_categories to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. 47개 카테고리 시딩 (model/food-priors.js 와 1:1 일치, 기존 집계 통계 보존)
-- ----------------------------------------------------------------------------
insert into public.food_categories (
  code,
  label_ko,
  default_storage,
  base_cycle_days,
  opened_shelf_life_days,
  unopened_shelf_life_days,
  default_pack_amount,
  default_pack_group,
  source_ref
)
values
  ('leafy_greens', '잎채소 · 샐러드', 'fridge'::public.storage_location, 5, 6, 7, 200, 'weight_g', 'USDA FoodKeeper (Leafy greens 3-7d refrigerated)'),
  ('fresh_herbs', '신선 허브 · 향신채', 'fridge'::public.storage_location, 7, 10, 14, 50, 'weight_g', 'USDA FoodKeeper (Fresh herbs 7-10d refrigerated)'),
  ('sprouts_bean', '콩나물 · 숙주', 'fridge'::public.storage_location, 4, 5, 6, 300, 'weight_g', 'USDA FoodKeeper (Bean sprouts 2-5d) & 식약처 냉장 기준'),
  ('mushrooms', '버섯류', 'fridge'::public.storage_location, 6, 7, 10, 200, 'weight_g', 'USDA FoodKeeper (Fresh mushrooms 4-7d refrigerated)'),
  ('soft_berries', '베리류 · 무른 과일', 'fridge'::public.storage_location, 4, 5, 7, 300, 'weight_g', 'USDA FoodKeeper (Strawberries/Berries 3-7d refrigerated)'),
  ('stone_tropical_fruit', '바나나 · 아보카도 · 열대/핵과', 'pantry'::public.storage_location, 5, 7, 7, 500, 'weight_g', 'USDA FoodKeeper (Bananas/Avocados/Peaches 3-7d)'),
  ('hard_fruit', '사과 · 배 · 감귤류', 'fridge'::public.storage_location, 12, 21, 30, 1000, 'weight_g', 'USDA FoodKeeper (Apples/Citrus 2-4w refrigerated)'),
  ('fruiting_veg', '토마토 · 오이 · 호박 · 고추', 'fridge'::public.storage_location, 7, 10, 14, 400, 'weight_g', 'USDA FoodKeeper (Tomatoes/Cucumbers/Peppers 5-10d)'),
  ('cruciferous_stalk_veg', '브로콜리 · 양배추 · 셀러리', 'fridge'::public.storage_location, 8, 12, 14, 400, 'weight_g', 'USDA FoodKeeper (Broccoli/Cabbage/Celery 7-14d refrigerated)'),
  ('root_allium_veg', '양파 · 감자 · 당근 · 무 · 마늘', 'pantry'::public.storage_location, 14, 21, 30, 1000, 'weight_g', 'USDA FoodKeeper (Onions/Potatoes/Carrots/Garlic 2-4w)'),
  ('fresh_fish_seafood', '생선 · 신선 해산물', 'fridge'::public.storage_location, 4, 4, 5, 350, 'weight_g', 'USDA FoodKeeper (Fresh fish & shellfish 1-3d refrigerated)'),
  ('fresh_poultry_meat', '정육 · 닭고기 · 돼지 · 소고기', 'fridge'::public.storage_location, 6, 6, 7, 500, 'weight_g', 'USDA FoodKeeper (Fresh poultry 1-2d, beef/pork 3-5d refrigerated)'),
  ('deli_ham_sausage', '햄 · 소시지 · 베이컨', 'fridge'::public.storage_location, 10, 10, 21, 300, 'weight_g', 'USDA FoodKeeper (Opened bacon/sausage/deli meat 5-7d; 식약처 냉장가공육)'),
  ('tofu_soy_curd', '두부 · 순두부 · 묵', 'fridge'::public.storage_location, 7, 7, 23, 350, 'weight_g', 'USDA FoodKeeper (Opened tofu 3-5d) & 식약처 소비기한 참고값(두부 23일)'),
  ('milk_fresh_dairy', '우유 · 두유 · 식물성 밀크', 'fridge'::public.storage_location, 8, 10, 14, 1000, 'volume_ml', 'USDA FoodKeeper (Fresh milk ~7d past purchase) & 가구 표준 소비주기'),
  ('yogurt_kefir', '요거트 · 발효유', 'fridge'::public.storage_location, 8, 10, 21, 450, 'weight_g', 'USDA FoodKeeper (Yogurt 1-2w refrigerated)'),
  ('eggs', '계란 · 메추리알', 'fridge'::public.storage_location, 12, 28, 35, 12, 'count', 'USDA FoodKeeper (Fresh shell eggs 3-5w refrigerated)'),
  ('cheese_butter', '치즈 · 버터 · 마가린', 'fridge'::public.storage_location, 21, 30, 60, 250, 'weight_g', 'USDA FoodKeeper (Hard/shredded cheese & butter 3-4w+ refrigerated)'),
  ('pickled_banchan', '절임반찬 (단무지·꼬들무·장아찌·피클)', 'fridge'::public.storage_location, 12, 21, 75, 250, 'weight_g', 'USDA FoodKeeper (Opened pickles) & 식약처 절임류 기준 + 소포장 반찬 소비주기'),
  ('kimchi_fermented', '김치류', 'fridge'::public.storage_location, 21, 60, 120, 1000, 'weight_g', 'USDA FoodKeeper (Kimchi refrigerated) & 식약처 포장김치 기준 + 가구 소비주기'),
  ('fresh_banchan_namul', '신선 반찬 · 나물 · 젓갈 · 조림', 'fridge'::public.storage_location, 5, 7, 12, 200, 'weight_g', 'USDA FoodKeeper (Prepared deli sides 3-5d) & 한국 반찬 냉장 소비 기준'),
  ('fish_cake_surimi', '어묵 · 맛살 · 유부', 'fridge'::public.storage_location, 10, 14, 42, 300, 'weight_g', '식약처 소비기한 참고값(어묵 42일) & 개봉 후 냉장 소비주기'),
  ('bread_bakery', '식빵 · 베이커리 · 토르티야', 'pantry'::public.storage_location, 6, 7, 10, 450, 'weight_g', 'USDA FoodKeeper (Commercial bread 5-7d pantry)'),
  ('fresh_noodles_ricecake', '생면 · 우동 · 떡류', 'fridge'::public.storage_location, 10, 14, 35, 400, 'weight_g', 'USDA FoodKeeper (Fresh pasta/noodles) & 식약처 생면·떡류 기준'),
  ('instant_noodles_ramen', '라면 · 컵라면 · 즉석면', 'pantry'::public.storage_location, 21, 30, 180, 5, 'count', '식약처 소비기한 참고값(유탕면 180-291일) & 가구 1멀티팩 소비주기'),
  ('dried_pasta_noodles', '파스타 · 소면 · 건면 · 당면', 'pantry'::public.storage_location, 24, 60, 365, 500, 'weight_g', 'USDA FoodKeeper (Dry pasta 1-2y pantry) & 가구 소비주기'),
  ('frozen_dumplings_meals', '냉동만두 · 냉동 간편식', 'freezer'::public.storage_location, 21, 45, 180, 700, 'weight_g', 'USDA FoodKeeper (Frozen meals/dumplings 3-6m freezer) & 가구 소비주기'),
  ('frozen_meat_seafood', '냉동 정육 · 냉동 해산물', 'freezer'::public.storage_location, 25, 60, 180, 600, 'weight_g', 'USDA FoodKeeper (Frozen meat/fish 3-6m freezer)'),
  ('frozen_veg_fruit', '냉동 채소 · 냉동 과일', 'freezer'::public.storage_location, 25, 60, 240, 500, 'weight_g', 'USDA FoodKeeper (Frozen vegetables & fruit 8-10m freezer)'),
  ('ice_cream_dessert', '아이스크림 · 냉동 디저트', 'freezer'::public.storage_location, 14, 30, 90, 500, 'volume_ml', 'USDA FoodKeeper (Ice cream 2-3m freezer)'),
  ('canned_fish_meat', '참치캔 · 스팸 · 육류/어류 통조림', 'pantry'::public.storage_location, 28, 45, 730, 4, 'count', 'USDA FoodKeeper (Canned fish/meat 2-5y pantry) & 가구 소비주기'),
  ('canned_veg_beans', '스위트콘 · 콩 · 토마토 통조림 · 즉석밥', 'pantry'::public.storage_location, 24, 45, 365, 400, 'weight_g', 'USDA FoodKeeper (Canned vegetables/beans/broth 1-2y pantry)'),
  ('rice_grains', '쌀 · 잡곡 · 현미 · 콩류', 'pantry'::public.storage_location, 35, 90, 365, 4000, 'weight_g', 'USDA FoodKeeper (White/brown rice 6m-2y pantry) & 가구 소비주기'),
  ('flour_baking', '밀가루 · 부침/튀김가루 · 베이킹', 'pantry'::public.storage_location, 60, 120, 270, 1000, 'weight_g', 'USDA FoodKeeper (All-purpose flour 6-8m pantry)'),
  ('cereal_oats_granola', '시리얼 · 오트밀 · 그래놀라', 'pantry'::public.storage_location, 21, 45, 180, 500, 'weight_g', 'USDA FoodKeeper (Opened cereal/oats 2-3m pantry)'),
  ('dried_seaweed_seafood', '김 · 미역 · 다시마 · 멸치 · 건어물', 'pantry'::public.storage_location, 30, 60, 270, 100, 'weight_g', '식약처 조미김·건어물 소비기한 기준 & 가구 소비주기'),
  ('snacks_crackers', '과자 · 스낵 · 초콜릿 · 디저트', 'pantry'::public.storage_location, 10, 21, 150, 150, 'weight_g', 'USDA FoodKeeper (Opened chips/crackers/cookies 1-3w pantry)'),
  ('nuts_dried_fruit', '견과류 · 건과일 · 씨앗', 'pantry'::public.storage_location, 25, 60, 180, 300, 'weight_g', 'USDA FoodKeeper (Nuts & dried fruit 2-6m pantry/fridge)'),
  ('coffee_tea', '커피 · 원두 · 차', 'pantry'::public.storage_location, 21, 45, 180, 450, 'weight_g', 'USDA FoodKeeper (Opened ground/whole coffee 2-4w quality)'),
  ('beverages_juice_soda', '생수 · 주스 · 탄산 · 음료', 'fridge'::public.storage_location, 10, 14, 180, 1500, 'volume_ml', 'USDA FoodKeeper (Opened juice 7-10d refrigerated) & 가구 소비주기'),
  ('cooking_oil', '식용유 · 올리브유 · 참기름', 'pantry'::public.storage_location, 60, 120, 365, 500, 'volume_ml', 'USDA FoodKeeper (Opened cooking oil 3-5m pantry)'),
  ('liquid_condiments_sauces', '간장 · 굴소스 · 식초 · 액젓 · 요리소스', 'pantry'::public.storage_location, 60, 120, 365, 500, 'volume_ml', 'USDA FoodKeeper (Opened soy/cooking sauces 3-12m) & 가구 소비주기'),
  ('korean_pastes_jang', '고추장 · 된장 · 쌈장', 'fridge'::public.storage_location, 60, 180, 365, 500, 'weight_g', '식약처 장류 소비기한 기준 & 개봉 후 냉장 소비주기'),
  ('refrigerated_condiments', '마요네즈 · 케첩 · 드레싱', 'fridge'::public.storage_location, 45, 60, 180, 400, 'weight_g', 'USDA FoodKeeper (Opened mayonnaise 2m refrigerated; dressings 1-3m)'),
  ('dry_spices_seasonings', '소금 · 설탕 · 후추 · 고춧가루 · 향신료', 'pantry'::public.storage_location, 60, 180, 730, 250, 'weight_g', 'USDA FoodKeeper (Spices/salt/sugar 1-2y+ pantry) & 가구 소비주기'),
  ('jam_spreads_honey', '잼 · 땅콩버터 · 꿀 · 스프레드', 'fridge'::public.storage_location, 45, 90, 365, 350, 'weight_g', 'USDA FoodKeeper (Opened jam/jelly 3-6m fridge; peanut butter 2-3m)'),
  ('other_grocery', '기타 식료품', 'fridge'::public.storage_location, 10, 30, 60, null, null, 'Nuvori Default Grocery Prior (Uncategorized Cap 30d)')
on conflict (code) do update
set
  label_ko                 = excluded.label_ko,
  default_storage          = excluded.default_storage,
  base_cycle_days          = excluded.base_cycle_days,
  opened_shelf_life_days   = excluded.opened_shelf_life_days,
  unopened_shelf_life_days = excluded.unopened_shelf_life_days,
  default_pack_amount      = excluded.default_pack_amount,
  default_pack_group       = excluded.default_pack_group,
  source_ref               = excluded.source_ref,
  updated_at               = now();

-- ----------------------------------------------------------------------------
-- 3. 기존 테이블 무중단 확장 (ingredients / inventory_items / receipt_items)
-- ----------------------------------------------------------------------------
alter table public.ingredients
  add column if not exists category_code          text references public.food_categories (code) on delete set null,
  add column if not exists opened_shelf_life_days integer,
  add column if not exists prior_source           text not null default 'category_kb';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'ingredients_opened_shelf_life_valid'
  ) then
    alter table public.ingredients
      add constraint ingredients_opened_shelf_life_valid
      check (opened_shelf_life_days is null or (opened_shelf_life_days >= 1 and opened_shelf_life_days <= 3650));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ingredients_prior_source_valid'
  ) then
    alter table public.ingredients
      add constraint ingredients_prior_source_valid
      check (prior_source in ('seed', 'category_kb', 'keyword_kb', 'ocr', 'crowd_calibrated'));
  end if;
end $$;

create index if not exists ingredients_category_code_idx
  on public.ingredients (category_code)
  where category_code is not null;

alter table public.inventory_items
  add column if not exists category_code text references public.food_categories (code) on delete set null;

create index if not exists inventory_items_category_code_idx
  on public.inventory_items (category_code)
  where category_code is not null;

alter table public.receipt_items
  add column if not exists category_code text references public.food_categories (code) on delete set null;

-- ----------------------------------------------------------------------------
-- 4. 인증 사용자 전용 재료 등록/보강 RPC (카테고리 포함, 기존 ensure_ingredient 유지)
-- ----------------------------------------------------------------------------
create or replace function public.ensure_ingredient_with_category(
  p_name                   text,
  p_default_unit           text default 'ea',
  p_shelf_life_days        integer default null,
  p_category_code          text default null,
  p_opened_shelf_life_days integer default null
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name        text := btrim(coalesce(p_name, ''));
  v_unit        text := coalesce(nullif(btrim(p_default_unit), ''), 'ea');
  v_days        integer := case
    when p_shelf_life_days is not null and p_shelf_life_days >= 1 and p_shelf_life_days <= 3650
    then p_shelf_life_days
    else null
  end;
  v_opened_days integer := case
    when p_opened_shelf_life_days is not null and p_opened_shelf_life_days >= 1 and p_opened_shelf_life_days <= 3650
    then p_opened_shelf_life_days
    else null
  end;
  v_cat_raw     text := lower(btrim(coalesce(p_category_code, '')));
  v_cat         text := null;
  v_id          bigint;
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

  if v_cat_raw <> '' then
    select fc.code into v_cat
      from public.food_categories fc
     where fc.code = v_cat_raw
     limit 1;
  end if;

  select i.id into v_id
    from public.ingredients i
   where lower(btrim(i.name)) = lower(v_name)
   limit 1;

  if v_id is not null then
    -- 기존 재료에 category_code가 비어 있을 때만 안전하게 백필
    if v_cat is not null or v_opened_days is not null then
      update public.ingredients
         set category_code = coalesce(category_code, v_cat),
             opened_shelf_life_days = coalesce(opened_shelf_life_days, v_opened_days)
       where id = v_id
         and (category_code is null or opened_shelf_life_days is null);
    end if;
    return v_id;
  end if;

  begin
    insert into public.ingredients (
      name,
      default_unit,
      shelf_life_days,
      category_code,
      opened_shelf_life_days,
      prior_source
    )
    values (
      v_name,
      v_unit,
      v_days,
      v_cat,
      v_opened_days,
      case when v_cat is not null then 'category_kb' else 'ocr' end
    )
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

revoke all on function public.ensure_ingredient_with_category(text, text, integer, text, integer) from public;
revoke all on function public.ensure_ingredient_with_category(text, text, integer, text, integer) from anon;
grant execute on function public.ensure_ingredient_with_category(text, text, integer, text, integer) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. 관리자(service_role) 전용 익명 카테고리 주기 집계 함수 (k-익명성 >= 5명)
--    - 개별 사용자 데이터 노출 방지를 위해 anon/authenticated 실행 전면 차단.
--    - 1회 구매 품목(초기 Prior 그대로)의 에코 챔버 오염을 막기 위해,
--      실제 영수증 2건 이상 재구매된 품목을 가진 서로 다른 사용자 5명 이상인
--      카테고리에 한해 중앙값(percentile_cont 0.5)을 food_categories에 반영한다.
-- ----------------------------------------------------------------------------
create or replace function public.recompute_food_category_priors()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer := 0;
begin
  with repeat_purchases as (
    select
      r.user_id,
      ri.ingredient_id
    from public.receipt_items ri
    join public.receipts r on r.id = ri.receipt_id
    where ri.ingredient_id is not null
    group by r.user_id, ri.ingredient_id
    having count(distinct ri.receipt_id) >= 2
  ),
  agg as (
    select
      coalesce(ii.category_code, ing.category_code) as cat_code,
      count(distinct ii.user_id)::integer as user_cnt,
      round(
        (percentile_cont(0.5) within group (order by ii.cycle_days))::numeric,
        2
      ) as median_days
    from public.inventory_items ii
    join repeat_purchases rp
      on rp.user_id = ii.user_id
     and rp.ingredient_id = ii.ingredient_id
    left join public.ingredients ing on ing.id = ii.ingredient_id
    where coalesce(ii.category_code, ing.category_code) is not null
      and ii.cycle_days between 2 and 180
      and ii.cycle_days_manual = false
    group by 1
    having count(distinct ii.user_id) >= 5
  )
  update public.food_categories fc
     set observed_sample_count      = agg.user_cnt,
         observed_median_cycle_days = least(agg.median_days, fc.opened_shelf_life_days::numeric),
         updated_at                 = now()
    from agg
   where fc.code = agg.cat_code;

  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

revoke all on function public.recompute_food_category_priors() from public;
revoke all on function public.recompute_food_category_priors() from anon;
revoke all on function public.recompute_food_category_priors() from authenticated;
