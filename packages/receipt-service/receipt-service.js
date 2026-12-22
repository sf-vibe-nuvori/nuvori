/*
 * Nuvori Receipt Parsing & Inventory Transaction Service
 * ----------------------------------------------------------------------------
 * 영수증 백그라운드/비동기 OCR 파싱 + 비식품 노이즈 제거 + 수량/용량(size) 정규화 +
 * 인벤토리 반영(commit) 및 되돌리기(revert) 도메인 트랜잭션을 UI에서 완전히 분리한다.
 *
 * - DOM / showToast / renderAll 의존 없음 (브라우저 Canvas 압축만 선택적 유틸).
 * - 재구매 시 수동 수정(cycleDaysManual=true)이 아닌 경우 NuvoriModel.updateCycleDaysForPurchase로
 *   Empirical Bayes 소비주기 학습을 정상 수행한다 (기존 데드코드 버그 수정).
 */
(function () {
  "use strict";

  var ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  var NON_GROCERY_NOISE = [
    "tax", "subtotal", "sub-total", "total", "change", "cash", "credit", "visa", "mastercard",
    "bag fee", "paper bag", "plastic bag", "crv", "bottle deposit", "deposit", "coupon", "discount",
    "member savings", "tip", "gratuity", "봉투", "쇼핑백", "종량제", "부가세", "합계", "소계", "할인", "보증금"
  ];

  function getModel() {
    if (typeof window !== "undefined" && window.NuvoriModel) return window.NuvoriModel;
    if (typeof require === "function") {
      try { return require("../../model/hsmm-engine.js"); } catch (_) {}
    }
    return null;
  }

  function getFoodPriors() {
    if (typeof window !== "undefined" && window.NuvoriFoodPriors) return window.NuvoriFoodPriors;
    if (typeof require === "function") {
      try { return require("../../model/food-priors.js"); } catch (_) {}
    }
    return null;
  }

  function getStoreLib() {
    if (typeof window !== "undefined" && window.NuvoriStore) return window.NuvoriStore;
    if (typeof require === "function") {
      try { return require("../store/inventory-store.js"); } catch (_) {}
    }
    return null;
  }

  function deepClone(obj) {
    try { return JSON.parse(JSON.stringify(obj)); } catch (_) { return obj; }
  }

  function getTodayIso() {
    var now = new Date();
    var y = now.getFullYear();
    var m = String(now.getMonth() + 1);
    if (m.length < 2) m = "0" + m;
    var d = String(now.getDate());
    if (d.length < 2) d = "0" + d;
    return y + "-" + m + "-" + d;
  }

  function isNonGroceryNoise(name) {
    var s = String(name || "").toLowerCase().trim();
    if (!s) return true;
    for (var i = 0; i < NON_GROCERY_NOISE.length; i++) {
      if (s === NON_GROCERY_NOISE[i] || s.indexOf(NON_GROCERY_NOISE[i]) !== -1) {
        return true;
      }
    }
    return false;
  }

  function normalizeDraftItem(rawItem, model) {
    var m = model || getModel();
    var fp = getFoodPriors();
    var name = String((rawItem && rawItem.name) || "").trim();
    var rawNameStr = (rawItem && typeof rawItem.rawName === "string" && rawItem.rawName.trim())
      ? rawItem.rawName.trim()
      : null;
    var priceNum = Number(rawItem && rawItem.price);
    var cycleNum = Number(rawItem && rawItem.cycleDays);

    var sanitizedPkg = (fp && typeof fp.sanitizeQuantityAndSize === "function")
      ? fp.sanitizeQuantityAndSize(rawItem && rawItem.quantity, rawItem && rawItem.sizeValue, rawItem && rawItem.sizeUnit, rawNameStr || name)
      : { quantity: rawItem && rawItem.quantity, sizeValue: rawItem && rawItem.sizeValue, sizeUnit: rawItem && rawItem.sizeUnit };

    var pkg = (m && typeof m.normalizePackageSize === "function")
      ? m.normalizePackageSize(sanitizedPkg.quantity, sanitizedPkg.sizeValue, sanitizedPkg.sizeUnit)
      : { quantity: Math.max(1, Number(sanitizedPkg.quantity) || 1), sizeValue: null, sizeUnit: null };

    var rawCategory = (rawItem && typeof rawItem.categoryCode === "string" && rawItem.categoryCode.trim())
      ? rawItem.categoryCode.trim().toLowerCase()
      : null;
    var rawTier = (rawItem && typeof rawItem.stapleTier === "string")
      ? rawItem.stapleTier.trim().toLowerCase()
      : "";
    var validTier = (rawTier === "core_staple" || rawTier === "regular" || rawTier === "specialty") ? rawTier : null;

    var prior = (m && typeof m.resolveFoodPrior === "function")
      ? m.resolveFoodPrior({
          name: name,
          categoryCode: rawCategory,
          stapleTier: validTier,
          rawCycleDays: (isFinite(cycleNum) && cycleNum >= 1) ? Math.round(cycleNum) : null
        })
      : null;

    var inferredCycle = prior
      ? prior.baseCycleDays
      : ((m && typeof m.inferCycleDaysByName === "function") ? m.inferCycleDaysByName(name) : 10);

    var rawStorage = rawItem && typeof rawItem.storageLocation === "string" ? rawItem.storageLocation : "";
    var storageLoc = (rawStorage === "fridge" || rawStorage === "freezer" || rawStorage === "pantry")
      ? rawStorage
      : (prior ? prior.defaultStorage : "fridge");

    var matchedIdStr = (rawItem && typeof rawItem.matchedItemId === "string" && rawItem.matchedItemId.trim())
      ? rawItem.matchedItemId.trim()
      : null;

    return {
      id: (rawItem && typeof rawItem.id === "string") ? rawItem.id : "",
      name: name,
      rawName: rawNameStr,
      matchedItemId: matchedIdStr,
      matchedItemName: (rawItem && typeof rawItem.matchedItemName === "string" && rawItem.matchedItemName.trim()) ? rawItem.matchedItemName.trim() : null,
      matchType: (rawItem && typeof rawItem.matchType === "string") ? rawItem.matchType : "none",
      userMatched: Boolean(rawItem && rawItem.userMatched),
      userRestoredFood: Boolean(rawItem && rawItem.userRestoredFood),
      skipAutoMatch: Boolean(rawItem && rawItem.skipAutoMatch),
      suggestedMatchId: (rawItem && typeof rawItem.suggestedMatchId === "string" && rawItem.suggestedMatchId.trim()) ? rawItem.suggestedMatchId.trim() : null,
      suggestedMatchName: (rawItem && typeof rawItem.suggestedMatchName === "string" && rawItem.suggestedMatchName.trim()) ? rawItem.suggestedMatchName.trim() : null,
      price: (isFinite(priceNum) && priceNum > 0) ? Math.round(priceNum * 100) / 100 : 4.50,
      quantity: pkg.quantity,
      sizeValue: pkg.sizeValue,
      sizeUnit: pkg.sizeUnit,
      categoryCode: prior ? prior.categoryCode : rawCategory,
      stapleTier: prior && prior.stapleTier ? prior.stapleTier : validTier,
      storageLocation: storageLoc,
      cycleDays: (isFinite(cycleNum) && cycleNum >= 1) ? Math.round(cycleNum) : inferredCycle,
      cycleDaysManual: Boolean(rawItem && rawItem.cycleDaysManual)
    };
  }

  function normalizeExcludedNonFoodEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    var rawName = typeof entry.rawName === "string" ? entry.rawName.trim().slice(0, 160) : "";
    var name = typeof entry.name === "string" ? entry.name.trim().slice(0, 120) : "";
    var display = name || rawName;
    if (!display) return null;
    var priceNum = Number(entry.price);
    var reason = (typeof entry.reason === "string" && entry.reason.trim())
      ? entry.reason.trim().slice(0, 80)
      : "비식품(생활·기타용품)";
    return {
      rawName: rawName || display,
      name: display,
      price: (isFinite(priceNum) && priceNum >= 0) ? Math.round(priceNum * 100) / 100 : 0,
      reason: reason
    };
  }

  function createDraftFromOcr(rawDraft, todayIso, matchContext) {
    var model = getModel();
    var foodPriors = getFoodPriors();
    var refToday = (typeof todayIso === "string" && ISO_DATE_RE.test(todayIso)) ? todayIso : getTodayIso();
    var src = rawDraft || {};
    var resolvedStoreName = String(src.storeName || "마트").trim() || "마트";
    var rawItems = Array.isArray(src.items) ? src.items : [];
    var cleaned = [];
    var excludedNonFood = [];
    var seenExcluded = {};

    var rawExcluded = Array.isArray(src.excludedNonFood) ? src.excludedNonFood : [];
    for (var exi = 0; exi < rawExcluded.length; exi++) {
      var normEx = normalizeExcludedNonFoodEntry(rawExcluded[exi]);
      if (!normEx) continue;
      var exKey = (normEx.rawName || normEx.name).toLowerCase();
      if (!seenExcluded[exKey]) {
        seenExcluded[exKey] = true;
        excludedNonFood.push(normEx);
      }
    }

    for (var i = 0; i < rawItems.length; i++) {
      var it = rawItems[i];
      if (!it || typeof it.name !== "string" || !it.name.trim() || isNonGroceryNoise(it.name)) continue;
      if (!it.userRestoredFood && !src.editingReceiptId && foodPriors && typeof foodPriors.detectNonFoodItem === "function") {
        var nf = foodPriors.detectNonFoodItem(it.name, it.rawName);
        if (nf && nf.isNonFood) {
          var nfEntry = normalizeExcludedNonFoodEntry({
            rawName: it.rawName || it.name,
            name: it.name,
            price: it.price,
            reason: nf.reason || "비식품(생활·기타용품)"
          });
          if (nfEntry) {
            var nfKey = (nfEntry.rawName || nfEntry.name).toLowerCase();
            if (!seenExcluded[nfKey]) {
              seenExcluded[nfKey] = true;
              excludedNonFood.push(nfEntry);
            }
          }
          continue;
        }
      }
      cleaned.push(normalizeDraftItem(it, model));
    }

    // 신규 영수증 스테이징 시 기존 인벤토리/영수증 별칭 이력과 자동 매칭 및 애매 후보 제안 수행
    var ctx = matchContext || {};
    var existingItems = Array.isArray(ctx.existingItems) ? ctx.existingItems : [];
    if (!src.editingReceiptId && existingItems.length > 0 && foodPriors && typeof foodPriors.findMatchingInventoryItem === "function") {
      var aliasMap = (typeof foodPriors.buildAliasMapFromReceipts === "function")
        ? foodPriors.buildAliasMapFromReceipts(Array.isArray(ctx.receipts) ? ctx.receipts : [], existingItems)
        : null;
      for (var c = 0; c < cleaned.length; c++) {
        var line = cleaned[c];
        if (line.skipAutoMatch) continue;
        var matchRes = foodPriors.findMatchingInventoryItem(line, existingItems, {
          storeName: resolvedStoreName,
          aliasMap: aliasMap,
          explicitUserSelection: Boolean(line.userMatched)
        });
        if (matchRes && matchRes.matchedItem) {
          line.id = matchRes.matchedItem.id;
          line.matchedItemId = matchRes.matchedItem.id;
          line.matchedItemName = matchRes.matchedItem.name;
          line.matchType = matchRes.matchType || "norm_key";
          line.suggestedMatchId = null;
          line.suggestedMatchName = null;
        } else if (matchRes && matchRes.suggestedItem) {
          line.matchedItemId = null;
          line.matchedItemName = null;
          line.matchType = "suggested";
          line.suggestedMatchId = matchRes.suggestedItem.id;
          line.suggestedMatchName = matchRes.suggestedItem.name;
        } else {
          line.matchedItemId = null;
          line.matchedItemName = null;
          line.matchType = "none";
          line.suggestedMatchId = null;
          line.suggestedMatchName = null;
        }
      }
    }

    if (cleaned.length === 0) {
      cleaned.push({
        id: "",
        name: "",
        rawName: null,
        matchedItemId: null,
        matchedItemName: null,
        matchType: "none",
        userMatched: false,
        skipAutoMatch: false,
        suggestedMatchId: null,
        suggestedMatchName: null,
        price: 4.50,
        quantity: 1,
        sizeValue: null,
        sizeUnit: null,
        cycleDays: 7,
        cycleDaysManual: false
      });
    }

    var pDate = (typeof src.purchaseDate === "string" && ISO_DATE_RE.test(src.purchaseDate.trim()))
      ? src.purchaseDate.trim()
      : refToday;

    return {
      editingReceiptId: src.editingReceiptId || null,
      imagePath: (typeof src.imagePath === "string" && src.imagePath.trim()) ? src.imagePath.trim() : null,
      storeName: resolvedStoreName,
      purchaseDate: pDate,
      note: String(src.note || ""),
      needsApiKeyRetry: Boolean(src.needsApiKeyRetry),
      excludedNonFood: excludedNonFood,
      nonFoodWarningDismissed: Boolean(src.nonFoodWarningDismissed),
      items: cleaned
    };
  }

  // 브라우저 전용 이미지 압축 헬퍼 (Promise 반환)
  // 한 사진에 여러 영수증이 나란히 찍힐 수 있으므로 최대 해상도를 2048px로 유지한다.
  function compressImageFile(file, options) {
    var opts = options || {};
    var maxDim = opts.maxDim || 2048;
    var quality = opts.quality || 0.88;

    return new Promise(function (resolve, reject) {
      if (typeof FileReader === "undefined" || typeof Image === "undefined" || typeof document === "undefined") {
        reject(new Error("Browser image compression API unavailable"));
        return;
      }
      var reader = new FileReader();
      reader.onload = function (e) {
        var img = new Image();
        img.onload = function () {
          var w = img.width;
          var h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w > h) {
              h = Math.round(h * (maxDim / w));
              w = maxDim;
            } else {
              w = Math.round(w * (maxDim / h));
              h = maxDim;
            }
          }
          var canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          var ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          var dataUrl = canvas.toDataURL("image/jpeg", quality);
          var base64Data = dataUrl.split(",")[1];
          resolve({ base64: base64Data, mimeType: "image/jpeg" });
        };
        img.onerror = function () { reject(new Error("이미지 로드 실패")); };
        img.src = e.target.result;
      };
      reader.onerror = function () { reject(new Error("파일 읽기 실패")); };
      reader.readAsDataURL(file);
    });
  }

  // 비동기/백그라운드 OCR 파싱 서비스 (DOM 접근 없음)
  function parseReceiptFromBase64(options) {
    var opts = options || {};
    var apiClient = opts.apiClient || (typeof window !== "undefined" ? window.NuvoriAPI : null);
    var todayIso = (typeof opts.todayIso === "string" && ISO_DATE_RE.test(opts.todayIso)) ? opts.todayIso : getTodayIso();

    if (!apiClient || typeof apiClient.parseReceipt !== "function") {
      var noApiDraft = createDraftFromOcr({
        storeName: "마트",
        purchaseDate: todayIso,
        note: "⚠️ 영수증 파서 연결에 실패했습니다. 품목을 직접 입력해 등록하세요.",
        items: []
      }, todayIso);
      return Promise.resolve({
        ok: false,
        status: "error",
        receiptCount: 0,
        errorMessage: "API 클라이언트가 로드되지 않았습니다.",
        needsApiKeyRetry: false,
        draft: noApiDraft,
        drafts: [noApiDraft]
      });
    }

    var existingItemsForOcr = Array.isArray(opts.existingItems)
      ? opts.existingItems.map(function (it) {
          return {
            id: String((it && it.id) || "").trim(),
            name: String((it && it.name) || "").trim(),
            categoryCode: (it && typeof it.categoryCode === "string" && it.categoryCode.trim()) ? it.categoryCode.trim() : null
          };
        }).filter(function (it) { return Boolean(it.id && it.name); })
      : [];

    return apiClient.parseReceipt({
      imageBase64: opts.imageBase64,
      mimeType: opts.mimeType || "image/jpeg",
      existingNames: Array.isArray(opts.existingNames) ? opts.existingNames : [],
      existingItems: existingItemsForOcr,
      todayIso: todayIso
    }).then(function (parsed) {
      var rawReceipts = [];
      if (parsed && parsed.isValidGroceryReceipt !== false) {
        if (Array.isArray(parsed.receipts) && parsed.receipts.length > 0) {
          rawReceipts = parsed.receipts;
        } else if (Array.isArray(parsed.items) && parsed.items.length > 0) {
          rawReceipts = [{
            storeName: parsed.storeName || "마트",
            purchaseDate: parsed.purchaseDate || todayIso,
            items: parsed.items,
            excludedNonFood: Array.isArray(parsed.excludedNonFood) ? parsed.excludedNonFood : []
          }];
        }
      }

      var matchCtx = {
        existingItems: Array.isArray(opts.existingItems) ? opts.existingItems : [],
        receipts: Array.isArray(opts.receipts) ? opts.receipts : []
      };
      var validDrafts = [];
      var totalItemCount = 0;
      var totalExcludedNonFoodCount = 0;
      var droppedExcludedNonFood = Array.isArray(parsed && parsed.excludedNonFood)
        ? parsed.excludedNonFood.slice()
        : [];

      for (var r = 0; r < rawReceipts.length; r++) {
        var rc = rawReceipts[r];
        if (!rc || !Array.isArray(rc.items) || rc.items.length === 0) continue;
        // 비식품 노이즈만 있는 영수증은 제외
        var hasValidLine = rc.items.some(function (it) {
          return it && typeof it.name === "string" && it.name.trim() && !isNonGroceryNoise(it.name);
        });
        if (!hasValidLine) continue;
        var built = createDraftFromOcr({
          storeName: rc.storeName || "마트",
          purchaseDate: rc.purchaseDate || todayIso,
          items: rc.items,
          excludedNonFood: Array.isArray(rc.excludedNonFood) ? rc.excludedNonFood : []
        }, todayIso, matchCtx);
        // 모든 항목이 비식품 필터에 걸려 비어 있는 영수증이면 제외 목록만 취합한다.
        var hasRealFoodRow = built.items.some(function (x) { return x && x.name && x.name.trim(); });
        if (!hasRealFoodRow) {
          if (Array.isArray(built.excludedNonFood)) {
            for (var bx = 0; bx < built.excludedNonFood.length; bx++) {
              droppedExcludedNonFood.push(built.excludedNonFood[bx]);
            }
          }
          continue;
        }
        validDrafts.push(built);
        totalItemCount += built.items.length;
        totalExcludedNonFoodCount += Array.isArray(built.excludedNonFood) ? built.excludedNonFood.length : 0;
      }

      if (validDrafts.length === 0) {
        var reasonMsg = (parsed && parsed.reason)
          ? parsed.reason
          : (droppedExcludedNonFood.length > 0
              ? "먹는 식재료가 아닌 비식품만 인식되어 제외했어요."
              : "식료품 영수증이 아니거나 식재료 항목을 찾을 수 없습니다.");
        var invalidDraft = createDraftFromOcr({
          storeName: (parsed && parsed.storeName) || "마트",
          purchaseDate: (parsed && parsed.purchaseDate) || todayIso,
          note: "⚠️ AI 판별 메모: " + reasonMsg + " — 직접 품목을 입력하거나 [✕ 닫기]를 눌러 취소하세요.",
          excludedNonFood: droppedExcludedNonFood,
          items: []
        }, todayIso);
        return {
          ok: false,
          status: "invalid_receipt",
          receiptCount: 0,
          excludedNonFoodCount: invalidDraft.excludedNonFood.length,
          reason: reasonMsg,
          needsApiKeyRetry: false,
          draft: invalidDraft,
          drafts: [invalidDraft]
        };
      }

      return {
        ok: true,
        status: "parsed",
        receiptCount: validDrafts.length,
        itemCount: totalItemCount,
        excludedNonFoodCount: totalExcludedNonFoodCount,
        draft: validDrafts[0],
        drafts: validDrafts
      };
    }).catch(function (errObj) {
      var errMsg = (errObj && errObj.message) ? errObj.message : "서버 연결 실패";
      var isKeyInvalid = errMsg.indexOf("API key not valid") !== -1 || errMsg.indexOf("GEMINI_API_KEY") !== -1;
      var errDraft = createDraftFromOcr({
        storeName: "마트",
        purchaseDate: todayIso,
        needsApiKeyRetry: isKeyInvalid,
        note: isKeyInvalid
          ? "⚠️ 현재 Netlify 환경변수(GEMINI_API_KEY)가 유효하지 않습니다('API key not valid'). Netlify 환경변수에 유효한 키를 설정한 뒤 [🔄 사진 다시 파싱]을 누르거나, 품목을 직접 입력해 등록하세요."
          : ("⚠️ 영수증 자동 파싱 중 오류(" + errMsg + ")가 발생했습니다. [🔄 사진 다시 파싱]을 누르거나 품목을 직접 입력해 등록하세요."),
        items: []
      }, todayIso);
      return {
        ok: false,
        status: "error",
        receiptCount: 0,
        errorMessage: errMsg,
        needsApiKeyRetry: isKeyInvalid,
        draft: errDraft,
        drafts: [errDraft]
      };
    });
  }

  function parseReceiptFile(file, options) {
    var opts = options || {};
    var todayIso = (typeof opts.todayIso === "string" && ISO_DATE_RE.test(opts.todayIso)) ? opts.todayIso : getTodayIso();
    return compressImageFile(file, opts).then(function (compressed) {
      return parseReceiptFromBase64({
        imageBase64: compressed.base64,
        mimeType: compressed.mimeType,
        existingNames: opts.existingNames,
        existingItems: opts.existingItems,
        receipts: opts.receipts,
        todayIso: todayIso,
        apiClient: opts.apiClient
      }).then(function (result) {
        result.base64Jpeg = compressed.base64;
        return result;
      });
    }).catch(function () {
      var imgErrDraft = createDraftFromOcr({
        storeName: "마트",
        purchaseDate: todayIso,
        note: "⚠️ 이미지 읽기에 실패하여 직접 입력/수정 모드로 열렸습니다.",
        items: []
      }, todayIso);
      return {
        ok: false,
        status: "image_error",
        receiptCount: 0,
        errorMessage: "이미지 읽기 실패",
        needsApiKeyRetry: false,
        base64Jpeg: "",
        draft: imgErrDraft,
        drafts: [imgErrDraft]
      };
    });
  }

  function buildUsedItemIdMap(items) {
    var used = {};
    var list = Array.isArray(items) ? items : [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id) used[list[i].id] = true;
    }
    return used;
  }

  function generateUniqueItemId(preferredId, usedIds, nowMs, seq) {
    if (preferredId && !usedIds[preferredId]) {
      usedIds[preferredId] = true;
      return preferredId;
    }
    var suffix = seq || 0;
    var cand = "custom_" + nowMs + "_" + suffix;
    while (usedIds[cand]) {
      suffix++;
      cand = "custom_" + nowMs + "_" + suffix;
    }
    usedIds[cand] = true;
    return cand;
  }

  function receiptReferencesItem(receipt, item) {
    if (!receipt || !item) return false;
    if (Array.isArray(receipt.addedItemIds) && item.id && receipt.addedItemIds.indexOf(item.id) !== -1) {
      return true;
    }
    if (receipt.prevItemMap && item.id && Object.prototype.hasOwnProperty.call(receipt.prevItemMap, item.id)) {
      return true;
    }
    var lines = Array.isArray(receipt.items) ? receipt.items : [];
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (!ln) continue;
      if ((ln.id && item.id && ln.id === item.id) || (ln.name && ln.name === item.name)) {
        return true;
      }
    }
    return false;
  }

  function snapshotItemUserPrefs(items, foodPriors) {
    var byId = {};
    var byNormKey = {};
    var list = Array.isArray(items) ? items : [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it) continue;
      var entry = {
        stapleOverride: (it.stapleOverride === "staple" || it.stapleOverride === "occasional") ? it.stapleOverride : null,
        dismissed: Boolean(it.dismissed),
        manualNeedToBuy: Boolean(it.manualNeedToBuy),
        checkedForOrder: it.checkedForOrder !== false,
        lastPurchaseDate: typeof it.lastPurchaseDate === "string" ? it.lastPurchaseDate : ""
      };
      if (it.id) byId[it.id] = entry;
      var nk = (foodPriors && typeof foodPriors.computeNormalizationKey === "function")
        ? foodPriors.computeNormalizationKey(it.name)
        : String(it.name || "").toLowerCase().replace(/\s+/g, "");
      if (nk && !byNormKey[nk]) byNormKey[nk] = entry;
    }
    return { byId: byId, byNormKey: byNormKey };
  }

  function restoreItemUserPrefs(items, prefs, foodPriors) {
    if (!prefs) return;
    var list = Array.isArray(items) ? items : [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it) continue;
      var nk = (foodPriors && typeof foodPriors.computeNormalizationKey === "function")
        ? foodPriors.computeNormalizationKey(it.name)
        : String(it.name || "").toLowerCase().replace(/\s+/g, "");
      var p = (it.id && prefs.byId[it.id]) || (nk && prefs.byNormKey[nk]) || null;
      if (!p) continue;
      if (p.stapleOverride) {
        it.stapleOverride = p.stapleOverride;
      }
      // 구매일이 더 최신으로 갱신되지 않은 기존 품목은 숨김/수동장보기/체크 상태를 유지한다.
      if (!p.lastPurchaseDate || !it.lastPurchaseDate || it.lastPurchaseDate <= p.lastPurchaseDate) {
        if (p.dismissed) it.dismissed = true;
        if (p.manualNeedToBuy) it.manualNeedToBuy = true;
        if (p.checkedForOrder === false) it.checkedForOrder = false;
      }
    }
  }

  function extractStandaloneBaseItems(allItems, allReceipts, excludedReceiptId) {
    var items = Array.isArray(allItems) ? allItems : [];
    var receipts = Array.isArray(allReceipts) ? allReceipts : [];
    var baseItems = [];
    var seenIds = {};

    // 어떤 영수증에도 속하지 않는 수동 추가 품목은 그대로 보존한다.
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it) continue;
      var referenced = false;
      for (var r = 0; r < receipts.length; r++) {
        if (receiptReferencesItem(receipts[r], it)) {
          referenced = true;
          break;
        }
      }
      if (!referenced) {
        baseItems.push(deepClone(it));
        if (it.id) seenIds[it.id] = true;
      }
    }

    // 어떤 영수증도 새로 생성(addedItemIds)하지 않았으나 prevItemMap에 스냅샷이 있는 기존 단독 품목 복원
    var createdByAny = {};
    for (var cr = 0; cr < receipts.length; cr++) {
      var rec = receipts[cr];
      if (!rec || rec.id === excludedReceiptId) continue;
      var added = Array.isArray(rec.addedItemIds) ? rec.addedItemIds : [];
      for (var a = 0; a < added.length; a++) {
        createdByAny[added[a]] = true;
      }
    }
    var targetRcpt = null;
    for (var tr = 0; tr < receipts.length; tr++) {
      if (receipts[tr] && receipts[tr].id === excludedReceiptId) {
        targetRcpt = receipts[tr];
        break;
      }
    }
    if (targetRcpt && targetRcpt.prevItemMap && typeof targetRcpt.prevItemMap === "object") {
      var prevKeys = Object.keys(targetRcpt.prevItemMap);
      for (var pk = 0; pk < prevKeys.length; pk++) {
        var pid = prevKeys[pk];
        if (createdByAny[pid] || seenIds[pid]) continue;
        // 다른 어떤 영수증의 addedItemIds에도 없다면 영수증 이전부터 존재하던 단독 품목이다.
        var snap = targetRcpt.prevItemMap[pid];
        var createdByTarget = Array.isArray(targetRcpt.addedItemIds) && targetRcpt.addedItemIds.indexOf(pid) !== -1;
        if (snap && !createdByTarget) {
          var referencedByOther = false;
          for (var or = 0; or < receipts.length; or++) {
            if (!receipts[or] || receipts[or].id === excludedReceiptId) continue;
            if (receiptReferencesItem(receipts[or], snap)) {
              referencedByOther = true;
              break;
            }
          }
          if (!referencedByOther) {
            baseItems.push(deepClone(snap));
            seenIds[pid] = true;
          }
        }
      }
    }

    return baseItems;
  }

  function applyReceiptToWorkingState(workingItems, workingReceipts, spec, ctx) {
    var model = ctx.model;
    var storeLib = ctx.storeLib;
    var foodPriors = ctx.foodPriors;
    var todayIso = ctx.todayIso;
    var dayOffset = ctx.dayOffset;
    var nowMs = ctx.nowMs;
    var usedIds = ctx.usedIds || buildUsedItemIdMap(workingItems);

    var storeName = String((spec && spec.storeName) || "마트").trim() || "마트";
    var purchaseDate = (spec && typeof spec.purchaseDate === "string" && ISO_DATE_RE.test(spec.purchaseDate.trim()))
      ? spec.purchaseDate.trim()
      : todayIso;
    var daysAgo = (model && typeof model.daysBetweenIso === "function")
      ? model.daysBetweenIso(purchaseDate, todayIso)
      : 0;
    var computedBoughtDay = dayOffset - daysAgo;

    var aliasMap = (foodPriors && typeof foodPriors.buildAliasMapFromReceipts === "function")
      ? foodPriors.buildAliasMapFromReceipts(workingReceipts, workingItems)
      : null;

    var addedItemIds = [];
    var prevItemMap = {};
    var committedReceiptItems = [];
    var appliedThisReceiptById = {};
    var lines = Array.isArray(spec.items) ? spec.items : [];

    for (var i = 0; i < lines.length; i++) {
      var n = lines[i];
      var found = null;
      if (!n.skipAutoMatch) {
        if (foodPriors && typeof foodPriors.findMatchingInventoryItem === "function") {
          var matchRes = foodPriors.findMatchingInventoryItem(n, workingItems, {
            storeName: storeName,
            aliasMap: aliasMap,
            explicitUserSelection: Boolean(n.userMatched)
          });
          found = matchRes && matchRes.matchedItem ? matchRes.matchedItem : null;
        } else {
          for (var j = 0; j < workingItems.length; j++) {
            if ((n.id && workingItems[j].id === n.id) || workingItems[j].name === n.name) {
              found = workingItems[j];
              break;
            }
          }
        }
      }

      var pkg = (model && typeof model.normalizePackageSize === "function")
        ? model.normalizePackageSize(n.quantity, n.sizeValue, n.sizeUnit)
        : { quantity: n.quantity || 1, sizeValue: n.sizeValue, sizeUnit: n.sizeUnit, group: null, unitAmount: null, totalAmount: null };

      var resolvedItemId = "";
      var resolvedDisplayName = n.name;

      if (found) {
        resolvedItemId = found.id;
        resolvedDisplayName = found.name;

        var isSameReceiptDup = Boolean(appliedThisReceiptById[found.id]);
        var isSameDayRepeat = !isSameReceiptDup && Boolean(found.lastPurchaseDate && found.lastPurchaseDate === purchaseDate);

        if (isSameReceiptDup) {
          // 같은 영수증에 동일 품목이 2줄 이상 찍힌 경우(예: 4LB 사과 2봉, 계란 2판) 덮어쓰지 않고 수량·금액 합산
          var sameSizeShape = (found.sizeUnit || null) === (pkg.sizeUnit || null) &&
            (found.sizeValue === pkg.sizeValue || (found.sizeValue === null && pkg.sizeValue === null));
          if (sameSizeShape) {
            found.quantity = (Number(found.quantity) || 1) + (Number(pkg.quantity) || 1);
          } else {
            var curPkg = (model && typeof model.normalizePackageSize === "function")
              ? model.normalizePackageSize(found.quantity, found.sizeValue, found.sizeUnit)
              : null;
            if (curPkg && pkg.group && curPkg.group === pkg.group && curPkg.totalAmount !== null && pkg.totalAmount !== null) {
              var combinedAmt = curPkg.totalAmount + pkg.totalAmount;
              found.quantity = 1;
              if (pkg.group === "weight_g") {
                found.sizeValue = Math.round(combinedAmt * 100) / 100;
                found.sizeUnit = "g";
              } else if (pkg.group === "volume_ml") {
                found.sizeValue = Math.round(combinedAmt * 100) / 100;
                found.sizeUnit = "ml";
              } else {
                found.sizeValue = Math.round(combinedAmt * 100) / 100;
                found.sizeUnit = "ea";
              }
            } else {
              found.quantity = (Number(found.quantity) || 1) + (Number(pkg.quantity) || 1);
            }
          }
          found.price = Math.round(((Number(found.price) || 0) + (Number(n.price) || 0)) * 100) / 100;
        } else {
          if (!prevItemMap[found.id]) {
            prevItemMap[found.id] = deepClone(found);
          }

          // 실제 경과 간격 계산 (절대일 우선, 없으면 boughtDay 차)
          var interval;
          if (model && typeof model.daysBetweenIso === "function" && found.lastPurchaseDate && ISO_DATE_RE.test(found.lastPurchaseDate)) {
            interval = Math.abs(model.daysBetweenIso(found.lastPurchaseDate, purchaseDate));
          } else {
            interval = Math.abs(computedBoughtDay - (Number(found.boughtDay) || 0));
          }

          var prevScale = (model && typeof model.computePackageScale === "function")
            ? model.computePackageScale(found).scale
            : 1.0;

          // 사용자가 수동 수정한 소비주기만 직접 덮어쓰기.
          // 같은 날 다른 마트 재구매(interval === 0)는 소비 간격이 아니므로 EB 갱신을 건너뛴다.
          if (n.cycleDaysManual && n.cycleDays >= 1) {
            found.cycleDays = n.cycleDays;
            found.cycleDaysManual = true;
          } else if (!isSameDayRepeat && model && typeof model.updateCycleDaysForPurchase === "function") {
            found.cycleDays = model.updateCycleDaysForPurchase(found.cycleDays, interval, prevScale);
            found.cycleDaysManual = false;
          } else if (!isSameDayRepeat && model && typeof model.updateCycleDays === "function") {
            found.cycleDays = Math.round(model.updateCycleDays(found.cycleDays, interval));
          }

          if (isSameDayRepeat && (found.sizeUnit || null) === (pkg.sizeUnit || null) && found.sizeValue === pkg.sizeValue) {
            found.quantity = (Number(found.quantity) || 1) + (Number(pkg.quantity) || 1);
            found.price = Math.round(((Number(found.price) || 0) + (Number(n.price) || 0)) * 100) / 100;
          } else {
            found.quantity = pkg.quantity;
            found.sizeValue = pkg.sizeValue;
            found.sizeUnit = pkg.sizeUnit;
            found.price = n.price;
          }
          if (n.categoryCode && (!found.categoryCode || found.categoryCode === "other_grocery")) {
            found.categoryCode = n.categoryCode;
          }
          if (n.stapleTier && !found.stapleTier) {
            found.stapleTier = n.stapleTier;
          }
          if (!found.baselineSizeAmount || !found.baselineSizeGroup || (found.baselineSizeGroup === "count" && found.baselineSizeAmount <= 1)) {
            var foundPrior = (model && typeof model.resolveFoodPrior === "function")
              ? model.resolveFoodPrior({ name: found.name, categoryCode: found.categoryCode || n.categoryCode })
              : null;
            if (
              foundPrior && foundPrior.baselineSizeAmount && foundPrior.baselineSizeGroup &&
              (!pkg.group || pkg.group === foundPrior.baselineSizeGroup)
            ) {
              found.baselineSizeAmount = foundPrior.baselineSizeAmount;
              found.baselineSizeGroup = foundPrior.baselineSizeGroup;
            } else if (pkg.group && pkg.unitAmount !== null) {
              // 바나나 낱개(1ea × 7)처럼 1개 단가 라인이 baseline=1ea로 고정되는 왜곡 방지
              var isLooseSingleCount = pkg.group === "count" && pkg.unitAmount <= 1 && pkg.quantity > 1;
              found.baselineSizeAmount = isLooseSingleCount ? Math.max(4, pkg.quantity) : pkg.unitAmount;
              found.baselineSizeGroup = pkg.group;
            }
          }
          found.boughtDay = computedBoughtDay;
          found.lastStore = storeName;
          found.lastPurchaseDate = purchaseDate;
          found.manualNeedToBuy = false;
          found.isManuallyAdded = false;
          found.checkedForOrder = true;
          found.dismissed = false;
          appliedThisReceiptById[found.id] = true;
        }
      } else {
        // 기존 workingItems와 절대 충돌하지 않는 고유 client_item_key 생성 (Supabase 23505 방지)
        var newId = generateUniqueItemId(n.id, usedIds, nowMs, i);
        resolvedItemId = newId;
        resolvedDisplayName = n.name;
        addedItemIds.push(newId);
        appliedThisReceiptById[newId] = true;
        var thumbKey = (storeLib && typeof storeLib.inferThumbKey === "function")
          ? storeLib.inferThumbKey(n.name)
          : "default_item";
        var itemPrior = (model && typeof model.resolveFoodPrior === "function")
          ? model.resolveFoodPrior({ name: n.name, categoryCode: n.categoryCode, rawCycleDays: n.cycleDays })
          : null;
        // 고정 표준 유닛 우선: 카테고리 표준 패키지(예: 우유 1000ml, 꼬들무 250g)가 있고
        // 단위군이 일치(또는 중량 미표기)하면 첫 구매 크기로 덮어쓰지 않고 표준 유닛에 고정한다.
        var useCategoryBaseline = Boolean(
          itemPrior && itemPrior.baselineSizeAmount && itemPrior.baselineSizeGroup &&
          (!pkg.group || pkg.group === itemPrior.baselineSizeGroup)
        );
        var isNewLooseSingleCount = pkg.group === "count" && pkg.unitAmount !== null && pkg.unitAmount <= 1 && pkg.quantity > 1;
        var resolvedBaseAmt = useCategoryBaseline
          ? itemPrior.baselineSizeAmount
          : ((pkg.group && pkg.unitAmount !== null)
              ? (isNewLooseSingleCount ? Math.max(4, pkg.quantity) : pkg.unitAmount)
              : null);
        var resolvedBaseGrp = useCategoryBaseline
          ? itemPrior.baselineSizeGroup
          : ((pkg.group && pkg.unitAmount !== null) ? pkg.group : null);
        workingItems.unshift({
          id: newId,
          remoteId: null,
          thumbKey: thumbKey,
          name: n.name,
          price: n.price,
          lastStore: storeName,
          lastPurchaseDate: purchaseDate,
          quantity: pkg.quantity,
          sizeValue: pkg.sizeValue,
          sizeUnit: pkg.sizeUnit,
          baselineSizeAmount: resolvedBaseAmt,
          baselineSizeGroup: resolvedBaseGrp,
          categoryCode: n.categoryCode || (itemPrior ? itemPrior.categoryCode : null),
          stapleTier: n.stapleTier || (itemPrior ? itemPrior.stapleTier : null),
          stapleOverride: null,
          cycleDays: n.cycleDays || (itemPrior ? itemPrior.baseCycleDays : ((model && model.inferCycleDaysByName) ? model.inferCycleDaysByName(n.name) : 10)),
          cycleDaysManual: Boolean(n.cycleDaysManual),
          storageLocation: n.storageLocation || (itemPrior ? itemPrior.defaultStorage : "fridge"),
          boughtDay: computedBoughtDay,
          manualNeedToBuy: false,
          isManuallyAdded: false,
          checkedForOrder: true,
          dismissed: false
        });
      }

      var lineOut = {
        id: resolvedItemId,
        name: resolvedDisplayName,
        rawName: n.rawName || n.name,
        price: n.price,
        quantity: pkg.quantity,
        sizeValue: pkg.sizeValue,
        sizeUnit: pkg.sizeUnit,
        categoryCode: n.categoryCode || (found ? found.categoryCode : null) || null,
        cycleDays: n.cycleDays,
        cycleDaysManual: Boolean(n.cycleDaysManual)
      };
      if (n.skipAutoMatch) lineOut.skipAutoMatch = true;
      committedReceiptItems.push(lineOut);
    }

    var newReceipt = {
      id: (spec && spec.id) ? spec.id : ("rcpt_" + nowMs),
      remoteId: null,
      storeName: storeName,
      purchaseDate: purchaseDate,
      imagePath: (spec && typeof spec.imagePath === "string" && spec.imagePath.trim()) ? spec.imagePath.trim() : null,
      addedItemIds: addedItemIds,
      prevItemMap: prevItemMap,
      items: committedReceiptItems
    };
    workingReceipts.unshift(newReceipt);
    return newReceipt;
  }

  function sanitizeEditedDraftItems(validItems, oldReceipt, oldItems, foodPriors, model) {
    var oldItemById = {};
    var iList = Array.isArray(oldItems) ? oldItems : [];
    for (var i = 0; i < iList.length; i++) {
      if (iList[i] && iList[i].id) oldItemById[iList[i].id] = iList[i];
    }
    var oldLineById = {};
    var oldLines = (oldReceipt && Array.isArray(oldReceipt.items)) ? oldReceipt.items : [];
    for (var j = 0; j < oldLines.length; j++) {
      if (oldLines[j] && oldLines[j].id) oldLineById[oldLines[j].id] = oldLines[j];
    }

    for (var k = 0; k < validItems.length; k++) {
      var n = validItems[k];
      if (!n || !n.id) continue;
      var refObj = oldItemById[n.id] || oldLineById[n.id] || null;
      var refName = refObj && refObj.name ? String(refObj.name).trim() : "";
      if (!refName) continue;

      var normNew = (foodPriors && typeof foodPriors.computeNormalizationKey === "function")
        ? foodPriors.computeNormalizationKey(n.name)
        : n.name.toLowerCase().replace(/\s+/g, "");
      var normRef = (foodPriors && typeof foodPriors.computeNormalizationKey === "function")
        ? foodPriors.computeNormalizationKey(refName)
        : refName.toLowerCase().replace(/\s+/g, "");
      var hasConflict = (foodPriors && typeof foodPriors.hasVariantConflict === "function")
        ? foodPriors.hasVariantConflict(n.name, refName)
        : false;

      // 사용자가 기존 영수증 수정 중 품목명을 다른 품목으로 고친 경우,
      // 예전 item.id·categoryCode를 비워 새 품목으로 정확히 재매칭/생성한다.
      if ((normNew && normRef && normNew !== normRef) || hasConflict) {
        n.id = "";
        n.matchedItemId = null;
        n.matchedItemName = null;
        if (model && typeof model.resolveFoodPrior === "function") {
          var freshPrior = model.resolveFoodPrior({ name: n.name });
          if (freshPrior) {
            n.categoryCode = freshPrior.categoryCode;
            n.stapleTier = freshPrior.stapleTier;
            if (!n.cycleDaysManual && freshPrior.categoryCode !== "other_grocery") {
              n.storageLocation = freshPrior.defaultStorage;
            }
          }
        }
      }
    }
  }

  function replayReceiptsChronologically(baseItems, receiptSpecs, prefs, ctx) {
    var indexed = receiptSpecs.map(function (spec, idx) {
      return { spec: spec, origIdx: idx };
    });
    // 오래된 구매일자 순으로 리플레이 (동일 날짜는 기존 저장 순서의 역순, 즉 먼저 등록된 것부터)
    indexed.sort(function (a, b) {
      var da = typeof (a.spec && a.spec.purchaseDate) === "string" ? a.spec.purchaseDate.trim() : "";
      var db = typeof (b.spec && b.spec.purchaseDate) === "string" ? b.spec.purchaseDate.trim() : "";
      if (da !== db) return da.localeCompare(db);
      return b.origIdx - a.origIdx;
    });

    var replayItems = deepClone(baseItems || []);
    var replayReceipts = [];
    var usedIds = buildUsedItemIdMap(replayItems);

    for (var i = 0; i < indexed.length; i++) {
      var sp = indexed[i].spec;
      applyReceiptToWorkingState(replayItems, replayReceipts, sp, {
        model: ctx.model,
        storeLib: ctx.storeLib,
        foodPriors: ctx.foodPriors,
        todayIso: ctx.todayIso,
        dayOffset: ctx.dayOffset,
        nowMs: ctx.nowMs + i * 100,
        usedIds: usedIds
      });
    }

    restoreItemUserPrefs(replayItems, prefs, ctx.foodPriors);
    return { items: replayItems, receipts: replayReceipts };
  }

  // 순수 영수증 되돌리기(Revert) 트랜잭션
  function revertReceiptFromDomainState(domainState, receiptId, options) {
    var items = deepClone((domainState && domainState.items) || []);
    var receipts = deepClone((domainState && domainState.receipts) || []);
    var targetIdx = -1;
    var targetReceipt = null;

    for (var i = 0; i < receipts.length; i++) {
      if (receipts[i] && receipts[i].id === receiptId) {
        targetIdx = i;
        targetReceipt = receipts[i];
        break;
      }
    }
    if (!targetReceipt) {
      return { ok: false, revertedReceipt: null, nextState: { items: items, receipts: receipts } };
    }

    var opts = options || {};
    var model = opts.model || getModel();
    var storeLib = opts.storeLib || getStoreLib();
    var foodPriors = opts.foodPriors || getFoodPriors();
    var todayIso = (typeof opts.todayIso === "string" && ISO_DATE_RE.test(opts.todayIso)) ? opts.todayIso : getTodayIso();
    var dayOffset = typeof opts.dayOffset === "number" ? opts.dayOffset : 0;
    var nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();

    var remainingReceipts = receipts.filter(function (r) { return r && r.id !== receiptId; });
    var addedIds = Array.isArray(targetReceipt.addedItemIds) ? targetReceipt.addedItemIds : [];
    var needsChronologicalReplay = false;
    if (remainingReceipts.length > 0) {
      for (var rr = 0; rr < remainingReceipts.length; rr++) {
        var other = remainingReceipts[rr];
        if (!other) continue;
        // 과거 영수증을 삭제할 때 이후 영수증이 같은 품목을 참조하고 있으면 시간순 재구성으로 데이터 유실 방지
        var sharesAdded = addedIds.some(function (aid) {
          return receiptReferencesItem(other, { id: aid, name: "" });
        });
        if (sharesAdded || (other.purchaseDate && targetReceipt.purchaseDate && other.purchaseDate > targetReceipt.purchaseDate)) {
          needsChronologicalReplay = true;
          break;
        }
      }
    }

    if (needsChronologicalReplay) {
      var prefs = snapshotItemUserPrefs(items, foodPriors);
      var baseItems = extractStandaloneBaseItems(items, receipts, receiptId);
      var specs = remainingReceipts.map(function (r) {
        var rAdded = Array.isArray(r.addedItemIds) ? r.addedItemIds : [];
        var normalizedLines = (Array.isArray(r.items) ? r.items : []).map(function (ln) {
          var norm = normalizeDraftItem(ln, model);
          if (ln && ln.skipAutoMatch) norm.skipAutoMatch = true;
          else if (norm.id && rAdded.indexOf(norm.id) !== -1 && r.prevItemMap && !r.prevItemMap[norm.id]) {
            // 기존에 독립 생성된 품목의 별도 ID는 재구성 시 임의 병합을 막지 않되 고유성 유지
          }
          return norm;
        });
        return {
          id: r.id,
          storeName: r.storeName,
          purchaseDate: r.purchaseDate,
          imagePath: r.imagePath || null,
          items: normalizedLines
        };
      });
      var replayed = replayReceiptsChronologically(baseItems, specs, prefs, {
        model: model,
        storeLib: storeLib,
        foodPriors: foodPriors,
        todayIso: todayIso,
        dayOffset: dayOffset,
        nowMs: nowMs
      });
      return {
        ok: true,
        revertedReceipt: targetReceipt,
        nextState: replayed
      };
    }

    var prevMap = targetReceipt.prevItemMap || {};
    var receiptItemNames = (targetReceipt.items || []).map(function (it) { return it.name; });

    var nextItems = [];
    for (var j = 0; j < items.length; j++) {
      var item = items[j];
      if (addedIds.indexOf(item.id) !== -1) {
        continue;
      }
      if (prevMap[item.id]) {
        nextItems.push(deepClone(prevMap[item.id]));
        continue;
      }
      if (
        addedIds.length === 0 &&
        Object.keys(prevMap).length === 0 &&
        receiptItemNames.indexOf(item.name) !== -1 &&
        (!item.lastPurchaseDate || item.lastPurchaseDate === targetReceipt.purchaseDate)
      ) {
        continue;
      }
      nextItems.push(item);
    }

    receipts.splice(targetIdx, 1);
    return {
      ok: true,
      revertedReceipt: targetReceipt,
      nextState: { items: nextItems, receipts: receipts }
    };
  }

  // 순수 영수증 확정(Commit) 트랜잭션 — quantity/size 반영 + EB 소비주기 학습 정상 실행
  function commitDraftToDomainState(domainState, draft, options) {
    if (!draft) {
      return { ok: false, errorCode: "NO_DRAFT", message: "등록할 영수증 초안이 없습니다." };
    }
    var opts = options || {};
    var model = opts.model || getModel();
    var storeLib = opts.storeLib || getStoreLib();
    var todayIso = (typeof opts.todayIso === "string" && ISO_DATE_RE.test(opts.todayIso)) ? opts.todayIso : getTodayIso();
    var dayOffset = typeof opts.dayOffset === "number" ? opts.dayOffset : 0;
    var nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();

    var storeName = String(draft.storeName || "마트").trim() || "마트";
    var purchaseDate = (typeof draft.purchaseDate === "string" && ISO_DATE_RE.test(draft.purchaseDate.trim()))
      ? draft.purchaseDate.trim()
      : todayIso;

    var rawItems = Array.isArray(draft.items) ? draft.items : [];
    var validItems = [];
    for (var k = 0; k < rawItems.length; k++) {
      var cand = rawItems[k];
      var trimmedName = String((cand && cand.name) || "").trim();
      if (trimmedName && !isNonGroceryNoise(trimmedName)) {
        validItems.push(normalizeDraftItem(cand, model));
      }
    }

    if (validItems.length === 0) {
      return {
        ok: false,
        errorCode: "EMPTY_ITEMS",
        message: "⚠️ 최소 1개 이상의 유효한 식료품 품목명을 입력해 주세요."
      };
    }

    var workingItems = deepClone((domainState && domainState.items) || []);
    var workingReceipts = deepClone((domainState && domainState.receipts) || []);
    var isEditingExisting = Boolean(draft.editingReceiptId);
    var foodPriors = opts.foodPriors || getFoodPriors();

    if (!isEditingExisting) {
      var targetStoreKey = (foodPriors && typeof foodPriors.computeStoreKey === "function")
        ? foodPriors.computeStoreKey(storeName)
        : storeName.toLowerCase();
      var candTotal = validItems.reduce(function (acc, it) { return acc + (Number(it.price) || 0); }, 0);
      var candKeys = {};
      var candKeyCount = 0;
      for (var ck = 0; ck < validItems.length; ck++) {
        var nk = (foodPriors && typeof foodPriors.computeNormalizationKey === "function")
          ? foodPriors.computeNormalizationKey(validItems[ck].name)
          : validItems[ck].name.toLowerCase().replace(/\s+/g, "");
        if (nk && !candKeys[nk]) {
          candKeys[nk] = true;
          candKeyCount++;
        }
      }

      for (var d = 0; d < workingReceipts.length; d++) {
        var existing = workingReceipts[d];
        var existingStoreKey = existing
          ? ((foodPriors && typeof foodPriors.computeStoreKey === "function")
              ? foodPriors.computeStoreKey(existing.storeName)
              : String(existing.storeName || "").toLowerCase())
          : "";
        if (
          !existing ||
          existingStoreKey !== targetStoreKey ||
          String(existing.purchaseDate) !== purchaseDate
        ) {
          continue;
        }
        // 같은 날 같은 마트에서 별도 결제한 서로 다른 영수증(예: 한 사진에 같은 마트 영수증 2장)은
        // 허용하되, 품목이 절반 이상 겹치거나 건수·합계금액이 같으면 중복 영수증으로 차단한다.
        var exItems = Array.isArray(existing.items) ? existing.items : [];
        var exTotal = exItems.reduce(function (acc, it) { return acc + (Number(it && it.price) || 0); }, 0);
        var exKeys = {};
        var exKeyCount = 0;
        var overlapCount = 0;
        for (var ek = 0; ek < exItems.length; ek++) {
          var exName = exItems[ek] && (exItems[ek].name || exItems[ek].rawName);
          if (!exName) continue;
          var enk = (foodPriors && typeof foodPriors.computeNormalizationKey === "function")
            ? foodPriors.computeNormalizationKey(exName)
            : String(exName).toLowerCase().replace(/\s+/g, "");
          if (enk && !exKeys[enk]) {
            exKeys[enk] = true;
            exKeyCount++;
            if (candKeys[enk]) overlapCount++;
          }
        }
        var minKeyCount = Math.min(candKeyCount, exKeyCount);
        var overlapRatio = minKeyCount > 0 ? (overlapCount / minKeyCount) : 0;
        var sameShapeAndTotal = (exItems.length === validItems.length && Math.abs(exTotal - candTotal) < 0.05);
        if (overlapRatio >= 0.5 || sameShapeAndTotal) {
          return {
            ok: false,
            errorCode: "DUPLICATE_RECEIPT",
            message: "⚠️ [" + storeName + " · " + purchaseDate + "] 영수증이 이미 등록되어 있습니다. 저장된 내역에서 '✏️ 수정'을 이용해 주세요."
          };
        }
      }

      var addedReceipt = applyReceiptToWorkingState(workingItems, workingReceipts, {
        id: "rcpt_" + nowMs,
        storeName: storeName,
        purchaseDate: purchaseDate,
        imagePath: (typeof draft.imagePath === "string" && draft.imagePath.trim()) ? draft.imagePath.trim() : null,
        items: validItems
      }, {
        model: model,
        storeLib: storeLib,
        foodPriors: foodPriors,
        todayIso: todayIso,
        dayOffset: dayOffset,
        nowMs: nowMs,
        usedIds: buildUsedItemIdMap(workingItems)
      });

      return {
        ok: true,
        wasEditing: false,
        itemCount: validItems.length,
        receipt: addedReceipt,
        nextState: { items: workingItems, receipts: workingReceipts },
        message: "✓ [" + storeName + " · " + purchaseDate + "] " + validItems.length + "개 품목 확인 및 DB 등록 완료!"
      };
    }

    // 기존 영수증 수정: 시간순 리플레이로 이후 영수증의 구매일·EB 학습·상비 설정·고유 item.id를 무손실 보존한다.
    var oldReceipt = null;
    for (var ri = 0; ri < workingReceipts.length; ri++) {
      if (workingReceipts[ri] && workingReceipts[ri].id === draft.editingReceiptId) {
        oldReceipt = workingReceipts[ri];
        break;
      }
    }

    var preservedImagePath = (typeof draft.imagePath === "string" && draft.imagePath.trim())
      ? draft.imagePath.trim()
      : ((oldReceipt && typeof oldReceipt.imagePath === "string" && oldReceipt.imagePath) ? oldReceipt.imagePath : null);

    var userPrefs = snapshotItemUserPrefs(workingItems, foodPriors);
    var baseItems = extractStandaloneBaseItems(workingItems, workingReceipts, draft.editingReceiptId);
    sanitizeEditedDraftItems(validItems, oldReceipt, workingItems, foodPriors, model);

    var editedSpec = {
      id: draft.editingReceiptId,
      storeName: storeName,
      purchaseDate: purchaseDate,
      imagePath: preservedImagePath,
      items: validItems
    };

    var receiptSpecs = [];
    var replaced = false;
    for (var s = 0; s < workingReceipts.length; s++) {
      var rec = workingReceipts[s];
      if (!rec) continue;
      if (rec.id === draft.editingReceiptId) {
        receiptSpecs.push(editedSpec);
        replaced = true;
      } else {
        var normLines = (Array.isArray(rec.items) ? rec.items : []).map(function (ln) {
          var norm = normalizeDraftItem(ln, model);
          if (ln && ln.skipAutoMatch) norm.skipAutoMatch = true;
          return norm;
        });
        receiptSpecs.push({
          id: rec.id,
          storeName: rec.storeName,
          purchaseDate: rec.purchaseDate,
          imagePath: rec.imagePath || null,
          items: normLines
        });
      }
    }
    if (!replaced) {
      receiptSpecs.unshift(editedSpec);
    }

    var replayedState = replayReceiptsChronologically(baseItems, receiptSpecs, userPrefs, {
      model: model,
      storeLib: storeLib,
      foodPriors: foodPriors,
      todayIso: todayIso,
      dayOffset: dayOffset,
      nowMs: nowMs
    });

    var editedResultReceipt = null;
    for (var er = 0; er < replayedState.receipts.length; er++) {
      if (replayedState.receipts[er] && replayedState.receipts[er].id === draft.editingReceiptId) {
        editedResultReceipt = replayedState.receipts[er];
        break;
      }
    }

    return {
      ok: true,
      wasEditing: true,
      itemCount: validItems.length,
      receipt: editedResultReceipt || editedSpec,
      nextState: replayedState,
      message: "✓ [" + storeName + " · " + purchaseDate + "] 영수증 수정사항이 인벤토리 DB에 반영되었습니다!"
    };
  }

  // 복수 영수증 일괄 커밋 (구매일자 오래된 순으로 정렬해 EB 학습·최근 구매일 덮어쓰기 오류 방지)
  function commitDraftsToDomainState(domainState, drafts, options) {
    var list = Array.isArray(drafts) ? drafts.filter(Boolean) : [];
    if (list.length === 0) {
      return {
        ok: false,
        committedCount: 0,
        failedCount: 0,
        committedReceipts: [],
        failedDrafts: [],
        nextState: deepClone(domainState || { items: [], receipts: [] }),
        message: "등록할 영수증 초안이 없습니다."
      };
    }
    var opts = options || {};
    var baseNowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
    var indexed = list.map(function (d, idx) {
      return { draft: d, origIdx: idx };
    });
    indexed.sort(function (a, b) {
      var da = typeof (a.draft && a.draft.purchaseDate) === "string" ? a.draft.purchaseDate.trim() : "";
      var db = typeof (b.draft && b.draft.purchaseDate) === "string" ? b.draft.purchaseDate.trim() : "";
      if (da !== db) return da.localeCompare(db);
      return a.origIdx - b.origIdx;
    });

    var currentState = deepClone(domainState || { items: [], receipts: [] });
    var committedReceipts = [];
    var failedDrafts = [];
    var totalItemsCommitted = 0;

    for (var i = 0; i < indexed.length; i++) {
      var entry = indexed[i];
      var perOpts = Object.assign({}, opts, { nowMs: baseNowMs + i });
      var res = commitDraftToDomainState(currentState, entry.draft, perOpts);
      if (res && res.ok) {
        currentState = res.nextState;
        committedReceipts.push(res.receipt);
        totalItemsCommitted += res.itemCount || 0;
      } else {
        failedDrafts.push({
          draft: entry.draft,
          origIdx: entry.origIdx,
          errorCode: (res && res.errorCode) || "COMMIT_FAILED",
          message: (res && res.message) || "영수증 등록에 실패했습니다."
        });
      }
    }

    var committedCount = committedReceipts.length;
    var failedCount = failedDrafts.length;
    var msg;
    if (committedCount > 0 && failedCount === 0) {
      msg = committedCount === 1
        ? ("✓ [" + committedReceipts[0].storeName + " · " + committedReceipts[0].purchaseDate + "] " + totalItemsCommitted + "개 품목 확인 및 DB 등록 완료!")
        : ("✓ 영수증 " + committedCount + "장 (총 " + totalItemsCommitted + "개 품목) DB 등록 완료!");
    } else if (committedCount > 0 && failedCount > 0) {
      msg = "✓ 영수증 " + committedCount + "장 등록 완료 · ⚠️ " + failedCount + "장은 확인이 필요합니다 (" + failedDrafts[0].message + ")";
    } else {
      msg = failedDrafts[0] ? failedDrafts[0].message : "영수증 등록에 실패했습니다.";
    }

    return {
      ok: committedCount > 0,
      committedCount: committedCount,
      failedCount: failedCount,
      totalItemCount: totalItemsCommitted,
      committedReceipts: committedReceipts,
      failedDrafts: failedDrafts,
      nextState: currentState,
      message: msg
    };
  }

  var api = {
    isNonGroceryNoise: isNonGroceryNoise,
    createDraftFromOcr: createDraftFromOcr,
    compressImageFile: compressImageFile,
    parseReceiptFromBase64: parseReceiptFromBase64,
    parseReceiptFile: parseReceiptFile,
    commitDraftToDomainState: commitDraftToDomainState,
    commitDraftsToDomainState: commitDraftsToDomainState,
    revertReceiptFromDomainState: revertReceiptFromDomainState
  };

  if (typeof window !== "undefined") {
    window.NuvoriReceiptService = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
