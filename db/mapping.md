# localStorage ↔ 원격 Supabase 매핑 문서

`nuvori_poc_state_v2`(localStorage)와 **실제 원격 Supabase 스키마**(`vapzxslqrcvuuyfmpljy` + `db/migrations/0003_add_size_hsmm_and_upsert_rpcs.sql`) 간 필드 매핑.
계약의 진실의 원천은 `contracts/inventory-state.schema.json`과 `contracts/receipt-ocr.schema.json`이다.

> ⚠️ 구 초안 `db/migrations/0001_init.sql`(`public.items` 기반)은 원격 DB와 구조가 달라 적용하지 않는다.

## 0. 전체 구조 대응

| 도메인 상태 (계약) | 원격 Supabase 테이블 | 비고 |
| :--- | :--- | :--- |
| `items[]` | `public.inventory_items` + `public.ingredients` | `ingredient_id NOT NULL` → `ensure_ingredient()` RPC로 확보 |
| `receipts[]` | `public.receipts` + `public.stores` | `store_id` → `ensure_store()` RPC로 확보, `store_name` 보조 저장 |
| `receipts[].items[]` | `public.receipt_items` | `raw_name`, `quantity`, `unit`, `size_value`, `size_unit`, `total_price`, `cycle_days`, `line_index` |
| `subMode`, `recipeMode`, `dayOffset` | **서버 저장 안 함 (localStorage 유지)** | 클라이언트 UI 세션 상태 |
| `activeTab`, `pendingReceipt` | 저장 안 됨 (메모리 전용) | 세션 임시 상태 |

## 1. `items[]` ↔ `public.inventory_items` (+ `ingredients`)

| 클라이언트 필드 (camelCase) | DB 컬럼 (snake_case) | 타입 / 기본값 | 비고 |
| :--- | :--- | :--- | :--- |
| `id` | `client_item_key` | text (nullable, user별 unique) | 기존 localStorage `id`와 1:1 매핑 |
| `remoteId` | `id` | uuid (`gen_random_uuid()`) | DB PK |
| `name` | `ingredients.name` (via `ingredient_id`) | bigint FK NOT NULL | `ensure_ingredient()` RPC 사용 |
| `quantity` | `quantity` | numeric NOT NULL default `1` | 최근 구매 수량 (팩/개수) |
| `sizeValue` | `size_value` | numeric(10,3) nullable | 1개당 용량/중량 (예: `16`, `1.89`) |
| `sizeUnit` | `size_unit` | text nullable | `g`/`kg`/`oz`/`lb`/`ml`/`l`/`fl_oz`/`gal`/`ea`/`pack`/`bunch` |
| `baselineSizeAmount` | `baseline_size_amount` | numeric(12,3) nullable | 기준 패키지 표준 환산량 (`g`/`ml`/`ea`) |
| `baselineSizeGroup` | `baseline_size_group` | text nullable | `weight_g`/`volume_ml`/`count` |
| `cycleDays` | `cycle_days` | integer NOT NULL default `10` | 3-State HSMM 기준 패키지(1x) 소비주기 |
| `cycleDaysManual` | `cycle_days_manual` | boolean NOT NULL default `false` | 수동 수정 여부 (false면 재구매 시 EB 학습) |
| `price` | `last_price` | numeric(10,2) NOT NULL default `0` | 마지막 구매가 |
| `lastStore` | `last_store` | text nullable | 마지막 구매 상점명 |
| `lastPurchaseDate` | `purchased_at` | timestamptz NOT NULL | **절대일 진실의 원천** (`YYYY-MM-DDT00:00:00Z`) |
| `storageLocation` | `location` | `storage_location` default `'fridge'` | `'fridge'` / `'freezer'` / `'pantry'` |
| `categoryCode` | `category_code` | `text` FK → `food_categories(code)` nullable | `0005` 표준 식료품 카테고리 Prior 키 (미적용 시 생략 폴백) |
| `manualNeedToBuy` | `manual_need_to_buy` | boolean NOT NULL default `false` | 수동 구매 플래그 |
| `isManuallyAdded` | `is_manually_added` | boolean NOT NULL default `false` | 직접 추가 여부 |
| `checkedForOrder` | `checked_for_order` | boolean NOT NULL default `true` | 주문 체크 여부 |
| `thumbKey` | `thumb_key` | text nullable | 아이콘/썸네일 키 |
| `boughtDay` | **컬럼 없음** | — | 로드 시 `dayOffset - daysBetween(lastPurchaseDate, today)`로 파생 |

## 2. `receipts[]` ↔ `public.receipts` + `public.receipt_items`

### `public.receipts`
| 클라이언트 필드 | DB 컬럼 | 비고 |
| :--- | :--- | :--- |
| `id` | `client_receipt_key` (PK는 `id uuid`) | localStorage id 보존 및 멱등 동기화 키 |
| `storeName` | `store_name` + `store_id` (via `ensure_store()`) | `stores` FK + 원본 표시명 |
| `purchaseDate` | `purchased_at` (`timestamptz`) | `YYYY-MM-DD` ↔ ISO 날짜 변환 |
| 합계 금액 | `total_amount` (`numeric`) | 라인 `price` 합계 |
| `addedItemIds`, `prevItemMap` | `undo_snapshot` (`jsonb`) | `{ addedItemIds: [...], prevItemMap: {...} }` |

### `public.receipt_items`
| 클라이언트 필드 (`receipts[].items[]`) | DB 컬럼 | 비고 |
| :--- | :--- | :--- |
| 배열 순서 | `line_index` (`integer`) | 0-based 라인 순서 |
| `id` | `client_item_key` (`text`) | 매칭된 인벤토리 클라이언트 키 |
| `name` | `raw_name` (`text NOT NULL`) + `ingredient_id` | 원문 품목명 + 정규화 재료 FK |
| `quantity` | `quantity` (`numeric NOT NULL default 1`) | 구매 개수/팩 수 |
| `sizeValue` | `size_value` (`numeric(10,3)`) | 1개당 용량 수치 |
| `sizeUnit` | `size_unit` (`text`) + `unit` (`text`) | 표준 단위 (`sizeUnit` 없으면 `unit='ea'`) |
| `price` | `total_price` (`numeric`) + `unit_price` (`numeric`) | `unit_price = total_price / quantity` |
| `cycleDays` | `cycle_days` (`integer`) | OCR/사용자 추정 소비주기 |
| `categoryCode` | `category_code` (`text` nullable) | `0005` 표준 식료품 카테고리 코드 |

## 2.5 공용 카테고리 Prior 마스터 (`0005_food_category_priors.sql`)

- `public.food_categories`: 47개 표준 식료품 카테고리 Prior 마스터 테이블 (`SELECT`-only RLS, 쓰기는 마이그레이션/`service_role` 전용).
  - `base_cycle_days`(표준 1팩 소비주기), `opened_shelf_life_days`(개봉 후 보관 상한), `unopened_shelf_life_days`(미개봉 참고값), `default_storage`, `default_pack_amount/group`, `observed_sample_count`, `observed_median_cycle_days` 저장.
  - 클라이언트(`SupabaseAdapter`)가 세션 초기화/로드 시 읽어 `NuvoriFoodPriors.applyRemoteCategoryPriors()`로 런타임 KB에 병합한다 (`0005` 미적용 시 내장 `model/food-priors.js`로 무중단 폴백).
- `public.ensure_ingredient_with_category()`: 기존 `ensure_ingredient()`를 유지하면서 `category_code`와 `opened_shelf_life_days`를 안전하게 백필하는 `SECURITY DEFINER` RPC (`authenticated` 전용).
- `public.recompute_food_category_priors()`: `service_role` 전용 익명 집계 함수(서로 다른 사용자 5명 이상 + 2회 이상 재구매 품목만 중앙값 반영).

## 3. 보안 & RLS 정책 요약

- `inventory_items`, `receipts`, `receipt_items`, `inventory_events`: 기존 `auth.uid()` 기반 본인 행 전용 RLS 유지.
- `stores`, `ingredients`: 공용 마스터 테이블이므로 **직접 `INSERT` RLS는 닫아두고**, `0003` 마이그레이션의 `ensure_store()` / `ensure_ingredient()` (`SECURITY DEFINER`, `SET search_path = ''`, `authenticated` 전용) RPC로만 안전하게 생성한다.
- **무중단 폴백**: `0003` 마이그레이션이 아직 원격 DB에 적용되지 않은 상태에서 클라이언트가 접속해도, `SupabaseAdapter`가 스키마/RPC 누락 에러(`42P01`, `42703`, `PGRST204`, `PGRST205`, `42883`)를 감지하면 크래시 대신 `LocalStorageAdapter`로 안전하게 degrade한다.
