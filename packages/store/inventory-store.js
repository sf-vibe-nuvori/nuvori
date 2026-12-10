/*
 * Nuvori Inventory & Receipt Storage Layer (Repository Adapter Pattern)
 * ----------------------------------------------------------------------------
 * UI(web/index.html)와 통계 모델(model/hsmm-engine.js)을 저장소 구현으로부터 분리한다.
 *
 * - LocalStorageAdapter: 비로그인 사용자 및 오프라인/스키마 미적용 시 폴백 저장소.
 *   기존 키 `nuvori_poc_state_v2`와 100% 하위호환 유지.
 * - SupabaseAdapter: 로그인 사용자용 클라우드 저장소.
 *   실제 원격 Supabase 스키마(inventory_items / receipts / receipt_items +
 *   ensure_store / ensure_ingredient RPC)를 사용하며, 0003 마이그레이션이 아직
 *   적용되지 않은 경우(42P01 / 42703 / 42883 / PGRST204 / PGRST205)에는
 *   크래시 없이 LocalStorageAdapter로 안전하게 degrade한다.
 *
 * DOM 의존 없음 — Node.js 단위 테스트 및 브라우저 전역(window.NuvoriStore) 모두 지원.
 */
(function () {
  "use strict";

  var DEFAULT_STORAGE_KEY = "nuvori_poc_state_v2";
  var DISMISSED_STORAGE_KEY = "nuvori_dismissed_v1";
  var STAPLE_PREFS_STORAGE_KEY = "nuvori_staple_prefs_v1";
  var VALID_STAPLE_TIERS = ["core_staple", "regular", "specialty"];
  var VALID_STAPLE_OVERRIDES = ["staple", "occasional"];
  var RECEIPT_BUCKET = "receipts";
  var MAX_RECEIPT_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB (matches 0004 bucket limit)
  var ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  var VALID_SUB_MODES = ["inventory", "buy", "receipt", "chat"];
  var VALID_LOCATIONS = ["fridge", "freezer", "pantry"];
  var SAFE_IMAGE_PATH_RE = /^[a-zA-Z0-9-]{8,64}\/[a-zA-Z0-9_-]{8,128}\.(jpg|jpeg|png|webp)$/;
  var SAFE_FILENAME_RE = /^[a-zA-Z0-9_-]{8,128}\.(jpg|jpeg|png|webp)$/;
  var CATEGORY_CODE_RE = /^[a-z0-9_]{2,48}$/;
  var HTTPS_URL_RE = /^https:\/\//i;

  // 예전 버전이 첫 실행 때 넣던 데모 품목/영수증만 정확히 제거한다 (사용자 실데이터 보호)
  var LEGACY_DEMO_ITEMS = [
    "eggs|유기농 계란 (12구)|2026-11-02",
    "spinach|베이비 시금치|2026-11-06",
    "milk|우유 (1.89L)|2026-11-04",
    "soy_sauce|양조간장|2026-09-17",
    "tofu|찌개용 두부|2026-11-10",
    "ramen|신라면 (5봉지)|2026-11-08",
    "pasta|스파게티 파스타면|2026-11-05",
    "olive_oil|엑스트라버진 올리브유|2026-11-01"
  ];
  var LEGACY_DEMO_RECEIPT_IDS = ["rcpt_init_1", "rcpt_init_2"];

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

  function sanitizeCategoryCode(raw) {
    if (typeof raw !== "string") return null;
    var trimmed = raw.trim().toLowerCase();
    return CATEGORY_CODE_RE.test(trimmed) ? trimmed : null;
  }

  function deepClone(obj) {
    try { return JSON.parse(JSON.stringify(obj)); } catch (_) { return obj; }
  }

  function sanitizeImagePath(rawPath) {
    if (typeof rawPath !== "string") return null;
    var trimmed = rawPath.trim();
    if (!trimmed || trimmed.indexOf("..") !== -1 || trimmed.indexOf("\\") !== -1) return null;
    return SAFE_IMAGE_PATH_RE.test(trimmed) ? trimmed : null;
  }

  function isOwnedReceiptImagePath(imagePath, userId) {
    var clean = sanitizeImagePath(imagePath);
    if (!clean || typeof userId !== "string" || userId.length < 8) return false;
    var prefix = userId + "/";
    if (clean.indexOf(prefix) !== 0) return false;
    var fileName = clean.slice(prefix.length);
    return fileName.indexOf("/") === -1 && SAFE_FILENAME_RE.test(fileName);
  }

  function clampNumeric(value, maxAbs, decimals) {
    if (value === null || value === undefined || value === "") return null;
    var n = Number(value);
    if (!isFinite(n) || n < 0) return null;
    var capped = Math.min(n, maxAbs);
    var factor = Math.pow(10, decimals || 0);
    return Math.round(capped * factor) / factor;
  }

  function extractErrorSummary(err) {
    if (!err) return { code: "", message: "unknown error" };
    var code = String(err.code || err.statusCode || err.status || "").slice(0, 40);
    var msg = String(err.message || err.error_description || err.error || "unknown error").slice(0, 180);
    return { code: code, message: msg };
  }

  function isBucketMissingError(err) {
    if (!err) return false;
    var status = String(err.statusCode || err.status || "");
    var msg = String(err.message || err.error || "");
    return status === "404" || /NoSuchBucket|Bucket not found|not_found/i.test(msg);
  }

  function generateRandomHex(byteLength) {
    var len = byteLength || 16;
    if (typeof globalThis !== "undefined" && globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
      var arr = new Uint8Array(len);
      globalThis.crypto.getRandomValues(arr);
      var hex = "";
      for (var i = 0; i < arr.length; i++) {
        var h = arr[i].toString(16);
        hex += h.length < 2 ? ("0" + h) : h;
      }
      return hex;
    }
    if (typeof require === "function") {
      var nodeCrypto = require("crypto");
      return nodeCrypto.randomBytes(len).toString("hex");
    }
    throw new Error("Cryptographic RNG unavailable");
  }

  function decodeBase64ToBytes(rawBase64) {
    if (typeof rawBase64 !== "string") return null;
    var cleaned = rawBase64.trim();
    var commaIdx = cleaned.indexOf(",");
    if (cleaned.indexOf("data:") === 0 && commaIdx !== -1) {
      cleaned = cleaned.slice(commaIdx + 1);
    }
    cleaned = cleaned.replace(/\s+/g, "");
    if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
    try {
      if (typeof atob === "function") {
        var bin = atob(cleaned);
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) {
          bytes[i] = bin.charCodeAt(i);
        }
        return bytes;
      }
      if (typeof Buffer !== "undefined") {
        var buf = Buffer.from(cleaned, "base64");
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  function isValidJpegBytes(bytes) {
    return Boolean(
      bytes &&
      bytes.length >= 4 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    );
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

  function daysBetweenIso(fromIso, toIso) {
    var model = getModel();
    if (model && typeof model.daysBetweenIso === "function") {
      return model.daysBetweenIso(fromIso, toIso);
    }
    var a = new Date(fromIso + "T00:00:00Z");
    var b = new Date(toIso + "T00:00:00Z");
    if (isNaN(a.getTime()) || isNaN(b.getTime())) return 0;
    return Math.round((b.getTime() - a.getTime()) / 86400000);
  }

  function isoFromDaysAgo(daysAgo, todayIso) {
    var model = getModel();
    var base = todayIso || getTodayIso();
    if (model && typeof model.addDaysToIso === "function") {
      return model.addDaysToIso(base, -Math.max(0, Math.round(Number(daysAgo) || 0)));
    }
    var d = new Date(base + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() - Math.max(0, Math.round(Number(daysAgo) || 0)));
    return d.toISOString().slice(0, 10);
  }

  function inferThumbKey(name) {
    var s = String(name || "").toLowerCase();
    if (s.indexOf("계란") !== -1 || s.indexOf("달걀") !== -1 || s.indexOf("egg") !== -1) return "eggs";
    if (s.indexOf("시금치") !== -1 || s.indexOf("배추") !== -1 || s.indexOf("김치") !== -1 || s.indexOf("상추") !== -1 || s.indexOf("양배추") !== -1 || s.indexOf("spinach") !== -1) return "spinach";
    if (s.indexOf("우유") !== -1 || s.indexOf("milk") !== -1) return "milk";
    if (s.indexOf("간장") !== -1 || s.indexOf("소스") !== -1 || s.indexOf("식초") !== -1) return "soy_sauce";
    if (s.indexOf("두부") !== -1 || s.indexOf("버터") !== -1 || s.indexOf("tofu") !== -1) return "tofu";
    if (s.indexOf("라면") !== -1 || s.indexOf("국수") !== -1 || s.indexOf("우동") !== -1 || s.indexOf("ramen") !== -1) return "ramen";
    if (s.indexOf("파스타") !== -1 || s.indexOf("스파게티") !== -1 || s.indexOf("pasta") !== -1) return "pasta";
    if (s.indexOf("올리브") !== -1 || s.indexOf("식용유") !== -1 || s.indexOf("참기름") !== -1 || s.indexOf("oil") !== -1) return "olive_oil";
    if (s.indexOf("연어") !== -1 || s.indexOf("생선") !== -1 || s.indexOf("회") !== -1 || s.indexOf("고등어") !== -1 || s.indexOf("salmon") !== -1) return "salmon";
    if (s.indexOf("아보카도") !== -1 || s.indexOf("avocado") !== -1) return "avocado";
    if (s.indexOf("삼겹살") !== -1 || s.indexOf("소고기") !== -1 || s.indexOf("돼지") !== -1 || s.indexOf("닭") !== -1 || s.indexOf("고기") !== -1 || s.indexOf("pork") !== -1 || s.indexOf("beef") !== -1 || s.indexOf("chicken") !== -1) return "pork_belly";
    if (s.indexOf("대파") !== -1 || s.indexOf("양파") !== -1 || s.indexOf("파") !== -1) return "green_onion";
    if (s.indexOf("사과") !== -1 || s.indexOf("토마토") !== -1 || s.indexOf("딸기") !== -1 || s.indexOf("apple") !== -1) return "apple";
    if (s.indexOf("바나나") !== -1 || s.indexOf("레몬") !== -1 || s.indexOf("banana") !== -1) return "banana";
    if (s.indexOf("빵") !== -1 || s.indexOf("베이글") !== -1 || s.indexOf("식빵") !== -1 || s.indexOf("bread") !== -1) return "bread";
    if (s.indexOf("치즈") !== -1 || s.indexOf("cheese") !== -1) return "cheese";
    if (s.indexOf("커피") !== -1 || s.indexOf("원두") !== -1 || s.indexOf("차") !== -1 || s.indexOf("coffee") !== -1) return "coffee";
    if (s.indexOf("마늘") !== -1 || s.indexOf("garlic") !== -1) return "garlic";
    if (s.indexOf("감자") !== -1 || s.indexOf("고구마") !== -1 || s.indexOf("potato") !== -1) return "potato";
    if (s.indexOf("물") !== -1 || s.indexOf("생수") !== -1 || s.indexOf("탄산수") !== -1 || s.indexOf("water") !== -1) return "water";
    return "default_item";
  }

  function inferCycleDays(name) {
    var model = getModel();
    if (model && typeof model.inferCycleDaysByName === "function") {
      return model.inferCycleDaysByName(name);
    }
    return 10;
  }

  function normalizeSizeFields(quantity, sizeValue, sizeUnit) {
    var model = getModel();
    if (model && typeof model.normalizePackageSize === "function") {
      return model.normalizePackageSize(quantity, sizeValue, sizeUnit);
    }
    var q = Number(quantity);
    return {
      quantity: (isFinite(q) && q > 0) ? q : 1,
      sizeValue: null,
      sizeUnit: null,
      group: null,
      unitAmount: null,
      totalAmount: null
    };
  }

  function stripLegacyDemoData(items, receipts) {
    var arrItems = Array.isArray(items) ? items : [];
    var arrReceipts = Array.isArray(receipts) ? receipts : [];
    var keptItems = arrItems.filter(function (it) {
      return !(it && LEGACY_DEMO_ITEMS.indexOf(it.id + "|" + it.name + "|" + it.lastPurchaseDate) !== -1);
    });
    var keptReceipts = arrReceipts.filter(function (r) {
      return !(r && LEGACY_DEMO_RECEIPT_IDS.indexOf(r.id) !== -1);
    });
    return { items: keptItems, receipts: keptReceipts };
  }

  function normalizeItem(item, index, dayOffset, todayIso) {
    if (!item || typeof item !== "object") return null;
    var name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) return null;

    var refDayOffset = typeof dayOffset === "number" ? dayOffset : 0;
    var refToday = todayIso || getTodayIso();
    var price = Number(item.price);
    var cycleDays = Number(item.cycleDays);
    var boughtDay = Number(item.boughtDay);
    var lastPurchaseDate = (
      typeof item.lastPurchaseDate === "string" && ISO_DATE_RE.test(item.lastPurchaseDate.trim())
    ) ? item.lastPurchaseDate.trim() : null;

    if (!lastPurchaseDate && !isNaN(boughtDay)) {
      lastPurchaseDate = isoFromDaysAgo(Math.max(0, refDayOffset - boughtDay), refToday);
    }
    if (isNaN(boughtDay) && lastPurchaseDate) {
      boughtDay = refDayOffset - daysBetweenIso(lastPurchaseDate, refToday);
    }
    if (!lastPurchaseDate) lastPurchaseDate = refToday;
    if (isNaN(boughtDay)) boughtDay = refDayOffset;

    var pkg = normalizeSizeFields(item.quantity, item.sizeValue, item.sizeUnit);
    var categoryCode = sanitizeCategoryCode(item.categoryCode);
    var baseAmt = Number(item.baselineSizeAmount);
    var validBaseGroup = (item.baselineSizeGroup === "weight_g" || item.baselineSizeGroup === "volume_ml" || item.baselineSizeGroup === "count")
      ? item.baselineSizeGroup
      : null;
    var validBaseAmt = (validBaseGroup && isFinite(baseAmt) && baseAmt > 0) ? baseAmt : null;
    if (!validBaseAmt) {
      var fp = getFoodPriors();
      var normPrior = (fp && typeof fp.resolveFoodPrior === "function")
        ? fp.resolveFoodPrior({ name: name, categoryCode: categoryCode })
        : null;
      if (
        normPrior && normPrior.baselineSizeAmount && normPrior.baselineSizeGroup &&
        (!pkg.group || pkg.group === normPrior.baselineSizeGroup)
      ) {
        validBaseGroup = normPrior.baselineSizeGroup;
        validBaseAmt = normPrior.baselineSizeAmount;
      } else if (pkg.group && pkg.unitAmount !== null) {
        validBaseGroup = pkg.group;
        validBaseAmt = pkg.unitAmount;
      }
    }

    var loc = VALID_LOCATIONS.indexOf(item.storageLocation) !== -1 ? item.storageLocation : "fridge";

    return {
      id: (typeof item.id === "string" && item.id) ? item.id : ("item_" + Date.now() + "_" + (index || 0)),
      remoteId: (typeof item.remoteId === "string" && item.remoteId) ? item.remoteId : null,
      thumbKey: (typeof item.thumbKey === "string" && item.thumbKey) ? item.thumbKey : inferThumbKey(name),
      name: name,
      price: (isFinite(price) && price >= 0) ? price : 0,
      lastStore: (typeof item.lastStore === "string" && item.lastStore) ? item.lastStore : "",
      lastPurchaseDate: lastPurchaseDate,
      quantity: pkg.quantity,
      sizeValue: pkg.sizeValue,
      sizeUnit: pkg.sizeUnit,
      baselineSizeAmount: validBaseAmt,
      baselineSizeGroup: validBaseAmt !== null ? validBaseGroup : null,
      categoryCode: categoryCode,
      stapleTier: (typeof item.stapleTier === "string" && VALID_STAPLE_TIERS.indexOf(item.stapleTier.trim().toLowerCase()) !== -1)
        ? item.stapleTier.trim().toLowerCase()
        : null,
      stapleOverride: (typeof item.stapleOverride === "string" && VALID_STAPLE_OVERRIDES.indexOf(item.stapleOverride.trim().toLowerCase()) !== -1)
        ? item.stapleOverride.trim().toLowerCase()
        : null,
      cycleDays: (isFinite(cycleDays) && cycleDays >= 1) ? Math.round(cycleDays) : inferCycleDays(name),
      cycleDaysManual: Boolean(item.cycleDaysManual),
      storageLocation: loc,
      boughtDay: Math.round(boughtDay),
      manualNeedToBuy: Boolean(item.manualNeedToBuy),
      isManuallyAdded: Boolean(item.isManuallyAdded),
      checkedForOrder: item.checkedForOrder !== false,
      dismissed: Boolean(item.dismissed)
    };
  }

  function normalizeReceipt(receipt, index, dayOffset, todayIso) {
    if (!receipt || typeof receipt !== "object" || !Array.isArray(receipt.items)) return null;
    var storeName = typeof receipt.storeName === "string" ? receipt.storeName.trim() : "";
    var purchaseDate = (
      typeof receipt.purchaseDate === "string" && ISO_DATE_RE.test(receipt.purchaseDate.trim())
    ) ? receipt.purchaseDate.trim() : null;
    if (!storeName || !purchaseDate) return null;

    var cleanedItems = [];
    for (var i = 0; i < receipt.items.length; i++) {
      var it = receipt.items[i];
      if (!it || typeof it !== "object" || typeof it.name !== "string" || !it.name.trim()) continue;
      var p = Number(it.price);
      var c = Number(it.cycleDays);
      var pkg = normalizeSizeFields(it.quantity, it.sizeValue, it.sizeUnit);
      cleanedItems.push({
        id: (typeof it.id === "string") ? it.id : "",
        name: it.name.trim(),
        rawName: (typeof it.rawName === "string" && it.rawName.trim()) ? it.rawName.trim() : null,
        price: (isFinite(p) && p >= 0) ? p : 0,
        quantity: pkg.quantity,
        sizeValue: pkg.sizeValue,
        sizeUnit: pkg.sizeUnit,
        categoryCode: sanitizeCategoryCode(it.categoryCode),
        cycleDays: (isFinite(c) && c >= 1) ? Math.round(c) : inferCycleDays(it.name),
        cycleDaysManual: Boolean(it.cycleDaysManual)
      });
    }
    if (cleanedItems.length === 0) return null;

    var prevMap = {};
    if (receipt.prevItemMap && typeof receipt.prevItemMap === "object") {
      for (var key in receipt.prevItemMap) {
        if (!Object.prototype.hasOwnProperty.call(receipt.prevItemMap, key)) continue;
        var normPrev = normalizeItem(receipt.prevItemMap[key], index, dayOffset, todayIso);
        if (normPrev) prevMap[key] = normPrev;
      }
    }

    return {
      id: (typeof receipt.id === "string" && receipt.id) ? receipt.id : ("rcpt_" + Date.now() + "_" + (index || 0)),
      remoteId: (typeof receipt.remoteId === "string" && receipt.remoteId) ? receipt.remoteId : null,
      storeName: storeName,
      purchaseDate: purchaseDate,
      imagePath: sanitizeImagePath(receipt.imagePath),
      addedItemIds: Array.isArray(receipt.addedItemIds)
        ? receipt.addedItemIds.filter(function (x) { return typeof x === "string"; })
        : [],
      prevItemMap: prevMap,
      items: cleanedItems
    };
  }

  function normalizeDomainState(rawState, dayOffset, todayIso) {
    var safeItems = [];
    var rawItems = rawState && Array.isArray(rawState.items) ? rawState.items : [];
    for (var i = 0; i < rawItems.length; i++) {
      var ni = normalizeItem(rawItems[i], i, dayOffset, todayIso);
      if (ni) safeItems.push(ni);
    }
    var safeReceipts = [];
    var rawReceipts = rawState && Array.isArray(rawState.receipts) ? rawState.receipts : [];
    for (var r = 0; r < rawReceipts.length; r++) {
      var nr = normalizeReceipt(rawReceipts[r], r, dayOffset, todayIso);
      if (nr) safeReceipts.push(nr);
    }
    return { items: safeItems, receipts: safeReceipts };
  }

  // ── 1. LocalStorageAdapter ────────────────────────────────────────────────
  function createLocalStorageAdapter(options) {
    var opts = options || {};
    var storageKey = opts.storageKey || DEFAULT_STORAGE_KEY;
    var storage = opts.storage || (typeof window !== "undefined" ? window.localStorage : null);

    function readRaw() {
      try {
        if (!storage) return null;
        var raw = storage.getItem(storageKey);
        if (!raw) return null;
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    }

    function loadUiPrefs() {
      var parsed = readRaw();
      return {
        subMode: (parsed && VALID_SUB_MODES.indexOf(parsed.subMode) !== -1) ? parsed.subMode : "inventory",
        recipeMode: (parsed && parsed.recipeMode === "chat") ? "chat" : "list",
        dayOffset: (parsed && typeof parsed.dayOffset === "number") ? parsed.dayOffset : 0
      };
    }

    function loadDomainState(dayOffset, todayIso) {
      var parsed = readRaw();
      if (!parsed || !Array.isArray(parsed.items)) {
        return { items: [], receipts: [] };
      }
      var refOffset = typeof dayOffset === "number"
        ? dayOffset
        : (typeof parsed.dayOffset === "number" ? parsed.dayOffset : 0);
      var cleaned = stripLegacyDemoData(parsed.items, Array.isArray(parsed.receipts) ? parsed.receipts : []);
      return normalizeDomainState(cleaned, refOffset, todayIso || getTodayIso());
    }

    function isCloudSynced() {
      var parsed = readRaw();
      return Boolean(parsed && parsed.cloudSynced === true);
    }

    function readDismissedMap() {
      try {
        if (!storage) return {};
        var raw = storage.getItem(DISMISSED_STORAGE_KEY);
        if (!raw) return {};
        var parsed = JSON.parse(raw);
        return (parsed && typeof parsed === "object") ? parsed : {};
      } catch (_) {
        return {};
      }
    }

    function writeDismissedMap(map) {
      try {
        if (!storage) return;
        storage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(map || {}));
      } catch (_) {}
    }

    function clearDismissedMap() {
      try {
        if (!storage) return;
        if (typeof storage.removeItem === "function") storage.removeItem(DISMISSED_STORAGE_KEY);
        else storage.setItem(DISMISSED_STORAGE_KEY, "{}");
      } catch (_) {}
    }

    function syncDismissedFromItems(items) {
      var list = Array.isArray(items) ? items : [];
      var map = {};
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (it && it.dismissed && it.id && it.lastPurchaseDate) {
          map[it.id + "|" + it.lastPurchaseDate] = true;
        }
      }
      writeDismissedMap(map);
    }

    function applyDismissedToItems(items) {
      var map = readDismissedMap();
      var list = Array.isArray(items) ? items : [];
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (!it || !it.id || !it.lastPurchaseDate) continue;
        if (it.manualNeedToBuy) {
          it.dismissed = false;
        } else if (map[it.id + "|" + it.lastPurchaseDate] === true) {
          it.dismissed = true;
        }
      }
      return list;
    }

    function readStaplePrefsMap() {
      try {
        if (!storage) return {};
        var raw = storage.getItem(STAPLE_PREFS_STORAGE_KEY);
        if (!raw) return {};
        var parsed = JSON.parse(raw);
        return (parsed && typeof parsed === "object") ? parsed : {};
      } catch (_) {
        return {};
      }
    }

    function writeStaplePrefsMap(map) {
      try {
        if (!storage) return;
        storage.setItem(STAPLE_PREFS_STORAGE_KEY, JSON.stringify(map || {}));
      } catch (_) {}
    }

    function clearStaplePrefsMap() {
      try {
        if (!storage) return;
        if (typeof storage.removeItem === "function") storage.removeItem(STAPLE_PREFS_STORAGE_KEY);
        else storage.setItem(STAPLE_PREFS_STORAGE_KEY, "{}");
      } catch (_) {}
    }

    function syncStaplePrefsFromItems(items) {
      var list = Array.isArray(items) ? items : [];
      var fp = getFoodPriors();
      var map = {};
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (!it || (!it.stapleOverride && !it.stapleTier)) continue;
        var entry = {};
        if (it.stapleOverride) entry.override = it.stapleOverride;
        if (it.stapleTier) entry.tier = it.stapleTier;
        if (it.id) map["id:" + it.id] = entry;
        var normKey = (fp && typeof fp.computeNormalizationKey === "function")
          ? fp.computeNormalizationKey(it.name)
          : String(it.name || "").toLowerCase().replace(/\s+/g, "");
        if (normKey) map["name:" + normKey] = entry;
      }
      writeStaplePrefsMap(map);
    }

    function applyStaplePrefsToItems(items) {
      var map = readStaplePrefsMap();
      var fp = getFoodPriors();
      var list = Array.isArray(items) ? items : [];
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (!it) continue;
        var normKey = (fp && typeof fp.computeNormalizationKey === "function")
          ? fp.computeNormalizationKey(it.name)
          : String(it.name || "").toLowerCase().replace(/\s+/g, "");
        var hit = (it.id && map["id:" + it.id]) || (normKey && map["name:" + normKey]) || null;
        if (!hit || typeof hit !== "object") continue;
        if (!it.stapleOverride && VALID_STAPLE_OVERRIDES.indexOf(hit.override) !== -1) {
          it.stapleOverride = hit.override;
        }
        if (!it.stapleTier && VALID_STAPLE_TIERS.indexOf(hit.tier) !== -1) {
          it.stapleTier = hit.tier;
        }
      }
      return list;
    }

    function saveAll(domainState, uiPrefs, todayIso, cloudSyncedFlag) {
      if (!storage) return false;
      var prev = readRaw();
      var nextCloudSynced = (typeof cloudSyncedFlag === "boolean")
        ? cloudSyncedFlag
        : Boolean(prev && prev.cloudSynced === true);
      var prefs = uiPrefs || loadUiPrefs();
      var normalized = normalizeDomainState(domainState, prefs.dayOffset, todayIso || getTodayIso());
      syncDismissedFromItems(normalized.items);
      syncStaplePrefsFromItems(normalized.items);
      try {
        storage.setItem(storageKey, JSON.stringify({
          subMode: VALID_SUB_MODES.indexOf(prefs.subMode) !== -1 ? prefs.subMode : "inventory",
          recipeMode: prefs.recipeMode === "chat" ? "chat" : "list",
          dayOffset: typeof prefs.dayOffset === "number" ? prefs.dayOffset : 0,
          cloudSynced: nextCloudSynced,
          items: normalized.items,
          receipts: normalized.receipts
        }));
        return true;
      } catch (_) {
        return false;
      }
    }

    return {
      name: "local",
      loadUiPrefs: loadUiPrefs,
      loadDomainState: loadDomainState,
      isCloudSynced: isCloudSynced,
      applyDismissedToItems: applyDismissedToItems,
      clearDismissedMap: clearDismissedMap,
      applyStaplePrefsToItems: applyStaplePrefsToItems,
      clearStaplePrefsMap: clearStaplePrefsMap,
      saveAll: saveAll
    };
  }

  // ── 2. SupabaseAdapter (원격 정규화 스키마 + 무중단 폴백) ───────────────────
  function isSchemaMissingError(err) {
    if (!err) return false;
    var code = String(err.code || "");
    var msg = String(err.message || err.details || "");
    if (
      code === "42P01" ||
      code === "42703" ||
      code === "42883" ||
      code === "PGRST202" ||
      code === "PGRST204" ||
      code === "PGRST205"
    ) {
      return true;
    }
    return /does not exist|Could not find the|schema cache|function public\.ensure_/i.test(msg);
  }

  function isCategorySchemaMissingError(err) {
    if (!err || !isSchemaMissingError(err)) return false;
    var msg = String(err.message || err.details || err.hint || "");
    return /category_code|food_categories|opened_shelf_life_days|ensure_ingredient_with_category/i.test(msg);
  }

  function isoDateFromTimestamp(ts, fallback) {
    if (typeof ts === "string" && ts.length >= 10 && ISO_DATE_RE.test(ts.slice(0, 10))) {
      return ts.slice(0, 10);
    }
    return fallback || getTodayIso();
  }

  function createSupabaseAdapter(options) {
    var opts = options || {};
    var getClient = opts.getClient || function () { return null; };
    var getSession = opts.getSession || function () { return null; };
    var categorySchemaSupported = true;
    var categoryPriorsLoaded = false;

    function getAuthContext() {
      var client = getClient();
      var session = getSession();
      var userId = session && session.user && session.user.id;
      if (!client || !userId) return null;
      return { client: client, userId: userId };
    }

    function hasAuthSession() {
      return Boolean(getAuthContext());
    }

    function getAuthUserId() {
      var ctx = getAuthContext();
      return ctx ? ctx.userId : null;
    }

    // 0005 공용 마스터 테이블(public.food_categories) 로드 — 미적용 시 내장 Prior KB로 무중단 폴백
    function loadCategoryPriors(forceReload) {
      if (categoryPriorsLoaded && !forceReload) {
        return Promise.resolve({ ok: true, cached: true, appliedCount: 0 });
      }
      var client = getClient();
      if (!client || typeof client.from !== "function") {
        return Promise.resolve({ ok: false, schemaMissing: false, appliedCount: 0 });
      }
      var fp = getFoodPriors();
      if (!fp || typeof fp.applyRemoteCategoryPriors !== "function") {
        return Promise.resolve({ ok: false, schemaMissing: false, appliedCount: 0 });
      }
      return Promise.resolve().then(function () {
        return client
          .from("food_categories")
          .select(
            "code, label_ko, default_storage, base_cycle_days, opened_shelf_life_days, " +
            "unopened_shelf_life_days, default_pack_amount, default_pack_group, " +
            "observed_sample_count, observed_median_cycle_days, source_ref"
          );
      }).then(function (res) {
        if (!res || res.error) {
          var err = res && res.error;
          if (err && (isCategorySchemaMissingError(err) || isSchemaMissingError(err))) {
            categorySchemaSupported = false;
            return { ok: false, schemaMissing: true, appliedCount: 0 };
          }
          return { ok: false, schemaMissing: false, appliedCount: 0 };
        }
        var applied = fp.applyRemoteCategoryPriors(res.data || []);
        categoryPriorsLoaded = true;
        return { ok: true, schemaMissing: false, appliedCount: applied.appliedCount };
      }).catch(function (err) {
        if (err && (isCategorySchemaMissingError(err) || isSchemaMissingError(err))) {
          categorySchemaSupported = false;
          return { ok: false, schemaMissing: true, appliedCount: 0 };
        }
        return { ok: false, schemaMissing: false, appliedCount: 0 };
      });
    }

    function executeLoadDomainState(ctx, refOffset, refToday, includeCategoryCols) {
      var itemCols =
        "id, client_item_key, quantity, unit, size_value, size_unit, " +
        "cycle_days, cycle_days_manual, baseline_size_amount, baseline_size_group, " +
        "last_price, last_store, purchased_at, location, status, " +
        "manual_need_to_buy, is_manually_added, checked_for_order, thumb_key, " +
        (includeCategoryCols ? "category_code, " : "") +
        "ingredients ( id, name, default_unit, shelf_life_days" +
        (includeCategoryCols ? ", category_code" : "") + " )";

      var receiptCols =
        "id, client_receipt_key, store_name, purchased_at, total_amount, image_path, undo_snapshot, " +
        "stores ( id, name ), " +
        "receipt_items ( id, client_item_key, raw_name, quantity, unit, size_value, size_unit, total_price, cycle_days, line_index" +
        (includeCategoryCols ? ", category_code" : "") + " )";

      var itemsQuery = ctx.client
        .from("inventory_items")
        .select(itemCols)
        .eq("user_id", ctx.userId)
        .order("purchased_at", { ascending: false });

      var receiptsQuery = ctx.client
        .from("receipts")
        .select(receiptCols)
        .eq("user_id", ctx.userId)
        .order("purchased_at", { ascending: false });

      return Promise.all([itemsQuery, receiptsQuery]).then(function (results) {
        var itemsRes = results[0];
        var rcptsRes = results[1];
        if (itemsRes.error) {
          if (includeCategoryCols && isCategorySchemaMissingError(itemsRes.error)) {
            categorySchemaSupported = false;
            return executeLoadDomainState(ctx, refOffset, refToday, false);
          }
          var s1 = extractErrorSummary(itemsRes.error);
          return {
            ok: false,
            schemaMissing: isSchemaMissingError(itemsRes.error),
            error: itemsRes.error,
            errorCode: s1.code,
            errorMessage: s1.message,
            state: null
          };
        }
        if (rcptsRes.error) {
          if (includeCategoryCols && isCategorySchemaMissingError(rcptsRes.error)) {
            categorySchemaSupported = false;
            return executeLoadDomainState(ctx, refOffset, refToday, false);
          }
          var s2 = extractErrorSummary(rcptsRes.error);
          return {
            ok: false,
            schemaMissing: isSchemaMissingError(rcptsRes.error),
            error: rcptsRes.error,
            errorCode: s2.code,
            errorMessage: s2.message,
            state: null
          };
        }

        var mappedItems = (itemsRes.data || []).map(function (row, idx) {
          var ing = row.ingredients || {};
          var purchaseDate = isoDateFromTimestamp(row.purchased_at, refToday);
          return normalizeItem({
            id: row.client_item_key || row.id,
            remoteId: row.id,
            thumbKey: row.thumb_key || undefined,
            name: ing.name || "",
            price: Number(row.last_price) || 0,
            lastStore: row.last_store || "",
            lastPurchaseDate: purchaseDate,
            quantity: Number(row.quantity) || 1,
            sizeValue: row.size_value !== null && row.size_value !== undefined ? Number(row.size_value) : null,
            sizeUnit: row.size_unit || null,
            baselineSizeAmount: row.baseline_size_amount !== null && row.baseline_size_amount !== undefined ? Number(row.baseline_size_amount) : null,
            baselineSizeGroup: row.baseline_size_group || null,
            categoryCode: sanitizeCategoryCode(row.category_code || ing.category_code),
            cycleDays: Number(row.cycle_days) || Number(ing.shelf_life_days) || inferCycleDays(ing.name),
            cycleDaysManual: Boolean(row.cycle_days_manual),
            storageLocation: row.location || "fridge",
            boughtDay: refOffset - daysBetweenIso(purchaseDate, refToday),
            manualNeedToBuy: Boolean(row.manual_need_to_buy),
            isManuallyAdded: Boolean(row.is_manually_added),
            checkedForOrder: row.checked_for_order !== false
          }, idx, refOffset, refToday);
        }).filter(Boolean);

        var itemNameById = {};
        for (var mi = 0; mi < mappedItems.length; mi++) {
          if (mappedItems[mi].id) itemNameById[mappedItems[mi].id] = mappedItems[mi].name;
          if (mappedItems[mi].remoteId) itemNameById[mappedItems[mi].remoteId] = mappedItems[mi].name;
        }

        var mappedReceipts = (rcptsRes.data || []).map(function (row, idx) {
          var undo = (row.undo_snapshot && typeof row.undo_snapshot === "object") ? row.undo_snapshot : {};
          var storeObj = row.stores || {};
          var sortedLines = (Array.isArray(row.receipt_items) ? row.receipt_items.slice() : []).sort(function (a, b) {
            return (Number(a.line_index) || 0) - (Number(b.line_index) || 0);
          });
          return normalizeReceipt({
            id: row.client_receipt_key || row.id,
            remoteId: row.id,
            storeName: row.store_name || storeObj.name || "마트",
            purchaseDate: isoDateFromTimestamp(row.purchased_at, refToday),
            imagePath: sanitizeImagePath(row.image_path),
            addedItemIds: Array.isArray(undo.addedItemIds) ? undo.addedItemIds : [],
            prevItemMap: (undo.prevItemMap && typeof undo.prevItemMap === "object") ? undo.prevItemMap : {},
            items: sortedLines.map(function (line) {
              var rawLineName = line.raw_name || "";
              var linkedName = (line.client_item_key && itemNameById[line.client_item_key]) || "";
              var canonicalName = linkedName || rawLineName;
              return {
                id: line.client_item_key || "",
                name: canonicalName,
                rawName: rawLineName || canonicalName || null,
                price: Number(line.total_price) || 0,
                quantity: Number(line.quantity) || 1,
                sizeValue: line.size_value !== null && line.size_value !== undefined ? Number(line.size_value) : null,
                sizeUnit: line.size_unit || null,
                categoryCode: sanitizeCategoryCode(line.category_code),
                cycleDays: Number(line.cycle_days) || inferCycleDays(canonicalName)
              };
            })
          }, idx, refOffset, refToday);
        }).filter(Boolean);

        return {
          ok: true,
          schemaMissing: false,
          state: { items: mappedItems, receipts: mappedReceipts }
        };
      });
    }

    function loadDomainState(dayOffset, todayIso) {
      var ctx = getAuthContext();
      if (!ctx) return Promise.resolve({ ok: false, schemaMissing: false, state: null });
      var refOffset = typeof dayOffset === "number" ? dayOffset : 0;
      var refToday = todayIso || getTodayIso();

      return loadCategoryPriors(false).then(function () {
        return executeLoadDomainState(ctx, refOffset, refToday, categorySchemaSupported);
      }).catch(function (err) {
        var s = extractErrorSummary(err);
        return {
          ok: false,
          schemaMissing: isSchemaMissingError(err),
          error: err,
          errorCode: s.code,
          errorMessage: s.message,
          state: null
        };
      });
    }

    function ensureStoreId(ctx, storeName, cache) {
      var trimmed = String(storeName || "").trim().slice(0, 120);
      if (!trimmed) return Promise.resolve(null);
      var key = trimmed.toLowerCase();
      if (cache[key]) return cache[key];
      cache[key] = ctx.client.rpc("ensure_store", { p_name: trimmed }).then(function (res) {
        if (res.error) {
          delete cache[key];
          throw res.error;
        }
        return res.data;
      }, function (err) {
        delete cache[key];
        throw err;
      });
      return cache[key];
    }

    function ensureIngredientId(ctx, name, unit, shelfLifeDays, categoryCode, cache) {
      var trimmed = String(name || "").trim().slice(0, 120);
      if (!trimmed) return Promise.resolve(null);
      var key = trimmed.toLowerCase();
      if (cache[key]) return cache[key];

      var safeUnit = String(unit || "ea").slice(0, 24);
      var safeShelfDays = (isFinite(Number(shelfLifeDays)) && Number(shelfLifeDays) >= 1)
        ? Math.min(3650, Math.round(Number(shelfLifeDays)))
        : null;
      var safeCat = sanitizeCategoryCode(categoryCode);
      var openedDays = null;
      var fp = getFoodPriors();
      if (fp && typeof fp.resolveFoodPrior === "function") {
        var resolvedPrior = fp.resolveFoodPrior({ name: trimmed, categoryCode: safeCat });
        if (!safeCat && resolvedPrior && resolvedPrior.categoryCode && resolvedPrior.categoryCode !== "other_grocery") {
          safeCat = resolvedPrior.categoryCode;
        }
        if (resolvedPrior && resolvedPrior.openedShelfLifeDays) {
          openedDays = resolvedPrior.openedShelfLifeDays;
        }
      }

      function callLegacyRpc() {
        return ctx.client.rpc("ensure_ingredient", {
          p_name: trimmed,
          p_default_unit: safeUnit,
          p_shelf_life_days: safeShelfDays
        });
      }

      function handleRpcResult(res) {
        if (res.error) {
          delete cache[key];
          throw res.error;
        }
        if (res.data === null || res.data === undefined) {
          delete cache[key];
          throw new Error("ensure_ingredient returned empty id");
        }
        return res.data;
      }

      var rpcPromise = categorySchemaSupported
        ? ctx.client.rpc("ensure_ingredient_with_category", {
            p_name: trimmed,
            p_default_unit: safeUnit,
            p_shelf_life_days: safeShelfDays,
            p_category_code: safeCat,
            p_opened_shelf_life_days: openedDays
          }).then(function (res) {
            if (res && res.error && (isCategorySchemaMissingError(res.error) || isSchemaMissingError(res.error))) {
              categorySchemaSupported = false;
              return callLegacyRpc().then(handleRpcResult);
            }
            return handleRpcResult(res);
          })
        : callLegacyRpc().then(handleRpcResult);

      cache[key] = rpcPromise.then(null, function (err) {
        delete cache[key];
        throw err;
      });
      return cache[key];
    }

    // SELECT -> UPDATE / INSERT 방식 사용:
    // 0003의 부분 유니크 인덱스(WHERE client_*_key IS NOT NULL)에서 PostgREST
    // upsert(onConflict)가 PostgreSQL 42P10으로 실패하는 문제를 근본 차단한다.
    function saveDomainState(domainState, dayOffset, todayIso) {
      var ctx = getAuthContext();
      if (!ctx) return Promise.resolve({ ok: false, schemaMissing: false, errorCode: "NO_AUTH", errorMessage: "Not authenticated" });

      var normalized = normalizeDomainState(domainState, dayOffset, todayIso || getTodayIso());

      function runSave(includeCategoryCols) {
        var storeCache = {};
        var ingCache = {};

        // 1) Sync inventory_items (SELECT existing -> UPDATE matched / INSERT new / DELETE removed)
        var itemPromises = normalized.items.map(function (it) {
          return ensureIngredientId(ctx, it.name, it.sizeUnit || "ea", it.cycleDays, it.categoryCode, ingCache).then(function (ingredientId) {
            var safeQty = clampNumeric(it.quantity, 999999, 3);
            var safePrice = clampNumeric(it.price, 99999999, 2);
            var rowPayload = {
              user_id: ctx.userId,
              client_item_key: it.id,
              ingredient_id: ingredientId,
              quantity: (safeQty !== null && safeQty > 0) ? safeQty : 1,
              unit: it.sizeUnit || "ea",
              size_value: clampNumeric(it.sizeValue, 9999999, 3),
              size_unit: it.sizeUnit,
              cycle_days: Math.max(1, Math.min(3650, Math.round(Number(it.cycleDays) || 10))),
              cycle_days_manual: Boolean(it.cycleDaysManual),
              baseline_size_amount: clampNumeric(it.baselineSizeAmount, 999999999, 3),
              baseline_size_group: it.baselineSizeGroup,
              last_price: safePrice !== null ? safePrice : 0,
              last_store: it.lastStore ? String(it.lastStore).slice(0, 120) : null,
              purchased_at: it.lastPurchaseDate + "T00:00:00Z",
              location: it.storageLocation || "fridge",
              manual_need_to_buy: Boolean(it.manualNeedToBuy),
              is_manually_added: Boolean(it.isManuallyAdded),
              checked_for_order: it.checkedForOrder !== false,
              thumb_key: it.thumbKey || null
            };
            if (includeCategoryCols && categorySchemaSupported) {
              rowPayload.category_code = sanitizeCategoryCode(it.categoryCode);
            }
            return rowPayload;
          });
        });

        return Promise.all(itemPromises).then(function (rawItemRows) {
        // client_item_key 중복 방어 (PostgreSQL 23505 unique_violation 원천 차단)
        var itemRows = [];
        var seenItemKeys = {};
        for (var dr = 0; dr < rawItemRows.length; dr++) {
          var keyStr = rawItemRows[dr] && rawItemRows[dr].client_item_key;
          if (keyStr && seenItemKeys[keyStr]) continue;
          if (keyStr) seenItemKeys[keyStr] = true;
          itemRows.push(rawItemRows[dr]);
        }
        var keepItemKeys = itemRows.map(function (r) { return r.client_item_key; });
        return ctx.client
          .from("inventory_items")
          .select("id, client_item_key")
          .eq("user_id", ctx.userId)
          .then(function (existingRes) {
            if (existingRes.error) throw existingRes.error;
            var existingRows = existingRes.data || [];
            var existingByKey = {};
            var existingById = {};
            for (var i = 0; i < existingRows.length; i++) {
              var er = existingRows[i];
              if (er.client_item_key) existingByKey[er.client_item_key] = er.id;
              if (er.id) existingById[er.id] = er.id;
            }

            var toUpdate = [];
            var toInsert = [];
            for (var j = 0; j < itemRows.length; j++) {
              var row = itemRows[j];
              var matchedUuid = existingByKey[row.client_item_key] || existingById[row.client_item_key] || null;
              if (matchedUuid) {
                toUpdate.push({ uuid: matchedUuid, row: row });
              } else {
                toInsert.push(row);
              }
            }

            var staleIds = existingRows
              .filter(function (row) {
                var rowKey = row.client_item_key || row.id;
                return keepItemKeys.indexOf(rowKey) === -1 && keepItemKeys.indexOf(row.id) === -1;
              })
              .map(function (row) { return row.id; });

            var writeChain = Promise.resolve();
            toUpdate.forEach(function (entry) {
              writeChain = writeChain.then(function () {
                return ctx.client
                  .from("inventory_items")
                  .update(entry.row)
                  .eq("id", entry.uuid)
                  .eq("user_id", ctx.userId)
                  .then(function (updRes) {
                    if (updRes && updRes.error) throw updRes.error;
                  });
              });
            });

            if (staleIds.length > 0) {
              writeChain = writeChain.then(function () {
                return ctx.client
                  .from("inventory_items")
                  .delete()
                  .in("id", staleIds)
                  .eq("user_id", ctx.userId)
                  .then(function (delRes) {
                    if (delRes && delRes.error) throw delRes.error;
                  });
              });
            }

            if (toInsert.length > 0) {
              writeChain = writeChain.then(function () {
                return ctx.client
                  .from("inventory_items")
                  .insert(toInsert)
                  .then(function (insRes) {
                    if (insRes && insRes.error) throw insRes.error;
                  });
              });
            }

            return writeChain;
          });
      }).then(function () {
        // 2) Sync receipts + replace receipt_items lines (client_receipt_key 중복 방어)
        var dedupReceipts = [];
        var seenRcptKeys = {};
        for (var rk = 0; rk < normalized.receipts.length; rk++) {
          var rcObj = normalized.receipts[rk];
          if (!rcObj || !rcObj.id || seenRcptKeys[rcObj.id]) continue;
          seenRcptKeys[rcObj.id] = true;
          dedupReceipts.push(rcObj);
        }
        var keepReceiptKeys = dedupReceipts.map(function (r) { return r.id; });

        return ctx.client
          .from("receipts")
          .select("id, client_receipt_key")
          .eq("user_id", ctx.userId)
          .then(function (existingRcptsRes) {
            if (existingRcptsRes.error) throw existingRcptsRes.error;
            var existingRcpts = existingRcptsRes.data || [];
            var existingByKey = {};
            var existingById = {};
            for (var i = 0; i < existingRcpts.length; i++) {
              var er = existingRcpts[i];
              if (er.client_receipt_key) existingByKey[er.client_receipt_key] = er.id;
              if (er.id) existingById[er.id] = er.id;
            }

            var receiptChain = Promise.resolve();
            dedupReceipts.forEach(function (rcpt) {
              receiptChain = receiptChain.then(function () {
                var totalAmount = rcpt.items.reduce(function (acc, it) { return acc + (Number(it.price) || 0); }, 0);
                var safeTotal = clampNumeric(totalAmount, 99999999, 2);
                var safeImagePath = isOwnedReceiptImagePath(rcpt.imagePath, ctx.userId) ? rcpt.imagePath : null;

                return ensureStoreId(ctx, rcpt.storeName, storeCache).then(function (storeId) {
                  var rcptPayload = {
                    user_id: ctx.userId,
                    client_receipt_key: rcpt.id,
                    store_id: storeId,
                    store_name: String(rcpt.storeName || "마트").slice(0, 120),
                    purchased_at: rcpt.purchaseDate + "T00:00:00Z",
                    total_amount: safeTotal !== null ? safeTotal : 0,
                    image_path: safeImagePath,
                    undo_snapshot: {
                      addedItemIds: rcpt.addedItemIds || [],
                      prevItemMap: rcpt.prevItemMap || {}
                    }
                  };
                  var matchedUuid = existingByKey[rcpt.id] || existingById[rcpt.id] || null;
                  if (matchedUuid) {
                    return ctx.client
                      .from("receipts")
                      .update(rcptPayload)
                      .eq("id", matchedUuid)
                      .eq("user_id", ctx.userId)
                      .select("id")
                      .single();
                  }
                  return ctx.client
                    .from("receipts")
                    .insert(rcptPayload)
                    .select("id")
                    .single();
                }).then(function (rcptRes) {
                  if (rcptRes.error) throw rcptRes.error;
                  var receiptUuid = rcptRes.data && rcptRes.data.id;
                  if (!receiptUuid) throw new Error("receipt write returned empty id");
                  return ctx.client.from("receipt_items").delete().eq("receipt_id", receiptUuid).then(function (delLineRes) {
                    if (delLineRes && delLineRes.error) throw delLineRes.error;
                    return Promise.all(rcpt.items.map(function (line, lineIdx) {
                      return ensureIngredientId(ctx, line.name, line.sizeUnit || "ea", line.cycleDays, line.categoryCode, ingCache).then(function (ingId) {
                        var qty = clampNumeric(line.quantity, 999999, 3);
                        qty = (qty !== null && qty > 0) ? qty : 1;
                        var totalP = clampNumeric(line.price, 99999999, 2);
                        totalP = totalP !== null ? totalP : 0;
                        var unitP = clampNumeric(totalP / qty, 99999999, 2);
                        var linePayload = {
                          receipt_id: receiptUuid,
                          ingredient_id: ingId,
                          client_item_key: line.id || null,
                          raw_name: String(line.rawName || line.name || "").slice(0, 200),
                          quantity: qty,
                          unit: line.sizeUnit || "ea",
                          size_value: clampNumeric(line.sizeValue, 9999999, 3),
                          size_unit: line.sizeUnit,
                          unit_price: unitP !== null ? unitP : 0,
                          total_price: totalP,
                          cycle_days: (line.cycleDays && line.cycleDays >= 1) ? Math.min(3650, Math.round(line.cycleDays)) : null,
                          line_index: lineIdx
                        };
                        if (includeCategoryCols && categorySchemaSupported) {
                          linePayload.category_code = sanitizeCategoryCode(line.categoryCode);
                        }
                        return linePayload;
                      });
                    }));
                  }).then(function (lineRows) {
                    if (!lineRows.length) return null;
                    return ctx.client.from("receipt_items").insert(lineRows).then(function (insRes) {
                      if (insRes && insRes.error) throw insRes.error;
                    });
                  });
                });
              });
            });

            return receiptChain.then(function () {
              var staleRcptIds = existingRcpts
                .filter(function (row) {
                  var rowKey = row.client_receipt_key || row.id;
                  return keepReceiptKeys.indexOf(rowKey) === -1 && keepReceiptKeys.indexOf(row.id) === -1;
                })
                .map(function (row) { return row.id; });
              if (staleRcptIds.length === 0) return null;
              return ctx.client
                .from("receipts")
                .delete()
                .in("id", staleRcptIds)
                .eq("user_id", ctx.userId)
                .then(function (delRes) {
                  if (delRes && delRes.error) throw delRes.error;
                });
            });
          });
      }).then(function () {
        return { ok: true, schemaMissing: false };
      }).catch(function (err) {
        if (includeCategoryCols && isCategorySchemaMissingError(err)) {
          categorySchemaSupported = false;
          return runSave(false);
        }
        var s = extractErrorSummary(err);
        return {
          ok: false,
          schemaMissing: isSchemaMissingError(err),
          error: err,
          errorCode: s.code,
          errorMessage: s.message
        };
      });
      }

      return runSave(categorySchemaSupported);
    }

    // ── 영수증 이미지 비공개 Storage (receipts 버킷, <user_id>/<random>.jpg) ──
    // TODO(security): Malware scanning (AV) and server-side image transcoding are
    // deferred until a backend upload proxy / Edge Function is introduced; client-side
    // Canvas JPEG re-encoding strips EXIF/active payloads and Supabase Storage enforces
    // private RLS, MIME allow-list (jpeg/png/webp), and 5MB file size limit.
    function uploadReceiptImage(_receiptId, base64Jpeg) {
      var ctx = getAuthContext();
      if (!ctx || !ctx.client.storage) {
        return Promise.resolve({
          ok: false,
          imagePath: null,
          bucketMissing: false,
          errorCode: "NO_AUTH",
          errorMessage: "Storage unavailable or not authenticated"
        });
      }

      var bytes = decodeBase64ToBytes(base64Jpeg);
      if (!bytes || bytes.length === 0) {
        return Promise.resolve({
          ok: false,
          imagePath: null,
          bucketMissing: false,
          errorCode: "INVALID_IMAGE",
          errorMessage: "Invalid base64 image payload"
        });
      }
      if (bytes.length > MAX_RECEIPT_IMAGE_BYTES) {
        return Promise.resolve({
          ok: false,
          imagePath: null,
          bucketMissing: false,
          errorCode: "FILE_TOO_LARGE",
          errorMessage: "Receipt image exceeds 5MB limit"
        });
      }
      if (!isValidJpegBytes(bytes)) {
        return Promise.resolve({
          ok: false,
          imagePath: null,
          bucketMissing: false,
          errorCode: "INVALID_MIME",
          errorMessage: "Only valid JPEG receipt images are accepted"
        });
      }

      var objectPath;
      try {
        objectPath = ctx.userId + "/" + generateRandomHex(16) + ".jpg";
      } catch (rngErr) {
        var rngSum = extractErrorSummary(rngErr);
        return Promise.resolve({
          ok: false,
          imagePath: null,
          bucketMissing: false,
          errorCode: "RNG_UNAVAILABLE",
          errorMessage: rngSum.message
        });
      }

      if (!isOwnedReceiptImagePath(objectPath, ctx.userId)) {
        return Promise.resolve({
          ok: false,
          imagePath: null,
          bucketMissing: false,
          errorCode: "INVALID_PATH",
          errorMessage: "Generated path failed boundary validation"
        });
      }

      var uploadBody = (typeof Blob === "function")
        ? new Blob([bytes], { type: "image/jpeg" })
        : bytes;

      return ctx.client.storage
        .from(RECEIPT_BUCKET)
        .upload(objectPath, uploadBody, {
          contentType: "image/jpeg",
          cacheControl: "3600",
          upsert: false
        })
        .then(function (res) {
          if (res && res.error) {
            var s = extractErrorSummary(res.error);
            return {
              ok: false,
              imagePath: null,
              bucketMissing: isBucketMissingError(res.error),
              errorCode: s.code,
              errorMessage: s.message
            };
          }
          var storedPath = (res && res.data && res.data.path) ? sanitizeImagePath(res.data.path) : objectPath;
          return {
            ok: true,
            imagePath: storedPath || objectPath,
            bucketMissing: false
          };
        })
        .catch(function (err) {
          var s = extractErrorSummary(err);
          return {
            ok: false,
            imagePath: null,
            bucketMissing: isBucketMissingError(err),
            errorCode: s.code,
            errorMessage: s.message
          };
        });
    }

    function getReceiptImageUrl(imagePath, expiresInSeconds) {
      var ctx = getAuthContext();
      if (!ctx || !ctx.client.storage) {
        return Promise.resolve({
          ok: false,
          signedUrl: null,
          bucketMissing: false,
          errorCode: "NO_AUTH",
          errorMessage: "Not authenticated"
        });
      }
      if (!isOwnedReceiptImagePath(imagePath, ctx.userId)) {
        return Promise.resolve({
          ok: false,
          signedUrl: null,
          bucketMissing: false,
          errorCode: "INVALID_PATH",
          errorMessage: "Invalid receipt image path"
        });
      }

      var ttl = Math.max(60, Math.min(600, Math.round(Number(expiresInSeconds) || 300)));
      return ctx.client.storage
        .from(RECEIPT_BUCKET)
        .createSignedUrl(imagePath, ttl)
        .then(function (res) {
          if (res && res.error) {
            var s = extractErrorSummary(res.error);
            return {
              ok: false,
              signedUrl: null,
              bucketMissing: isBucketMissingError(res.error),
              errorCode: s.code,
              errorMessage: s.message
            };
          }
          var url = res && res.data && res.data.signedUrl;
          if (typeof url !== "string" || !HTTPS_URL_RE.test(url)) {
            return {
              ok: false,
              signedUrl: null,
              bucketMissing: false,
              errorCode: "INVALID_URL",
              errorMessage: "Unexpected signed URL scheme"
            };
          }
          return { ok: true, signedUrl: url, bucketMissing: false };
        })
        .catch(function (err) {
          var s = extractErrorSummary(err);
          return {
            ok: false,
            signedUrl: null,
            bucketMissing: isBucketMissingError(err),
            errorCode: s.code,
            errorMessage: s.message
          };
        });
    }

    function deleteReceiptImage(imagePath) {
      var ctx = getAuthContext();
      if (!ctx || !ctx.client.storage) {
        return Promise.resolve({ ok: false, errorCode: "NO_AUTH", errorMessage: "Not authenticated" });
      }
      if (!isOwnedReceiptImagePath(imagePath, ctx.userId)) {
        return Promise.resolve({ ok: false, errorCode: "INVALID_PATH", errorMessage: "Invalid receipt image path" });
      }
      return ctx.client.storage
        .from(RECEIPT_BUCKET)
        .remove([imagePath])
        .then(function (res) {
          if (res && res.error) {
            var s = extractErrorSummary(res.error);
            return { ok: false, errorCode: s.code, errorMessage: s.message };
          }
          return { ok: true };
        })
        .catch(function (err) {
          var s = extractErrorSummary(err);
          return { ok: false, errorCode: s.code, errorMessage: s.message };
        });
    }

    function clearAllData() {
      var ctx = getAuthContext();
      if (!ctx) return Promise.resolve({ ok: false, errorCode: "NO_AUTH", errorMessage: "Not authenticated" });

      var deletedImages = 0;

      // 1) 본인 폴더의 영수증 이미지 일괄 삭제 (Storage 버킷 미존재/권한 미적용 시 무시하고 DB 정리 계속)
      var clearStoragePromise = Promise.resolve();
      if (ctx.client.storage && typeof ctx.client.storage.from === "function") {
        var bucketApi = ctx.client.storage.from(RECEIPT_BUCKET);
        if (bucketApi && typeof bucketApi.list === "function") {
          clearStoragePromise = bucketApi.list(ctx.userId, { limit: 200 }).then(function (listRes) {
            if (!listRes || listRes.error || !Array.isArray(listRes.data) || listRes.data.length === 0) {
              return null;
            }
            var paths = listRes.data
              .map(function (obj) { return obj && obj.name ? (ctx.userId + "/" + obj.name) : ""; })
              .filter(function (p) { return isOwnedReceiptImagePath(p, ctx.userId); });
            if (paths.length === 0) return null;
            deletedImages = paths.length;
            return bucketApi.remove(paths).then(function () { return null; }, function () { return null; });
          }, function () { return null; });
        }
      }

      // 2) 본인 DB 테이블 일괄 정리 (FK 안전 순서: inventory_events -> inventory_items -> receipt_items -> receipts)
      return clearStoragePromise.then(function () {
        return ctx.client.from("inventory_events").delete().eq("user_id", ctx.userId).then(function () { return null; }, function () { return null; });
      }).then(function () {
        return ctx.client.from("inventory_items").delete().eq("user_id", ctx.userId).then(function (res) {
          if (res && res.error) throw res.error;
        });
      }).then(function () {
        return ctx.client.from("receipts").select("id").eq("user_id", ctx.userId).then(function (selRes) {
          if (selRes && selRes.error) throw selRes.error;
          var rcptIds = (selRes && Array.isArray(selRes.data) ? selRes.data : [])
            .map(function (r) { return r && r.id; })
            .filter(Boolean);
          if (rcptIds.length === 0) return null;
          return ctx.client.from("receipt_items").delete().in("receipt_id", rcptIds).then(function (delItemsRes) {
            if (delItemsRes && delItemsRes.error) throw delItemsRes.error;
          });
        });
      }).then(function () {
        return ctx.client.from("receipts").delete().eq("user_id", ctx.userId).then(function (delRcptsRes) {
          if (delRcptsRes && delRcptsRes.error) throw delRcptsRes.error;
        });
      }).then(function () {
        return { ok: true, deletedImages: deletedImages };
      }).catch(function (err) {
        var s = extractErrorSummary(err);
        return { ok: false, deletedImages: deletedImages, errorCode: s.code, errorMessage: s.message };
      });
    }

    return {
      name: "supabase",
      hasAuthSession: hasAuthSession,
      getAuthUserId: getAuthUserId,
      loadCategoryPriors: loadCategoryPriors,
      loadDomainState: loadDomainState,
      saveDomainState: saveDomainState,
      clearAllData: clearAllData,
      uploadReceiptImage: uploadReceiptImage,
      getReceiptImageUrl: getReceiptImageUrl,
      deleteReceiptImage: deleteReceiptImage
    };
  }

  // ── 3. 통합 Store Facade (Local ↔ Supabase 자동 전환 + 직렬 큐 + 폴백) ──────
  function mergeDomainStates(remoteState, localState) {
    var mergedItems = deepClone(remoteState.items || []);
    var seenItemIds = {};
    var seenItemNames = {};
    for (var i = 0; i < mergedItems.length; i++) {
      seenItemIds[mergedItems[i].id] = true;
      seenItemNames[mergedItems[i].name] = true;
    }
    var addedFromLocal = false;
    var locItems = localState.items || [];
    for (var j = 0; j < locItems.length; j++) {
      if (!seenItemIds[locItems[j].id] && !seenItemNames[locItems[j].name]) {
        mergedItems.push(deepClone(locItems[j]));
        seenItemIds[locItems[j].id] = true;
        seenItemNames[locItems[j].name] = true;
        addedFromLocal = true;
      }
    }

    var mergedReceipts = deepClone(remoteState.receipts || []);
    var seenRcptIds = {};
    var seenRcptFingerprints = {};
    function rcptFingerprint(r) {
      return String((r && r.storeName) || "").trim().toLowerCase() + "|" + String((r && r.purchaseDate) || "").trim();
    }
    for (var r = 0; r < mergedReceipts.length; r++) {
      seenRcptIds[mergedReceipts[r].id] = true;
      seenRcptFingerprints[rcptFingerprint(mergedReceipts[r])] = true;
    }
    var locReceipts = localState.receipts || [];
    for (var k = 0; k < locReceipts.length; k++) {
      var fp = rcptFingerprint(locReceipts[k]);
      if (!seenRcptIds[locReceipts[k].id] && !seenRcptFingerprints[fp]) {
        mergedReceipts.push(deepClone(locReceipts[k]));
        seenRcptIds[locReceipts[k].id] = true;
        seenRcptFingerprints[fp] = true;
        addedFromLocal = true;
      }
    }

    return {
      state: { items: mergedItems, receipts: mergedReceipts },
      addedFromLocal: addedFromLocal
    };
  }

  function createStore(options) {
    var opts = options || {};
    var local = createLocalStorageAdapter({
      storage: opts.storage,
      storageKey: opts.storageKey || DEFAULT_STORAGE_KEY
    });
    var remote = createSupabaseAdapter({
      getClient: opts.getSupabaseClient || function () {
        return (typeof window !== "undefined" && window.NuvoriAuth) ? window.NuvoriAuth.getClient() : null;
      },
      getSession: opts.getSession || function () {
        return (typeof window !== "undefined" && window.NuvoriAuth) ? window.NuvoriAuth.getSession() : null;
      }
    });

    var mode = "local"; // "local" | "supabase" | "local_fallback"
    var remoteDisabledForSession = false;
    var activeUserId = null;
    var saveQueue = Promise.resolve();

    function warnSafe(msg) {
      if (typeof console !== "undefined" && console.warn) {
        console.warn("[NuvoriStore]", msg);
      }
    }

    function formatRemoteWarn(prefix, res) {
      var detail = "";
      if (res && res.errorCode) detail += " (" + res.errorCode + ")";
      if (res && res.errorMessage) detail += ": " + res.errorMessage;
      return prefix + detail;
    }

    function enqueueRemote(taskFn) {
      var next = saveQueue.then(taskFn, taskFn);
      saveQueue = next.then(function () {}, function () {});
      return next;
    }

    function loadUiPrefs() {
      return local.loadUiPrefs();
    }

    function loadLocalDomainState(dayOffset, todayIso) {
      return local.loadDomainState(dayOffset, todayIso);
    }

    // UI 설정(탭/시점 등)만 localStorage에 동기 저장 — 원격 Supabase 호출 없음
    function saveUiPrefs(domainState, uiPrefs, todayIso) {
      return local.saveAll(domainState, uiPrefs, todayIso);
    }

    function saveSync(domainState, uiPrefs, todayIso) {
      // 1) 항상 로컬 캐시/UI 설정 동기 저장
      local.saveAll(domainState, uiPrefs, todayIso);

      // 2) 로그인 + 스키마 사용 가능 상태면 직렬 큐로 Supabase 동기화
      var canUseRemote = !remoteDisabledForSession && (
        mode === "supabase" ||
        remote.hasAuthSession()
      );
      if (!canUseRemote) {
        return Promise.resolve({ ok: true, mode: mode });
      }

      var snapshot = deepClone(domainState);
      var prefs = deepClone(uiPrefs || local.loadUiPrefs());
      var refToday = todayIso || getTodayIso();

      return enqueueRemote(function () {
        if (remoteDisabledForSession || !remote.hasAuthSession()) {
          return { ok: true, mode: mode };
        }
        return remote.saveDomainState(snapshot, prefs.dayOffset, refToday).then(function (res) {
          if (res.ok) {
            mode = "supabase";
            activeUserId = remote.getAuthUserId() || activeUserId;
            return { ok: true, mode: "supabase" };
          }
          if (res.schemaMissing) {
            remoteDisabledForSession = true;
            mode = "local_fallback";
            warnSafe(formatRemoteWarn("Supabase schema not ready — falling back to localStorage", res));
            return {
              ok: false,
              mode: mode,
              degraded: true,
              schemaMissing: true,
              errorCode: res.errorCode,
              errorMessage: res.errorMessage
            };
          }
          warnSafe(formatRemoteWarn("Supabase save failed — local cache retained", res));
          return {
            ok: false,
            mode: mode,
            errorCode: res.errorCode,
            errorMessage: res.errorMessage
          };
        });
      });
    }

    function onSessionChange(session, dayOffset, todayIso) {
      var nextUserId = (session && session.user && session.user.id) || null;
      if (!nextUserId) {
        return enqueueRemote(function () {
          var wasLoggedInSupabase = Boolean(activeUserId) && (mode === "supabase" || mode === "local_fallback");
          activeUserId = null;
          remoteDisabledForSession = false;
          mode = "local";
          if (wasLoggedInSupabase) {
            // 로그아웃 시 원격 계정의 로컬 캐시된 인벤토리/영수증을 비워 공용 기기 유출을 방지한다
            var emptyState = { items: [], receipts: [] };
            local.clearDismissedMap();
            local.clearStaplePrefsMap();
            local.saveAll(emptyState, local.loadUiPrefs(), todayIso, false);
            return {
              mode: mode,
              state: emptyState,
              loggedOut: true
            };
          }
          return {
            mode: mode,
            state: local.loadDomainState(dayOffset, todayIso),
            loggedOut: false
          };
        });
      }

      // 동일 사용자의 토큰 리프레시 이벤트로 화면 편집 상태를 덮어쓰지 않는다
      if (nextUserId === activeUserId && mode === "supabase") {
        return Promise.resolve({
          mode: mode,
          state: null,
          unchanged: true
        });
      }

      if (nextUserId !== activeUserId) {
        activeUserId = nextUserId;
        remoteDisabledForSession = false;
      }

      if (remoteDisabledForSession) {
        mode = "local_fallback";
        return Promise.resolve({
          mode: mode,
          state: local.loadDomainState(dayOffset, todayIso),
          degraded: true
        });
      }

      return enqueueRemote(function () {
        return remote.loadDomainState(dayOffset, todayIso).then(function (res) {
          if (!res.ok) {
            if (res.schemaMissing) {
              remoteDisabledForSession = true;
              mode = "local_fallback";
              warnSafe(formatRemoteWarn("Supabase schema 0003 not applied yet — using localStorage fallback", res));
            } else {
              mode = "local_fallback";
              warnSafe(formatRemoteWarn("Supabase load unavailable — using localStorage fallback", res));
            }
            return {
              mode: mode,
              state: local.loadDomainState(dayOffset, todayIso),
              degraded: true,
              errorCode: res.errorCode,
              errorMessage: res.errorMessage
            };
          }

          mode = "supabase";
          local.applyDismissedToItems(res.state.items);
          local.applyStaplePrefsToItems(res.state.items);
          // 이미 클라우드 동기화가 완료된 브라우저(cloudSynced === true)라면
          // Supabase를 단일 진실 공급원(SSOT)으로 취급해 삭제·클린업된 예전 데이터가
          // localStorage에서 되살아나는(좀비 부활) 문제를 원천 차단한다.
          if (local.isCloudSynced()) {
            local.saveAll(res.state, local.loadUiPrefs(), todayIso, true);
            return { mode: mode, state: res.state, migratedFromLocal: false };
          }

          var localState = local.loadDomainState(dayOffset, todayIso);
          var merged = mergeDomainStates(res.state, localState);

          if (merged.addedFromLocal) {
            return remote.saveDomainState(merged.state, dayOffset, todayIso).then(function (syncRes) {
              if (!syncRes.ok) {
                if (syncRes.schemaMissing) {
                  remoteDisabledForSession = true;
                  mode = "local_fallback";
                }
                warnSafe(formatRemoteWarn("Supabase initial local->cloud migration failed", syncRes));
              }
              local.saveAll(merged.state, local.loadUiPrefs(), todayIso, syncRes.ok);
              return {
                mode: mode,
                state: merged.state,
                migratedFromLocal: syncRes.ok,
                syncFailed: !syncRes.ok,
                errorCode: syncRes.errorCode,
                errorMessage: syncRes.errorMessage
              };
            });
          }

          local.saveAll(merged.state, local.loadUiPrefs(), todayIso, true);
          return { mode: mode, state: merged.state, migratedFromLocal: false };
        });
      });
    }

    function uploadReceiptImage(receiptId, base64Jpeg) {
      if (remoteDisabledForSession || !remote.hasAuthSession()) {
        return Promise.resolve({
          ok: false,
          imagePath: null,
          bucketMissing: false,
          errorCode: "NO_AUTH",
          errorMessage: "Cloud storage unavailable"
        });
      }
      return remote.uploadReceiptImage(receiptId, base64Jpeg).then(function (res) {
        if (!res.ok) {
          warnSafe(formatRemoteWarn("Receipt image upload failed", res));
        }
        return res;
      });
    }

    function getReceiptImageUrl(imagePath, expiresInSeconds) {
      return remote.getReceiptImageUrl(imagePath, expiresInSeconds).then(function (res) {
        if (!res.ok) {
          warnSafe(formatRemoteWarn("Receipt image signed URL failed", res));
        }
        return res;
      });
    }

    function deleteReceiptImage(imagePath) {
      if (!imagePath || !remote.hasAuthSession()) {
        return Promise.resolve({ ok: false, errorCode: "NO_AUTH" });
      }
      return remote.deleteReceiptImage(imagePath);
    }

    function clearAllData(todayIso) {
      var refToday = todayIso || getTodayIso();
      var emptyState = { items: [], receipts: [] };
      var isAuthed = remote.hasAuthSession();
      local.clearDismissedMap();
      local.clearStaplePrefsMap();
      local.saveAll(emptyState, local.loadUiPrefs(), refToday, isAuthed);

      if (remoteDisabledForSession || !isAuthed) {
        return Promise.resolve({ ok: true, mode: mode, deletedImages: 0 });
      }
      return enqueueRemote(function () {
        return remote.clearAllData().then(function (res) {
          local.saveAll(emptyState, local.loadUiPrefs(), refToday, true);
          if (!res.ok) {
            warnSafe(formatRemoteWarn("Supabase clearAllData failed", res));
          }
          return {
            ok: res.ok,
            mode: mode,
            deletedImages: res.deletedImages || 0,
            errorCode: res.errorCode,
            errorMessage: res.errorMessage
          };
        });
      });
    }

    return {
      getBackendMode: function () { return mode; },
      loadCategoryPriors: function (forceReload) { return remote.loadCategoryPriors(forceReload); },
      loadUiPrefs: loadUiPrefs,
      loadLocalDomainState: loadLocalDomainState,
      saveUiPrefs: saveUiPrefs,
      saveSync: saveSync,
      onSessionChange: onSessionChange,
      clearAllData: clearAllData,
      uploadReceiptImage: uploadReceiptImage,
      getReceiptImageUrl: getReceiptImageUrl,
      deleteReceiptImage: deleteReceiptImage,
      normalizeItem: normalizeItem,
      normalizeReceipt: normalizeReceipt,
      normalizeDomainState: normalizeDomainState,
      inferThumbKey: inferThumbKey,
      stripLegacyDemoData: stripLegacyDemoData
    };
  }

  var api = {
    DEFAULT_STORAGE_KEY: DEFAULT_STORAGE_KEY,
    RECEIPT_BUCKET: RECEIPT_BUCKET,
    MAX_RECEIPT_IMAGE_BYTES: MAX_RECEIPT_IMAGE_BYTES,
    createStore: createStore,
    createLocalStorageAdapter: createLocalStorageAdapter,
    createSupabaseAdapter: createSupabaseAdapter,
    normalizeItem: normalizeItem,
    normalizeReceipt: normalizeReceipt,
    normalizeDomainState: normalizeDomainState,
    inferThumbKey: inferThumbKey,
    stripLegacyDemoData: stripLegacyDemoData,
    isSchemaMissingError: isSchemaMissingError,
    sanitizeImagePath: sanitizeImagePath,
    isOwnedReceiptImagePath: isOwnedReceiptImagePath,
    isValidJpegBytes: isValidJpegBytes
  };

  if (typeof window !== "undefined") {
    window.NuvoriStore = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
