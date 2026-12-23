/*
 * Nuvori 3-State Hierarchical HSMM 소진 예측 엔진 + UI 독립 예측 파사드
 * (model/ 디렉토리의 정규 구현 — web/index.html, mobile/, packages/가 공용 참조)
 *
 * 상태 정의:
 *   S2 (Surplus/여유) → S1 (Normal/보통) → S0 (Depleted/소진)
 *
 * 순수 함수만 포함 (DOM/상태/localStorage 의존 없음).
 * - 기존 API(computeHsmmBelief / inferCycleDaysByName / evaluateItemForOffset / updateCycleDays)
 *   100% 하위호환 유지.
 * - 확장 API: 수량(quantity) & 용량(sizeValue/sizeUnit) 기반 유효 주기 계산,
 *   절대일(lastPurchaseDate) 기준 평가(evaluateItemAtDate), 전체 인벤토리 예측 파사드(predictInventory).
 */
(function () {
  "use strict";

  var SUPPORTED_SIZE_UNITS = [
    "g", "kg", "oz", "lb",
    "ml", "l", "fl_oz", "gal",
    "ea", "pack", "bunch"
  ];

  var UNIT_CONVERSIONS = {
    g: { group: "weight_g", factor: 1 },
    kg: { group: "weight_g", factor: 1000 },
    oz: { group: "weight_g", factor: 28.3495 },
    lb: { group: "weight_g", factor: 453.592 },
    ml: { group: "volume_ml", factor: 1 },
    l: { group: "volume_ml", factor: 1000 },
    fl_oz: { group: "volume_ml", factor: 29.5735 },
    gal: { group: "volume_ml", factor: 3785.41 },
    ea: { group: "count", factor: 1 },
    pack: { group: "count", factor: 1 },
    bunch: { group: "count", factor: 1 }
  };

  // 대용량 소비 탄력성(Package Size Elasticity): 2배 용량 → 약 1.57배, 최대 2.2배 상한
  var PACKAGE_SCALE_EXPONENT = 0.65;
  var PACKAGE_SCALE_MIN = 0.4;
  var PACKAGE_SCALE_MAX = 2.2;
  var ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function getFoodPriors() {
    if (typeof window !== "undefined" && window.NuvoriFoodPriors) return window.NuvoriFoodPriors;
    if (typeof require === "function") {
      try { return require("./food-priors.js"); } catch (_) {}
    }
    return null;
  }

  function resolveFoodPrior(input) {
    var fp = getFoodPriors();
    if (fp && typeof fp.resolveFoodPrior === "function") {
      return fp.resolveFoodPrior(input);
    }
    var opts = input || {};
    var name = String(opts.name || "").trim();
    var raw = Number(opts.rawCycleDays);
    var cycle = (isFinite(raw) && raw >= 1) ? Math.min(30, Math.max(3, Math.round(raw))) : inferCycleDaysByName(name);
    return {
      categoryCode: "other_grocery",
      categoryLabelKo: "기타 식료품",
      baseCycleDays: cycle,
      openedShelfLifeDays: 30,
      unopenedShelfLifeDays: 60,
      defaultStorage: "fridge",
      baselineSizeAmount: null,
      baselineSizeGroup: null,
      sourceRef: "",
      priorSource: "fallback"
    };
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function normalizeSizeUnit(raw) {
    if (typeof raw !== "string") return null;
    var s = raw.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, "_");
    if (!s) return null;
    if (UNIT_CONVERSIONS[s]) return s;
    if (s === "gram" || s === "grams" || s === "gm") return "g";
    if (s === "kilogram" || s === "kilograms" || s === "kgs") return "kg";
    if (s === "ounce" || s === "ounces") return "oz";
    if (s === "lbs" || s === "pound" || s === "pounds") return "lb";
    if (s === "milliliter" || s === "milliliters" || s === "cc") return "ml";
    if (s === "liter" || s === "liters" || s === "litre" || s === "litres" || s === "lt") return "l";
    if (s === "floz" || s === "fluid_oz" || s === "fluid_ounce") return "fl_oz";
    if (s === "gallon" || s === "gallons") return "gal";
    if (s === "개" || s === "구" || s === "입" || s === "each" || s === "ct" || s === "count" || s === "pc" || s === "pcs") return "ea";
    if (s === "팩" || s === "봉" || s === "봉지" || s === "통" || s === "병" || s === "캔" || s === "pkg" || s === "pk" || s === "bag" || s === "box") return "pack";
    if (s === "단" || s === "묶음" || s === "송이" || s === "포기") return "bunch";
    return null;
  }

  function normalizePackageSize(quantity, sizeValue, sizeUnit) {
    var qNum = Number(quantity);
    var qty = (isFinite(qNum) && qNum > 0) ? qNum : 1;
    var u = normalizeSizeUnit(sizeUnit);
    var vNum = (sizeValue === null || sizeValue === undefined || sizeValue === "")
      ? NaN
      : Number(sizeValue);
    var validVal = (isFinite(vNum) && vNum > 0 && u) ? vNum : null;

    if (validVal !== null && u && UNIT_CONVERSIONS[u]) {
      var conv = UNIT_CONVERSIONS[u];
      var unitAmount = validVal * conv.factor;
      return {
        quantity: qty,
        sizeValue: validVal,
        sizeUnit: u,
        group: conv.group,
        unitAmount: unitAmount,
        totalAmount: unitAmount * qty
      };
    }

    return {
      quantity: qty,
      sizeValue: null,
      sizeUnit: null,
      group: null,
      unitAmount: null,
      totalAmount: null
    };
  }

  function inferDefaultBaselineSize(name, preferredGroup) {
    var s = String(name || "").toLowerCase();
    if (!s) return null;
    if (preferredGroup === "count") {
      if (s.indexOf("계란") !== -1 || s.indexOf("달걀") !== -1 || s.indexOf("egg") !== -1) {
        return { group: "count", amount: 12 };
      }
      if (s.indexOf("바나나") !== -1 || s.indexOf("banana") !== -1) {
        return { group: "count", amount: 6 };
      }
      if (
        s.indexOf("사과") !== -1 || s.indexOf("감자") !== -1 || s.indexOf("고구마") !== -1 ||
        s.indexOf("양파") !== -1 || s.indexOf("옥수수") !== -1 || s.indexOf("번") !== -1 ||
        s.indexOf("빵") !== -1 || s.indexOf("아보카도") !== -1 || s.indexOf("오렌지") !== -1 ||
        s.indexOf("귤") !== -1 || s.indexOf("만다린") !== -1 ||
        s.indexOf("apple") !== -1 || s.indexOf("potato") !== -1 || s.indexOf("onion") !== -1 ||
        s.indexOf("corn") !== -1 || s.indexOf("bun") !== -1 || s.indexOf("avocado") !== -1
      ) {
        return { group: "count", amount: 4 };
      }
      if (s.indexOf("라면") !== -1 || s.indexOf("ramen") !== -1) {
        return { group: "count", amount: 5 };
      }
    }
    if (s.indexOf("우유") !== -1 || s.indexOf("milk") !== -1 || s.indexOf("두유") !== -1 || s.indexOf("오트밀크") !== -1) {
      return { group: "volume_ml", amount: 1000 };
    }
    if (s.indexOf("계란") !== -1 || s.indexOf("달걀") !== -1 || s.indexOf("egg") !== -1) {
      return { group: "count", amount: 12 };
    }
    if (s.indexOf("시금치") !== -1 || s.indexOf("상추") !== -1 || s.indexOf("샐러드") !== -1 || s.indexOf("spinach") !== -1) {
      return { group: "weight_g", amount: 200 };
    }
    if (s.indexOf("딸기") !== -1 || s.indexOf("블루베리") !== -1 || s.indexOf("베리") !== -1 || s.indexOf("berry") !== -1) {
      return { group: "weight_g", amount: 300 };
    }
    if (s.indexOf("두부") !== -1 || s.indexOf("tofu") !== -1) {
      return { group: "weight_g", amount: 350 };
    }
    if (s.indexOf("연어") !== -1 || s.indexOf("생선") !== -1 || s.indexOf("salmon") !== -1) {
      return { group: "weight_g", amount: 350 };
    }
    if (s.indexOf("삼겹살") !== -1 || s.indexOf("고기") !== -1 || s.indexOf("닭") !== -1 || s.indexOf("소고기") !== -1 || s.indexOf("돼지") !== -1 || s.indexOf("chicken") !== -1 || s.indexOf("beef") !== -1 || s.indexOf("pork") !== -1) {
      return { group: "weight_g", amount: 500 };
    }
    if (s.indexOf("치즈") !== -1 || s.indexOf("cheese") !== -1 || s.indexOf("버터") !== -1 || s.indexOf("butter") !== -1) {
      return { group: "weight_g", amount: 250 };
    }
    if (s.indexOf("빵") !== -1 || s.indexOf("bread") !== -1) {
      return { group: "weight_g", amount: 450 };
    }
    if (s.indexOf("양파") !== -1 || s.indexOf("감자") !== -1 || s.indexOf("사과") !== -1) {
      return { group: "weight_g", amount: 1000 };
    }
    if (s.indexOf("파스타") !== -1 || s.indexOf("pasta") !== -1 || s.indexOf("커피") !== -1 || s.indexOf("coffee") !== -1) {
      return { group: "weight_g", amount: 450 };
    }
    if (s.indexOf("간장") !== -1 || s.indexOf("올리브") !== -1 || s.indexOf("식용유") !== -1 || s.indexOf("오일") !== -1 || s.indexOf("oil") !== -1) {
      return { group: "volume_ml", amount: 500 };
    }
    if (s.indexOf("쌀") !== -1 || s.indexOf("rice") !== -1) {
      return { group: "weight_g", amount: 4000 };
    }
    var fp = getFoodPriors();
    if (fp && typeof fp.inferCategoryByName === "function") {
      var cat = fp.inferCategoryByName(name);
      if (cat && cat.defaultPackGroup && cat.defaultPackAmount > 0) {
        return { group: cat.defaultPackGroup, amount: cat.defaultPackAmount };
      }
    }
    return null;
  }

  function computePackageScale(item) {
    var baseCycle = Math.max(1, Number(item && item.cycleDays) || 10);
    var pkg = normalizePackageSize(
      item && item.quantity,
      item && item.sizeValue,
      item && item.sizeUnit
    );

    var baselineAmount = null;
    var baselineGroup = null;
    var itemBaseAmt = Number(item && item.baselineSizeAmount);
    var itemBaseGrp = item && item.baselineSizeGroup;

    if (isFinite(itemBaseAmt) && itemBaseAmt > 0 && itemBaseGrp && pkg.group === itemBaseGrp) {
      // 바나나 1개 등 낱개 기준(1 ea)으로 잘못 저장된 기존 count baseline을 카테고리/품목 상식 기준량으로 보정
      if (itemBaseGrp === "count" && itemBaseAmt <= 1 && pkg.totalAmount !== null && pkg.totalAmount > 1) {
        var safeCountBase = inferDefaultBaselineSize(item && item.name, "count");
        baselineAmount = (safeCountBase && safeCountBase.amount > 1) ? safeCountBase.amount : itemBaseAmt;
      } else {
        baselineAmount = itemBaseAmt;
      }
      baselineGroup = itemBaseGrp;
    } else if (pkg.group) {
      var fp = getFoodPriors();
      var catByCode = (item && item.categoryCode && fp && typeof fp.getCategory === "function")
        ? fp.getCategory(item.categoryCode)
        : null;
      if (catByCode && catByCode.defaultPackGroup === pkg.group && catByCode.defaultPackAmount > 0) {
        baselineAmount = catByCode.defaultPackAmount;
        baselineGroup = catByCode.defaultPackGroup;
      } else {
        var inferred = inferDefaultBaselineSize(item && item.name, pkg.group);
        if (inferred && inferred.group === pkg.group) {
          baselineAmount = inferred.amount;
          baselineGroup = inferred.group;
        }
      }
    }

    var scale = 1.0;
    if (pkg.totalAmount !== null && baselineAmount !== null && baselineAmount > 0) {
      var ratio = pkg.totalAmount / baselineAmount;
      scale = clamp(Math.pow(ratio, PACKAGE_SCALE_EXPONENT), PACKAGE_SCALE_MIN, PACKAGE_SCALE_MAX);
    } else if (pkg.quantity !== 1) {
      scale = clamp(Math.pow(pkg.quantity, PACKAGE_SCALE_EXPONENT), PACKAGE_SCALE_MIN, PACKAGE_SCALE_MAX);
    }

    var rawEffectiveCycleDays = (scale === 1.0)
      ? baseCycle
      : Math.max(1, Math.round(baseCycle * scale));

    // 상식적 유통기한(보관 상한) 캡: 대용량 스케일링이 물리적 보관 한계를 초과하지 않도록 제한
    // 단, 사용자가 수동으로 주기를 고정(cycleDaysManual=true)한 경우 사용자 설정을 존중한다.
    var shelfLifeCapDays = computeShelfLifeCapDays(item, pkg.quantity);
    var effectiveCycleDays = (shelfLifeCapDays !== null && !(item && item.cycleDaysManual))
      ? Math.max(1, Math.min(rawEffectiveCycleDays, shelfLifeCapDays))
      : rawEffectiveCycleDays;

    return {
      scale: scale,
      baseCycleDays: baseCycle,
      rawEffectiveCycleDays: rawEffectiveCycleDays,
      shelfLifeCapDays: shelfLifeCapDays,
      wasShelfLifeCapped: effectiveCycleDays < rawEffectiveCycleDays,
      effectiveCycleDays: effectiveCycleDays,
      pkg: pkg,
      baselineAmount: baselineAmount,
      baselineGroup: baselineGroup
    };
  }

  // 단일 용기를 개봉하면 보관 수명이 급격히 짧아지는 신선/부패 민감 카테고리
  var OPENED_SENSITIVE_CATEGORIES = {
    leafy_greens: true,
    fresh_herbs: true,
    sprouts_bean: true,
    mushrooms: true,
    soft_berries: true,
    fresh_fish_seafood: true,
    fresh_poultry_meat: true,
    tofu_soy_curd: true,
    milk_fresh_dairy: true,
    yogurt_kefir: true,
    fresh_banchan_namul: true,
    bread_bakery: true
  };

  function computeShelfLifeCapDays(item, quantity) {
    if (!item) return null;
    var prior = resolveFoodPrior({
      name: item.name,
      categoryCode: item.categoryCode
    });
    if (!prior) return null;
    var unopened = (typeof prior.unopenedShelfLifeDays === "number" && prior.unopenedShelfLifeDays >= 1)
      ? Math.round(prior.unopenedShelfLifeDays)
      : null;
    var opened = (typeof prior.openedShelfLifeDays === "number" && prior.openedShelfLifeDays >= 1)
      ? Math.round(prior.openedShelfLifeDays)
      : null;
    var cap = unopened || opened;
    if (cap === null) return null;

    var qty = (isFinite(Number(quantity)) && Number(quantity) > 0) ? Number(quantity) : 1;
    var catCode = prior.categoryCode || item.categoryCode || "";
    if (qty <= 1 && OPENED_SENSITIVE_CATEGORIES[catCode] && opened !== null) {
      // 단일 개봉 용기 신선품(예: 48oz 그릭 요거트 1통, 2L 우유 1통): 개봉 보관 상한 근처로 제한
      cap = Math.min(cap, Math.max(opened, Math.round(opened * 1.2)));
    }
    return cap;
  }

  // 소진 임박(부족) 리드타임: 장보기 주기 대비 최대 3일 이내로 제한 (고정 75% 조기 알림 제거)
  function computeShortLeadDays(effectiveCycleDays) {
    var cycle = Math.max(1, Math.round(Number(effectiveCycleDays) || 1));
    return Math.min(3, Math.max(1, Math.round(cycle * 0.2)));
  }

  function computeEffectiveCycleDays(item) {
    return computePackageScale(item).effectiveCycleDays;
  }

  function formatBaselineUnit(item) {
    var scaleInfo = computePackageScale(item || {});
    var pkg = scaleInfo.pkg;
    var amt = scaleInfo.baselineAmount;
    var grp = scaleInfo.baselineGroup;
    if (pkg && pkg.totalAmount !== null && amt !== null && amt > 0 && grp) {
      if (grp === "volume_ml") {
        if (amt >= 1000) {
          var liters = amt / 1000;
          return (Math.abs(liters - Math.round(liters)) < 1e-6 ? Math.round(liters) : Math.round(liters * 100) / 100) + "L";
        }
        return Math.round(amt) + "ml";
      }
      if (grp === "weight_g") {
        if (amt >= 1000) {
          var kg = amt / 1000;
          return (Math.abs(kg - Math.round(kg)) < 1e-6 ? Math.round(kg) : Math.round(kg * 100) / 100) + "kg";
        }
        return Math.round(amt) + "g";
      }
      if (grp === "count") {
        return Math.round(amt) + "개";
      }
    }
    return "1팩";
  }

  function formatPackageBadge(item) {
    var pkg = normalizePackageSize(
      item && item.quantity,
      item && item.sizeValue,
      item && item.sizeUnit
    );
    var unitLabel = pkg.sizeUnit === "fl_oz" ? "fl oz"
      : (pkg.sizeUnit === "l" ? "L"
      : (pkg.sizeUnit === "ea" ? "개"
      : (pkg.sizeUnit === "pack" ? "팩"
      : (pkg.sizeUnit === "bunch" ? "단" : (pkg.sizeUnit || "")))));
    if (pkg.sizeValue !== null && unitLabel) {
      var sizeStr = pkg.sizeValue + (unitLabel === "개" || unitLabel === "팩" || unitLabel === "단" ? "" : " ") + unitLabel;
      return pkg.quantity > 1 ? (pkg.quantity + " × " + sizeStr) : sizeStr;
    }
    if (pkg.quantity > 1) {
      return pkg.quantity + "개";
    }
    return "";
  }

  function computeHsmmBelief(elapsedDays, cycleDays) {
    var bS2 = 1.0;
    var bS1 = 0.0;
    var bS0 = 0.0;

    var halfCycle = Math.max(1.0, cycleDays * 0.45);
    var remCycle = Math.max(1.0, cycleDays * 0.55);

    for (var d = 1; d <= elapsedDays; d++) {
      var h21 = Math.min(0.85, Math.max(0.05, (1.0 / halfCycle) * (1.0 + 0.35 * (d / halfCycle))));
      var h10 = Math.min(0.90, Math.max(0.04, (1.0 / remCycle) * Math.pow(Math.max(0.2, d / cycleDays), 1.6)));

      var nextS2 = bS2 * (1.0 - h21);
      var nextS1 = bS1 * (1.0 - h10) + bS2 * h21;
      var nextS0 = bS0 + bS1 * h10;

      var l2 = nextS2 * 0.98;
      var l1 = nextS1 * 0.98;
      var l0 = nextS0 * 0.72;
      var norm = l2 + l1 + l0;
      if (norm > 0) {
        bS2 = l2 / norm;
        bS1 = l1 / norm;
        bS0 = l0 / norm;
      }
    }
    return { pSurplus: bS2, pNormal: bS1, pDepleted: bS0 };
  }

  function inferCycleDaysByName(name) {
    var s = String(name || "").toLowerCase();
    if (s.indexOf("시금치") !== -1 || s.indexOf("상추") !== -1 || s.indexOf("연어") !== -1 || s.indexOf("생선") !== -1 || s.indexOf("딸기") !== -1 || s.indexOf("아보카도") !== -1) return 5;
    if (s.indexOf("우유") !== -1 || s.indexOf("두부") !== -1 || s.indexOf("삼겹살") !== -1 || s.indexOf("고기") !== -1 || s.indexOf("대파") !== -1 || s.indexOf("빵") !== -1) return 8;
    if (s.indexOf("계란") !== -1 || s.indexOf("달걀") !== -1 || s.indexOf("사과") !== -1 || s.indexOf("양파") !== -1 || s.indexOf("감자") !== -1) return 12;
    if (s.indexOf("라면") !== -1 || s.indexOf("파스타") !== -1 || s.indexOf("치즈") !== -1 || s.indexOf("커피") !== -1) return 21;
    if (s.indexOf("간장") !== -1 || s.indexOf("올리브") !== -1 || s.indexOf("식용유") !== -1 || s.indexOf("소금") !== -1) return 60;
    return 10;
  }

  // 기존 호환 순수 평가 함수: 반환 키 { elapsed, belief, isShort } 고정.
  // quantity/sizeValue/sizeUnit이 존재하면 유효 소비주기(effectiveCycleDays)를 반영한다.
  function evaluateItemForOffset(item, dayOffset) {
    var elapsed = Math.max(0, dayOffset - item.boughtDay);
    var effectiveCycle = computeEffectiveCycleDays(item);
    var belief = computeHsmmBelief(elapsed, Math.max(1, effectiveCycle));
    var isShort = Boolean(item.manualNeedToBuy) ||
      (belief.pDepleted >= 0.24) ||
      (elapsed >= Math.round(effectiveCycle * 0.75));
    return {
      elapsed: elapsed,
      belief: belief,
      isShort: isShort
    };
  }

  // 순수 갱신 함수: 반복 구매 간격 관측 시 소비주기를 Empirical Bayes식 블렌드로 갱신.
  // 간격이 유효 구간(2~90일) 밖이면 관측을 무시하고 prev를 그대로 반환한다.
  function updateCycleDays(prevCycleDays, observedIntervalDays) {
    var prev = Math.max(2, prevCycleDays);
    if (!(observedIntervalDays >= 2 && observedIntervalDays <= 90)) {
      return prev;
    }
    return Math.max(2, 0.7 * prev + 0.3 * observedIntervalDays);
  }

  // 이전 구매의 패키지 크기 배율(prevScale)을 보정해 기준 패키지(1x) 주기를 학습한다.
  function updateCycleDaysForPurchase(prevCycleDays, observedIntervalDays, prevScale) {
    var s = (isFinite(Number(prevScale)) && Number(prevScale) > 0)
      ? clamp(Number(prevScale), PACKAGE_SCALE_MIN, PACKAGE_SCALE_MAX)
      : 1.0;
    var normalizedInterval = observedIntervalDays / s;
    return Math.round(updateCycleDays(prevCycleDays, normalizedInterval));
  }

  function parseUtcDate(isoStr) {
    if (typeof isoStr !== "string" || !ISO_DATE_RE.test(isoStr.trim())) return null;
    var parts = isoStr.trim().split("-");
    var d = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    return isNaN(d) ? null : d;
  }

  function formatUtcDate(ms) {
    var d = new Date(ms);
    var y = d.getUTCFullYear();
    var m = String(d.getUTCMonth() + 1);
    if (m.length < 2) m = "0" + m;
    var day = String(d.getUTCDate());
    if (day.length < 2) day = "0" + day;
    return y + "-" + m + "-" + day;
  }

  function getTodayIsoLocal() {
    var now = new Date();
    var y = now.getFullYear();
    var m = String(now.getMonth() + 1);
    if (m.length < 2) m = "0" + m;
    var day = String(now.getDate());
    if (day.length < 2) day = "0" + day;
    return y + "-" + m + "-" + day;
  }

  function daysBetweenIso(fromIso, toIso) {
    var a = parseUtcDate(fromIso);
    var b = parseUtcDate(toIso);
    if (a === null || b === null) return 0;
    return Math.round((b - a) / 86400000);
  }

  function addDaysToIso(isoStr, deltaDays) {
    var base = parseUtcDate(isoStr);
    if (base === null) return isoStr;
    return formatUtcDate(base + Math.round(Number(deltaDays) || 0) * 86400000);
  }

  // HSMM belief → 3단계 (퍼센트 대신 단계로만 표시)
  function getHsmmStage(belief) {
    var b = belief || {};
    var s2 = Number(b.pSurplus) || 0;
    var s1 = Number(b.pNormal) || 0;
    var s0 = Number(b.pDepleted) || 0;
    if (s2 >= s1 && s2 >= s0) return { level: 3, label: "여유" };
    if (s1 >= s0) return { level: 2, label: "보통" };
    return { level: 1, label: "거의 다 씀" };
  }

  function receiptContainsItem(receipt, item) {
    if (!receipt || !item) return false;
    if (Array.isArray(receipt.addedItemIds) && receipt.addedItemIds.indexOf(item.id) !== -1) return true;
    if (receipt.prevItemMap && receipt.prevItemMap[item.id]) return true;
    if (Array.isArray(receipt.items)) {
      for (var j = 0; j < receipt.items.length; j++) {
        if (receipt.items[j] && ((receipt.items[j].id && receipt.items[j].id === item.id) || receipt.items[j].name === item.name)) {
          return true;
        }
      }
    }
    return false;
  }

  function countReceiptsForItem(item, receipts) {
    var list = Array.isArray(receipts) ? receipts : [];
    if (!item) return 0;
    var n = 0;
    for (var i = 0; i < list.length; i++) {
      if (receiptContainsItem(list[i], item)) n++;
    }
    return n;
  }

  // 해당 품목의 마지막 구매일 이후, 사용자가 새로 올린 다른 장보기 날짜(미구매 트립) 수를 센다.
  // 영수증을 한동안 앱에 안 올린 공백(missedTrips=0)을 '안 사는 품목'으로 오인하지 않도록 보정한다.
  function countMissedTripsSinceItem(item, receipts, asOfDateIso) {
    if (!Array.isArray(receipts)) return null;
    if (!item || typeof item.lastPurchaseDate !== "string" || !ISO_DATE_RE.test(item.lastPurchaseDate)) {
      return 0;
    }
    var lastDate = item.lastPurchaseDate;
    var capDate = (typeof asOfDateIso === "string" && ISO_DATE_RE.test(asOfDateIso)) ? asOfDateIso : "9999-12-31";
    var seenDates = {};
    var missed = 0;
    for (var i = 0; i < receipts.length; i++) {
      var r = receipts[i];
      if (!r || typeof r.purchaseDate !== "string" || !ISO_DATE_RE.test(r.purchaseDate)) continue;
      if (r.purchaseDate <= lastDate || r.purchaseDate > capDate) continue;
      if (receiptContainsItem(r, item)) continue;
      if (!seenDates[r.purchaseDate]) {
        seenDates[r.purchaseDate] = true;
        missed++;
      }
    }
    return missed;
  }

  // 2축 직교 모델 + 품목 주기 정규화 베이지안 습관(Habit) 추론:
  //   축 1 (재고 충분 여부): isSufficient — 물리적 소비량 + 유통기한 캡 기준 (충분 vs 부족/소진)
  //   축 2 (구매 습관):      isRegular    — 기회 정규화 Beta-Binomial P(regular | history) >= 0.50
  //
  // 하드코딩 규칙(k >= 2, m >= 3) 대신:
  //   - Prior Beta(α0, β0): 품목 사전 상비성(p0 ∈ {0.78, 0.35, 0.12}, 강도 s0 = 1.6)
  //   - 성공 증거 S: 서로 다른 날짜 재구매 횟수 (첫 구매는 발견이므로 distinctBuyDays - 1)
  //   - 실패 증거 F: 소진 임박 시점 이후(overdue)의 무차원 미구매 주기(fTime) +
  //                  장바구니 크기·동일 마트 가중 미구매 트립(fTrip) + 좁은 대체 카테고리 구매 신호
  //   - 장보기 메인 리스트(현재 스콥) = (!isSufficient && isRegular) || manualBuy
  var HABIT_PRIOR_P0 = {
    core_staple: 0.78,
    regular: 0.35,
    specialty: 0.12
  };
  var HABIT_PRIOR_STRENGTH = 1.6;
  var HABIT_REGULAR_THRESHOLD = 0.50;
  var HABIT_TIME_DECAY_WEIGHT = 0.25;
  var HABIT_TRIP_DECAY_WEIGHT = 0.75;
  var HABIT_SUBSTITUTE_WEIGHT = 0.75;
  // 오래된 재구매 S의 품목별 반감기: 품목 유효주기의 6배 (최소 45일 ~ 최대 365일)
  // 예: 5~7일 신선품 → 45일, 12일 귤 → 72일, 30일 감자 → 180일, 60일 간장 → 360일
  var HABIT_HALF_LIFE_CYCLES = 6;
  var HABIT_HALF_LIFE_MIN_DAYS = 45;
  var HABIT_HALF_LIFE_MAX_DAYS = 365;

  function computeHabitHalfLifeDays(effectiveCycleDays) {
    var cycle = Math.max(1, Math.round(Number(effectiveCycleDays) || 10));
    return clamp(Math.round(cycle * HABIT_HALF_LIFE_CYCLES), HABIT_HALF_LIFE_MIN_DAYS, HABIT_HALF_LIFE_MAX_DAYS);
  }

  // 단일 역할 치환이 명확한 좁은 카테고리만 대체 구매 신호로 인정
  // (root_allium_veg처럼 감자/양파가 섞인 광범위 카테고리는 오인 방지를 위해 제외)
  var SUBSTITUTABLE_CATEGORIES = {
    milk_fresh_dairy: true,
    eggs: true,
    yogurt_kefir: true,
    cooking_oil: true,
    rice_grains: true
  };

  // 기존 상수 export 하위호환 유지
  var DORMANT_MULTIPLIER_ONE_OFF = 1.8;
  var DORMANT_MULTIPLIER_STAPLE = 3.0;

  function normalizeStoreKey(storeName) {
    return String(storeName || "")
      .toLowerCase()
      .replace(/wholesale|market|supermarket|grocery|inc|llc/g, "")
      .replace(/[^a-z0-9가-힣]/g, "");
  }

  function resolveReceiptLineCategory(line, itemIndexById, itemIndexByName) {
    if (!line) return null;
    if (line.categoryCode) return line.categoryCode;
    if (line.id && itemIndexById && itemIndexById[line.id] && itemIndexById[line.id].categoryCode) {
      return itemIndexById[line.id].categoryCode;
    }
    if (line.name && itemIndexByName && itemIndexByName[line.name] && itemIndexByName[line.name].categoryCode) {
      return itemIndexByName[line.name].categoryCode;
    }
    var prior = resolveFoodPrior({ name: line.name });
    return prior ? prior.categoryCode : null;
  }

  // 영수증 이력으로부터 품목의 기회 정규화 증거(S, fTrip, subSignals, missedTrips)를 추출한다.
  function computeReceiptHabitEvidence(item, receipts, asOfDateIso, effectiveCycleDays, leadDays, itemIndexById, itemIndexByName) {
    if (!Array.isArray(receipts) || !item) return null;

    var capDate = (typeof asOfDateIso === "string" && ISO_DATE_RE.test(asOfDateIso)) ? asOfDateIso : "9999-12-31";
    var buyDates = {};
    var buyDateCount = 0;
    var buyStores = {};
    var byDate = {};

    if (item.lastStore) {
      var lastStoreKey = normalizeStoreKey(item.lastStore);
      if (lastStoreKey) buyStores[lastStoreKey] = true;
    }

    for (var i = 0; i < receipts.length; i++) {
      var r = receipts[i];
      if (!r || typeof r.purchaseDate !== "string" || !ISO_DATE_RE.test(r.purchaseDate)) continue;
      if (r.purchaseDate > capDate) continue;

      if (!byDate[r.purchaseDate]) byDate[r.purchaseDate] = [];
      byDate[r.purchaseDate].push(r);

      if (receiptContainsItem(r, item)) {
        if (!buyDates[r.purchaseDate]) {
          buyDates[r.purchaseDate] = true;
          buyDateCount++;
        }
        var sk = normalizeStoreKey(r.storeName);
        if (sk) buyStores[sk] = true;
      }
    }

    var lastDate = (typeof item.lastPurchaseDate === "string" && ISO_DATE_RE.test(item.lastPurchaseDate))
      ? item.lastPurchaseDate
      : null;
    var shortThresholdDay = Math.max(1, Math.round(effectiveCycleDays) - Math.max(1, Math.round(leadDays || 1)));
    var itemPrior = resolveFoodPrior({ name: item.name, categoryCode: item.categoryCode });
    var itemCat = (item && item.categoryCode) || (itemPrior && itemPrior.categoryCode) || null;
    var checkSub = Boolean(itemCat && SUBSTITUTABLE_CATEGORIES[itemCat]);

    var fTrip = 0;
    var subSignals = 0;
    var overdueMissedDays = 0;
    var allMissedDays = 0;

    var dates = Object.keys(byDate).sort();
    for (var dIdx = 0; dIdx < dates.length; dIdx++) {
      var d = dates[dIdx];
      if (!lastDate || d <= lastDate) continue;

      var dayReceipts = byDate[d];
      var boughtThis = false;
      var totalLines = 0;
      var sameStore = false;
      var boughtSub = false;

      for (var j = 0; j < dayReceipts.length; j++) {
        var rec = dayReceipts[j];
        if (receiptContainsItem(rec, item)) {
          boughtThis = true;
          break;
        }
        var lines = Array.isArray(rec.items) ? rec.items : [];
        totalLines += lines.length;
        var rsk = normalizeStoreKey(rec.storeName);
        if (rsk && buyStores[rsk]) sameStore = true;

        if (checkSub && !boughtSub) {
          for (var l = 0; l < lines.length; l++) {
            var ln = lines[l];
            if (!ln) continue;
            if ((ln.id && ln.id === item.id) || (ln.name && ln.name === item.name)) continue;
            var otherCat = resolveReceiptLineCategory(ln, itemIndexById, itemIndexByName);
            if (otherCat === itemCat) {
              boughtSub = true;
              break;
            }
          }
        }
      }

      if (boughtThis) continue;
      allMissedDays++;

      // 품목이 아직 충분한 기간 중의 장보기는 미구매 실패 증거로 삼지 않는다.
      var daysSinceLast = daysBetweenIso(lastDate, d);
      if (daysSinceLast < shortThresholdDay) continue;

      overdueMissedDays++;
      var basketWeight = Math.min(1.0, Math.max(0.2, totalLines / 5.0));
      var storeWeight = sameStore ? 1.0 : 0.5;
      fTrip += basketWeight * storeWeight;
      if (boughtSub) subSignals++;
    }

    // 오래된 재구매 성공(S)의 지수 반감기 감쇠: 첫 발견 구매(sortedBuyDates[0]) 이후의 각 재구매에 적용
    var sortedBuyDates = Object.keys(buyDates).sort();
    var halfLifeDays = computeHabitHalfLifeDays(effectiveCycleDays);
    var decayedSuccesses = 0;
    for (var bIdx = 1; bIdx < sortedBuyDates.length; bIdx++) {
      var ageDays = Math.max(0, daysBetweenIso(sortedBuyDates[bIdx], capDate));
      decayedSuccesses += Math.pow(0.5, ageDays / halfLifeDays);
    }

    return {
      distinctBuyDays: buyDateCount,
      decayedSuccesses: decayedSuccesses,
      halfLifeDays: halfLifeDays,
      overdueMissedDays: overdueMissedDays,
      allMissedDays: allMissedDays,
      fTrip: fTrip,
      subSignals: subSignals
    };
  }

  function computeActiveStapleState(elapsedDays, effectiveCycleDays, purchaseCount, options) {
    var opts = options || {};
    var cycle = Math.max(1, Math.round(Number(effectiveCycleDays) || 10));
    var elapsed = Math.max(0, Number(elapsedDays) || 0);
    var k = Math.max(0, Math.round(Number(purchaseCount) || 0));
    var manualBuy = Boolean(opts.manualNeedToBuy);
    var dismissed = Boolean(opts.dismissed);
    var stapleOverride = (opts.stapleOverride === "staple" || opts.stapleOverride === "occasional") ? opts.stapleOverride : null;
    var stapleTier = (opts.stapleTier === "core_staple" || opts.stapleTier === "specialty" || opts.stapleTier === "regular")
      ? opts.stapleTier
      : "regular";
    var isDepletedSoon = Boolean(opts.isDepletedSoon);

    var isPinnedStaple = stapleOverride === "staple";
    var isPinnedOccasional = stapleOverride === "occasional";

    var p0 = HABIT_PRIOR_P0[stapleTier] || HABIT_PRIOR_P0.regular;
    var alpha0 = p0 * HABIT_PRIOR_STRENGTH;
    var beta0 = (1.0 - p0) * HABIT_PRIOR_STRENGTH;

    var distinctBuyDays = (typeof opts.distinctBuyDays === "number" && isFinite(opts.distinctBuyDays))
      ? Math.max(0, Math.round(opts.distinctBuyDays))
      : k;
    var rawSuccesses = Math.max(0, distinctBuyDays - 1);
    var halfLifeDays = computeHabitHalfLifeDays(cycle);
    var successes;
    if (typeof opts.decayedSuccesses === "number" && isFinite(opts.decayedSuccesses)) {
      successes = Math.max(0, opts.decayedSuccesses);
    } else {
      // 영수증 배열 없이 purchaseCount만 전달된 경우, 최근 구매(elapsed)에서 주기 간격으로 과거 재구매를 근사 감쇠
      successes = 0;
      for (var sIdx = 0; sIdx < rawSuccesses; sIdx++) {
        var approxAge = elapsed + sIdx * cycle;
        successes += Math.pow(0.5, approxAge / halfLifeDays);
      }
    }

    // 시간 기반 초과 주기 (무차원): 4일 품목과 60일 품목이 동일 척도로 감쇠
    var fTime = Math.max(0, elapsed - cycle) / cycle;

    // 트립 기반 미구매 증거 (기회 정규화): 영수증이 전달된 경우 가중 fTrip 사용,
    // 영수증 없이 missedTrips 숫자만 전달된 테스트/호출은 하위호환 폴백으로 보수적 반영
    var fTrip = 0;
    var subSignals = (typeof opts.subSignals === "number" && isFinite(opts.subSignals))
      ? Math.max(0, opts.subSignals)
      : 0;
    var missedTrips = (typeof opts.missedTrips === "number" && isFinite(opts.missedTrips))
      ? Math.max(0, opts.missedTrips)
      : null;

    if (typeof opts.fTrip === "number" && isFinite(opts.fTrip)) {
      fTrip = Math.max(0, opts.fTrip);
    } else if (missedTrips !== null && elapsed >= cycle) {
      fTrip = missedTrips * 0.75;
    }

    var missedEvidence = (fTime > 0 || fTrip > 0 || subSignals > 0)
      ? (HABIT_TIME_DECAY_WEIGHT * fTime +
          HABIT_TRIP_DECAY_WEIGHT * Math.min(fTrip, fTime + 1.0) +
          HABIT_SUBSTITUTE_WEIGHT * subSignals)
      : 0;

    var pRegularRaw = (alpha0 + successes) / Math.max(1e-6, alpha0 + beta0 + successes + missedEvidence);
    var pRegular = clamp(pRegularRaw, 0.0, 1.0);
    var isRegular;
    var habitReason;

    if (isPinnedStaple) {
      isRegular = true;
      pRegular = 1.0;
      habitReason = "user_staple";
    } else if (isPinnedOccasional) {
      isRegular = false;
      pRegular = 0.0;
      habitReason = "user_occasional";
    } else if (dismissed) {
      isRegular = false;
      pRegular = 0.0;
      habitReason = "dismissed";
    } else {
      isRegular = pRegular >= HABIT_REGULAR_THRESHOLD;
      if (isRegular) {
        habitReason = rawSuccesses > 0 ? "repeat_regular" : "core_prior";
      } else if (subSignals > 0) {
        habitReason = "substituted_occasional";
      } else if (stapleTier === "specialty" && rawSuccesses === 0) {
        habitReason = "specialty_occasional";
      } else if (missedEvidence > 0 && (stapleTier === "core_staple" || rawSuccesses > 0)) {
        habitReason = "lapsed_regular";
      } else {
        habitReason = "single_purchase_occasional";
      }
    }

    // 축 1(부족)과 축 2(가끔)의 조합: 기본 인벤토리에서 접히는 Row 4(가끔·소진) = isDormant
    var isDormant = !manualBuy && !isRegular && (isDepletedSoon || isPinnedOccasional || dismissed);
    var dormantReason = isDormant ? habitReason : null;

    // pActive는 pRegular와 일치시켜 하위호환 단조 감쇠 계약 유지
    var pActive = pRegular;

    return {
      purchaseCount: k,
      distinctBuyDays: distinctBuyDays,
      stapleTier: stapleTier,
      stapleOverride: stapleOverride,
      missedTrips: missedTrips,
      isRegular: isRegular,
      habitStatus: isRegular ? "regular" : "occasional",
      habitReason: habitReason,
      pRegular: pRegular,
      habitEvidence: {
        priorP0: p0,
        rawSuccesses: rawSuccesses,
        successes: successes,
        halfLifeDays: halfLifeDays,
        fTime: fTime,
        fTrip: fTrip,
        subSignals: subSignals,
        missedEvidence: missedEvidence
      },
      isRecurringStaple: isRegular || manualBuy,
      pActive: pActive,
      isDormant: isDormant,
      dormantReason: dormantReason
    };
  }

  // DB 친화적 절대일 기반 평가 함수 (UI 상태에 의존하지 않음)
  function evaluateItemAtDate(item, options) {
    var opts = options || {};
    var dayOffset = typeof opts.dayOffset === "number" ? opts.dayOffset : 0;
    var todayIso = (typeof opts.todayIso === "string" && ISO_DATE_RE.test(opts.todayIso))
      ? opts.todayIso
      : getTodayIsoLocal();
    var asOfDateIso = (typeof opts.asOfDateIso === "string" && ISO_DATE_RE.test(opts.asOfDateIso))
      ? opts.asOfDateIso
      : addDaysToIso(todayIso, dayOffset);

    var elapsed;
    if (item && typeof item.lastPurchaseDate === "string" && ISO_DATE_RE.test(item.lastPurchaseDate)) {
      elapsed = Math.max(0, daysBetweenIso(item.lastPurchaseDate, asOfDateIso));
    } else if (item && typeof item.boughtDay === "number" && isFinite(item.boughtDay)) {
      elapsed = Math.max(0, dayOffset - item.boughtDay);
    } else {
      elapsed = 0;
    }

    var scaleInfo = computePackageScale(item || {});
    var effectiveCycle = scaleInfo.effectiveCycleDays;
    var belief = computeHsmmBelief(elapsed, effectiveCycle);
    var shortLeadDays = computeShortLeadDays(effectiveCycle);
    var shortThresholdDay = Math.max(1, effectiveCycle - shortLeadDays);
    var estimatedDaysLeft = Math.max(0, Math.round(effectiveCycle - elapsed));
    var daysUntilShort = Math.max(0, shortThresholdDay - elapsed);

    var manualBuy = Boolean(item && item.manualNeedToBuy);
    var dismissed = Boolean(item && item.dismissed);

    // 축 1: 재고 충분 여부 (구매 습관과 완전히 독립)
    var isLowOrDepleted = manualBuy || (elapsed > 0 && (estimatedDaysLeft <= shortLeadDays || elapsed >= shortThresholdDay));
    var isSufficient = !isLowOrDepleted;
    var stockStatus = isSufficient ? "sufficient" : (estimatedDaysLeft === 0 ? "depleted" : "low");

    var purchaseCount = typeof opts.purchaseCount === "number"
      ? opts.purchaseCount
      : (Array.isArray(opts.receipts) ? countReceiptsForItem(item, opts.receipts) : 1);

    var rcptEvidence = Array.isArray(opts.receipts)
      ? computeReceiptHabitEvidence(
          item,
          opts.receipts,
          asOfDateIso,
          effectiveCycle,
          shortLeadDays,
          opts._itemIndexById,
          opts._itemIndexByName
        )
      : null;

    var missedTrips = (typeof opts.missedTrips === "number" && isFinite(opts.missedTrips))
      ? opts.missedTrips
      : (rcptEvidence ? rcptEvidence.overdueMissedDays : null);

    var prior = resolveFoodPrior({
      name: item && item.name,
      categoryCode: item && item.categoryCode,
      stapleTier: (opts.stapleTier || (item && item.stapleTier)) || null
    });
    var resolvedStapleTier = (prior && prior.stapleTier) ? prior.stapleTier : "regular";
    var stapleOverride = (item && (item.stapleOverride === "staple" || item.stapleOverride === "occasional"))
      ? item.stapleOverride
      : null;

    // 축 2: 구매 습관 (자주 vs 가끔) — 기회 정규화 베이지안 사후확률 (오래된 재구매 S 반감기 반영)
    var hasRcptBuys = Boolean(rcptEvidence && rcptEvidence.distinctBuyDays > 0);
    var activeInfo = computeActiveStapleState(elapsed, effectiveCycle, purchaseCount, {
      manualNeedToBuy: manualBuy,
      dismissed: dismissed,
      stapleTier: resolvedStapleTier,
      stapleOverride: stapleOverride,
      isDepletedSoon: isLowOrDepleted,
      missedTrips: missedTrips,
      distinctBuyDays: hasRcptBuys ? rcptEvidence.distinctBuyDays : purchaseCount,
      decayedSuccesses: hasRcptBuys ? rcptEvidence.decayedSuccesses : undefined,
      fTrip: rcptEvidence ? rcptEvidence.fTrip : undefined,
      subSignals: rcptEvidence ? rcptEvidence.subSignals : 0
    });

    // 현재 스콥 장보기 리스트 진입 조건: 부족(!isSufficient) AND 자주(isRegular) (또는 수동 추가)
    var needToBuy = manualBuy || (!isSufficient && activeInfo.isRegular);
    var isShort = needToBuy;
    var isDormant = !manualBuy && !activeInfo.isRegular && !isSufficient;
    var dormantReason = isDormant ? activeInfo.habitReason : null;

    var pBuyNow = needToBuy
      ? (manualBuy ? 1.0 : clamp(Math.max(belief.pDepleted, 0.5) * activeInfo.pRegular, 0.0, 1.0))
      : 0.0;

    var stage = getHsmmStage(belief);
    var status = manualBuy
      ? "manual_buy"
      : (needToBuy ? "short" : (isSufficient ? "ok" : "dormant"));
    var buyTier = needToBuy ? "staple" : null;

    return {
      elapsed: elapsed,
      belief: belief,
      // 축 1: 재고 상태 (충분 vs 부족/소진)
      isSufficient: isSufficient,
      stockStatus: stockStatus,
      shortLeadDays: shortLeadDays,
      // 축 2: 구매 습관 (자주 vs 가끔)
      isRegular: activeInfo.isRegular,
      habitStatus: activeInfo.habitStatus,
      habitReason: activeInfo.habitReason,
      pRegular: activeInfo.pRegular,
      habitEvidence: activeInfo.habitEvidence,
      // 현재 스콥 장보기 & 하위호환 필드
      needToBuy: needToBuy,
      isShort: isShort,
      isDormant: isDormant,
      dormantReason: dormantReason,
      pActive: activeInfo.pActive,
      pBuyNow: pBuyNow,
      purchaseCount: activeInfo.purchaseCount,
      missedTrips: activeInfo.missedTrips,
      stapleTier: activeInfo.stapleTier,
      stapleOverride: activeInfo.stapleOverride,
      isRecurringStaple: activeInfo.isRecurringStaple,
      buyTier: buyTier,
      status: status,
      stage: stage,
      baseCycleDays: scaleInfo.baseCycleDays,
      rawEffectiveCycleDays: scaleInfo.rawEffectiveCycleDays,
      shelfLifeCapDays: scaleInfo.shelfLifeCapDays,
      wasShelfLifeCapped: scaleInfo.wasShelfLifeCapped,
      effectiveCycleDays: effectiveCycle,
      packageScale: scaleInfo.scale,
      packageBadge: formatPackageBadge(item),
      baselineUnitLabel: formatBaselineUnit(item),
      estimatedDaysLeft: estimatedDaysLeft,
      daysUntilShort: daysUntilShort
    };
  }

  // UI 독립 예측 파사드: DB의 items + receipts를 읽어 모든 화면이 공유하는 요약 DTO를 반환한다.
  function predictInventory(items, receipts, options) {
    var itemList = Array.isArray(items) ? items : [];
    var receiptList = Array.isArray(receipts) ? receipts : [];
    var opts = options || {};

    var itemIndexById = {};
    var itemIndexByName = {};
    for (var idx = 0; idx < itemList.length; idx++) {
      var cur = itemList[idx];
      if (!cur) continue;
      if (cur.id) itemIndexById[cur.id] = cur;
      if (cur.name) itemIndexByName[cur.name] = cur;
    }

    var entries = [];
    var shortEntries = [];
    var stapleBuyEntries = [];
    var oneOffBuyEntries = [];
    var okEntries = [];
    var dormantEntries = [];
    var regularEntries = [];
    var occasionalEntries = [];
    var activeInventoryEntries = [];
    var savedMoney = 0.0;
    var estimatedBuyCost = 0.0;

    for (var i = 0; i < itemList.length; i++) {
      var item = itemList[i];
      if (!item) continue;
      var rc = countReceiptsForItem(item, receiptList);
      var ev = evaluateItemAtDate(item, {
        dayOffset: opts.dayOffset,
        todayIso: opts.todayIso,
        asOfDateIso: opts.asOfDateIso,
        purchaseCount: rc,
        receipts: receiptList,
        _itemIndexById: itemIndexById,
        _itemIndexByName: itemIndexByName
      });
      var entry = {
        item: item,
        ev: ev,
        stage: ev.stage,
        effectiveCycleDays: ev.effectiveCycleDays,
        estimatedDaysLeft: ev.estimatedDaysLeft,
        daysUntilShort: ev.daysUntilShort,
        receiptCount: rc,
        isSufficient: ev.isSufficient,
        isRegular: ev.isRegular,
        stockStatus: ev.stockStatus,
        habitStatus: ev.habitStatus,
        needToBuy: ev.needToBuy,
        status: ev.status,
        buyTier: ev.buyTier,
        isDormant: ev.isDormant
      };
      entries.push(entry);

      if (ev.isRegular) regularEntries.push(entry);
      else occasionalEntries.push(entry);

      // 옵션 C 기본 인벤토리 (행 1: 자주·부족, 행 2: 자주·충분, 행 3: 가끔·충분)
      if (ev.needToBuy || ev.isSufficient) {
        activeInventoryEntries.push(entry);
      }

      if (ev.needToBuy) {
        shortEntries.push(entry);
        stapleBuyEntries.push(entry);
        estimatedBuyCost += Number(item.price) || 0;
      } else if (ev.isSufficient) {
        okEntries.push(entry);
        savedMoney += Number(item.price) || 0;
      } else {
        dormantEntries.push(entry);
      }
    }

    function sortShort(a, b) {
      if (a.ev.pRegular !== b.ev.pRegular) {
        return b.ev.pRegular - a.ev.pRegular;
      }
      return (b.ev.elapsed / Math.max(1, b.effectiveCycleDays)) -
        (a.ev.elapsed / Math.max(1, a.effectiveCycleDays));
    }

    shortEntries.sort(sortShort);
    stapleBuyEntries.sort(sortShort);

    var useSoonEntries = okEntries
      .filter(function (e) { return e.effectiveCycleDays <= 14; })
      .map(function (e) {
        return {
          item: e.item,
          ev: e.ev,
          daysLeft: e.daysUntilShort
        };
      })
      .sort(function (a, b) { return a.daysLeft - b.daysLeft; });

    return {
      entries: entries,
      shortEntries: shortEntries,
      stapleBuyEntries: stapleBuyEntries,
      oneOffBuyEntries: oneOffBuyEntries,
      okEntries: okEntries,
      dormantEntries: dormantEntries,
      regularEntries: regularEntries,
      occasionalEntries: occasionalEntries,
      activeInventoryEntries: activeInventoryEntries,
      useSoonEntries: useSoonEntries,
      savedMoney: savedMoney,
      estimatedBuyCost: estimatedBuyCost,
      totalCount: entries.length,
      toBuyCount: shortEntries.length,
      okCount: okEntries.length,
      dormantCount: dormantEntries.length,
      regularCount: regularEntries.length,
      occasionalCount: occasionalEntries.length,
      activeInventoryCount: activeInventoryEntries.length
    };
  }

  var api = {
    SUPPORTED_SIZE_UNITS: SUPPORTED_SIZE_UNITS,
    DORMANT_MULTIPLIER_ONE_OFF: DORMANT_MULTIPLIER_ONE_OFF,
    DORMANT_MULTIPLIER_STAPLE: DORMANT_MULTIPLIER_STAPLE,
    HABIT_PRIOR_P0: HABIT_PRIOR_P0,
    HABIT_PRIOR_STRENGTH: HABIT_PRIOR_STRENGTH,
    HABIT_REGULAR_THRESHOLD: HABIT_REGULAR_THRESHOLD,
    HABIT_HALF_LIFE_CYCLES: HABIT_HALF_LIFE_CYCLES,
    normalizeSizeUnit: normalizeSizeUnit,
    normalizePackageSize: normalizePackageSize,
    inferDefaultBaselineSize: inferDefaultBaselineSize,
    computePackageScale: computePackageScale,
    computeShelfLifeCapDays: computeShelfLifeCapDays,
    computeShortLeadDays: computeShortLeadDays,
    computeHabitHalfLifeDays: computeHabitHalfLifeDays,
    computeEffectiveCycleDays: computeEffectiveCycleDays,
    computeActiveStapleState: computeActiveStapleState,
    formatBaselineUnit: formatBaselineUnit,
    formatPackageBadge: formatPackageBadge,
    computeHsmmBelief: computeHsmmBelief,
    inferCycleDaysByName: inferCycleDaysByName,
    resolveFoodPrior: resolveFoodPrior,
    evaluateItemForOffset: evaluateItemForOffset,
    evaluateItemAtDate: evaluateItemAtDate,
    predictInventory: predictInventory,
    getHsmmStage: getHsmmStage,
    countReceiptsForItem: countReceiptsForItem,
    countMissedTripsSinceItem: countMissedTripsSinceItem,
    updateCycleDays: updateCycleDays,
    updateCycleDaysForPurchase: updateCycleDaysForPurchase,
    daysBetweenIso: daysBetweenIso,
    addDaysToIso: addDaysToIso
  };

  if (typeof window !== "undefined") {
    window.NuvoriModel = api;
    window.computeHsmmBelief = computeHsmmBelief;
    window.inferCycleDaysByName = inferCycleDaysByName;
    window.updateCycleDays = updateCycleDays;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
