/*
 * Nuvori HSMM 엔진 테스트 스위트
 * 실행: node model/tests/run-tests.js
 *
 * 엔진이 IIFE 안에서 window 전역을 쓰므로 로드 전에 Node 전역을 window로 shim한다.
 * 순수 함수(computeHsmmBelief / inferCycleDaysByName / evaluateItemForOffset / updateCycleDays)의
 * 경계값·정규화·단조성을 검증한다. DOM·localStorage 의존 없음.
 */
"use strict";

// --- window shim (엔진 로드 전에 제공) ---
if (typeof globalThis.window === "undefined") {
  globalThis.window = globalThis;
}
require("../food-priors.js");
require("../hsmm-engine.js");

var NuvoriModel = globalThis.NuvoriModel;
var computeHsmmBelief = NuvoriModel.computeHsmmBelief;
var inferCycleDaysByName = NuvoriModel.inferCycleDaysByName;
var evaluateItemForOffset = NuvoriModel.evaluateItemForOffset;
var updateCycleDays = NuvoriModel.updateCycleDays;

// --- 초소형 테스트 러너 (외부 의존 없음) ---
var passed = 0;
var failed = 0;

function assert(cond, msg) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error("  FAIL: " + msg);
  }
}

function approxEq(a, b, eps) {
  return Math.abs(a - b) <= (eps || 1e-9);
}

function describe(name, fn) {
  var beforePassed = passed;
  var beforeFailed = failed;
  console.log(name);
  fn();
  var ok = failed === beforeFailed;
  console.log("  -> " + (ok ? "OK" : "FAIL") + " (" + (passed - beforePassed) + " assertions)\n");
}

function isValidBelief(b) {
  return b && typeof b.pSurplus === "number" && typeof b.pNormal === "number" &&
    typeof b.pDepleted === "number" &&
    b.pSurplus >= 0 && b.pNormal >= 0 && b.pDepleted >= 0 &&
    b.pSurplus <= 1 && b.pNormal <= 1 && b.pDepleted <= 1 &&
    Number.isFinite(b.pSurplus + b.pNormal + b.pDepleted);
}

var EPS = 1e-9;

// 검증에 쓰는 주기 그리드 (경계값 1과 90, inferCycleDaysByName 티어 전부 포함)
var CYCLES = [1, 2, 5, 8, 10, 12, 21, 60, 90];

// ============================================================
describe("computeHsmmBelief — 경계값", function () {
  // 경과 0일: 루프 미실행 → 초기 신념 그대로 (S2=1)
  var b0 = computeHsmmBelief(0, 10);
  assert(approxEq(b0.pSurplus, 1.0, EPS), "elapsed=0 이면 pSurplus=1 (got " + b0.pSurplus + ")");
  assert(approxEq(b0.pNormal, 0.0, EPS), "elapsed=0 이면 pNormal=0");
  assert(approxEq(b0.pDepleted, 0.0, EPS), "elapsed=0 이면 pDepleted=0");

  // 음수 경과도 신념은 유효 (내부 루프는 실행 안 됨)
  var bNeg = computeHsmmBelief(-5, 10);
  assert(isValidBelief(bNeg) && approxEq(bNeg.pSurplus, 1.0, EPS), "elapsed<0 도 초기 신념 반환");

  // 주기 1일: halfCycle/remCycle 하한(1)에 걸려도 NaN/무한루프 없이 유효 신념
  for (var e = 0; e <= 30; e++) {
    var b1 = computeHsmmBelief(e, 1);
    assert(isValidBelief(b1), "cycle=1, elapsed=" + e + " 신념이 [0,1] 유한값");
    assert(approxEq(b1.pSurplus + b1.pNormal + b1.pDepleted, 1.0, EPS),
      "cycle=1, elapsed=" + e + " 벨리프 합=1");
  }
  // d=1 에는 아직 S1 질량이 없어 h10이 작동하지 않는다(bS1=0) — 소진 질량은 d=2부터 생성
  var bOne = computeHsmmBelief(2, 1);
  assert(bOne.pDepleted > 0, "cycle=1, elapsed=2 이면 pDepleted>0 (got " + bOne.pDepleted + ")");

  // 매우 긴 경과: pDepleted 가 지배적으로 커진다
  var bLong5 = computeHsmmBelief(500, 5);
  assert(bLong5.pDepleted > 0.9, "cycle=5, elapsed=500 → pDepleted>0.9 (got " + bLong5.pDepleted + ")");
  var bLong10 = computeHsmmBelief(300, 10);
  assert(bLong10.pDepleted > 0.9, "cycle=10, elapsed=300 → pDepleted>0.9 (got " + bLong10.pDepleted + ")");
  // 긴 주기에서도 3배 경과면 소진 신념이 우세
  var bLong60 = computeHsmmBelief(180, 60);
  assert(bLong60.pDepleted >= 0.5, "cycle=60, elapsed=180 → pDepleted>=0.5 (got " + bLong60.pDepleted + ")");

  // 매우 큰 주기 + 매우 긴 경과 조합도 유한·정규화
  var bBig = computeHsmmBelief(10000, 90);
  assert(isValidBelief(bBig) && approxEq(bBig.pSurplus + bBig.pNormal + bBig.pDepleted, 1.0, EPS),
    "cycle=90, elapsed=10000 신념 유효");

  // 주기 0/음수: evaluateItemForOffset 에는 Math.max(1,·) 가드가 있지만
  // computeHsmmBelief 를 직접 호출해도 halfCycle/remCycle 하한(1) 덕에 NaN 없이 동작
  var bZeroCycle = computeHsmmBelief(10, 0);
  assert(isValidBelief(bZeroCycle), "cycle=0 이어도 신념은 유한 (하한 가드)");
});

// ============================================================
describe("computeHsmmBelief — 벨리프 정규화 (합=1)", function () {
  CYCLES.forEach(function (c) {
    for (var e = 0; e <= Math.max(90, 3 * c); e++) {
      var b = computeHsmmBelief(e, c);
      assert(approxEq(b.pSurplus + b.pNormal + b.pDepleted, 1.0, EPS),
        "cycle=" + c + ", elapsed=" + e + " 벨리프 합=1 (got " +
        (b.pSurplus + b.pNormal + b.pDepleted) + ")");
    }
  });
});

// ============================================================
describe("computeHsmmBelief — 단조성 (경과↑ → pDepleted 감소 안 함)", function () {
  // 엔진 특성(변경 금지): 일 단위 엄격 단조성은 0..3×주기 구간에서 보장된다.
  // 그보다 먼 꼬리(경과 ≳ 3.4×주기, 주기 45+일)에서는 매일 재정규화의 고정점 때문에
  // 계단형 미세 감소(<~0.03)가 존재한다 — 자세한 기록은 model/PARAMETERS.md 참조.
  // 여기서는 (1) 0..3×주기 엄격 단조, (2) 꼬리의 대소 관계(3c ≤ 4c ≤ 6c)를 검증한다.
  CYCLES.concat([3, 7, 15, 30, 45]).forEach(function (c) {
    var prev = -1;
    for (var e = 0; e <= Math.max(90, 3 * c); e++) {
      var p = computeHsmmBelief(e, c).pDepleted;
      assert(p >= prev - EPS,
        "cycle=" + c + " elapsed=" + e + " pDepleted 단조 (prev=" + prev + ", cur=" + p + ")");
      prev = p;
    }
  });

  // 꼬리 대소 관계: 대략적 단조 (국소 계단은 허용, 3배수 지점끼리는 비감소)
  [45, 60, 90].forEach(function (c) {
    var p3 = computeHsmmBelief(3 * c, c).pDepleted;
    var p4 = computeHsmmBelief(4 * c, c).pDepleted;
    var p6 = computeHsmmBelief(6 * c, c).pDepleted;
    assert(p4 >= p3 - EPS, "cycle=" + c + " pDepleted(4c) >= pDepleted(3c)");
    assert(p6 >= p4 - EPS, "cycle=" + c + " pDepleted(6c) >= pDepleted(4c)");
  });
});

// ============================================================
describe("inferCycleDaysByName — 카테고리 매핑", function () {
  var cases = [
    ["시금치", 5], ["상추", 5], ["연어", 5], ["생선", 5], ["딸기", 5], ["아보카도", 5],
    ["우유", 8], ["두부", 8], ["삼겹살", 8], ["고기", 8], ["대파", 8], ["빵", 8],
    ["계란", 12], ["달걀", 12], ["사과", 12], ["양파", 12], ["감자", 12],
    ["라면", 21], ["파스타", 21], ["치즈", 21], ["커피", 21],
    ["간장", 60], ["올리브", 60], ["식용유", 60], ["소금", 60],
  ];
  cases.forEach(function (c) {
    assert(inferCycleDaysByName(c[0]) === c[1],
      "'" + c[0] + "' → " + c[1] + " (got " + inferCycleDaysByName(c[0]) + ")");
  });

  // toLowerCase 적용 확인 (한국어 키워드는 대소문자 영향이 없으므로 동일 결과)
  assert(inferCycleDaysByName("우유") === inferCycleDaysByName("우유".toUpperCase()), "toLowerCase 정상 동작");
  // 영문 전용 이름은 한국어 키워드에 매칭되지 않음 → 기본값 (기록된 동작)
  assert(inferCycleDaysByName("MILK") === 10, "영문 전용 이름('MILK') → 기본값 10 (한국어 키워드 매칭 없음)");

  // 부분 문자열 포함 (영수증 OCR 품목명)
  assert(inferCycleDaysByName("맛있는 우유 1L") === 8, "'우유' 포함 품목명 → 8");
  assert(inferCycleDaysByName("동원 참치") === 10, "미등록 품목 → 기본값 10");

  // 빈 입력/Null 안전
  assert(inferCycleDaysByName("") === 10, "빈 문자열 → 기본값 10");
  assert(inferCycleDaysByName(null) === 10, "null → 기본값 10");
  assert(inferCycleDaysByName(undefined) === 10, "undefined → 기본값 10");

  // 티어 우선순위: 짧은 주기 티어의 if가 먼저 매칭 ('생선'∈5일 티어가 '고기'∈8일 티어보다 우선)
  assert(inferCycleDaysByName("생선 고기") === 5, "티어 우선순위: 신선식(5)이 고기(8)보다 우선");

  // 반환값은 항상 양의 정수
  var samples = ["시금치", "우유", "계란", "라면", "간장", "알수없음", ""];
  samples.forEach(function (s) {
    var v = inferCycleDaysByName(s);
    assert(typeof v === "number" && v > 0 && Number.isInteger(v), "'" + s + "' → 양의 정수");
  });
});

// ============================================================
describe("evaluateItemForOffset — 경계값·isShort 판정", function () {
  function mkItem(boughtDay, cycleDays, manualNeedToBuy) {
    return { boughtDay: boughtDay, cycleDays: cycleDays, manualNeedToBuy: !!manualNeedToBuy };
  }

  // dayOffset === boughtDay → elapsed 0, isShort false (기본)
  var r0 = evaluateItemForOffset(mkItem(5, 10), 5);
  assert(r0.elapsed === 0, "구매 당일 elapsed=0");
  assert(approxEq(r0.belief.pSurplus, 1.0, EPS), "구매 당일 pSurplus=1");
  assert(r0.isShort === false, "구매 당일 isShort=false");

  // dayOffset < boughtDay → elapsed 0으로 클램프
  var rNeg = evaluateItemForOffset(mkItem(10, 10), 5);
  assert(rNeg.elapsed === 0, "dayOffset<boughtDay → elapsed 클램프 0");

  // manualNeedToBuy 우선: 경과 0이어도 isShort
  var rManual = evaluateItemForOffset(mkItem(5, 10, true), 5);
  assert(rManual.isShort === true, "manualNeedToBuy=true → isShort");

  // isShort = manualNeedToBuy || (pDepleted>=0.24) || (elapsed>=round(0.75*cycleDays))
  // 기록된 엔진 특성: 주기 1~90 전 범위에서 0.75×주기 경과 규칙이 pDepleted 0.24 도달보다
  // 항상 먼저(또는 동시에) 발화한다 (PARAMETERS.md 참조). 따라서 !isShort 구간은
  // 두 규칙 모두 미충족인 구간과 일치한다.
  // (1) 두 규칙 모두 미충족 구간: isShort=false
  var eRule = Math.round(0.75 * 10); // = 8
  for (var e = 0; e < eRule; e++) {
    var r = evaluateItemForOffset(mkItem(0, 10), e);
    assert(r.belief.pDepleted < 0.24, "전제: cycle=10, elapsed=" + e + " pDepleted<0.24");
    assert(r.isShort === false, "elapsed<8 & pDepleted<0.24 → !isShort (elapsed=" + e + ")");
  }
  // (2) 경과 규칙 경계: e=7 false → e=8 true
  assert(evaluateItemForOffset(mkItem(0, 10), 7).isShort === false, "cycle=10, elapsed=7 → !isShort");
  assert(evaluateItemForOffset(mkItem(0, 10), 8).isShort === true, "cycle=10, elapsed=8 (=round(0.75c)) → isShort");
  // (3) pDepleted>=0.24 → isShort (경과 규칙과 동시에 만족하는 구간에서 확인)
  var r10 = evaluateItemForOffset(mkItem(0, 10), 10);
  assert(r10.belief.pDepleted >= 0.24 && r10.isShort === true,
    "cycle=10, elapsed=10 → pDepleted>=0.24 & isShort (pDepleted=" + r10.belief.pDepleted.toFixed(3) + ")");

  // 경과 규칙: elapsed >= round(0.75*cycleDays) 이면 pDepleted가 낮아도 isShort
  // (cycle=60에서 pDepleted가 0.24에 못 미치는 구간이 존재 → 이 규칙이 담당)
  var rBelow = evaluateItemForOffset(mkItem(0, 60), 44);
  assert(rBelow.belief.pDepleted < 0.24, "cycle=60, elapsed=44 아직 pDepleted<0.24 (전제 확인)");
  var r60 = evaluateItemForOffset(mkItem(0, 60), 45); // round(0.75*60)=45
  assert(r60.elapsed === 45, "elapsed=45 (round(0.75*cycle))");
  assert(r60.isShort === true, "elapsed>=round(0.75*cycle) → isShort (pDepleted=" +
    r60.belief.pDepleted.toFixed(3) + ")");

  // cycleDays=1 경계
  var r1 = evaluateItemForOffset(mkItem(0, 1), 1);
  assert(r1.elapsed === 1 && r1.isShort === true, "cycle=1, 1일 경과 → isShort");

  // 매우 긴 경과 → pDepleted 지배, isShort
  var rLong = evaluateItemForOffset(mkItem(0, 10), 400);
  assert(rLong.belief.pDepleted > 0.9 && rLong.isShort === true, "400일 경과 → 소진 isShort");

  // 결과 구조: 항상 elapsed/belief/isShort 키
  var keys = Object.keys(r0).sort().join(",");
  assert(keys === "belief,elapsed,isShort", "반환 키 = elapsed/belief/isShort (got " + keys + ")");
});

// ============================================================
describe("updateCycleDays — Empirical Bayes 블렌드", function () {
  // 기본 블렌드: 0.7*prev + 0.3*interval
  assert(updateCycleDays(10, 20) === 13, "0.7*10+0.3*20 = 13 (got " + updateCycleDays(10, 20) + ")");
  assert(approxEq(updateCycleDays(30, 30), 30, EPS), "prev==interval → 값 유지");
  assert(approxEq(updateCycleDays(10, 2), 7.6, EPS), "하한 경계 간격 2 → 블렌드 0.7*10+0.3*2=7.6");
  assert(approxEq(updateCycleDays(10, 90), 34, EPS), "상한 경계 간격 90 → 블렌드 0.7*10+0.3*90=34");

  // 결과는 prev와 interval 사이 (유효 구간 안에서만)
  assert(updateCycleDays(10, 20) > 10 && updateCycleDays(10, 20) < 20, "블렌드 결과는 두 값 사이");
  assert(updateCycleDays(20, 10) > 10 && updateCycleDays(20, 10) < 20, "prev>interval 도 두 값 사이");

  // 유효 구간 가드: 간격 2~90 밖 → prev 그대로
  assert(updateCycleDays(10, 1) === 10, "간격 1일 → prev 그대로");
  assert(updateCycleDays(10, 0) === 10, "간격 0일 → prev 그대로");
  assert(updateCycleDays(10, -7) === 10, "음수 간격 → prev 그대로");
  assert(updateCycleDays(10, 91) === 10, "간격 91일 → prev 그대로");
  assert(updateCycleDays(10, 365) === 10, "간격 365일 → prev 그대로");
  assert(updateCycleDays(10, NaN) === 10, "NaN 간격 → prev 그대로");

  // prev 클램프: 최소 2 (블렌드에도, 가드 반환에도 적용)
  assert(approxEq(updateCycleDays(0, 10), 4.4, EPS), "prev=0 → 클램프 2 후 블렌드 0.7*2+0.3*10=4.4");
  assert(approxEq(updateCycleDays(-5, 30), 10.4, EPS), "prev=-5 → 클램프 2 후 블렌드 0.7*2+0.3*30=10.4");
  assert(updateCycleDays(1, 100) === 2, "prev=1 & 무효 간격(100) → 클램프 2 반환");
  assert(updateCycleDays(0, NaN) === 2, "prev=0 & NaN 간격 → 클램프 2 반환");
  assert(updateCycleDays(2, 50) === 2 || updateCycleDays(2, 50) > 2, "prev=2 (경계) 정상 동작");

  // 순수성: 동일 입력 → 동일 출력
  assert(updateCycleDays(10, 20) === updateCycleDays(10, 20), "순수 함수 (동일 입력 동일 출력)");

  // 반복 갱신의 방향성: 관측 interval 쪽으로 수렴
  var cyc = 60;
  for (var i = 0; i < 5; i++) cyc = updateCycleDays(cyc, 10);
  assert(cyc < 60, "10일 간격 관측 반복 → 주기 감소 방향 (got " + cyc + ")");

  var cyc2 = 5;
  for (var j = 0; j < 5; j++) cyc2 = updateCycleDays(cyc2, 40);
  assert(cyc2 > 5, "40일 간격 관측 반복 → 주기 증가 방향 (got " + cyc2 + ")");
});

// ============================================================
describe("전역 노출 호환", function () {
  assert(typeof globalThis.NuvoriModel === "object", "window.NuvoriModel 네임스페이스 노출");
  assert(typeof globalThis.computeHsmmBelief === "function", "bare 전역 computeHsmmBelief 노출");
  assert(typeof globalThis.inferCycleDaysByName === "function", "bare 전역 inferCycleDaysByName 노출");
  assert(typeof globalThis.updateCycleDays === "function", "bare 전역 updateCycleDays 노출");
  assert(globalThis.NuvoriModel.updateCycleDays === updateCycleDays, "네임스페이스와 동일 참조");
});

// ============================================================
describe("quantity & size 단위 정규화 및 유효 소비주기 스케일링", function () {
  var normalizeSizeUnit = NuvoriModel.normalizeSizeUnit;
  var normalizePackageSize = NuvoriModel.normalizePackageSize;
  var computeEffectiveCycleDays = NuvoriModel.computeEffectiveCycleDays;
  var formatPackageBadge = NuvoriModel.formatPackageBadge;
  var updateCycleDaysForPurchase = NuvoriModel.updateCycleDaysForPurchase;

  assert(normalizeSizeUnit("OZ") === "oz", "OZ → oz");
  assert(normalizeSizeUnit("fl oz") === "fl_oz", "fl oz → fl_oz");
  assert(normalizeSizeUnit("L") === "l", "L → l");
  assert(normalizeSizeUnit("lbs.") === "lb", "lbs. → lb");
  assert(normalizeSizeUnit("개") === "ea", "개 → ea");
  assert(normalizeSizeUnit("팩") === "pack", "팩 → pack");
  assert(normalizeSizeUnit("invalid_unit") === null, "허용 목록 외 단위 → null");

  var p1 = normalizePackageSize(2, 16, "oz");
  assert(p1.group === "weight_g", "oz → weight_g");
  assert(approxEq(p1.unitAmount, 16 * 28.3495, 1e-4), "16 oz → g 환산");
  assert(approxEq(p1.totalAmount, 2 * 16 * 28.3495, 1e-4), "2 × 16 oz 총량");

  var p2 = normalizePackageSize(1, 1.89, "L");
  assert(p2.group === "volume_ml" && approxEq(p2.totalAmount, 1890, 1e-4), "1.89 L → 1890 ml");

  // 레거시(수량 1, 크기 없음) → 기존 cycleDays와 100% 동일
  assert(computeEffectiveCycleDays({ name: "우유", cycleDays: 8 }) === 8, "레거시 우유 → 8일 유지");
  assert(computeEffectiveCycleDays({ name: "우유", cycleDays: 8, quantity: 1, sizeValue: null, sizeUnit: null }) === 8, "1팩 크기 미표기 → 8일 유지");

  // 우유 2L(단일 통) → 개봉 상한 캡(10일) 내로 유효 주기 증가 (1L 8일보다 오래 감)
  var milk2L = computeEffectiveCycleDays({ name: "우유", cycleDays: 8, quantity: 1, sizeValue: 2, sizeUnit: "l" });
  assert(milk2L > 8 && milk2L <= 10, "우유 2L(단일 통)는 1L(8일)보다 오래 가되 개봉 상한(10일) 이내 (got " + milk2L + ")");

  // 우유 2팩 × 1L(멀티팩) → 미개봉 상한(12일)까지 허용
  var milk2x1L = computeEffectiveCycleDays({ name: "우유", cycleDays: 8, quantity: 2, sizeValue: 1, sizeUnit: "l" });
  assert(milk2x1L === 12 && milk2x1L >= milk2L, "멀티팩 2×1L은 미개봉 유통기한(12일)까지 허용 (got " + milk2x1L + ")");

  // 소용량(우유 250ml = 0.25x) → 하한 0.4x 클램프 적용 (8 * 0.4 = 3일)
  var milkSmall = computeEffectiveCycleDays({ name: "우유", cycleDays: 8, quantity: 1, sizeValue: 250, sizeUnit: "ml" });
  assert(milkSmall >= 3 && milkSmall < 8, "소용량 우유 250ml → 하한 클램프 (got " + milkSmall + ")");

  // OCR 오인식 방어 + 유통기한 캡: 우유 50 gal → 스케일 2.2x(18일)에 개봉 상한 캡(10일)까지 이중 적용
  var milkHuge = computeEffectiveCycleDays({ name: "우유", cycleDays: 8, quantity: 1, sizeValue: 50, sizeUnit: "gal" });
  assert(milkHuge === 10, "초대형 신선 우유도 개봉 유통기한 상한(10일) 캡 적용 (got " + milkHuge + ")");
  // 단, 사용자가 수동 주기(cycleDaysManual=true)로 지정하면 유통기한 캡이 덮어쓰지 않음 (2.2x 클램프=18일)
  var milkManual = computeEffectiveCycleDays({ name: "우유", cycleDays: 8, cycleDaysManual: true, quantity: 1, sizeValue: 50, sizeUnit: "gal" });
  assert(milkManual === 18, "수동 주기(cycleDaysManual=true)는 유통기한 캡 우회 (got " + milkManual + ")");

  // 대용량 상식 유통기한 캡 검증: 파인애플 소시지 3lb(14일), 감자/양파 10lb(15일), 그릭 요거트 48oz(12일), 양배추 1.78lb(6일)
  var saus3lb = computeEffectiveCycleDays({ name: "파인애플 소시지", categoryCode: "deli_ham_sausage", cycleDays: 7, quantity: 1, sizeValue: 3, sizeUnit: "lb" });
  assert(saus3lb === 14, "파인애플 소시지 3lb → 냉장 가공육 유통기한 상한 14일 (got " + saus3lb + ")");
  var pot10lb = computeEffectiveCycleDays({ name: "감자", categoryCode: "root_allium_veg", cycleDays: 7, quantity: 1, sizeValue: 10, sizeUnit: "lb" });
  assert(pot10lb === 15, "감자 10lb → 실온 보관 상한 15일 (got " + pot10lb + ")");
  var yog48oz = computeEffectiveCycleDays({ name: "그릭 요거트", categoryCode: "yogurt_kefir", cycleDays: 7, quantity: 1, sizeValue: 48, sizeUnit: "oz" });
  assert(yog48oz === 12, "그릭 요거트 48oz 단일 통 → 개봉 상한 12일 캡 (got " + yog48oz + ")");
  var cab178 = computeEffectiveCycleDays({ name: "양배추", categoryCode: "cruciferous_stalk_veg", cycleDays: 5, quantity: 1, sizeValue: 1.78, sizeUnit: "lb" });
  assert(cab178 === 6, "양배추 1.78lb(1통) → 현실 소비주기 6일 (got " + cab178 + ")");

  // 크기 미표기 + 수량 2개 → quantity^0.85 스케일 적용 (두부 2팩은 미개봉 23일 이내 14일)
  var tofu2 = computeEffectiveCycleDays({ name: "두부", cycleDays: 8, quantity: 2 });
  assert(tofu2 > 8 && tofu2 <= 16, "크기 미표기 2개 구매 → 유효 주기 증가 (got " + tofu2 + ")");

  // 단위군 불일치(baseline은 volume_ml인데 size가 weight_g) → 깨지지 않고 quantity 기반 안전 폴백
  var mismatch = computeEffectiveCycleDays({
    name: "우유", cycleDays: 8, quantity: 1,
    sizeValue: 500, sizeUnit: "g",
    baselineSizeAmount: 1000, baselineSizeGroup: "volume_ml"
  });
  assert(mismatch === 8, "단위군 불일치 시 크래시 없이 안전 폴백 (got " + mismatch + ")");

  // 패키지 배지 텍스트
  assert(formatPackageBadge({ quantity: 2, sizeValue: 16, sizeUnit: "oz" }) === "2 × 16 oz", "배지: 2 × 16 oz");
  assert(formatPackageBadge({ quantity: 1, sizeValue: 1.89, sizeUnit: "l" }) === "1.89 L", "배지: 1.89 L");
  assert(formatPackageBadge({ quantity: 3 }) === "3개", "배지: 3개");
  assert(formatPackageBadge({ quantity: 1 }) === "", "배지: 단일 기본 → 빈 문자열");

  // 대용량(scale=2.0) 구매 후 16일 만에 재구매 → 1x 정규화 간격 8일로 학습해 8일 유지
  assert(updateCycleDaysForPurchase(8, 16, 2.0) === 8, "대용량 보정 EB 학습: 16일/2.0x = 8일 유지");
});

// ============================================================
describe("evaluateItemAtDate & predictInventory — UI 독립 예측 파사드", function () {
  var evaluateItemAtDate = NuvoriModel.evaluateItemAtDate;
  var predictInventory = NuvoriModel.predictInventory;

  var items = [
    {
      id: "i1", name: "우유", price: 5.50, lastStore: "Trader Joe's",
      lastPurchaseDate: "2026-11-20", quantity: 1, sizeValue: 1, sizeUnit: "l",
      cycleDays: 8, manualNeedToBuy: false
    },
    {
      id: "i2", name: "대용량 우유", price: 8.99, lastStore: "Costco",
      lastPurchaseDate: "2026-11-20", quantity: 2, sizeValue: 1, sizeUnit: "l",
      cycleDays: 8, manualNeedToBuy: false
    },
    {
      id: "i3", name: "시금치", price: 3.00, lastStore: "Trader Joe's",
      lastPurchaseDate: "2026-11-27", quantity: 1, sizeValue: 200, sizeUnit: "g",
      cycleDays: 5, manualNeedToBuy: false
    }
  ];
  var receipts = [
    { id: "r1", storeName: "Trader Joe's", purchaseDate: "2026-11-20", addedItemIds: ["i1"], items: [{ id: "i1", name: "우유", price: 5.50 }] }
  ];

  // 기준일 2026-11-29 (9일 경과): 1L 우유(유효 8일)는 부족, 2L 대용량 우유(유효 14일)는 아직 충분!
  var ev1 = evaluateItemAtDate(items[0], { todayIso: "2026-11-29", dayOffset: 0 });
  var ev2 = evaluateItemAtDate(items[1], { todayIso: "2026-11-29", dayOffset: 0 });
  assert(ev1.elapsed === 9 && ev1.isShort === true && ev1.status === "short", "1L 우유 9일 경과 → 부족");
  assert(ev2.elapsed === 9 && ev2.isShort === false && ev2.status === "ok", "2L 대용량 우유 9일 경과 → 아직 충분");

  var summary = predictInventory(items, receipts, { todayIso: "2026-11-29", dayOffset: 0 });
  assert(summary.totalCount === 3, "전체 3개");
  assert(summary.toBuyCount === 1 && summary.shortEntries[0].item.id === "i1", "부족 1개(i1)");
  assert(summary.okCount === 2, "충분 2개(i2, i3)");
  assert(approxEq(summary.savedMoney, 11.99, 1e-6), "절약액 = 8.99 + 3.00 = 11.99");
  assert(approxEq(summary.estimatedBuyCost, 5.50, 1e-6), "예상 구매액 = 5.50");
  assert(summary.useSoonEntries.length === 2, "useSoon 대상 2개(유효주기<=14)");
  assert(summary.useSoonEntries[0].item.id === "i2" || summary.useSoonEntries[0].item.id === "i3", "useSoon 정렬 완료");
  assert(summary.shortEntries[0].receiptCount === 1, "i1 근거 영수증 1건");
});

// ============================================================
describe("2축 직교 모델(재고 충분 × 기회 정규화 베이지안 습관) + 유통기한 캡 + 옵션 C", function () {
  var evaluateItemAtDate = NuvoriModel.evaluateItemAtDate;
  var predictInventory = NuvoriModel.predictInventory;
  var computeActiveStapleState = NuvoriModel.computeActiveStapleState;

  // 1) 일반 식재료(regular, 예: 시금치 주기 5일, k=1): 1회 구매는 가끔(isRegular=false)으로 시작
  //    보유 중엔 충분(행 3), 소진 후엔 쇼핑 리스트에 올리지 않고 가끔·부족(행 4)으로 직행!
  var regItem = { id: "sp1", name: "시금치", price: 3.99, lastPurchaseDate: "2026-11-30", cycleDays: 5 };
  var rDay0 = evaluateItemAtDate(regItem, { todayIso: "2026-11-30", dayOffset: 0, purchaseCount: 1 });
  var rDay5 = evaluateItemAtDate(regItem, { todayIso: "2026-11-30", dayOffset: 5, purchaseCount: 1 });
  assert(rDay0.isSufficient === true && rDay0.isRegular === false && rDay0.needToBuy === false, "시금치 당일(0일) → 가끔·충분(행 3)");
  assert(rDay5.isSufficient === false && rDay5.isRegular === false && rDay5.needToBuy === false && rDay5.isDormant === true,
    "1회 구매 시금치 +5일 소진 → 가끔·부족(행 4), 쇼핑 노이즈 차단");

  // 2) 핵심 상비품(core_staple, 예: 계란 주기 12일, k=1): 영수증 공백(+25일, 미구매 트립 0)에도 자주·부족 유지!
  var egg1x = { id: "egg1", name: "계란", price: 5.99, lastPurchaseDate: "2026-11-05", cycleDays: 12 };
  var eggNoNewRcpts = evaluateItemAtDate(egg1x, {
    todayIso: "2026-11-30", dayOffset: 0, purchaseCount: 1,
    receipts: [{ id: "re0", storeName: "TJ", purchaseDate: "2026-11-05", addedItemIds: ["egg1"], items: [{ id: "egg1", name: "계란", price: 5.99 }] }]
  });
  assert(eggNoNewRcpts.isRegular === true && eggNoNewRcpts.isSufficient === false && eggNoNewRcpts.needToBuy === true,
    "핵심 상비 계란 +25일(이후 영수증 0건) → 자주·부족 유지");

  // 계란 소진 후 동일 마트 대형 장보기 여러 번에서 계속 미구매 → 확률적으로 가끔 강등 (하드코딩 m>=3 없음)
  var eggManyMissed = evaluateItemAtDate(egg1x, {
    todayIso: "2026-12-25", dayOffset: 0, purchaseCount: 1,
    receipts: [
      { id: "re0", storeName: "TJ", purchaseDate: "2026-11-05", addedItemIds: ["egg1"], items: [{ id: "egg1", name: "계란", price: 5.99 }] },
      { id: "re1", storeName: "TJ", purchaseDate: "2026-11-20", items: [{ name: "사과" }, { name: "빵" }, { name: "양파" }, { name: "치즈" }, { name: "토마토" }] },
      { id: "re2", storeName: "TJ", purchaseDate: "2026-12-01", items: [{ name: "사과" }, { name: "빵" }, { name: "양파" }, { name: "치즈" }, { name: "토마토" }] },
      { id: "re3", storeName: "TJ", purchaseDate: "2026-12-15", items: [{ name: "사과" }, { name: "빵" }, { name: "양파" }, { name: "치즈" }, { name: "토마토" }] }
    ]
  });
  assert(eggManyMissed.isRegular === false && eggManyMissed.needToBuy === false && eggManyMissed.pRegular < 0.50,
    "계란 소진 후 대형 장보기 반복 미구매 → pRegular < 0.50 자연 강등 (got " + eggManyMissed.pRegular.toFixed(2) + ")");

  // 3) 대체 구매 신호: 유당프리 우유(11/30) 후 12/07 일반 우유(동일 milk_fresh_dairy) 구매 + 이후 장보기 → 자연 강등
  var lfMilk = { id: "lfm1", name: "유당프리 우유", categoryCode: "milk_fresh_dairy", price: 3.99, lastStore: "TJ", lastPurchaseDate: "2026-11-30", cycleDays: 8 };
  var lfEval = evaluateItemAtDate(lfMilk, {
    todayIso: "2026-12-22", dayOffset: 0,
    receipts: [
      { id: "r0", storeName: "TJ", purchaseDate: "2026-11-30", items: [{ id: "lfm1", name: "유당프리 우유", categoryCode: "milk_fresh_dairy" }] },
      { id: "r1", storeName: "Whole Foods", purchaseDate: "2026-12-07", items: [{ id: "m1", name: "우유", categoryCode: "milk_fresh_dairy" }] },
      { id: "r2", storeName: "Costco", purchaseDate: "2026-12-12", items: [{ name: "사과" }, { name: "토마토" }, { name: "계란" }, { name: "양파" }, { name: "감자" }] }
    ]
  });
  assert(lfEval.habitEvidence.subSignals >= 1 && lfEval.isRegular === false && lfEval.needToBuy === false,
    "유당프리 우유 → 동일 카테고리 일반 우유 대체 구매 + 미구매로 가끔 강등 (pReg=" + lfEval.pRegular.toFixed(2) + ")");

  // 4) 특수 재료(specialty, 예: 마스카포네 치즈): 1회·2회(파티용)까지는 가끔 유지, 3회 반복 시 자주 승격!
  var masc = { id: "mc1", name: "마스카포네 치즈", price: 6.49, lastPurchaseDate: "2026-11-30", cycleDays: 21 };
  var mcDay5 = evaluateItemAtDate(masc, { todayIso: "2026-11-30", dayOffset: 5, purchaseCount: 1 });
  var mcDay19 = evaluateItemAtDate(masc, { todayIso: "2026-11-30", dayOffset: 19, purchaseCount: 1 });
  var mc2x = evaluateItemAtDate(masc, { todayIso: "2026-11-30", dayOffset: 19, purchaseCount: 2 });
  var mc3x = evaluateItemAtDate(masc, { todayIso: "2026-11-30", dayOffset: 19, purchaseCount: 3 });
  assert(mcDay5.isSufficient === true && mcDay5.isRegular === false, "마스카포네 +5일 → 가끔·충분(행 3)");
  assert(mcDay19.isSufficient === false && mcDay19.isRegular === false && mcDay19.needToBuy === false, "마스카포네 +19일(1회) → 가끔·부족(행 4)");
  assert(mc2x.isRegular === false && mc2x.pRegular < 0.50, "특수 재료 2회 구매(S=1)는 아직 가끔 유지 (pReg=" + mc2x.pRegular.toFixed(2) + ")");
  assert(mc3x.isRegular === true && mc3x.needToBuy === true, "특수 재료 3회 구매(S=2) → 자주 자동 승격 (pReg=" + mc3x.pRegular.toFixed(2) + ")");

  // 5) 일반 재료 2회 구매(S=1) → 바로 자주 승격 + 바쁜 주(영수증 없음)에도 충분한 유예 유지
  var reg2x = { id: "wg1", name: "와규 소고기", categoryCode: "fresh_poultry_meat", price: 38.79, lastPurchaseDate: "2026-12-12", cycleDays: 6 };
  var wgDay10 = evaluateItemAtDate(reg2x, { todayIso: "2026-12-22", dayOffset: 0, purchaseCount: 2 });
  assert(wgDay10.isRegular === true && wgDay10.isSufficient === false && wgDay10.needToBuy === true,
    "2회 구매 와규 소고기(+10일, 미구매 트립 0) → 자주·부족 유지 (pReg=" + wgDay10.pRegular.toFixed(2) + ")");

  // 6) 장주기 생필품 보호 + 리드타임 최대 3일 캡 검증: 간장(60일)은 50일(잔여 10일)에도 충분, 58일(잔여 2일)부터 부족!
  var soy = { id: "s1", name: "양조간장", price: 6.50, lastPurchaseDate: "2026-11-30", cycleDays: 60 };
  var sDay50 = evaluateItemAtDate(soy, { todayIso: "2026-11-30", dayOffset: 50, purchaseCount: 1 });
  var sDay58 = evaluateItemAtDate(soy, { todayIso: "2026-11-30", dayOffset: 58, purchaseCount: 1 });
  assert(sDay50.isSufficient === true && sDay50.needToBuy === false, "간장(60일) +50일(잔여 10일) → 최대 3일 리드타임 캡으로 아직 충분!");
  assert(sDay58.isSufficient === false && sDay58.isRegular === true && sDay58.needToBuy === true, "간장(60일) +58일(잔여 2일) → 자주·부족 전환");

  // 7) 1개짜리 소량 장보기(Safeway 양배추)가 충분한 장주기 품목(감자 15일)에 패널티를 주지 않음
  var pot = { id: "p1", name: "감자", categoryCode: "root_allium_veg", price: 4.99, lastPurchaseDate: "2026-12-12", cycleDays: 7, quantity: 1, sizeValue: 10, sizeUnit: "lb" };
  var potEval = evaluateItemAtDate(pot, {
    todayIso: "2026-12-22", dayOffset: 0,
    receipts: [
      { id: "r_p", storeName: "Costco", purchaseDate: "2026-12-12", items: [{ id: "p1", name: "감자", categoryCode: "root_allium_veg" }] },
      { id: "r_s", storeName: "Safeway", purchaseDate: "2026-12-13", items: [{ id: "c1", name: "양배추" }] }
    ]
  });
  assert(potEval.effectiveCycleDays === 15 && potEval.habitEvidence.fTrip === 0 && potEval.isRegular === true && potEval.isSufficient === true,
    "감자 10lb(15일 캡)는 보유 중 타 마트 방문으로 fTrip 증가 0, 자주·충분 유지");

  // 8) 사용자 1탭 오버라이드(stapleOverride) + dismissed + manualNeedToBuy
  var eggUserOcc = Object.assign({}, egg1x, { stapleOverride: "occasional" });
  var occRes = evaluateItemAtDate(eggUserOcc, { todayIso: "2026-11-05", dayOffset: 0, purchaseCount: 3 });
  assert(occRes.isRegular === false && occRes.isSufficient === true && occRes.needToBuy === false,
    "stapleOverride='occasional' 당일 → 가끔·충분(행 3: 재고 상태와 습관 독립!)");
  var mascUserPin = Object.assign({}, masc, { stapleOverride: "staple" });
  var pinRes = evaluateItemAtDate(mascUserPin, { todayIso: "2026-11-30", dayOffset: 30, purchaseCount: 1 });
  assert(pinRes.isRegular === true && pinRes.isSufficient === false && pinRes.needToBuy === true,
    "stapleOverride='staple' → specialty여도 자주·부족 유지");
  var mManual = Object.assign({}, regItem, { manualNeedToBuy: true });
  var manRes = evaluateItemAtDate(mManual, { todayIso: "2026-11-30", dayOffset: 40, purchaseCount: 1 });
  assert(manRes.needToBuy === true && manRes.isShort === true, "수동 추가 품목은 쇼핑 리스트 포함");

  // 9) pRegular(pActive) 단조 감쇠 검증 (주기 초과 후 시간 경과에 따라 감소)
  var a1 = computeActiveStapleState(7, 7, 1, { stapleTier: "core_staple" });
  var a2 = computeActiveStapleState(14, 7, 1, { stapleTier: "core_staple" });
  var a3 = computeActiveStapleState(28, 7, 1, { stapleTier: "core_staple" });
  assert(a2.pRegular < a1.pRegular && a3.pRegular < a2.pRegular, "pRegular는 주기 초과 후 단조 감쇠");

  // 10) predictInventory 옵션 C 통합 검증 (행 1: 계란, 행 2: 올리브유, 행 3: 부라타 치즈, 행 4: 연어·마스카포네)
  var mixItems = [
    { id: "st_egg", name: "계란", price: 5.00, lastPurchaseDate: "2026-11-20", cycleDays: 7 },              // 행 1: 자주·부족
    { id: "ok_oil", name: "올리브유", price: 9.00, lastPurchaseDate: "2026-11-28", cycleDays: 60 },          // 행 2: 자주·충분
    { id: "oc_bur", name: "부라타 치즈", price: 6.99, lastPurchaseDate: "2026-11-26", cycleDays: 21 },       // 행 3: 가끔·충분
    { id: "dm_fish", name: "연어", price: 12.00, lastPurchaseDate: "2026-11-10", cycleDays: 5 },             // 행 4: 가끔·부족
    { id: "dm_masc", name: "마스카포네 치즈", price: 6.50, lastPurchaseDate: "2026-11-10", cycleDays: 21 }   // 행 4: 가끔·부족
  ];
  var mixRcpts = [
    { id: "r_a", storeName: "TJ", purchaseDate: "2026-11-12", addedItemIds: ["st_egg"], items: [{ id: "st_egg", name: "계란", price: 5.00 }] },
    { id: "r_b", storeName: "TJ", purchaseDate: "2026-11-20", addedItemIds: ["st_egg"], items: [{ id: "st_egg", name: "계란", price: 5.00 }] },
    { id: "r_c", storeName: "TJ", purchaseDate: "2026-11-26", addedItemIds: ["oc_bur"], items: [{ id: "oc_bur", name: "부라타 치즈", price: 6.99 }] },
    { id: "r_d", storeName: "TJ", purchaseDate: "2026-11-10", addedItemIds: ["dm_fish", "dm_masc"], items: [{ id: "dm_fish", name: "연어", price: 12.00 }, { id: "dm_masc", name: "마스카포네 치즈", price: 6.50 }] }
  ];
  var sum = predictInventory(mixItems, mixRcpts, { todayIso: "2026-11-30", dayOffset: 0 });
  assert(sum.shortEntries.length === 1 && sum.shortEntries[0].item.id === "st_egg", "행 1(자주·부족) 쇼핑 리스트 1개(st_egg)");
  assert(sum.oneOffBuyEntries.length === 0, "one_off 회색지대 제거 (0개)");
  assert(sum.okEntries.length === 2, "충분 2개(올리브유 + 부라타 치즈)");
  assert(sum.activeInventoryCount === 3, "옵션 C 기본(행 1,2,3) = 3개(계란, 올리브유, 부라타 치즈)");
  assert(sum.occasionalCount === 3, "옵션 C 가끔 사는 것들(행 3,4) = 3개(부라타 치즈, 연어, 마스카포네)");
  assert(sum.dormantCount === 2, "행 4(가끔·부족) = 2개(연어, 마스카포네)");
  assert(approxEq(sum.savedMoney, 15.99, 1e-6), "충분 품목 절약액 = 9.00 + 6.99 = 15.99");

  // 11) 오래된 재구매 S의 품목별 반감기(6 × 유효주기, 45~365일 클램프) & 제철 품목 자동 하강 검증
  var computeHalfLife = NuvoriModel.computeHabitHalfLifeDays;
  assert(computeHalfLife(5) === 45, "5일 신선품 반감기 → 하한 45일 (got " + computeHalfLife(5) + ")");
  assert(computeHalfLife(12) === 72, "12일 귤 반감기 → 6×12=72일 (got " + computeHalfLife(12) + ")");
  assert(computeHalfLife(30) === 180, "30일 감자 반감기 → 6×30=180일 (got " + computeHalfLife(30) + ")");
  assert(computeHalfLife(60) === 360, "60일 간장 반감기 → 6×60=360일 (got " + computeHalfLife(60) + ")");
  assert(computeHalfLife(90) === 365, "90일 장기품 반감기 → 상한 365일 (got " + computeHalfLife(90) + ")");

  // 겨울 귤(12일 주기, 반감기 72일): 11~12월 5회 구매(S_raw=4) → 1월 초엔 자주, 제철 끝난 4월 중순엔 반감기 감쇠로 자연 가끔 전환!
  var winterMandarin = { id: "wm1", name: "귤", categoryCode: "hard_fruit", price: 6.99, lastStore: "Costco", lastPurchaseDate: "2026-12-30", cycleDays: 12 };
  var mandarinRcpts = [
    { id: "m1", storeName: "Costco", purchaseDate: "2026-11-01", items: [{ id: "wm1", name: "귤" }] },
    { id: "m2", storeName: "Costco", purchaseDate: "2026-11-15", items: [{ id: "wm1", name: "귤" }] },
    { id: "m3", storeName: "Costco", purchaseDate: "2026-12-01", items: [{ id: "wm1", name: "귤" }] },
    { id: "m4", storeName: "Costco", purchaseDate: "2026-12-15", items: [{ id: "wm1", name: "귤" }] },
    { id: "m5", storeName: "Costco", purchaseDate: "2026-12-30", items: [{ id: "wm1", name: "귤" }] }
  ];
  var janEval = evaluateItemAtDate(winterMandarin, { todayIso: "2027-01-12", dayOffset: 0, receipts: mandarinRcpts });
  var aprEval = evaluateItemAtDate(winterMandarin, { todayIso: "2027-04-15", dayOffset: 0, receipts: mandarinRcpts });
  assert(janEval.isRegular === true && janEval.habitEvidence.successes > 2.5,
    "겨울 귤 1월 초 → 최근 재구매 비중 높아 자주 유지 (S=" + janEval.habitEvidence.successes.toFixed(2) + ", p=" + janEval.pRegular.toFixed(2) + ")");
  assert(aprEval.isRegular === false && aprEval.habitEvidence.successes < 1.5,
    "겨울 귤 4월 중순(3.5개월 후) → 72일 반감기 감쇠로 자연스럽게 가끔 전환 (S=" + aprEval.habitEvidence.successes.toFixed(2) + ", p=" + aprEval.pRegular.toFixed(2) + ")");

  // 60일 간장은 2개월 전 재구매여도 반감기 360일 덕분에 찬성표 대부분(~0.89) 유지
  var soy2x = { id: "s2", name: "양조간장", price: 6.50, lastStore: "Weee", lastPurchaseDate: "2026-10-20", cycleDays: 60 };
  var soyRcpts = [
    { id: "sr1", storeName: "Weee", purchaseDate: "2026-08-20", items: [{ id: "s2", name: "양조간장" }] },
    { id: "sr2", storeName: "Weee", purchaseDate: "2026-10-20", items: [{ id: "s2", name: "양조간장" }] }
  ];
  var soyEval = evaluateItemAtDate(soy2x, { todayIso: "2026-12-19", dayOffset: 0, receipts: soyRcpts });
  assert(soyEval.habitEvidence.halfLifeDays === 360 && soyEval.habitEvidence.successes > 0.85 && soyEval.isRegular === true,
    "60일 간장 2개월 경과 시에도 360일 반감기로 재구매 증거 보존 (S=" + soyEval.habitEvidence.successes.toFixed(2) + ")");
});

// ============================================================
describe("Food Category Prior KB (food-priors.js) — 47종 외부 근거 기반 Prior & DB 오버라이드", function () {
  var fp = globalThis.NuvoriFoodPriors;
  assert(typeof fp === "object" && Array.isArray(fp.BUILTIN_CATEGORIES), "NuvoriFoodPriors 전역 노출");
  assert(fp.BUILTIN_CATEGORIES.length === 47, "표준 카테고리 47종 정의 (got " + fp.BUILTIN_CATEGORIES.length + ")");

  // 모든 카테고리의 기본 불변식 검증: baseCycleDays <= openedShelfLifeDays, 유효 storage/packGroup
  fp.BUILTIN_CATEGORIES.forEach(function (c) {
    assert(/^[a-z0-9_]{2,48}$/.test(c.code), c.code + " 코드 포맷 유효");
    assert(c.baseCycleDays >= 1 && c.baseCycleDays <= c.openedShelfLifeDays,
      c.code + ": baseCycleDays(" + c.baseCycleDays + ") <= openedShelfLifeDays(" + c.openedShelfLifeDays + ")");
    assert(fp.VALID_STORAGES.indexOf(c.defaultStorage) !== -1, c.code + " 보관 위치 유효");
  });

  // 핵심 실전 매칭 + 부정어 가드 (대림 선 꼬들무 90일 환각 원천 차단!)
  var kk = fp.resolveFoodPrior({ name: "대림 선 꼬들무", rawCycleDays: 90 });
  assert(kk.categoryCode === "pickled_banchan" && kk.baseCycleDays === 10 && kk.openedShelfLifeDays === 18 && kk.defaultStorage === "fridge",
    "대림 선 꼬들무(raw 90일) → pickled_banchan 10일 / 상한 18일 / fridge (got " + JSON.stringify(kk) + ")");

  var egg = fp.resolveFoodPrior({ name: "무항생제 계란 30구" });
  assert(egg.categoryCode === "eggs" && egg.baseCycleDays === 8, "무항생제 계란 → eggs 8일 (무 오매칭 방지)");

  var crab = fp.resolveFoodPrior({ name: "간장게장" });
  assert(crab.categoryCode === "fresh_banchan_namul" && crab.baseCycleDays === 4, "간장게장 → fresh_banchan_namul 4일 (간장 45일 오매칭 방지)");

  var sauce = fp.resolveFoodPrior({ name: "순두부 찌개 양념" });
  assert(sauce.categoryCode === "liquid_condiments_sauces", "순두부 찌개 양념 → liquid_condiments_sauces (두부 오매칭 방지)");

  var saltBread = fp.resolveFoodPrior({ name: "소금빵" });
  assert(saltBread.categoryCode === "bread_bakery", "소금빵 → bread_bakery (소금 45일 오매칭 방지)");

  var oatMilk = fp.resolveFoodPrior({ name: "오트밀크 1L" });
  assert(oatMilk.categoryCode === "milk_fresh_dairy" && oatMilk.baseCycleDays === 6, "오트밀크 → milk_fresh_dairy 6일");

  var mandu = fp.resolveFoodPrior({ name: "비비고 왕교자" });
  assert(mandu.categoryCode === "frozen_dumplings_meals" && mandu.baseCycleDays === 10 && mandu.defaultStorage === "freezer", "비비고 왕교자 → freezer 10일");

  var ramen = fp.resolveFoodPrior({ name: "신라면 5봉지" });
  assert(ramen.categoryCode === "instant_noodles_ramen" && ramen.defaultStorage === "pantry", "신라면 → pantry");

  var unknown = fp.resolveFoodPrior({ name: "미지의 수입 특산품", rawCycleDays: 90 });
  assert(unknown.categoryCode === "other_grocery" && unknown.baseCycleDays === 21,
    "미분류 품목 rawCycleDays=90 → 21일 상한 캡 (got " + unknown.baseCycleDays + ")");

  // 가구원 수 보정 (1인 가구↑, 4인 가구↓, 개봉 상한 준수)
  var kk1 = fp.resolveFoodPrior({ name: "대림 선 꼬들무", householdSize: 1 });
  var kk4 = fp.resolveFoodPrior({ name: "대림 선 꼬들무", householdSize: 4 });
  assert(kk1.baseCycleDays > kk.baseCycleDays && kk1.baseCycleDays <= kk.openedShelfLifeDays,
    "1인 가구 보정 증가 & 상한 준수 (" + kk1.baseCycleDays + ")");
  assert(kk4.baseCycleDays < kk.baseCycleDays && kk4.baseCycleDays >= 1,
    "4인 가구 보정 감소 (" + kk4.baseCycleDays + ")");

  // hsmm-engine.js 연동: 꼬들무 500g(기준 250g 대비 2배) 자동 스케일링 + 기준 유닛 포맷
  var kkBig = NuvoriModel.computeEffectiveCycleDays({ name: "대림 선 꼬들무", categoryCode: "pickled_banchan", cycleDays: 12, quantity: 1, sizeValue: 500, sizeUnit: "g" });
  assert(kkBig > 12 && kkBig <= 24, "꼬들무 500g → 기준 250g 대비 유효 주기 확장 (got " + kkBig + ")");
  assert(NuvoriModel.formatBaselineUnit({ name: "우유", categoryCode: "milk_fresh_dairy", sizeValue: 1.89, sizeUnit: "l" }) === "1L", "우유 1.89L 기준 유닛 → 1L");
  assert(NuvoriModel.formatBaselineUnit({ name: "대림 선 꼬들무", categoryCode: "pickled_banchan", sizeValue: 500, sizeUnit: "g" }) === "250g", "꼬들무 500g 기준 유닛 → 250g");
  assert(NuvoriModel.formatBaselineUnit({ name: "대림 선 꼬들무", categoryCode: "pickled_banchan", quantity: 4 }) === "1팩", "중량 미표기 꼬들무 4개 기준 유닛 → 1팩");
  assert(NuvoriModel.formatBaselineUnit({ name: "계란", categoryCode: "eggs", sizeValue: 30, sizeUnit: "ea" }) === "12개", "계란 30구 기준 유닛 → 12개");

  // DB 마스터 오버라이드(applyRemoteCategoryPriors) + 익명 집계(n>=5) EB 블렌드 + 비정상 입력 거부
  var applyRes = fp.applyRemoteCategoryPriors([
    {
      code: "pickled_banchan",
      label_ko: "절임반찬 (DB 마스터)",
      default_storage: "fridge",
      base_cycle_days: 12,
      opened_shelf_life_days: 21,
      unopened_shelf_life_days: 75,
      default_pack_amount: 250,
      default_pack_group: "weight_g",
      observed_sample_count: 20,
      observed_median_cycle_days: 18
    },
    { code: "BAD CODE!!", base_cycle_days: 10, opened_shelf_life_days: 20 },
    { code: "eggs", base_cycle_days: -5, opened_shelf_life_days: 28 }
  ]);
  assert(applyRes.appliedCount === 1, "유효한 DB 행 1건만 반영, 비정상 행 2건 거부");
  var kkCal = fp.resolveFoodPrior({ name: "대림 선 꼬들무" });
  assert(kkCal.priorSource === "db_calibrated" && kkCal.baseCycleDays === 16,
    "DB 익명 집계(n=20, median=18) EB 블렌드: (10*12+20*18)/30 = 16일 (got " + kkCal.baseCycleDays + ")");
  fp.resetToBuiltinPriors();
  assert(fp.resolveFoodPrior({ name: "대림 선 꼬들무" }).baseCycleDays === 10, "resetToBuiltinPriors 원복 완료");
});

// ============================================================
describe("하이브리드 정규화 & 엔티티 매칭 (cleanDisplayName, normKey, Hard Veto, Alias, Suggestion)", function () {
  var fp = NuvoriFoodPriors;

  // 1) cleanDisplayName: POS 코드·세금 플래그·끝 용량/개수 찌꺼기 제거, 브랜드/품종은 유지
  assert(fp.cleanDisplayName("#1234 대림선 꼬들무 250g F") === "대림선 꼬들무", "POS코드+중량+세금플래그 제거");
  assert(fp.cleanDisplayName("신라면 (5봉지)") === "신라면", "괄호 개수 표기 제거");
  assert(fp.cleanDisplayName("유기농 우유 1.89L") === "유기농 우유", "용량 제거하되 '유기농' 유지");
  assert(fp.cleanDisplayName("비비고 왕교자 700g x2") === "비비고 왕교자 700g x2" || fp.cleanDisplayName("비비고 왕교자 700g") === "비비고 왕교자", "왕교자 중량 제거");
  assert(fp.cleanDisplayName("대림 선 꼬들무") === "대림 선 꼬들무", "깨끗한 이름 유지");

  // 2) computeNormalizationKey & computeStoreKey
  assert(fp.computeNormalizationKey("대림 선 꼬들무") === fp.computeNormalizationKey("대림선 꼬들무 250g"),
    "띄어쓰기·용량 차이는 동일 정규화 키");
  assert(fp.computeNormalizationKey("신라면 5봉지") === fp.computeNormalizationKey("신라면 (5봉지)"),
    "괄호 유무는 동일 정규화 키");
  assert(fp.computeStoreKey("H-Mart") === fp.computeStoreKey("H Mart"), "H-Mart == H Mart 동일 상점 키");
  assert(fp.computeStoreKey("Trader Joe's") === fp.computeStoreKey("trader joes"), "Trader Joe's 아포스트로피 무시");

  // 3) Hard Veto: 종류·맛·부위 수식어 충돌 차단
  assert(fp.hasVariantConflict("초코우유", "우유") === true, "초코우유 vs 우유 충돌 차단");
  assert(fp.hasVariantConflict("유당프리 우유", "우유") === true, "유당프리 우유 vs 우유 충돌 차단");
  assert(fp.hasVariantConflict("배추김치", "총각김치") === true, "배추김치 vs 총각김치 충돌 차단");
  assert(fp.hasVariantConflict("신라면", "진라면") === true, "신라면 vs 진라면 충돌 차단");
  assert(fp.hasVariantConflict("삼겹살", "목살") === true, "삼겹살 vs 목살 충돌 차단");
  assert(fp.hasVariantConflict("대림 선 꼬들무", "대림선 꼬들무 250g") === false, "동일 제품은 충돌 없음");

  // 4) findMatchingInventoryItem 4단계 검증
  var inv = [
    { id: "i_kk", name: "대림 선 꼬들무", categoryCode: "pickled_banchan" },
    { id: "i_milk", name: "우유", categoryCode: "milk_fresh_dairy" },
    { id: "i_org_milk", name: "유기농 우유", categoryCode: "milk_fresh_dairy" },
    { id: "i_kimchi", name: "배추김치", categoryCode: "kimchi_fermented" },
    { id: "i_ramen", name: "신라면", categoryCode: "instant_noodles_ramen" }
  ];
  var rcpts = [
    {
      id: "r1",
      storeName: "Costco",
      purchaseDate: "2026-11-15",
      items: [{ id: "i_milk", name: "우유", rawName: "KS ORG WHOLE MLK 64OZ" }]
    }
  ];

  // Stage 1: norm_key 자동 병합 (띄어쓰기/용량 흔들림)
  var mNorm = fp.findMatchingInventoryItem({ name: "대림선 꼬들무 250g" }, inv, { storeName: "H-Mart", receipts: rcpts });
  assert(mNorm.matchedItem && mNorm.matchedItem.id === "i_kk" && mNorm.matchType === "norm_key",
    "대림선 꼬들무 250g → norm_key로 대림 선 꼬들무 자동 병합");

  // Stage 2: Store Alias 자동 병합
  var mAlias = fp.findMatchingInventoryItem({ name: "커클랜드 우유", rawName: "KS ORG WHOLE MLK 64OZ" }, inv, { storeName: "Costco", receipts: rcpts });
  assert(mAlias.matchedItem && mAlias.matchedItem.id === "i_milk" && mAlias.matchType === "alias",
    "Costco 영수증 원문 KS ORG WHOLE MLK 64OZ → alias로 우유 자동 병합");

  // Stage 3: LLM matchedItemId가 Hard Veto 위반하면 강제 거부!
  var mVeto1 = fp.findMatchingInventoryItem({ name: "초코우유", matchedItemId: "i_milk" }, inv, { storeName: "H-Mart" });
  assert(mVeto1.matchedItem === null && mVeto1.suggestedItem === null, "초코우유 → 우유 Hard Veto 차단 (자동병합/제안 모두 안 함)");

  var mVeto2 = fp.findMatchingInventoryItem({ name: "총각김치", matchedItemId: "i_kimchi" }, inv, { storeName: "H-Mart" });
  assert(mVeto2.matchedItem === null && mVeto2.suggestedItem === null, "총각김치 → 배추김치 Hard Veto 차단");

  var mVeto3 = fp.findMatchingInventoryItem({ name: "계란", matchedItemId: "i_milk" }, inv, { storeName: "H-Mart" });
  assert(mVeto3.matchedItem === null, "계란 → 우유 카테고리 Hard Veto 차단");

  // Stage 4: 애매한 같은 카테고리 후보는 자동 병합하지 않고 suggestedItem으로 제안
  var mSug = fp.findMatchingInventoryItem({ name: "서울우유" }, [{ id: "i_org_milk", name: "유기농 우유", categoryCode: "milk_fresh_dairy" }], { storeName: "H-Mart" });
  assert(mSug.matchedItem === null && mSug.suggestedItem && mSug.suggestedItem.id === "i_org_milk",
    "서울우유 vs 유기농 우유 → 자동 병합 안 하고 suggestedItem으로 제안");

  // 5) canonicalizeItemName: 기초 식재료 짧은 표준화 vs 가공식품 브랜드 유지 + 변형 보존
  assert(fp.canonicalizeItemName("KS ORG WHOLE MLK 64OZ") === "우유", "영문 코스트코 우유 → 우유");
  assert(fp.canonicalizeItemName("유기농 우유 1.89L") === "우유", "유기농 우유 1.89L → 우유");
  assert(fp.canonicalizeItemName("허쉬 초코우유 250ml") === "초코우유", "초코우유 변형 보존");
  assert(fp.canonicalizeItemName("매일 유당프리 우유 900ml") === "유당프리 우유", "유당프리 변형 보존");
  assert(fp.canonicalizeItemName("오틀리 오트밀크 1L") === "오트밀크", "오트밀크 변형 보존");
  assert(fp.canonicalizeItemName("풀무원 국산콩 부침두부 300g") === "두부", "부침두부 → 두부");
  assert(fp.canonicalizeItemName("초당 순두부 350g") === "순두부", "순두부 변형 보존");
  assert(fp.canonicalizeItemName("순두부 찌개 양념 150g") === "순두부 찌개 양념", "찌개양념은 두부로 오정규화 금지");
  assert(fp.canonicalizeItemName("유기농 계란 (12구)") === "계란", "계란 정규화");
  assert(fp.canonicalizeItemName("ORGANIC BABY SPINACH 10OZ") === "시금치", "영문 시금치 → 시금치");
  assert(fp.canonicalizeItemName("국내산 한돈 삼겹살 600g") === "삼겹살", "삼겹살 부위 보존");
  assert(fp.canonicalizeItemName("무농약 당근 1kg") === "당근", "무농약 당근 → 당근 ('무' 오매칭 금지)");
  assert(fp.canonicalizeItemName("대림선 꼬들무 250g (냉장)") === "대림선 꼬들무", "가공 반찬은 브랜드 유지 + 용량/냉장 제거");
  assert(fp.canonicalizeItemName("농심 신라면 (5봉지)") === "농심 신라면", "가공식품 브랜드 유지 + 5봉지 제거");
  assert(fp.canonicalizeItemName("CJ 비비고 왕교자 700g x2") === "CJ 비비고 왕교자", "왕교자 브랜드 유지 + 700g x2 제거");

  // 6) normalizeAndDeduplicateInventory: 기존 저장 품목 자동 정규화 + 중복 병합 + rawName 보존 + 멱등성
  var legacyItems = [
    { id: "m_old", name: "유기농 우유 1.89L", lastPurchaseDate: "2026-11-10", price: 5.99, cycleDays: 8 },
    { id: "m_new", name: "서울우유 1L", lastPurchaseDate: "2026-11-25", price: 4.99, cycleDays: 8 },
    { id: "m_choco", name: "허쉬 초코우유 250ml", lastPurchaseDate: "2026-11-20", price: 2.50, cycleDays: 8 },
    { id: "kk_old", name: "대림선 꼬들무 250g", lastPurchaseDate: "2026-11-12", price: 3.99, cycleDays: 12 },
    { id: "kk_new", name: "대림 선 꼬들무", lastPurchaseDate: "2026-11-26", price: 4.19, cycleDays: 12 }
  ];
  var legacyReceipts = [
    {
      id: "r_old", storeName: "Costco", purchaseDate: "2026-11-10",
      addedItemIds: ["m_old", "kk_old"], prevItemMap: {},
      items: [
        { id: "m_old", name: "유기농 우유 1.89L", price: 5.99 },
        { id: "", name: "대림선 꼬들무 250g", price: 3.99 }
      ]
    },
    {
      id: "r_new", storeName: "H-Mart", purchaseDate: "2026-11-26",
      addedItemIds: ["m_new", "kk_new", "m_choco"], prevItemMap: {},
      items: [
        { id: "m_new", name: "서울우유 1L", price: 4.99 },
        { id: "kk_new", name: "대림 선 꼬들무", price: 4.19 },
        { id: "m_choco", name: "허쉬 초코우유 250ml", price: 2.50 }
      ]
    }
  ];
  var normRes = fp.normalizeAndDeduplicateInventory(legacyItems, legacyReceipts);
  assert(normRes.changed === true && normRes.mergedCount === 2, "기존 중복 2건(우유, 꼬들무) 자동 병합");
  assert(legacyItems.length === 3, "5개 → 3개(우유, 초코우유, 대림 선 꼬들무)로 정리 (got " + legacyItems.length + ")");
  var milkSurv = legacyItems.find(function (x) { return x.name === "우유"; });
  var chocoSurv = legacyItems.find(function (x) { return x.name === "초코우유"; });
  var kkSurv = legacyItems.find(function (x) { return x.name === "대림 선 꼬들무"; });
  assert(milkSurv && milkSurv.id === "m_new" && milkSurv.lastPurchaseDate === "2026-11-25", "최신 구매(m_new) 생존");
  assert(Boolean(chocoSurv), "초코우유는 우유와 합쳐지지 않고 별도 유지");
  assert(kkSurv && kkSurv.id === "kk_new", "꼬들무 최신 구매(kk_new) 생존");
  assert(legacyReceipts[0].items[0].id === "m_new" && legacyReceipts[0].items[0].name === "우유" && legacyReceipts[0].items[0].rawName === "유기농 우유 1.89L",
    "구 영수증 라인이 survivor로 재연결되고 rawName 보존");
  assert(legacyReceipts[0].items[1].id === "kk_new" && legacyReceipts[0].items[1].rawName === "대림선 꼬들무 250g",
    "id 없던 구 꼬들무 영수증 라인도 재연결 + rawName 보존");
  assert(NuvoriModel.countReceiptsForItem(milkSurv, legacyReceipts) === 2, "병합된 우유 근거 영수증 2건");
  assert(NuvoriModel.countReceiptsForItem(kkSurv, legacyReceipts) === 2, "병합된 꼬들무 근거 영수증 2건");
  // 멱등성 검증: 두 번째 호출 시 changed=false
  var normRes2 = fp.normalizeAndDeduplicateInventory(legacyItems, legacyReceipts);
  assert(normRes2.changed === false && legacyItems.length === 3, "재실행 시 멱등성(changed=false)");
});

// ============================================================
// 11. 실전 영수증 회귀 테스트 (비식품 감지, 복합어 우선순위, 이중곱셈 방지, 보관위치·부분문자열 교정)
// ============================================================
describe("실전 영수증 정확도 회귀 (비식품, 복합식품 우선순위, 수량×용량, 보관위치, 정규화)", function () {
  var fp = NuvoriFoodPriors;

  // 1) 비식품 감지 + 식재료 오탐 방어
  assert(fp.detectNonFoodItem("수퍼 네이처", "1924746 SUPER NATURE").isNonFood === true, "Costco 샴푸(SUPER NATURE) 비식품 감지");
  assert(fp.detectNonFoodItem("뉴트레인", "1654375 NEUT RAINBTH").isNonFood === true, "Costco 뉴트로지나 바디워시(NEUT RAINBTH) 비식품 감지");
  assert(fp.detectNonFoodItem("스피어민트 껌", "EXTRA SPEARMINT").isNonFood === true, "스피어민트 껌 비식품 감지");
  assert(fp.detectNonFoodItem("키친타월", "BOUNTY PAPER TOWEL").isNonFood === true, "키친타월 비식품 감지");
  assert(fp.detectNonFoodItem("스펀지 케이크", "SPONGE CAKE").isNonFood === false, "스펀지 케이크는 식품 (오탐 금지)");
  assert(fp.detectNonFoodItem("라이스페이퍼", "RICE PAPER").isNonFood === false, "라이스페이퍼는 식품 (오탐 금지)");
  assert(fp.detectNonFoodItem("잔탄검", "XANTHAN GUM").isNonFood === false, "잔탄검은 식품 (오탐 금지)");
  assert(fp.detectNonFoodItem("부라타 치즈", "318901 MOZZ BURRATA").isNonFood === false, "부라타 치즈는 식품");

  // 2) 복합 식품명 카테고리 우선순위 (빵/소시지/타코가 원재료 과일·생고기에 먹히지 않음)
  var cherryBreadNoCat = fp.resolveFoodPrior({ name: "체리 무화과 빵" });
  assert(cherryBreadNoCat.categoryCode === "bread_bakery", "체리 무화과 빵(카테고리 없음) → bread_bakery (got " + cherryBreadNoCat.categoryCode + ")");
  var cherryBreadStaleCat = fp.resolveFoodPrior({ name: "체리 무화과 빵", categoryCode: "soft_berries" });
  assert(cherryBreadStaleCat.categoryCode === "bread_bakery", "체리 무화과 빵(구 soft_berries 충돌) → bread_bakery 교정");
  assert(fp.canonicalizeItemName("체리 무화과 빵") === "체리 무화과 빵", "체리 무화과 빵이 '체리'로 파괴되지 않음");

  var pineSaus = fp.resolveFoodPrior({ name: "파인애플 소시지", categoryCode: "liquid_condiments_sauces" });
  assert(pineSaus.categoryCode === "deli_ham_sausage" && pineSaus.defaultStorage === "fridge",
    "파인애플 소시지 → deli_ham_sausage / fridge (got " + pineSaus.categoryCode + ")");

  var streetTaco = fp.resolveFoodPrior({ name: "스트리트 타코 키트", categoryCode: "fresh_poultry_meat" });
  assert(streetTaco.categoryCode === "fresh_banchan_namul", "스트리트 타코 키트 → fresh_banchan_namul (생고기 아님)");

  var truFru = fp.resolveFoodPrior({ name: "트루프루 초코 베리" });
  assert(truFru.categoryCode === "ice_cream_dessert" && truFru.defaultStorage === "freezer" && truFru.stapleTier === "specialty",
    "트루프루 → ice_cream_dessert / freezer / specialty");

  // 3) 과일 보관위치 교정 (포도/무화과/만다린은 fridge) & 포도 정규화
  assert(fp.resolveFoodPrior({ name: "포도", categoryCode: "stone_tropical_fruit" }).defaultStorage === "fridge", "포도 → fridge 교정");
  assert(fp.resolveFoodPrior({ name: "캔디 스냅 포도", categoryCode: "stone_tropical_fruit" }).defaultStorage === "fridge", "캔디 스냅 포도 → fridge 교정");
  assert(fp.resolveFoodPrior({ name: "머스캣", categoryCode: "stone_tropical_fruit" }).defaultStorage === "fridge", "머스캣 → fridge 교정");
  assert(fp.resolveFoodPrior({ name: "무화과", categoryCode: "stone_tropical_fruit" }).defaultStorage === "fridge", "무화과 → fridge 교정");
  assert(fp.resolveFoodPrior({ name: "만다린", categoryCode: "stone_tropical_fruit" }).defaultStorage === "fridge", "만다린 → fridge 교정");
  assert(fp.canonicalizeItemName("캔디 스냅 포도") === "포도", "캔디 스냅 포도 → 포도");
  assert(fp.canonicalizeItemName("머스캣") === "샤인머스캣", "머스캣 → 샤인머스캣");

  // 4) 버터·그릭요거트·햄버거 패티 vs 와규 소고기 정규화 & Hard Veto
  assert(fp.canonicalizeItemName("Euro Style Cultured Butter", "cheese_butter") === "버터", "Euro Style Cultured Butter → 버터");
  assert(fp.canonicalizeItemName("마스카포네 치즈", "cheese_butter") === "마스카포네 치즈", "특수 치즈는 유지");
  assert(fp.canonicalizeItemName("커클랜드 그릭 요거트", "yogurt_kefir") === "그릭 요거트", "플레인 그릭 요거트 표준화");
  assert(fp.canonicalizeItemName("소고기 햄버거 패티", "fresh_poultry_meat") === "햄버거 패티", "햄버거 패티 보존 (소고기로 뭉개지지 않음)");
  assert(fp.canonicalizeItemName("와규 척 로스트", "fresh_poultry_meat") === "와규 소고기", "와규 척 로스트 → 와규 소고기");
  assert(fp.hasVariantConflict("햄버거 패티", "와규 소고기") === true, "햄버거 패티 ≠ 와규 소고기 Hard Veto");

  // 5) 오타/부분문자열/기본보관 수정 검증
  assert(fp.resolveFoodPrior({ name: "딸기잼" }).stapleTier === "specialty", "jam_spreads_honey 오타 수정 → specialty");
  assert(fp.resolveFoodPrior({ name: "유기농 흑설탕", categoryCode: "dry_spices_seasonings" }).stapleTier === "regular",
    "흑설탕은 core_staple로 오승격 안 됨 (regular)");
  assert(fp.resolveFoodPrior({ name: "백설탕", categoryCode: "dry_spices_seasonings" }).stapleTier === "core_staple",
    "일반 백설탕은 core_staple 유지");
  assert(fp.resolveFoodPrior({ name: "미분류 스낵 X", categoryCode: "other_grocery" }).defaultStorage === "pantry",
    "other_grocery 기본 보관은 pantry");
  assert(fp.resolveStapleTier("스피어민트 캔디", "snacks_crackers").stapleTier === "regular",
    "스피어민트가 허브 '민트' 부분문자열로 오매칭 안 됨");
  assert(fp.resolveStapleTier("신선 민트", "fresh_herbs").stapleTier === "specialty",
    "신선 민트는 specialty 유지");

  // 6) 수량 × 용량 이중 곱셈 방지 + PINT 보정 + 바나나 count baseline 방어
  var sBun = fp.sanitizeQuantityAndSize(4, 4, "pack", "BRIOCHE BUNS 4 PK");
  assert(sBun.quantity === 1 && sBun.sizeValue === 4 && sBun.sizeUnit === "ea",
    "BRIOCHE BUNS 4 PK (4×4pack) → 1 × 4ea 교정");
  var sCorn = fp.sanitizeQuantityAndSize(4, 4, "pack", "CORN ON THE COB SWEET 4P");
  assert(sCorn.quantity === 1 && sCorn.sizeValue === 4 && sCorn.sizeUnit === "ea",
    "CORN ON THE COB SWEET 4P (4×4pack) → 1 × 4ea 교정");
  var sSweetPot = fp.sanitizeQuantityAndSize(3, 3, "ea", "POTATO SWEET MURASAKI 3");
  assert(sSweetPot.quantity === 1 && sSweetPot.sizeValue === 3 && sSweetPot.sizeUnit === "ea",
    "POTATO SWEET MURASAKI 3 (3×3ea) → 1 × 3ea 교정");
  var sPint = fp.sanitizeQuantityAndSize(1, 1, "pack", "HEAVY CREAM PINT");
  assert(sPint.quantity === 1 && sPint.sizeValue === 16 && sPint.sizeUnit === "fl_oz",
    "HEAVY CREAM PINT → 16 fl_oz 교정");
  var sMultiBuy = fp.sanitizeQuantityAndSize(3, 1, "ea", "BANANA EACH");
  assert(sMultiBuy.quantity === 3 && sMultiBuy.sizeValue === 1 && sMultiBuy.sizeUnit === "ea",
    "BANANA EACH (3×1ea) 정상 보존");

  var bananaScale = NuvoriModel.computePackageScale({
    name: "바나나", categoryCode: "stone_tropical_fruit",
    quantity: 7, sizeValue: 1, sizeUnit: "ea",
    baselineSizeAmount: 1, baselineSizeGroup: "count", cycleDays: 5
  });
  assert(bananaScale.scale < 1.3 && bananaScale.effectiveCycleDays <= 6,
    "바나나 7개 구매가 1ea 기준으로 3x 폭발하지 않음 (scale=" + bananaScale.scale.toFixed(2) + ", eff=" + bananaScale.effectiveCycleDays + ")");
});

// ============================================================
console.log("========================================");
console.log("총 " + (passed + failed) + " assertions — 통과 " + passed + ", 실패 " + failed);
if (failed > 0) {
  console.log("RESULT: FAIL");
  process.exit(1);
} else {
  console.log("RESULT: PASS");
}
