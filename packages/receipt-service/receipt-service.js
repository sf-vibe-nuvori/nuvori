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
    var name = String((rawItem && rawItem.name) || "").trim();
    var priceNum = Number(rawItem && rawItem.price);
    var cycleNum = Number(rawItem && rawItem.cycleDays);
    var pkg = (m && typeof m.normalizePackageSize === "function")
      ? m.normalizePackageSize(rawItem && rawItem.quantity, rawItem && rawItem.sizeValue, rawItem && rawItem.sizeUnit)
      : { quantity: Math.max(1, Number(rawItem && rawItem.quantity) || 1), sizeValue: null, sizeUnit: null };

    var rawCategory = (rawItem && typeof rawItem.categoryCode === "string" && rawItem.categoryCode.trim())
      ? rawItem.categoryCode.trim().toLowerCase()
      : null;

    var prior = (m && typeof m.resolveFoodPrior === "function")
      ? m.resolveFoodPrior({
          name: name,
          categoryCode: rawCategory,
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

    return {
      id: (rawItem && typeof rawItem.id === "string") ? rawItem.id : "",
      name: name,
      price: (isFinite(priceNum) && priceNum > 0) ? Math.round(priceNum * 100) / 100 : 4.50,
      quantity: pkg.quantity,
      sizeValue: pkg.sizeValue,
      sizeUnit: pkg.sizeUnit,
      categoryCode: prior ? prior.categoryCode : rawCategory,
      storageLocation: storageLoc,
      cycleDays: (isFinite(cycleNum) && cycleNum >= 1) ? Math.round(cycleNum) : inferredCycle,
      cycleDaysManual: Boolean(rawItem && rawItem.cycleDaysManual)
    };
  }

  function createDraftFromOcr(rawDraft, todayIso) {
    var model = getModel();
    var refToday = (typeof todayIso === "string" && ISO_DATE_RE.test(todayIso)) ? todayIso : getTodayIso();
    var src = rawDraft || {};
    var rawItems = Array.isArray(src.items) ? src.items : [];
    var cleaned = [];

    for (var i = 0; i < rawItems.length; i++) {
      var it = rawItems[i];
      if (it && typeof it.name === "string" && it.name.trim() && !isNonGroceryNoise(it.name)) {
        cleaned.push(normalizeDraftItem(it, model));
      }
    }
    if (cleaned.length === 0) {
      cleaned.push({
        id: "",
        name: "",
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
      storeName: String(src.storeName || "마트").trim() || "마트",
      purchaseDate: pDate,
      note: String(src.note || ""),
      needsApiKeyRetry: Boolean(src.needsApiKeyRetry),
      items: cleaned
    };
  }

  // 브라우저 전용 이미지 압축 헬퍼 (Promise 반환)
  function compressImageFile(file, options) {
    var opts = options || {};
    var maxDim = opts.maxDim || 1600;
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
      return Promise.resolve({
        ok: false,
        status: "error",
        errorMessage: "API 클라이언트가 로드되지 않았습니다.",
        needsApiKeyRetry: false,
        draft: createDraftFromOcr({
          storeName: "마트",
          purchaseDate: todayIso,
          note: "⚠️ 영수증 파서 연결에 실패했습니다. 품목을 직접 입력해 등록하세요.",
          items: []
        }, todayIso)
      });
    }

    return apiClient.parseReceipt({
      imageBase64: opts.imageBase64,
      mimeType: opts.mimeType || "image/jpeg",
      existingNames: Array.isArray(opts.existingNames) ? opts.existingNames : [],
      todayIso: todayIso
    }).then(function (parsed) {
      if (!parsed || parsed.isValidGroceryReceipt === false || !Array.isArray(parsed.items) || parsed.items.length === 0) {
        var reasonMsg = (parsed && parsed.reason)
          ? parsed.reason
          : "식료품 영수증이 아니거나 식재료 항목을 찾을 수 없습니다.";
        return {
          ok: false,
          status: "invalid_receipt",
          reason: reasonMsg,
          needsApiKeyRetry: false,
          draft: createDraftFromOcr({
            storeName: (parsed && parsed.storeName) || "마트",
            purchaseDate: (parsed && parsed.purchaseDate) || todayIso,
            note: "⚠️ AI 판별 메모: " + reasonMsg + " — 직접 품목을 입력하거나 [✕ 닫기]를 눌러 취소하세요.",
            items: []
          }, todayIso)
        };
      }

      var draft = createDraftFromOcr({
        storeName: parsed.storeName || "마트",
        purchaseDate: parsed.purchaseDate || todayIso,
        items: parsed.items
      }, todayIso);

      return {
        ok: true,
        status: "parsed",
        itemCount: parsed.items.length,
        draft: draft
      };
    }).catch(function (errObj) {
      var errMsg = (errObj && errObj.message) ? errObj.message : "서버 연결 실패";
      var isKeyInvalid = errMsg.indexOf("API key not valid") !== -1 || errMsg.indexOf("GEMINI_API_KEY") !== -1;
      return {
        ok: false,
        status: "error",
        errorMessage: errMsg,
        needsApiKeyRetry: isKeyInvalid,
        draft: createDraftFromOcr({
          storeName: "마트",
          purchaseDate: todayIso,
          needsApiKeyRetry: isKeyInvalid,
          note: isKeyInvalid
            ? "⚠️ 현재 Netlify 환경변수(GEMINI_API_KEY)가 유효하지 않습니다('API key not valid'). Netlify 환경변수에 유효한 키를 설정한 뒤 [🔄 사진 다시 파싱]을 누르거나, 품목을 직접 입력해 등록하세요."
            : ("⚠️ 영수증 자동 파싱 중 오류(" + errMsg + ")가 발생했습니다. [🔄 사진 다시 파싱]을 누르거나 품목을 직접 입력해 등록하세요."),
          items: []
        }, todayIso)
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
        todayIso: todayIso,
        apiClient: opts.apiClient
      }).then(function (result) {
        result.base64Jpeg = compressed.base64;
        return result;
      });
    }).catch(function () {
      return {
        ok: false,
        status: "image_error",
        errorMessage: "이미지 읽기 실패",
        needsApiKeyRetry: false,
        base64Jpeg: "",
        draft: createDraftFromOcr({
          storeName: "마트",
          purchaseDate: todayIso,
          note: "⚠️ 이미지 읽기에 실패하여 직접 입력/수정 모드로 열렸습니다.",
          items: []
        }, todayIso)
      };
    });
  }

  // 순수 영수증 되돌리기(Revert) 트랜잭션
  function revertReceiptFromDomainState(domainState, receiptId) {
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

    var addedIds = Array.isArray(targetReceipt.addedItemIds) ? targetReceipt.addedItemIds : [];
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

    var daysAgo = (model && typeof model.daysBetweenIso === "function")
      ? model.daysBetweenIso(purchaseDate, todayIso)
      : 0;
    var computedBoughtDay = dayOffset - daysAgo;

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

    var revertedReceipt = null;
    if (!isEditingExisting) {
      for (var d = 0; d < workingReceipts.length; d++) {
        var existing = workingReceipts[d];
        if (
          existing &&
          String(existing.storeName) === storeName &&
          String(existing.purchaseDate) === purchaseDate
        ) {
          return {
            ok: false,
            errorCode: "DUPLICATE_RECEIPT",
            message: "⚠️ [" + storeName + " · " + purchaseDate + "] 영수증이 이미 등록되어 있습니다. 저장된 내역에서 '✏️ 수정'을 이용해 주세요."
          };
        }
      }
    } else {
      var reverted = revertReceiptFromDomainState({ items: workingItems, receipts: workingReceipts }, draft.editingReceiptId);
      revertedReceipt = reverted.revertedReceipt || null;
      workingItems = reverted.nextState.items;
      workingReceipts = reverted.nextState.receipts;
    }

    var addedItemIds = [];
    var prevItemMap = {};

    for (var i = 0; i < validItems.length; i++) {
      var n = validItems[i];
      var found = null;
      for (var j = 0; j < workingItems.length; j++) {
        if ((n.id && workingItems[j].id === n.id) || workingItems[j].name === n.name) {
          found = workingItems[j];
          break;
        }
      }

      var pkg = (model && typeof model.normalizePackageSize === "function")
        ? model.normalizePackageSize(n.quantity, n.sizeValue, n.sizeUnit)
        : { quantity: n.quantity || 1, sizeValue: n.sizeValue, sizeUnit: n.sizeUnit, group: null, unitAmount: null, totalAmount: null };

      if (found) {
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
        // 그 외(OCR 기본 추정치)는 재구매 관측 간격으로 Empirical Bayes 학습 수행!
        if (n.cycleDaysManual && n.cycleDays >= 1) {
          found.cycleDays = n.cycleDays;
          found.cycleDaysManual = true;
        } else if (model && typeof model.updateCycleDaysForPurchase === "function") {
          found.cycleDays = model.updateCycleDaysForPurchase(found.cycleDays, interval, prevScale);
          found.cycleDaysManual = false;
        } else if (model && typeof model.updateCycleDays === "function") {
          found.cycleDays = Math.round(model.updateCycleDays(found.cycleDays, interval));
        }

        found.quantity = pkg.quantity;
        found.sizeValue = pkg.sizeValue;
        found.sizeUnit = pkg.sizeUnit;
        if (n.categoryCode && (!found.categoryCode || found.categoryCode === "other_grocery")) {
          found.categoryCode = n.categoryCode;
        }
        if (!found.baselineSizeAmount || !found.baselineSizeGroup) {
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
            found.baselineSizeAmount = pkg.unitAmount;
            found.baselineSizeGroup = pkg.group;
          }
        }
        found.boughtDay = computedBoughtDay;
        found.price = n.price;
        found.lastStore = storeName;
        found.lastPurchaseDate = purchaseDate;
        found.manualNeedToBuy = false;
        found.isManuallyAdded = false;
        found.checkedForOrder = true;
        found.dismissed = false;
      } else {
        var newId = n.id || ("custom_" + nowMs + "_" + i);
        addedItemIds.push(newId);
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
        var resolvedBaseAmt = useCategoryBaseline
          ? itemPrior.baselineSizeAmount
          : ((pkg.group && pkg.unitAmount !== null) ? pkg.unitAmount : null);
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
    }

    var preservedImagePath = (typeof draft.imagePath === "string" && draft.imagePath.trim())
      ? draft.imagePath.trim()
      : ((revertedReceipt && typeof revertedReceipt.imagePath === "string" && revertedReceipt.imagePath) ? revertedReceipt.imagePath : null);

    var newReceipt = {
      id: draft.editingReceiptId || ("rcpt_" + nowMs),
      remoteId: null,
      storeName: storeName,
      purchaseDate: purchaseDate,
      imagePath: preservedImagePath,
      addedItemIds: addedItemIds,
      prevItemMap: prevItemMap,
      items: validItems.map(function (it) {
        return {
          id: it.id,
          name: it.name,
          price: it.price,
          quantity: it.quantity,
          sizeValue: it.sizeValue,
          sizeUnit: it.sizeUnit,
          categoryCode: it.categoryCode || null,
          cycleDays: it.cycleDays,
          cycleDaysManual: Boolean(it.cycleDaysManual)
        };
      })
    };
    workingReceipts.unshift(newReceipt);

    return {
      ok: true,
      wasEditing: isEditingExisting,
      itemCount: validItems.length,
      receipt: newReceipt,
      nextState: { items: workingItems, receipts: workingReceipts },
      message: isEditingExisting
        ? ("✓ [" + storeName + " · " + purchaseDate + "] 영수증 수정사항이 인벤토리 DB에 반영되었습니다!")
        : ("✓ [" + storeName + " · " + purchaseDate + "] " + validItems.length + "개 품목 확인 및 DB 등록 완료!")
    };
  }

  var api = {
    isNonGroceryNoise: isNonGroceryNoise,
    createDraftFromOcr: createDraftFromOcr,
    compressImageFile: compressImageFile,
    parseReceiptFromBase64: parseReceiptFromBase64,
    parseReceiptFile: parseReceiptFile,
    commitDraftToDomainState: commitDraftToDomainState,
    revertReceiptFromDomainState: revertReceiptFromDomainState
  };

  if (typeof window !== "undefined") {
    window.NuvoriReceiptService = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
