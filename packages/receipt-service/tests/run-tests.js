/*
 * Nuvori Receipt Service 단위 테스트
 * 실행: node packages/receipt-service/tests/run-tests.js
 */
"use strict";

if (typeof globalThis.window === "undefined") {
  globalThis.window = globalThis;
}

var model = require("../../../model/hsmm-engine.js");
require("../../../model/food-priors.js");
var storeLib = require("../../store/inventory-store.js");
var receiptService = require("../receipt-service.js");

var passed = 0;
var failed = 0;

function assert(cond, msg) {
  if (cond) passed++;
  else {
    failed++;
    console.error("  FAIL: " + msg);
  }
}

function describe(name, fn) {
  var bp = passed, bf = failed;
  console.log(name);
  fn();
  console.log("  -> " + (failed === bf ? "OK" : "FAIL") + " (" + (passed - bp) + " assertions)\n");
}

async function describeAsync(name, fn) {
  var bp = passed, bf = failed;
  console.log(name);
  await fn();
  console.log("  -> " + (failed === bf ? "OK" : "FAIL") + " (" + (passed - bp) + " assertions)\n");
}

async function runAll() {
  describe("노이즈 필터링 & Draft 정규화 (quantity/size 보존)", function () {
    assert(receiptService.isNonGroceryNoise("SALES TAX") === true, "TAX 제외");
    assert(receiptService.isNonGroceryNoise("BAG FEE") === true, "BAG FEE 제외");
    assert(receiptService.isNonGroceryNoise("부가세") === true, "부가세 제외");
    assert(receiptService.isNonGroceryNoise("유기농 우유") === false, "식료품 통과");

    var draft = receiptService.createDraftFromOcr({
      storeName: "Trader Joe's",
      purchaseDate: "2026-11-28",
      items: [
        { name: "유기농 우유", price: 5.99, quantity: 2, sizeValue: 64, sizeUnit: "fl oz", cycleDays: 8 },
        { name: "BAG FEE", price: 0.10, quantity: 1, cycleDays: 10 },
        { name: "시금치", price: 2.99, quantity: 1, sizeValue: 10, sizeUnit: "OZ", cycleDays: 5 }
      ]
    }, "2026-11-29");

    assert(draft.items.length === 2, "노이즈 1건 제거되어 2개 유지");
    assert(draft.items[0].quantity === 2, "quantity=2 보존");
    assert(draft.items[0].sizeValue === 64 && draft.items[0].sizeUnit === "fl_oz", "64 fl_oz 보존");
    assert(draft.items[0].cycleDaysManual === false, "OCR 기본값은 cycleDaysManual=false");
    assert(draft.items[1].sizeValue === 10 && draft.items[1].sizeUnit === "oz", "10 oz 정규화");
  });

  describe("commitDraftToDomainState — 신규 등록, 중복 방지, EB 주기 학습(데드코드 버그 수정), 리버트", function () {
    // 1) 첫 영수증 등록 (2026-11-10, 우유 1L 1팩, 초기 cycleDays=8)
    var s0 = { items: [], receipts: [] };
    var d1 = receiptService.createDraftFromOcr({
      storeName: "Trader Joe's",
      purchaseDate: "2026-11-10",
      items: [{ name: "우유", price: 4.50, quantity: 1, sizeValue: 1, sizeUnit: "l", cycleDays: 8 }]
    }, "2026-11-29");

    var c1 = receiptService.commitDraftToDomainState(s0, d1, {
      model: model, storeLib: storeLib, todayIso: "2026-11-29", dayOffset: 0, nowMs: 1000
    });
    assert(c1.ok === true, "첫 영수증 커밋 성공");
    assert(c1.nextState.items.length === 1 && c1.nextState.receipts.length === 1, "아이템 1, 영수증 1");
    assert(c1.nextState.items[0].baselineSizeAmount === 1000 && c1.nextState.items[0].baselineSizeGroup === "volume_ml",
      "첫 구매 기준량 1000ml 자동 초기화");

    // 2) 동일 상점·동일 날짜 중복 영수증 가드
    var dup = receiptService.commitDraftToDomainState(c1.nextState, d1, {
      model: model, storeLib: storeLib, todayIso: "2026-11-29", dayOffset: 0, nowMs: 1001
    });
    assert(dup.ok === false && dup.errorCode === "DUPLICATE_RECEIPT", "중복 영수증 차단");

    // 3) 18일 뒤(2026-11-28) 재구매 — OCR이 기본값 cycleDays=8을 줘도 cycleDaysManual=false 이므로 EB 학습 실행!
    //    0.7 * 8 + 0.3 * 18 = 5.6 + 5.4 = 11일!
    var d2 = receiptService.createDraftFromOcr({
      storeName: "Trader Joe's",
      purchaseDate: "2026-11-28",
      items: [{ name: "우유", price: 4.99, quantity: 2, sizeValue: 1, sizeUnit: "l", cycleDays: 8 }]
    }, "2026-11-29");

    var c2 = receiptService.commitDraftToDomainState(c1.nextState, d2, {
      model: model, storeLib: storeLib, todayIso: "2026-11-29", dayOffset: 0, nowMs: 2000
    });
    assert(c2.ok === true, "두 번째 영수증 커밋 성공");
    assert(c2.nextState.items.length === 1, "기존 우유 품목 병합");
    assert(c2.nextState.items[0].cycleDays === 11,
      "EB 학습 정상 작동 (8 → 11일, 데드코드 버그 수정 확인, got " + c2.nextState.items[0].cycleDays + ")");
    assert(c2.nextState.items[0].quantity === 2, "최근 구매 수량 2 반영");

    // 4) 사용자가 수동으로 cycleDays=5 지정 시(cycleDaysManual=true) → 수동값 우선 + imagePath 보존
    var d3 = receiptService.createDraftFromOcr({
      storeName: "H-Mart",
      purchaseDate: "2026-11-29",
      imagePath: "550e8400-e29b-41d4-a716-446655440001/a1b2c3d4e5f60718.jpg",
      items: [{ name: "우유", price: 5.20, quantity: 1, sizeValue: 1, sizeUnit: "l", cycleDays: 5, cycleDaysManual: true }]
    }, "2026-11-29");
    var c3 = receiptService.commitDraftToDomainState(c2.nextState, d3, {
      model: model, storeLib: storeLib, todayIso: "2026-11-29", dayOffset: 0, nowMs: 3000
    });
    assert(c3.ok === true && c3.nextState.items[0].cycleDays === 5 && c3.nextState.items[0].cycleDaysManual === true,
      "수동 수정 cycleDays=5 우선 적용");
    assert(c3.receipt.imagePath === "550e8400-e29b-41d4-a716-446655440001/a1b2c3d4e5f60718.jpg",
      "영수증 커밋 시 imagePath 보존");

    // 4b) 기존 영수증 수정 시 draft.imagePath가 비어 있어도 기존 imagePath 자동 유지
    var d3Edit = receiptService.createDraftFromOcr({
      editingReceiptId: c3.receipt.id,
      storeName: "H-Mart",
      purchaseDate: "2026-11-29",
      items: [{ name: "우유", price: 5.50, quantity: 1, sizeValue: 1, sizeUnit: "l", cycleDays: 5, cycleDaysManual: true }]
    }, "2026-11-29");
    var c3Edited = receiptService.commitDraftToDomainState(c3.nextState, d3Edit, {
      model: model, storeLib: storeLib, todayIso: "2026-11-29", dayOffset: 0, nowMs: 3100
    });
    assert(c3Edited.ok === true && c3Edited.receipt.imagePath === "550e8400-e29b-41d4-a716-446655440001/a1b2c3d4e5f60718.jpg",
      "영수증 수정 시 기존 imagePath 손실 없이 유지");

    // 5) c3 영수증 Revert → c2 상태(cycleDays=11, quantity=2, lastStore=Trader Joe's) 완전 복원
    var rev = receiptService.revertReceiptFromDomainState(c3Edited.nextState, c3Edited.receipt.id);
    assert(rev.ok === true, "영수증 리버트 성공");
    assert(rev.nextState.receipts.length === 2, "영수증 2건으로 복원");
    assert(rev.nextState.items[0].cycleDays === 11 && rev.nextState.items[0].quantity === 2 && rev.nextState.items[0].lastStore === "Trader Joe's",
      "prevItemMap 스냅샷 완벽 복원");

    // 6) Prior KB 통합: categoryCode & storageLocation 자동 설정 (꼬들무→fridge/12일, 신라면→pantry, 왕교자→freezer)
    var dPrior = receiptService.createDraftFromOcr({
      storeName: "H-Mart",
      purchaseDate: "2026-11-30",
      items: [
        { name: "대림 선 꼬들무", price: 3.99, quantity: 1 },
        { name: "신라면 5봉지", price: 5.99, quantity: 1 },
        { name: "비비고 왕교자", price: 8.99, quantity: 1 }
      ]
    }, "2026-11-30");
    var cPrior = receiptService.commitDraftToDomainState({ items: [], receipts: [] }, dPrior, {
      model: model, storeLib: storeLib, todayIso: "2026-11-30", dayOffset: 0, nowMs: 4000
    });
    assert(cPrior.ok === true, "Prior KB 품목 영수증 커밋 성공");
    var kkItem = cPrior.nextState.items.find(function (x) { return x.name === "대림 선 꼬들무"; });
    var ramenItem = cPrior.nextState.items.find(function (x) { return x.name === "신라면 5봉지"; });
    var manduItem = cPrior.nextState.items.find(function (x) { return x.name === "비비고 왕교자"; });
    assert(kkItem && kkItem.categoryCode === "pickled_banchan" && kkItem.cycleDays === 12 && kkItem.storageLocation === "fridge",
      "꼬들무: pickled_banchan / 12일 / fridge");
    assert(ramenItem && ramenItem.categoryCode === "instant_noodles_ramen" && ramenItem.storageLocation === "pantry",
      "신라면: instant_noodles_ramen / pantry");
    assert(manduItem && manduItem.categoryCode === "frozen_dumplings_meals" && manduItem.storageLocation === "freezer",
      "왕교자: frozen_dumplings_meals / freezer");

    // 7) 고정 표준 유닛 정규화: 첫 구매가 우유 1.89L여도 기준량은 카테고리 표준 1000ml 유지 -> 유효주기 14일!
    var dBigMilk = receiptService.createDraftFromOcr({
      storeName: "Costco",
      purchaseDate: "2026-11-16",
      items: [{ name: "유기농 우유", price: 6.49, quantity: 1, sizeValue: 1.89, sizeUnit: "l", categoryCode: "milk_fresh_dairy", cycleDays: 8 }]
    }, "2026-11-30");
    var cBigMilk = receiptService.commitDraftToDomainState({ items: [], receipts: [] }, dBigMilk, {
      model: model, storeLib: storeLib, todayIso: "2026-11-30", dayOffset: 0, nowMs: 5000
    });
    var bigMilkItem = cBigMilk.nextState.items[0];
    assert(bigMilkItem.baselineSizeAmount === 1000 && bigMilkItem.baselineSizeGroup === "volume_ml",
      "첫 구매 1.89L여도 기준 유닛은 카테고리 표준 1000ml 고정 (got " + bigMilkItem.baselineSizeAmount + ")");
    assert(model.computeEffectiveCycleDays(bigMilkItem) === 13,
      "1.89L 단일 통 우유 유효 소비주기 = 개봉 상한 캡 13일 (got " + model.computeEffectiveCycleDays(bigMilkItem) + ")");
    // 14일 뒤 재구매 시 1L 기준으로 정규화(14 / 1.72 ≈ 8.1)되어 기본 8일 유지!
    var dBigMilk2 = receiptService.createDraftFromOcr({
      storeName: "Costco",
      purchaseDate: "2026-11-30",
      items: [{ name: "유기농 우유", price: 6.49, quantity: 1, sizeValue: 1, sizeUnit: "l", categoryCode: "milk_fresh_dairy", cycleDays: 8 }]
    }, "2026-11-30");
    var cBigMilk2 = receiptService.commitDraftToDomainState(cBigMilk.nextState, dBigMilk2, {
      model: model, storeLib: storeLib, todayIso: "2026-11-30", dayOffset: 0, nowMs: 5100
    });
    assert(cBigMilk2.nextState.items[0].cycleDays === 8,
      "1.89L를 14일 만에 재구매해도 1L당 소비속도 8일 유지 (got " + cBigMilk2.nextState.items[0].cycleDays + ")");

    // 8) 하이브리드 정규화 & 중복 매칭: H-Mart vs H Mart 중복 영수증 차단, 띄어쓰기/용량 차이 자동 병합,
    //    Hard Veto(초코우유≠우유), Store Alias 2회차 자동 병합, 애매 후보 제안, skipAutoMatch 분리 등록
    var dHm1 = receiptService.createDraftFromOcr({
      storeName: "H-Mart",
      purchaseDate: "2026-11-10",
      items: [
        { name: "대림 선 꼬들무", rawName: "대림 선 꼬들무 250g", price: 3.99, quantity: 1, sizeValue: 250, sizeUnit: "g", categoryCode: "pickled_banchan" },
        { name: "우유", rawName: "KS ORG WHOLE MLK 64OZ", price: 5.99, quantity: 1, sizeValue: 1, sizeUnit: "l", categoryCode: "milk_fresh_dairy" }
      ]
    }, "2026-11-30");
    var cHm1 = receiptService.commitDraftToDomainState({ items: [], receipts: [] }, dHm1, {
      model: model, storeLib: storeLib, todayIso: "2026-11-30", dayOffset: 0, nowMs: 6000
    });
    assert(cHm1.ok === true && cHm1.receipt.items[1].rawName === "KS ORG WHOLE MLK 64OZ",
      "첫 영수증 rawName 보존");

    // 8a) 상점명 표기 흔들림('H Mart' vs 'H-Mart') 중복 영수증 차단
    var dupStore = receiptService.commitDraftToDomainState(cHm1.nextState, {
      storeName: "H Mart",
      purchaseDate: "2026-11-10",
      items: [{ name: "우유", price: 5.99, quantity: 1 }]
    }, { model: model, storeLib: storeLib, todayIso: "2026-11-30", dayOffset: 0, nowMs: 6050 });
    assert(dupStore.ok === false && dupStore.errorCode === "DUPLICATE_RECEIPT",
      "H-Mart vs H Mart 동일 날짜 중복 영수증 차단");

    // 8b) 2회차 영수증: 띄어쓰기+용량 차이('대림선 꼬들무 250g') 자동 병합 + Store Alias('KS ORG WHOLE MLK 64OZ') 자동 병합 + 초코우유 Hard Veto 분리
    var dHm2 = receiptService.createDraftFromOcr({
      storeName: "H-Mart",
      purchaseDate: "2026-11-24",
      items: [
        { name: "대림선 꼬들무 250g", rawName: "대림선 꼬들무 250g", price: 4.19, quantity: 1, sizeValue: 250, sizeUnit: "g" },
        { name: "커클랜드 우유", rawName: "KS ORG WHOLE MLK 64OZ", price: 6.19, quantity: 1, sizeValue: 1, sizeUnit: "l" },
        { name: "초코우유", rawName: "CHOCO MILK", matchedItemId: cHm1.nextState.items[0].id, price: 3.49, quantity: 1, sizeValue: 500, sizeUnit: "ml" },
        { name: "서울우유", rawName: "SEOUL MILK 1L", price: 4.99, quantity: 1, sizeValue: 1, sizeUnit: "l" }
      ]
    }, "2026-11-30", { existingItems: cHm1.nextState.items, receipts: cHm1.nextState.receipts });

    assert((dHm2.items[0].matchType === "alias" || dHm2.items[0].matchType === "norm_key") && dHm2.items[0].matchedItemName === "대림 선 꼬들무",
      "초안 단계: 대림선 꼬들무 250g → 대림 선 꼬들무 자동 매칭 (got " + dHm2.items[0].matchType + ")");
    // 영수증 이력이 없는 순수 기존 품목에 대해서도 norm_key 자동 매칭 확인
    var dNormOnly = receiptService.createDraftFromOcr({
      storeName: "Costco",
      purchaseDate: "2026-11-24",
      items: [{ name: "대림선 꼬들무 250g", price: 4.19, quantity: 1 }]
    }, "2026-11-30", { existingItems: cHm1.nextState.items, receipts: [] });
    assert(dNormOnly.items[0].matchType === "norm_key" && dNormOnly.items[0].matchedItemName === "대림 선 꼬들무",
      "영수증 이력 없는 기존 품목도 norm_key로 자동 매칭");
    assert(dHm2.items[1].matchType === "alias" && dHm2.items[1].matchedItemName === "우유",
      "초안 단계: Store Alias로 KS ORG WHOLE MLK 64OZ → 우유 자동 매칭");
    assert(dHm2.items[2].matchedItemId === null && dHm2.items[2].suggestedMatchId === null,
      "초안 단계: 초코우유 → 우유 Hard Veto 차단");
    assert(dHm2.items[3].matchedItemId === null && dHm2.items[3].suggestedMatchName === "우유",
      "초안 단계: 서울우유 → 자동 병합 안 하고 기존 '우유' 추천(suggestedMatch)");

    // 서울우유는 새 품목으로 두고 커밋
    var cHm2 = receiptService.commitDraftToDomainState(cHm1.nextState, dHm2, {
      model: model, storeLib: storeLib, todayIso: "2026-11-30", dayOffset: 0, nowMs: 6100
    });
    assert(cHm2.ok === true && cHm2.nextState.items.length === 4,
      "병합 2건(꼬들무·우유) + 신규 2건(초코우유·서울우유) = 총 4품목 (got " + cHm2.nextState.items.length + ")");
    var mergedKk = cHm2.nextState.items.find(function (x) { return x.name === "대림 선 꼬들무"; });
    assert(mergedKk && model.countReceiptsForItem(mergedKk, cHm2.nextState.receipts) === 2,
      "자동 병합된 대림 선 꼬들무 근거 영수증 2건(k=2) 누적");
    var mergedMilk = cHm2.nextState.items.find(function (x) { return x.name === "우유"; });
    assert(mergedMilk && model.countReceiptsForItem(mergedMilk, cHm2.nextState.receipts) === 2,
      "Store Alias 병합된 우유 근거 영수증 2건(k=2) 누적");

    // 8c) 사용자가 검수 창에서 '새 품목으로 등록'(skipAutoMatch=true)을 명시하면 norm_key여도 분리 등록
    var dSkip = receiptService.createDraftFromOcr({
      storeName: "H-Mart",
      purchaseDate: "2026-11-29",
      items: [{ name: "대림선 꼬들무", price: 3.99, quantity: 1, skipAutoMatch: true }]
    }, "2026-11-30", { existingItems: cHm2.nextState.items, receipts: cHm2.nextState.receipts });
    var cSkip = receiptService.commitDraftToDomainState(cHm2.nextState, dSkip, {
      model: model, storeLib: storeLib, todayIso: "2026-11-30", dayOffset: 0, nowMs: 6200
    });
    assert(cSkip.ok === true && cSkip.nextState.items.length === 5,
      "skipAutoMatch=true 지정 시 기존 꼬들무와 합치지 않고 별도 품목 생성");
  });

  // 6) 비동기 OCR 서비스 테스트
  var bp = passed, bf = failed;
  console.log("parseReceiptFromBase64 — 비동기 OCR 정상/비식료품/오류 처리");
  var okRes = await receiptService.parseReceiptFromBase64({
    imageBase64: "abc",
    todayIso: "2026-11-29",
    apiClient: {
      parseReceipt: async function () {
        return {
          isValidGroceryReceipt: true,
          reason: "",
          storeName: "Costco",
          purchaseDate: "2026-11-28",
          items: [{ name: "계란", price: 7.99, quantity: 1, sizeValue: 24, sizeUnit: "ea", cycleDays: 12 }]
        };
      }
    }
  });
  assert(okRes.ok === true && okRes.status === "parsed" && okRes.draft.items[0].sizeValue === 24, "정상 파싱 결과 반환");

  var invalidRes = await receiptService.parseReceiptFromBase64({
    imageBase64: "abc",
    todayIso: "2026-11-29",
    apiClient: {
      parseReceipt: async function () {
        return { isValidGroceryReceipt: false, reason: "주유소 영수증입니다", storeName: "", purchaseDate: "2026-11-29", items: [] };
      }
    }
  });
  assert(invalidRes.ok === false && invalidRes.status === "invalid_receipt", "비식료품 영수증 구분");

  var errRes = await receiptService.parseReceiptFromBase64({
    imageBase64: "abc",
    todayIso: "2026-11-29",
    apiClient: {
      parseReceipt: async function () { throw new Error("API key not valid"); }
    }
  });
  assert(errRes.ok === false && errRes.status === "error" && errRes.needsApiKeyRetry === true, "API 키 오류 진단 플래그");

  // 7) 한 사진에 여러 영수증 인식 + 시간순 일괄 커밋 + 같은 날 같은 마트 별도 결제 허용 + 부분 실패 처리
  var multiRes = await receiptService.parseReceiptFromBase64({
    imageBase64: "abc",
    todayIso: "2026-12-01",
    apiClient: {
      parseReceipt: async function () {
        return {
          isValidGroceryReceipt: true,
          reason: "",
          storeName: "H-Mart",
          purchaseDate: "2026-11-24",
          items: [{ name: "우유", price: 5.99, quantity: 1, sizeValue: 1, sizeUnit: "l", cycleDays: 8 }],
          receipts: [
            {
              storeName: "H-Mart",
              purchaseDate: "2026-11-24",
              items: [
                { name: "우유", price: 5.99, quantity: 1, sizeValue: 1, sizeUnit: "l", cycleDays: 8 },
                { name: "시금치", price: 2.99, quantity: 1, cycleDays: 5 }
              ]
            },
            {
              storeName: "Trader Joe's",
              purchaseDate: "2026-11-10",
              items: [
                { name: "우유", price: 4.99, quantity: 1, sizeValue: 1, sizeUnit: "l", cycleDays: 8 }
              ]
            },
            {
              storeName: "Gas Station",
              purchaseDate: "2026-11-24",
              items: [{ name: "BAG FEE", price: 0.10, quantity: 1, cycleDays: 10 }]
            }
          ]
        };
      }
    }
  });
  assert(multiRes.ok === true && multiRes.receiptCount === 2 && multiRes.drafts.length === 2,
    "한 이미지에서 유효 영수증 2장 분리 인식 (노이즈 영수증 제외)");
  assert(multiRes.itemCount === 3 && multiRes.draft.storeName === "H-Mart",
    "총 품목 수 3개 + 하위호환 draft === drafts[0]");

  // 역순(11-24, 11-10)으로 전달해도 commitDraftsToDomainState가 11-10 → 11-24 순으로 커밋해 최신 날짜·EB 학습 보존!
  var batchCommit = receiptService.commitDraftsToDomainState({ items: [], receipts: [] }, multiRes.drafts, {
    model: model, storeLib: storeLib, todayIso: "2026-12-01", dayOffset: 0, nowMs: 7000
  });
  assert(batchCommit.ok === true && batchCommit.committedCount === 2 && batchCommit.failedCount === 0,
    "복수 영수증 2장 일괄 커밋 성공");
  assert(batchCommit.nextState.receipts.length === 2, "영수증 2건 독립 저장");
  var batchMilk = batchCommit.nextState.items.find(function (x) { return x.name === "우유"; });
  assert(batchMilk && batchMilk.lastPurchaseDate === "2026-11-24" && batchMilk.lastStore === "H-Mart",
    "시간순 정렬 커밋으로 최신 구매일(2026-11-24) 및 최신 마트(H-Mart) 유지");
  assert(batchMilk && batchMilk.cycleDays === 10 && model.countReceiptsForItem(batchMilk, batchCommit.nextState.receipts) === 2,
    "14일 간격 EB 학습(0.7*8+0.3*14=9.8→10일) & 근거 영수증 2건 누적 (got " + (batchMilk && batchMilk.cycleDays) + ")");

  // 같은 날 같은 마트(H-Mart · 2026-11-24)라도 품목이 완전히 다른 별도 결제 영수증은 정상 등록 허용!
  var sameDayDistinct = receiptService.createDraftFromOcr({
    storeName: "H-Mart",
    purchaseDate: "2026-11-24",
    items: [{ name: "삼겹살", price: 14.99, quantity: 1, cycleDays: 7 }]
  }, "2026-12-01");
  var sameDayDup = receiptService.createDraftFromOcr({
    storeName: "H-Mart",
    purchaseDate: "2026-11-24",
    items: [
      { name: "우유", price: 5.99, quantity: 1, sizeValue: 1, sizeUnit: "l", cycleDays: 8 },
      { name: "시금치", price: 2.99, quantity: 1, cycleDays: 5 }
    ]
  }, "2026-12-01");
  var mixedBatch = receiptService.commitDraftsToDomainState(batchCommit.nextState, [sameDayDistinct, sameDayDup], {
    model: model, storeLib: storeLib, todayIso: "2026-12-01", dayOffset: 0, nowMs: 7100
  });
  assert(mixedBatch.ok === true && mixedBatch.committedCount === 1 && mixedBatch.failedCount === 1,
    "같은 날 별도 품목 영수증은 등록되고 중복 영수증 1건만 안전 차단");
  assert(mixedBatch.failedDrafts[0].errorCode === "DUPLICATE_RECEIPT", "차단된 영수증 코드 DUPLICATE_RECEIPT");
  assert(mixedBatch.nextState.receipts.length === 3, "총 3건 영수증 저장 완료");
  console.log("  -> " + (failed === bf ? "OK" : "FAIL") + " (" + (passed - bp) + " assertions)\n");

  // 8) 기존 영수증 연속 수정(과거/최신) + 품목명 변경 시 중복 ID 방지 + 이후 영수증/상비설정 보존 + 과거 영수증 삭제
  describe("기존 영수증 연속 수정·품목명 변경·과거 영수증 삭제 무손실 리플레이", function () {
    var todayEdit = "2026-12-10";
    var sEdit = { items: [], receipts: [] };

    // 영수증 1 (2026-11-20): 우유, 계란
    var ed1 = receiptService.createDraftFromOcr({
      storeName: "H-Mart",
      purchaseDate: "2026-11-20",
      items: [
        { name: "우유", price: 4.50, quantity: 1, sizeValue: 1, sizeUnit: "l", cycleDays: 8 },
        { name: "계란", price: 5.50, quantity: 1, sizeValue: 12, sizeUnit: "ea", cycleDays: 12 }
      ]
    }, todayEdit, { existingItems: sEdit.items, receipts: sEdit.receipts });
    var ec1 = receiptService.commitDraftToDomainState(sEdit, ed1, { model: model, storeLib: storeLib, todayIso: todayEdit, dayOffset: 0, nowMs: 8000 });
    sEdit = ec1.nextState;

    // 영수증 2 (2026-12-05): 우유(재구매), 마스카포네 치즈
    var ed2 = receiptService.createDraftFromOcr({
      storeName: "Trader Joe's",
      purchaseDate: "2026-12-05",
      items: [
        { name: "우유", price: 4.99, quantity: 2, sizeValue: 1, sizeUnit: "l", cycleDays: 8 },
        { name: "마스카포네 치즈", price: 5.99, quantity: 1, sizeValue: 8, sizeUnit: "oz", cycleDays: 21 }
      ]
    }, todayEdit, { existingItems: sEdit.items, receipts: sEdit.receipts });
    var ec2 = receiptService.commitDraftToDomainState(sEdit, ed2, { model: model, storeLib: storeLib, todayIso: todayEdit, dayOffset: 0, nowMs: 8100 });
    sEdit = ec2.nextState;

    // 사용자 상비 고정 설정
    var eggBefore = sEdit.items.find(function (x) { return x.name === "계란"; });
    eggBefore.stapleOverride = "staple";

    // 8a) 과거 영수증(R1, 11-20) 수정 → 최신 영수증(R2, 12-05)의 우유 구매일·수량·EB 주기 및 계란 stapleOverride·영수증 정렬 유지!
    var r1Orig = sEdit.receipts.find(function (r) { return r.id === ec1.receipt.id; });
    var editR1Draft = receiptService.createDraftFromOcr({
      editingReceiptId: r1Orig.id,
      storeName: "H-Mart Cupertino",
      purchaseDate: r1Orig.purchaseDate,
      items: JSON.parse(JSON.stringify(r1Orig.items))
    }, todayEdit, { existingItems: sEdit.items, receipts: sEdit.receipts });
    editR1Draft.items[1].price = 6.25;
    var afterEditR1 = receiptService.commitDraftToDomainState(sEdit, editR1Draft, { model: model, storeLib: storeLib, todayIso: todayEdit, dayOffset: 0, nowMs: 8200 });
    assert(afterEditR1.ok === true && afterEditR1.wasEditing === true, "과거 영수증 수정 성공");
    var milkAfterR1 = afterEditR1.nextState.items.find(function (x) { return x.name === "우유"; });
    var eggAfterR1 = afterEditR1.nextState.items.find(function (x) { return x.name === "계란"; });
    assert(milkAfterR1 && milkAfterR1.lastPurchaseDate === "2026-12-05" && milkAfterR1.quantity === 2 && milkAfterR1.lastStore === "Trader Joe's",
      "과거 영수증 수정 후에도 최신 영수증(12-05)의 우유 날짜·수량·상점 유지");
    assert(eggAfterR1 && eggAfterR1.price === 6.25 && eggAfterR1.stapleOverride === "staple",
      "과거 영수증 가격 수정 반영 + 계란 stapleOverride='staple' 보존");
    assert(afterEditR1.nextState.receipts[0].purchaseDate === "2026-12-05" && afterEditR1.nextState.receipts[1].purchaseDate === "2026-11-20",
      "영수증 목록 최신 날짜순 유지");

    // 8b) 연속으로 두 번째 영수증(R2, 12-05) 수정하며 공유 품목 '우유' → '사과'로 이름 변경 → 중복 client_item_key 없이 정상 분리!
    var r2Next = afterEditR1.nextState.receipts.find(function (r) { return r.id === ec2.receipt.id; });
    var editR2Draft = receiptService.createDraftFromOcr({
      editingReceiptId: r2Next.id,
      storeName: r2Next.storeName,
      purchaseDate: r2Next.purchaseDate,
      items: JSON.parse(JSON.stringify(r2Next.items))
    }, todayEdit, { existingItems: afterEditR1.nextState.items, receipts: afterEditR1.nextState.receipts });
    editR2Draft.items[0].name = "사과"; // 원래 '우유'(R1과 동일 id)였음
    var afterEditR2 = receiptService.commitDraftToDomainState(afterEditR1.nextState, editR2Draft, { model: model, storeLib: storeLib, todayIso: todayEdit, dayOffset: 0, nowMs: 8300 });
    assert(afterEditR2.ok === true, "연속 두 번째 영수증 수정 성공");
    var idsAfterR2 = afterEditR2.nextState.items.map(function (x) { return x.id; });
    var uniqueIdSet = {};
    var hasDupId = false;
    for (var ui = 0; ui < idsAfterR2.length; ui++) {
      if (uniqueIdSet[idsAfterR2[ui]]) hasDupId = true;
      uniqueIdSet[idsAfterR2[ui]] = true;
    }
    assert(!hasDupId, "공유 품목 이름 변경 후 중복 item.id(client_item_key) 발생 안 함");
    var appleItem = afterEditR2.nextState.items.find(function (x) { return x.name === "사과"; });
    var milkStillFromR1 = afterEditR2.nextState.items.find(function (x) { return x.name === "우유"; });
    assert(Boolean(appleItem) && appleItem.lastPurchaseDate === "2026-12-05" && appleItem.categoryCode === "hard_fruit",
      "이름 변경된 '사과' 신규 품목(hard_fruit) 정상 반영");
    assert(Boolean(milkStillFromR1) && milkStillFromR1.lastPurchaseDate === "2026-11-20" && milkStillFromR1.id !== appleItem.id,
      "R1의 기존 '우유'는 고유 ID를 유지한 채 안전 보존");

    // 8c) 과거 영수증(R1)을 삭제(Revert)해도 최신 영수증(R2)의 공유 품목은 살아남음!
    var revOld = receiptService.revertReceiptFromDomainState(afterEditR1.nextState, ec1.receipt.id, {
      model: model, storeLib: storeLib, todayIso: todayEdit, dayOffset: 0, nowMs: 8400
    });
    assert(revOld.ok === true && revOld.nextState.receipts.length === 1, "과거 영수증 삭제 성공");
    var milkSurvived = revOld.nextState.items.find(function (x) { return x.name === "우유"; });
    assert(Boolean(milkSurvived) && milkSurvived.lastPurchaseDate === "2026-12-05",
      "과거 영수증 삭제 후에도 최신 영수증의 '우유' 유지 (사라지지 않음)");
    assert(!revOld.nextState.items.some(function (x) { return x.name === "계란"; }),
      "과거 영수증에만 있던 '계란'은 정상 제거");
  });

  // ── 9. 비식품 자동 제외 경고(excludedNonFood) + 동일 영수증 중복 라인 합산 + POS 가드 ──
  await describeAsync("비식품 자동 제외 경고 + 중복 라인 수량 합산 + 수량×용량 이중곱셈 방지 + parse-receipt.mjs", async function () {
    var todayReal = "2026-12-22";

    // 9a) api/parse-receipt.mjs normalizeParsedPayload 실전 케이스 검증 (Costco + TJ's)
    var parseMod = await import("../../../api/parse-receipt.mjs");
    var normPayload = parseMod.normalizeParsedPayload({
      isValidGroceryReceipt: true,
      reason: "",
      receipts: [{
        storeName: "Costco Wholesale",
        purchaseDate: "2026-12-12",
        items: [
          { name: "뉴트레인", rawName: "1654375 NEUT RAINBTH", price: 14.99, quantity: 1, categoryCode: "other_grocery", stapleTier: "regular", cycleDays: 14 },
          { name: "수퍼 네이처", rawName: "1924746 SUPER NATURE", price: 19.99, quantity: 1, categoryCode: "other_grocery", stapleTier: "regular", cycleDays: 14 },
          { name: "파인애플 소스", rawName: "1075037 PINEAPL SAUS", price: 14.99, quantity: 1, categoryCode: "liquid_condiments_sauces", stapleTier: "regular", cycleDays: 60 },
          { name: "토마토 주스", rawName: "A-TOMATO ROMA ORGANIC 1L", price: 2.99, quantity: 1, sizeValue: 1, sizeUnit: "l", categoryCode: "beverages_juice_soda", stapleTier: "regular", cycleDays: 10 },
          { name: "체리 무화과 빵", rawName: "1959177 CHERRY + FIG", price: 8.99, quantity: 1, categoryCode: "soft_berries", stapleTier: "regular", cycleDays: 4 },
          { name: "브리오슈 번", rawName: "BRIOCHE BUNS 4 PK", price: 4.49, quantity: 4, sizeValue: 4, sizeUnit: "pack", categoryCode: "bread_bakery", stapleTier: "regular", cycleDays: 6 }
        ]
      }]
    }, todayReal, []);

    assert(normPayload.isValidGroceryReceipt === true, "정상 식료품 영수증 판정");
    assert(normPayload.excludedNonFood.length === 2, "샴푸(SUPER NATURE) + 바디워시(NEUT RAINBTH) 2건 비식품 격리 (got " + normPayload.excludedNonFood.length + ")");
    assert(normPayload.items.length === 4, "식료품 4건만 items에 잔류 (got " + normPayload.items.length + ")");
    var pSaus = normPayload.items.find(function (x) { return x.rawName === "1075037 PINEAPL SAUS"; });
    assert(pSaus && pSaus.name === "파인애플 소시지" && pSaus.categoryCode === "deli_ham_sausage" && pSaus.storageLocation === "fridge",
      "PINEAPL SAUS → 파인애플 소시지(deli_ham_sausage/fridge) 자동 교정");
    var pTom = normPayload.items.find(function (x) { return x.rawName === "A-TOMATO ROMA ORGANIC 1L"; });
    assert(pTom && pTom.name === "토마토" && pTom.categoryCode === "fruiting_veg" && pTom.sizeUnit === "lb",
      "A-TOMATO ROMA ORGANIC 1L → 토마토(fruiting_veg, 1lb) 자동 교정");
    var pBread = normPayload.items.find(function (x) { return x.rawName === "1959177 CHERRY + FIG"; });
    assert(pBread && pBread.name === "체리 무화과 빵" && pBread.categoryCode === "bread_bakery",
      "체리 무화과 빵이 체리로 파괴되지 않고 bread_bakery 유지");
    var pBun = normPayload.items.find(function (x) { return x.rawName === "BRIOCHE BUNS 4 PK"; });
    assert(pBun && pBun.quantity === 1 && pBun.sizeValue === 4 && pBun.sizeUnit === "ea",
      "BRIOCHE BUNS 4 PK 이중곱셈 차단 (1 × 4ea)");

    // 9b) parseReceiptFromBase64 → excludedNonFood가 draft로 전달되고, 비식품만 있는 영수증도 경고로 노출
    var mockNfApi = {
      parseReceipt: function () {
        return Promise.resolve(normPayload);
      }
    };
    var parsedRes = await receiptService.parseReceiptFromBase64({
      imageBase64: "abc",
      todayIso: todayReal,
      apiClient: mockNfApi
    });
    assert(parsedRes.ok === true && parsedRes.excludedNonFoodCount === 2, "parseReceiptFromBase64 excludedNonFoodCount=2 전파");
    assert(parsedRes.draft.excludedNonFood.length === 2 && parsedRes.draft.nonFoodWarningDismissed === false,
      "저장 전 경고용 excludedNonFood 목록 보존");

    // 비식품은 commit해도 인벤토리에 절대 저장되지 않음
    var commitNf = receiptService.commitDraftToDomainState({ items: [], receipts: [] }, parsedRes.draft, {
      model: model, storeLib: storeLib, todayIso: todayReal, dayOffset: 0, nowMs: 9100
    });
    assert(commitNf.ok === true && commitNf.nextState.items.length === 4, "커밋 시 비식품 2개 제외되고 식료품 4개만 저장");
    assert(!commitNf.nextState.items.some(function (x) { return x.name.indexOf("뉴트") !== -1 || x.name.indexOf("수퍼 네이처") !== -1; }),
      "인벤토리에 비식품 0건 보장");

    // 9c) 동일 영수증 내 같은 품목 2줄 (177 4LB ORG FUJI × 2, EGGS × 2) → 수량·금액 합산!
    var dupDraft = receiptService.createDraftFromOcr({
      storeName: "Costco Wholesale",
      purchaseDate: "2026-12-12",
      items: [
        { name: "사과", rawName: "177 4LB ORG FUJI", price: 8.49, quantity: 1, sizeValue: 4, sizeUnit: "lb", categoryCode: "hard_fruit", cycleDays: 12 },
        { name: "사과", rawName: "177 4LB ORG FUJI", price: 8.49, quantity: 1, sizeValue: 4, sizeUnit: "lb", categoryCode: "hard_fruit", cycleDays: 12 },
        { name: "계란", rawName: "EGGS LARGE BROWN PASTURE", price: 5.99, quantity: 1, categoryCode: "eggs", cycleDays: 12 },
        { name: "계란", rawName: "EGGS LARGE BROWN PASTURE", price: 5.99, quantity: 1, categoryCode: "eggs", cycleDays: 12 }
      ]
    }, todayReal);
    var dupCommit = receiptService.commitDraftToDomainState({ items: [], receipts: [] }, dupDraft, {
      model: model, storeLib: storeLib, todayIso: todayReal, dayOffset: 0, nowMs: 9200
    });
    assert(dupCommit.ok === true && dupCommit.nextState.items.length === 2, "동일 영수증 중복 라인 2쌍 → 고유 품목 2개로 통합");
    var appleDup = dupCommit.nextState.items.find(function (x) { return x.name === "사과"; });
    var eggDup = dupCommit.nextState.items.find(function (x) { return x.name === "계란"; });
    assert(appleDup && appleDup.quantity === 2 && appleDup.sizeValue === 4 && appleDup.sizeUnit === "lb" && Math.abs(appleDup.price - 16.98) < 0.01,
      "사과 4lb 2줄 → quantity=2(8lb), price=$16.98 합산 (got qty=" + (appleDup && appleDup.quantity) + ", $" + (appleDup && appleDup.price) + ")");
    assert(eggDup && eggDup.quantity === 2 && Math.abs(eggDup.price - 11.98) < 0.01,
      "계란 2줄 → quantity=2, price=$11.98 합산 (got qty=" + (eggDup && eggDup.quantity) + ", $" + (eggDup && eggDup.price) + ")");

    // 9d) 같은 날 2곳 마트 바나나 구매 시 baseline=1ea 오염 및 cycleDays 4일 붕괴 방지
    var sBan = { items: [], receipts: [] };
    var b1 = receiptService.commitDraftToDomainState(sBan, receiptService.createDraftFromOcr({
      storeName: "Trader Joe's", purchaseDate: "2026-11-30",
      items: [{ name: "바나나", rawName: "Banana Organic", price: 2.03, quantity: 7, sizeValue: 1, sizeUnit: "ea", categoryCode: "stone_tropical_fruit", cycleDays: 5 }]
    }, todayReal), { model: model, storeLib: storeLib, todayIso: todayReal, dayOffset: 0, nowMs: 9300 }).nextState;
    var b2 = receiptService.commitDraftToDomainState(b1, receiptService.createDraftFromOcr({
      storeName: "Trader Joe's", purchaseDate: "2026-12-05",
      items: [{ name: "바나나", rawName: "BANANA EACH", price: 0.69, quantity: 3, sizeValue: 1, sizeUnit: "ea", categoryCode: "stone_tropical_fruit", cycleDays: 5 }]
    }, todayReal), { model: model, storeLib: storeLib, todayIso: todayReal, dayOffset: 0, nowMs: 9400 }).nextState;
    var b3 = receiptService.commitDraftToDomainState(b2, receiptService.createDraftFromOcr({
      storeName: "Foothill Produce", purchaseDate: "2026-12-05",
      items: [{ name: "바나나", rawName: "BANANA", price: 1.73, quantity: 1, sizeValue: 2.94, sizeUnit: "lb", categoryCode: "stone_tropical_fruit", cycleDays: 5 }]
    }, todayReal), { model: model, storeLib: storeLib, todayIso: todayReal, dayOffset: 0, nowMs: 9500 }).nextState;
    var banItem = b3.items.find(function (x) { return x.name === "바나나"; });
    assert(banItem && banItem.baselineSizeAmount >= 4 && banItem.cycleDays >= 5,
      "바나나 낱개(1ea) 구매 및 당일 2회 구매에도 baseline>=4, cycleDays>=5 유지 (got base=" + (banItem && banItem.baselineSizeAmount) + ", cyc=" + (banItem && banItem.cycleDays) + ")");
  });

  console.log("========================================");
  console.log("총 " + (passed + failed) + " assertions — 통과 " + passed + ", 실패 " + failed);
  if (failed > 0) process.exit(1);
}

runAll();
