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
  var ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  var VALID_SUB_MODES = ["inventory", "buy", "receipt", "chat"];
  var VALID_LOCATIONS = ["fridge", "freezer", "pantry"];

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
    var baseAmt = Number(item.baselineSizeAmount);
    var validBaseGroup = (item.baselineSizeGroup === "weight_g" || item.baselineSizeGroup === "volume_ml" || item.baselineSizeGroup === "count")
      ? item.baselineSizeGroup
      : null;
    var validBaseAmt = (validBaseGroup && isFinite(baseAmt) && baseAmt > 0) ? baseAmt : null;
    if (!validBaseAmt && pkg.group && pkg.unitAmount !== null) {
      validBaseGroup = pkg.group;
      validBaseAmt = pkg.unitAmount;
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
      cycleDays: (isFinite(cycleDays) && cycleDays >= 1) ? Math.round(cycleDays) : inferCycleDays(name),
      cycleDaysManual: Boolean(item.cycleDaysManual),
      storageLocation: loc,
      boughtDay: Math.round(boughtDay),
      manualNeedToBuy: Boolean(item.manualNeedToBuy),
      isManuallyAdded: Boolean(item.isManuallyAdded),
      checkedForOrder: item.checkedForOrder !== false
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
        price: (isFinite(p) && p >= 0) ? p : 0,
        quantity: pkg.quantity,
        sizeValue: pkg.sizeValue,
        sizeUnit: pkg.sizeUnit,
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

    function saveAll(domainState, uiPrefs, todayIso) {
      if (!storage) return false;
      var prefs = uiPrefs || loadUiPrefs();
      var normalized = normalizeDomainState(domainState, prefs.dayOffset, todayIso || getTodayIso());
      try {
        storage.setItem(storageKey, JSON.stringify({
          subMode: VALID_SUB_MODES.indexOf(prefs.subMode) !== -1 ? prefs.subMode : "inventory",
          recipeMode: prefs.recipeMode === "chat" ? "chat" : "list",
          dayOffset: typeof prefs.dayOffset === "number" ? prefs.dayOffset : 0,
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

    function getAuthContext() {
      var client = getClient();
      var session = getSession();
      var userId = session && session.user && session.user.id;
      if (!client || !userId) return null;
      return { client: client, userId: userId };
    }

    function loadDomainState(dayOffset, todayIso) {
      var ctx = getAuthContext();
      if (!ctx) return Promise.resolve({ ok: false, schemaMissing: false, state: null });
      var refOffset = typeof dayOffset === "number" ? dayOffset : 0;
      var refToday = todayIso || getTodayIso();

      var itemsQuery = ctx.client
        .from("inventory_items")
        .select(
          "id, client_item_key, quantity, unit, size_value, size_unit, " +
          "cycle_days, cycle_days_manual, baseline_size_amount, baseline_size_group, " +
          "last_price, last_store, purchased_at, location, status, " +
          "manual_need_to_buy, is_manually_added, checked_for_order, thumb_key, " +
          "ingredients ( id, name, default_unit, shelf_life_days )"
        )
        .eq("user_id", ctx.userId)
        .order("purchased_at", { ascending: false });

      var receiptsQuery = ctx.client
        .from("receipts")
        .select(
          "id, client_receipt_key, store_name, purchased_at, total_amount, undo_snapshot, " +
          "stores ( id, name ), " +
          "receipt_items ( id, client_item_key, raw_name, quantity, unit, size_value, size_unit, total_price, cycle_days, line_index )"
        )
        .eq("user_id", ctx.userId)
        .order("purchased_at", { ascending: false });

      return Promise.all([itemsQuery, receiptsQuery]).then(function (results) {
        var itemsRes = results[0];
        var rcptsRes = results[1];
        if (itemsRes.error) {
          return { ok: false, schemaMissing: isSchemaMissingError(itemsRes.error), error: itemsRes.error, state: null };
        }
        if (rcptsRes.error) {
          return { ok: false, schemaMissing: isSchemaMissingError(rcptsRes.error), error: rcptsRes.error, state: null };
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
            cycleDays: Number(row.cycle_days) || Number(ing.shelf_life_days) || inferCycleDays(ing.name),
            cycleDaysManual: Boolean(row.cycle_days_manual),
            storageLocation: row.location || "fridge",
            boughtDay: refOffset - daysBetweenIso(purchaseDate, refToday),
            manualNeedToBuy: Boolean(row.manual_need_to_buy),
            isManuallyAdded: Boolean(row.is_manually_added),
            checkedForOrder: row.checked_for_order !== false
          }, idx, refOffset, refToday);
        }).filter(Boolean);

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
            addedItemIds: Array.isArray(undo.addedItemIds) ? undo.addedItemIds : [],
            prevItemMap: (undo.prevItemMap && typeof undo.prevItemMap === "object") ? undo.prevItemMap : {},
            items: sortedLines.map(function (line) {
              return {
                id: line.client_item_key || "",
                name: line.raw_name || "",
                price: Number(line.total_price) || 0,
                quantity: Number(line.quantity) || 1,
                sizeValue: line.size_value !== null && line.size_value !== undefined ? Number(line.size_value) : null,
                sizeUnit: line.size_unit || null,
                cycleDays: Number(line.cycle_days) || inferCycleDays(line.raw_name)
              };
            })
          }, idx, refOffset, refToday);
        }).filter(Boolean);

        return {
          ok: true,
          schemaMissing: false,
          state: { items: mappedItems, receipts: mappedReceipts }
        };
      }).catch(function (err) {
        return { ok: false, schemaMissing: isSchemaMissingError(err), error: err, state: null };
      });
    }

    function ensureStoreId(ctx, storeName, cache) {
      var trimmed = String(storeName || "").trim();
      if (!trimmed) return Promise.resolve(null);
      var key = trimmed.toLowerCase();
      if (cache[key]) return Promise.resolve(cache[key]);
      return ctx.client.rpc("ensure_store", { p_name: trimmed }).then(function (res) {
        if (res.error) throw res.error;
        cache[key] = res.data;
        return res.data;
      });
    }

    function ensureIngredientId(ctx, name, unit, shelfLifeDays, cache) {
      var trimmed = String(name || "").trim();
      if (!trimmed) return Promise.resolve(null);
      var key = trimmed.toLowerCase();
      if (cache[key]) return Promise.resolve(cache[key]);
      return ctx.client.rpc("ensure_ingredient", {
        p_name: trimmed,
        p_default_unit: unit || "ea",
        p_shelf_life_days: (isFinite(Number(shelfLifeDays)) && Number(shelfLifeDays) >= 1) ? Math.round(Number(shelfLifeDays)) : null
      }).then(function (res) {
        if (res.error) throw res.error;
        cache[key] = res.data;
        return res.data;
      });
    }

    function saveDomainState(domainState, dayOffset, todayIso) {
      var ctx = getAuthContext();
      if (!ctx) return Promise.resolve({ ok: false, schemaMissing: false });

      var normalized = normalizeDomainState(domainState, dayOffset, todayIso || getTodayIso());
      var storeCache = {};
      var ingCache = {};

      // 1) Upsert items & remove deleted items
      var itemPromises = normalized.items.map(function (it) {
        return ensureIngredientId(ctx, it.name, it.sizeUnit || "ea", it.cycleDays, ingCache).then(function (ingredientId) {
          return {
            user_id: ctx.userId,
            client_item_key: it.id,
            ingredient_id: ingredientId,
            quantity: it.quantity,
            unit: it.sizeUnit || "ea",
            size_value: it.sizeValue,
            size_unit: it.sizeUnit,
            cycle_days: it.cycleDays,
            cycle_days_manual: Boolean(it.cycleDaysManual),
            baseline_size_amount: it.baselineSizeAmount,
            baseline_size_group: it.baselineSizeGroup,
            last_price: it.price,
            last_store: it.lastStore || null,
            purchased_at: it.lastPurchaseDate + "T00:00:00Z",
            location: it.storageLocation || "fridge",
            manual_need_to_buy: Boolean(it.manualNeedToBuy),
            is_manually_added: Boolean(it.isManuallyAdded),
            checked_for_order: it.checkedForOrder !== false,
            thumb_key: it.thumbKey || null
          };
        });
      });

      return Promise.all(itemPromises).then(function (itemRows) {
        var keepItemKeys = itemRows.map(function (r) { return r.client_item_key; });
        var upsertItemsPromise = itemRows.length > 0
          ? ctx.client.from("inventory_items").upsert(itemRows, { onConflict: "user_id,client_item_key" })
          : Promise.resolve({ error: null });

        return upsertItemsPromise.then(function (upRes) {
          if (upRes && upRes.error) throw upRes.error;
          return ctx.client.from("inventory_items").select("id, client_item_key").eq("user_id", ctx.userId);
        }).then(function (existingRes) {
          if (existingRes.error) throw existingRes.error;
          var staleIds = (existingRes.data || [])
            .filter(function (row) { return row.client_item_key && keepItemKeys.indexOf(row.client_item_key) === -1; })
            .map(function (row) { return row.id; });
          if (staleIds.length === 0) return null;
          return ctx.client.from("inventory_items").delete().in("id", staleIds).eq("user_id", ctx.userId).then(function (delRes) {
            if (delRes.error) throw delRes.error;
          });
        });
      }).then(function () {
        // 2) Upsert receipts + replace receipt_items lines
        var receiptChain = Promise.resolve();
        var keepReceiptKeys = normalized.receipts.map(function (r) { return r.id; });

        normalized.receipts.forEach(function (rcpt) {
          receiptChain = receiptChain.then(function () {
            var totalAmount = rcpt.items.reduce(function (acc, it) { return acc + (Number(it.price) || 0); }, 0);
            return ensureStoreId(ctx, rcpt.storeName, storeCache).then(function (storeId) {
              return ctx.client
                .from("receipts")
                .upsert({
                  user_id: ctx.userId,
                  client_receipt_key: rcpt.id,
                  store_id: storeId,
                  store_name: rcpt.storeName,
                  purchased_at: rcpt.purchaseDate + "T00:00:00Z",
                  total_amount: Math.round(totalAmount * 100) / 100,
                  undo_snapshot: {
                    addedItemIds: rcpt.addedItemIds || [],
                    prevItemMap: rcpt.prevItemMap || {}
                  }
                }, { onConflict: "user_id,client_receipt_key" })
                .select("id")
                .single();
            }).then(function (rcptRes) {
              if (rcptRes.error) throw rcptRes.error;
              var receiptUuid = rcptRes.data.id;
              return ctx.client.from("receipt_items").delete().eq("receipt_id", receiptUuid).then(function (delLineRes) {
                if (delLineRes.error) throw delLineRes.error;
                return Promise.all(rcpt.items.map(function (line, lineIdx) {
                  return ensureIngredientId(ctx, line.name, line.sizeUnit || "ea", line.cycleDays, ingCache).then(function (ingId) {
                    var qty = Number(line.quantity) > 0 ? Number(line.quantity) : 1;
                    var totalP = Number(line.price) || 0;
                    return {
                      receipt_id: receiptUuid,
                      ingredient_id: ingId,
                      client_item_key: line.id || null,
                      raw_name: line.name,
                      quantity: qty,
                      unit: line.sizeUnit || "ea",
                      size_value: line.sizeValue,
                      size_unit: line.sizeUnit,
                      unit_price: Math.round((totalP / qty) * 100) / 100,
                      total_price: totalP,
                      cycle_days: line.cycleDays || null,
                      line_index: lineIdx
                    };
                  });
                }));
              }).then(function (lineRows) {
                if (!lineRows.length) return null;
                return ctx.client.from("receipt_items").insert(lineRows).then(function (insRes) {
                  if (insRes.error) throw insRes.error;
                });
              });
            });
          });
        });

        return receiptChain.then(function () {
          return ctx.client.from("receipts").select("id, client_receipt_key").eq("user_id", ctx.userId);
        }).then(function (existingRcpts) {
          if (existingRcpts.error) throw existingRcpts.error;
          var staleRcptIds = (existingRcpts.data || [])
            .filter(function (row) { return row.client_receipt_key && keepReceiptKeys.indexOf(row.client_receipt_key) === -1; })
            .map(function (row) { return row.id; });
          if (staleRcptIds.length === 0) return null;
          return ctx.client.from("receipts").delete().in("id", staleRcptIds).eq("user_id", ctx.userId).then(function (delRes) {
            if (delRes.error) throw delRes.error;
          });
        });
      }).then(function () {
        return { ok: true, schemaMissing: false };
      }).catch(function (err) {
        return { ok: false, schemaMissing: isSchemaMissingError(err), error: err };
      });
    }

    return {
      name: "supabase",
      loadDomainState: loadDomainState,
      saveDomainState: saveDomainState
    };
  }

  // ── 3. 통합 Store Facade (Local ↔ Supabase 자동 전환 + 1회 머지 + 폴백) ─────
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
    for (var r = 0; r < mergedReceipts.length; r++) {
      seenRcptIds[mergedReceipts[r].id] = true;
    }
    var locReceipts = localState.receipts || [];
    for (var k = 0; k < locReceipts.length; k++) {
      if (!seenRcptIds[locReceipts[k].id]) {
        mergedReceipts.push(deepClone(locReceipts[k]));
        seenRcptIds[locReceipts[k].id] = true;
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

    function warnSafe(msg) {
      if (typeof console !== "undefined" && console.warn) {
        console.warn("[NuvoriStore]", msg);
      }
    }

    function loadUiPrefs() {
      return local.loadUiPrefs();
    }

    function loadLocalDomainState(dayOffset, todayIso) {
      return local.loadDomainState(dayOffset, todayIso);
    }

    function saveSync(domainState, uiPrefs, todayIso) {
      // 1) 항상 로컬 캐시/UI 설정 동기 저장
      local.saveAll(domainState, uiPrefs, todayIso);

      // 2) 로그인 + 원격 활성 상태면 비동기 Supabase 동기화
      if (mode !== "supabase" || remoteDisabledForSession) {
        return Promise.resolve({ ok: true, mode: mode });
      }
      var prefs = uiPrefs || local.loadUiPrefs();
      return remote.saveDomainState(domainState, prefs.dayOffset, todayIso).then(function (res) {
        if (res.ok) return { ok: true, mode: "supabase" };
        if (res.schemaMissing) {
          remoteDisabledForSession = true;
          mode = "local_fallback";
          warnSafe("Supabase schema 0003 not applied yet — falling back to localStorage.");
          return { ok: true, mode: mode, degraded: true };
        }
        warnSafe("Supabase save failed — local cache retained.");
        return { ok: false, mode: mode };
      });
    }

    function onSessionChange(session, dayOffset, todayIso) {
      var nextUserId = (session && session.user && session.user.id) || null;
      if (!nextUserId) {
        var wasLoggedInSupabase = Boolean(activeUserId) && mode === "supabase";
        activeUserId = null;
        remoteDisabledForSession = false;
        mode = "local";
        if (wasLoggedInSupabase) {
          // 로그아웃 시 원격 계정의 로컬 캐시된 인벤토리/영수증을 비워 공용 기기 유출을 방지한다
          var emptyState = { items: [], receipts: [] };
          local.saveAll(emptyState, local.loadUiPrefs(), todayIso);
          return Promise.resolve({
            mode: mode,
            state: emptyState,
            loggedOut: true
          });
        }
        return Promise.resolve({
          mode: mode,
          state: local.loadDomainState(dayOffset, todayIso),
          loggedOut: false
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

      return remote.loadDomainState(dayOffset, todayIso).then(function (res) {
        if (!res.ok) {
          if (res.schemaMissing) {
            remoteDisabledForSession = true;
            mode = "local_fallback";
            warnSafe("Supabase schema 0003 not applied yet — using localStorage fallback.");
          } else {
            mode = "local_fallback";
            warnSafe("Supabase load unavailable — using localStorage fallback.");
          }
          return {
            mode: mode,
            state: local.loadDomainState(dayOffset, todayIso),
            degraded: true
          };
        }

        mode = "supabase";
        var localState = local.loadDomainState(dayOffset, todayIso);
        var merged = mergeDomainStates(res.state, localState);

        if (merged.addedFromLocal) {
          return remote.saveDomainState(merged.state, dayOffset, todayIso).then(function (syncRes) {
            if (!syncRes.ok && syncRes.schemaMissing) {
              remoteDisabledForSession = true;
              mode = "local_fallback";
            }
            local.saveAll(merged.state, local.loadUiPrefs(), todayIso);
            return { mode: mode, state: merged.state, migratedFromLocal: syncRes.ok };
          });
        }

        local.saveAll(merged.state, local.loadUiPrefs(), todayIso);
        return { mode: mode, state: merged.state, migratedFromLocal: false };
      });
    }

    return {
      getBackendMode: function () { return mode; },
      loadUiPrefs: loadUiPrefs,
      loadLocalDomainState: loadLocalDomainState,
      saveSync: saveSync,
      onSessionChange: onSessionChange,
      normalizeItem: normalizeItem,
      normalizeReceipt: normalizeReceipt,
      normalizeDomainState: normalizeDomainState,
      inferThumbKey: inferThumbKey,
      stripLegacyDemoData: stripLegacyDemoData
    };
  }

  var api = {
    DEFAULT_STORAGE_KEY: DEFAULT_STORAGE_KEY,
    createStore: createStore,
    createLocalStorageAdapter: createLocalStorageAdapter,
    createSupabaseAdapter: createSupabaseAdapter,
    normalizeItem: normalizeItem,
    normalizeReceipt: normalizeReceipt,
    normalizeDomainState: normalizeDomainState,
    inferThumbKey: inferThumbKey,
    stripLegacyDemoData: stripLegacyDemoData,
    isSchemaMissingError: isSchemaMissingError
  };

  if (typeof window !== "undefined") {
    window.NuvoriStore = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
