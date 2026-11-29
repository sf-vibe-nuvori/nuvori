# packages/receipt-service — 영수증 파싱 & 인벤토리 트랜잭션 서비스

- 원본 파일: `packages/receipt-service/receipt-service.js` (`window.NuvoriReceiptService` / CommonJS).
- 영수증 이미지 압축 → 비동기 OCR 파싱(`NuvoriAPI.parseReceipt`) → 노이즈 필터링 → Draft 정규화 → 순수 커밋/리버트 트랜잭션을 UI에서 분리한다.
- 단위 테스트: `node packages/receipt-service/tests/run-tests.js`.
- DOM 렌더링/`showToast`/`renderAll` 직접 호출 금지.
