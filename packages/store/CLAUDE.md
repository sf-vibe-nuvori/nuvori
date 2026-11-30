# packages/store — 저장소 어댑터 (LocalStorage + Supabase)

- 원본 파일: `packages/store/inventory-store.js` (`window.NuvoriStore` / CommonJS).
- `LocalStorageAdapter`: `nuvori_poc_state_v2` 하위호환 유지, 비로그인/오프라인/스키마 미적용 폴백 담당.
- `SupabaseAdapter`: 원격 정규화 스키마(`inventory_items` / `receipts` / `receipt_items` + `ensure_store` / `ensure_ingredient` RPC) 연동.
- 단위 테스트: `node packages/store/tests/run-tests.js`.
- DOM 조작 금지, API 키·토큰 로깅 금지.
