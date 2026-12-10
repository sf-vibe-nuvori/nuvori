/*
 * Nuvori Inventory Store 단위 테스트 (LocalStorageAdapter + SupabaseAdapter + Storage + Fallback)
 * 실행: node packages/store/tests/run-tests.js
 */
"use strict";

if (typeof globalThis.window === "undefined") {
  globalThis.window = globalThis;
}

require("../../../model/food-priors.js");
require("../../../model/hsmm-engine.js");
var storeLib = require("../inventory-store.js");

var passed = 0;
var failed = 0;

function assert(cond, msg) {
  if (cond) passed++;
  else {
    failed++;
    console.error("  FAIL: " + msg);
  }
}

function makeMemoryStorage() {
  var map = {};
  return {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
    setItem: function (k, v) { map[k] = String(v); },
    removeItem: function (k) { delete map[k]; },
    _dump: function () { return map; }
  };
}

// ── 경량 Mock Supabase Client (실제 0003 부분 인덱스 42P10 시뮬레이션 + Storage 포함) ──
function makeMockSupabase(opts) {
  var o = opts || {};
  var schemaMissing = Boolean(o.schemaMissing);
  var categorySchemaMissing = Boolean(o.categorySchemaMissing);
  var bucketMissing = Boolean(o.bucketMissing);
  var forceSignedUrlScheme = o.forceSignedUrlScheme || "https://vapzxslqrcvuuyfmpljy.supabase.co/storage/v1/object/sign/receipts/";
  var db = {
    food_categories: Array.isArray(o.foodCategories) ? JSON.parse(JSON.stringify(o.foodCategories)) : [],
    stores: [],
    ingredients: [],
    inventory_events: [],
    inventory_items: [],
    receipts: [],
    receipt_items: []
  };
  var storageObjects = {};
  var stats = {
    selects: 0,
    inserts: 0,
    updates: 0,
    deletes: 0,
    upserts: 0,
    rpcCalls: [],
    storageUploads: 0,
    storageSignedUrls: 0,
    storageDeletes: 0
  };
  var seq = 1;

  function matchesFilters(row, filters) {
    return filters.every(function (f) {
      if (f.type === "eq") return row[f.col] === f.val;
      if (f.type === "in") return f.val.indexOf(row[f.col]) !== -1;
      return true;
    });
  }

  function makeQuery(table) {
    var filters = [];
    var op = "select";
    var selectCols = "";
    var payload = null;
    var wantSingle = false;

    function exec() {
      if (schemaMissing) {
        return Promise.resolve({
          data: null,
          error: { code: "42703", message: "column inventory_items.size_value does not exist" }
        });
      }
      if (categorySchemaMissing) {
        if (table === "food_categories") {
          return Promise.resolve({
            data: null,
            error: { code: "42P01", message: "relation \"public.food_categories\" does not exist" }
          });
        }
        if (op === "select" && /category_code/.test(selectCols)) {
          return Promise.resolve({
            data: null,
            error: { code: "42703", message: "column " + table + ".category_code does not exist" }
          });
        }
        if ((op === "insert" || op === "update") && payload) {
          var arrP = Array.isArray(payload) ? payload : [payload];
          var hasCatCol = arrP.some(function (r) { return r && Object.prototype.hasOwnProperty.call(r, "category_code"); });
          if (hasCatCol) {
            return Promise.resolve({
              data: null,
              error: { code: "PGRST204", message: "Could not find the 'category_code' column of '" + table + "' in the schema cache" }
            });
          }
        }
      }
      if (op === "select") {
        stats.selects++;
        var rows = db[table].filter(function (row) {
          return matchesFilters(row, filters);
        }).map(function (r) {
          var copy = JSON.parse(JSON.stringify(r));
          if (table === "inventory_items") {
            copy.ingredients = db.ingredients.find(function (i) { return i.id === r.ingredient_id; }) || null;
          }
          if (table === "receipts") {
            copy.stores = db.stores.find(function (s) { return s.id === r.store_id; }) || null;
            copy.receipt_items = db.receipt_items.filter(function (li) { return li.receipt_id === r.id; });
          }
          return copy;
        });
        return Promise.resolve({ data: wantSingle ? (rows[0] || null) : rows, error: null });
      }
      if (op === "upsert") {
        stats.upserts++;
        // 실제 PostgreSQL 0003 부분 유니크 인덱스 동작을 재현: PostgREST upsert는 42P10 실패!
        return Promise.resolve({
          data: null,
          error: {
            code: "42P10",
            message: "there is no unique or exclusion constraint matching the ON CONFLICT specification"
          }
        });
      }
      if (op === "insert") {
        stats.inserts++;
        var ins = Array.isArray(payload) ? payload : [payload];
        // 실제 PostgreSQL 0004 UNIQUE INDEX (user_id, client_item_key / client_receipt_key) 검증
        var seenBatchKeys = {};
        for (var ci = 0; ci < ins.length; ci++) {
          var candRow = ins[ci];
          if (table === "inventory_items" && candRow.client_item_key) {
            var ik = candRow.user_id + "|" + candRow.client_item_key;
            var dupItem = seenBatchKeys[ik] || db.inventory_items.some(function (r) {
              return r.user_id === candRow.user_id && r.client_item_key === candRow.client_item_key;
            });
            if (dupItem) {
              return Promise.resolve({
                data: null,
                error: { code: "23505", message: "duplicate key value violates unique constraint \"inventory_items_user_client_key_uidx\"" }
              });
            }
            seenBatchKeys[ik] = true;
          }
          if (table === "receipts" && candRow.client_receipt_key) {
            var rk = candRow.user_id + "|" + candRow.client_receipt_key;
            var dupRcpt = seenBatchKeys[rk] || db.receipts.some(function (r) {
              return r.user_id === candRow.user_id && r.client_receipt_key === candRow.client_receipt_key;
            });
            if (dupRcpt) {
              return Promise.resolve({
                data: null,
                error: { code: "23505", message: "duplicate key value violates unique constraint \"receipts_user_client_key_uidx\"" }
              });
            }
            seenBatchKeys[rk] = true;
          }
        }
        var createdList = ins.map(function (row) {
          var created = Object.assign({ id: "uuid_" + (seq++) }, JSON.parse(JSON.stringify(row)));
          db[table].push(created);
          return JSON.parse(JSON.stringify(created));
        });
        return Promise.resolve({ data: wantSingle ? createdList[0] : createdList, error: null });
      }
      if (op === "update") {
        stats.updates++;
        var updatedList = [];
        db[table] = db[table].map(function (row) {
          if (!matchesFilters(row, filters)) return row;
          var merged = Object.assign({}, row, JSON.parse(JSON.stringify(payload)));
          updatedList.push(JSON.parse(JSON.stringify(merged)));
          return merged;
        });
        return Promise.resolve({ data: wantSingle ? (updatedList[0] || null) : updatedList, error: null });
      }
      if (op === "delete") {
        stats.deletes++;
        var removedReceiptIds = [];
        db[table] = db[table].filter(function (row) {
          var matches = matchesFilters(row, filters);
          if (matches && table === "receipts") removedReceiptIds.push(row.id);
          return !matches;
        });
        if (removedReceiptIds.length > 0) {
          db.receipt_items = db.receipt_items.filter(function (li) {
            return removedReceiptIds.indexOf(li.receipt_id) === -1;
          });
        }
        return Promise.resolve({ data: null, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    }

    var builder = {
      select: function (cols) { selectCols = String(cols || ""); return builder; },
      upsert: function (p) { op = "upsert"; payload = p; return builder; },
      insert: function (p) { op = "insert"; payload = p; return builder; },
      update: function (p) { op = "update"; payload = p; return builder; },
      delete: function () { op = "delete"; return builder; },
      eq: function (col, val) { filters.push({ type: "eq", col: col, val: val }); return builder; },
      in: function (col, val) { filters.push({ type: "in", col: col, val: val }); return builder; },
      order: function () { return builder; },
      single: function () { wantSingle = true; return exec(); },
      then: function (res, rej) { return exec().then(res, rej); }
    };
    return builder;
  }

  return {
    _db: db,
    _storage: storageObjects,
    _stats: stats,
    _setBucketMissing: function (flag) { bucketMissing = Boolean(flag); },
    _setSignedUrlPrefix: function (prefix) { forceSignedUrlScheme = prefix; },
    from: function (table) { return makeQuery(table); },
    rpc: function (fnName, args) {
      stats.rpcCalls.push({ fn: fnName, args: args });
      if (schemaMissing) {
        return Promise.resolve({ data: null, error: { code: "42883", message: "function public." + fnName + " does not exist" } });
      }
      if (categorySchemaMissing && fnName === "ensure_ingredient_with_category") {
        return Promise.resolve({ data: null, error: { code: "42883", message: "function public.ensure_ingredient_with_category does not exist" } });
      }
      if (fnName === "ensure_store") {
        var foundS = db.stores.find(function (s) { return s.name.toLowerCase() === args.p_name.toLowerCase(); });
        if (foundS) return Promise.resolve({ data: foundS.id, error: null });
        var newS = { id: seq++, name: args.p_name };
        db.stores.push(newS);
        return Promise.resolve({ data: newS.id, error: null });
      }
      if (fnName === "ensure_ingredient" || fnName === "ensure_ingredient_with_category") {
        var foundI = db.ingredients.find(function (i) { return i.name.toLowerCase() === args.p_name.toLowerCase(); });
        if (foundI) {
          if (args.p_category_code && !foundI.category_code) foundI.category_code = args.p_category_code;
          if (args.p_opened_shelf_life_days && !foundI.opened_shelf_life_days) foundI.opened_shelf_life_days = args.p_opened_shelf_life_days;
          return Promise.resolve({ data: foundI.id, error: null });
        }
        var newI = {
          id: seq++,
          name: args.p_name,
          default_unit: args.p_default_unit,
          shelf_life_days: args.p_shelf_life_days,
          category_code: args.p_category_code || null,
          opened_shelf_life_days: args.p_opened_shelf_life_days || null
        };
        db.ingredients.push(newI);
        return Promise.resolve({ data: newI.id, error: null });
      }
      return Promise.resolve({ data: null, error: { code: "42883", message: "unknown rpc" } });
    },
    storage: {
      from: function (bucket) {
        return {
          upload: function (path, body) {
            stats.storageUploads++;
            if (bucketMissing || bucket !== "receipts") {
              return Promise.resolve({ data: null, error: { statusCode: "404", error: "NoSuchBucket", message: "Bucket not found" } });
            }
            storageObjects[path] = body;
            return Promise.resolve({ data: { path: path }, error: null });
          },
          createSignedUrl: function (path, ttl) {
            stats.storageSignedUrls++;
            if (bucketMissing || bucket !== "receipts") {
              return Promise.resolve({ data: null, error: { statusCode: "404", error: "NoSuchBucket", message: "Bucket not found" } });
            }
            if (!Object.prototype.hasOwnProperty.call(storageObjects, path)) {
              return Promise.resolve({ data: null, error: { statusCode: "404", message: "Object not found" } });
            }
            return Promise.resolve({
              data: { signedUrl: forceSignedUrlScheme + path + "?token=mock&exp=" + ttl },
              error: null
            });
          },
          remove: function (paths) {
            stats.storageDeletes++;
            (paths || []).forEach(function (p) { delete storageObjects[p]; });
            return Promise.resolve({ data: [], error: null });
          },
          list: function (prefix) {
            var pfx = String(prefix || "") + "/";
            var items = Object.keys(storageObjects)
              .filter(function (k) { return k.indexOf(pfx) === 0; })
              .map(function (k) { return { name: k.slice(pfx.length) }; });
            return Promise.resolve({ data: items, error: null });
          }
        };
      }
    }
  };
}

// 최소 유효 JPEG 헤더 바이트 (FF D8 FF E0 ...)
var VALID_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString("base64");
var FAKE_HTML_BASE64 = Buffer.from("<script>alert(1)</script>", "utf8").toString("base64");

async function runAll() {
  // 1) LocalStorage 레거시 데이터 하위호환 (quantity/size 없는 구 JSON 로드)
  console.log("LocalStorageAdapter — 레거시 하위호환 & 데모 제거");
  var mem = makeMemoryStorage();
  mem.setItem("nuvori_poc_state_v2", JSON.stringify({
    subMode: "buy",
    recipeMode: "list",
    dayOffset: 3,
    items: [
      { id: "eggs", name: "유기농 계란 (12구)", price: 5.5, cycleDays: 10, boughtDay: 0, lastPurchaseDate: "2026-11-02" },
      { id: "custom_1", name: "오트밀크", price: 4.99, cycleDays: 8, boughtDay: 0, lastPurchaseDate: "2026-11-26" }
    ],
    receipts: []
  }));
  var store1 = storeLib.createStore({ storage: mem });
  var prefs = store1.loadUiPrefs();
  var loaded = store1.loadLocalDomainState(prefs.dayOffset, "2026-11-29");
  assert(prefs.subMode === "buy" && prefs.dayOffset === 3, "UI prefs 로드");
  assert(loaded.items.length === 1 && loaded.items[0].id === "custom_1", "레거시 데모 아이템 제거 & 실데이터 유지");
  assert(loaded.items[0].quantity === 1 && loaded.items[0].sizeValue === null && loaded.items[0].sizeUnit === null,
    "quantity/size 없는 레거시 아이템 안전 기본값 채움");
  console.log("  -> OK\n");

  // 2) Supabase 0003 스키마 미적용 시 Graceful Fallback (무크래시 검증)
  console.log("SupabaseAdapter — 0003 스키마 미적용 시 자동 LocalStorage 폴백");
  var brokenSb = makeMockSupabase({ schemaMissing: true });
  var session = { user: { id: "550e8400-e29b-41d4-a716-446655440001" } };
  var storeFallback = storeLib.createStore({
    storage: mem,
    getSupabaseClient: function () { return brokenSb; },
    getSession: function () { return session; }
  });
  var fbRes = await storeFallback.onSessionChange(session, 0, "2026-11-29");
  assert(fbRes.mode === "local_fallback" && fbRes.degraded === true, "0003 미적용 시 local_fallback 전환");
  assert(fbRes.state.items.length === 1 && fbRes.state.items[0].name === "오트밀크", "폴백 시 로컬 데이터 무손실 유지");
  console.log("  -> OK\n");

  // 3) Supabase 정상 연동: 42P10 회피 (upsert 0회, SELECT->INSERT/UPDATE) + image_path + 직렬 큐 + saveUiPrefs 무호출
  console.log("SupabaseAdapter — 42P10 회피(SELECT->UPDATE/INSERT) + image_path + 직렬 저장 + 토큰 리프레시 가드");
  var okSb = makeMockSupabase({ schemaMissing: false });
  var mem2 = makeMemoryStorage();
  var uid1 = "550e8400-e29b-41d4-a716-446655440001";
  var activeSession = { user: { id: uid1 } };
  var storeRemote = storeLib.createStore({
    storage: mem2,
    getSupabaseClient: function () { return okSb; },
    getSession: function () { return activeSession; }
  });

  // 비로그인 상태에서 로컬에 1개 저장
  var loggedOutStore = storeLib.createStore({ storage: mem2 });
  await loggedOutStore.saveSync({
    items: [{
      id: "custom_milk", name: "유기농 우유", price: 5.99, lastStore: "Trader Joe's",
      lastPurchaseDate: "2026-11-28", quantity: 2, sizeValue: 64, sizeUnit: "fl_oz",
      cycleDays: 8, boughtDay: -1, manualNeedToBuy: false, isManuallyAdded: false, checkedForOrder: true
    }],
    receipts: [{
      id: "rcpt_1", storeName: "Trader Joe's", purchaseDate: "2026-11-28",
      addedItemIds: ["custom_milk"], prevItemMap: {},
      items: [{ id: "custom_milk", name: "유기농 우유", price: 5.99, quantity: 2, sizeValue: 64, sizeUnit: "fl_oz", cycleDays: 8 }]
    }]
  }, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-29");

  // 로그인 → 로컬 데이터 자동 Supabase 업로드 (upsert 호출 0회!)
  var loginRes = await storeRemote.onSessionChange(activeSession, 0, "2026-11-29");
  assert(loginRes.mode === "supabase" && loginRes.migratedFromLocal === true, "로그인 시 Supabase 모드 전환 & 로컬 머지 성공");
  assert(okSb._stats.upserts === 0, "부분 인덱스 42P10 유발하는 upsert 호출 0회 확인");
  assert(okSb._db.stores.length === 1 && okSb._db.ingredients.length === 1, "ensure_store / ensure_ingredient RPC 호출 확인");
  assert(okSb._db.inventory_items.length === 1 && okSb._db.inventory_items[0].size_value === 64 && okSb._db.inventory_items[0].size_unit === "fl_oz",
    "Supabase inventory_items에 quantity/size_value/size_unit 저장");
  assert(okSb._db.receipt_items.length === 1 && okSb._db.receipt_items[0].quantity === 2,
    "Supabase receipt_items에 quantity 저장");

  // 동일 사용자 토큰 리프레시 시 중복 로드/덮어쓰기 차단
  var selectsBeforeRefresh = okSb._stats.selects;
  var refreshRes = await storeRemote.onSessionChange(activeSession, 0, "2026-11-29");
  assert(refreshRes.unchanged === true && okSb._stats.selects === selectsBeforeRefresh,
    "동일 사용자 토큰 리프레시 시 원격 중복 로드 생략");

  // UI 설정 저장(saveUiPrefs)은 Supabase를 전혀 호출하지 않아야 함
  var writesBeforePrefs = okSb._stats.inserts + okSb._stats.updates + okSb._stats.deletes;
  storeRemote.saveUiPrefs(loginRes.state, { subMode: "buy", recipeMode: "list", dayOffset: 7 }, "2026-11-29");
  assert((okSb._stats.inserts + okSb._stats.updates + okSb._stats.deletes) === writesBeforePrefs,
    "saveUiPrefs는 원격 Supabase 쓰기 호출 0회");

  // 4) 영수증 이미지 업로드 + 보안 검증 + Signed URL + image_path DB 라운드트립
  console.log("Supabase Storage — 영수증 이미지 업로드, 매직바이트/경로 경계 검증, Signed URL, 삭제");
  // 비-JPEG(HTML 스크립트) 업로드 차단
  var badMime = await storeRemote.uploadReceiptImage("rcpt_1", FAKE_HTML_BASE64);
  assert(badMime.ok === false && badMime.errorCode === "INVALID_MIME", "비-JPEG(HTML) 업로드 클라이언트 매직바이트 차단");

  // 버킷 미생성 시 graceful degradation (bucketMissing=true)
  okSb._setBucketMissing(true);
  var missBucketRes = await storeRemote.uploadReceiptImage("rcpt_1", VALID_JPEG_BASE64);
  assert(missBucketRes.ok === false && missBucketRes.bucketMissing === true, "버킷 미생성 시 bucketMissing=true 안전 반환");
  okSb._setBucketMissing(false);

  // 정상 JPEG 업로드
  var upRes = await storeRemote.uploadReceiptImage("rcpt_1", VALID_JPEG_BASE64);
  assert(upRes.ok === true && typeof upRes.imagePath === "string", "유효 JPEG 업로드 성공");
  assert(upRes.imagePath.indexOf(uid1 + "/") === 0 && /\.jpg$/.test(upRes.imagePath),
    "사용자 폴더 격리 + 예측 불가 랜덤 파일명(.jpg) 생성: " + upRes.imagePath);

  // receipt.imagePath를 붙여 기존 행 UPDATE (UUID 보존 + image_path 저장)
  var origItemUuid = okSb._db.inventory_items[0].id;
  var origRcptUuid = okSb._db.receipts[0].id;
  loginRes.state.items[0].price = 6.49;
  loginRes.state.receipts[0].imagePath = upRes.imagePath;

  // 동시 2회 saveSync 호출 -> 직렬 큐로 안전 처리
  var p1 = storeRemote.saveSync(loginRes.state, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-29");
  loginRes.state.items[0].price = 6.99;
  var p2 = storeRemote.saveSync(loginRes.state, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-29");
  var [r1, r2] = await Promise.all([p1, p2]);
  assert(r1.ok === true && r2.ok === true, "동시 saveSync 직렬 큐 정상 완료");
  assert(okSb._db.inventory_items.length === 1 && okSb._db.inventory_items[0].id === origItemUuid && okSb._db.inventory_items[0].last_price === 6.99,
    "기존 inventory_items 행 제자리 UPDATE (UUID 보존 & 최종값 반영)");
  assert(okSb._db.receipts.length === 1 && okSb._db.receipts[0].id === origRcptUuid && okSb._db.receipts[0].image_path === upRes.imagePath,
    "기존 receipts 행 제자리 UPDATE & image_path 저장");

  // Signed URL 발급 및 보안 경계 검증
  var urlRes = await storeRemote.getReceiptImageUrl(upRes.imagePath, 300);
  assert(urlRes.ok === true && /^https:\/\//.test(urlRes.signedUrl), "본인 영수증 이미지 HTTPS Signed URL 발급");

  // 타 사용자 경로 & 경로 순회 차단
  var otherUserRes = await storeRemote.getReceiptImageUrl("550e8400-e29b-41d4-a716-446655449999/abcdef0123456789.jpg");
  assert(otherUserRes.ok === false && otherUserRes.errorCode === "INVALID_PATH", "타 사용자 imagePath 접근 사전 차단");
  var traversalRes = await storeRemote.getReceiptImageUrl(uid1 + "/../550e8400-e29b-41d4-a716-446655449999/abcdef0123456789.jpg");
  assert(traversalRes.ok === false && traversalRes.errorCode === "INVALID_PATH", "경로 순회(..) 사전 차단");

  // 비-HTTPS Signed URL 응답(예: javascript:) 차단
  okSb._setSignedUrlPrefix("javascript:alert(1)//");
  var badUrlRes = await storeRemote.getReceiptImageUrl(upRes.imagePath);
  assert(badUrlRes.ok === false && badUrlRes.errorCode === "INVALID_URL", "비-HTTPS Signed URL 차단");
  okSb._setSignedUrlPrefix("https://vapzxslqrcvuuyfmpljy.supabase.co/storage/v1/object/sign/receipts/");

  // 새 기기(빈 localStorage)에서 동일 계정 로그인 → 원격에서 imagePath 포함 완벽 복원
  var storeNewDevice = storeLib.createStore({
    storage: makeMemoryStorage(),
    getSupabaseClient: function () { return okSb; },
    getSession: function () { return activeSession; }
  });
  var reloadRes = await storeNewDevice.onSessionChange(activeSession, 0, "2026-11-29");
  assert(reloadRes.mode === "supabase" && reloadRes.state.items.length === 1, "새 기기에서 원격 아이템 로드");
  assert(reloadRes.state.items[0].quantity === 2 && reloadRes.state.items[0].sizeValue === 64 && reloadRes.state.items[0].sizeUnit === "fl_oz",
    "새 기기에서도 quantity/sizeValue/sizeUnit 무손실 복원");
  assert(reloadRes.state.receipts.length === 1 && reloadRes.state.receipts[0].imagePath === upRes.imagePath,
    "새 기기에서도 영수증 imagePath 무손실 복원");

  // 영수증 삭제 + 이미지 삭제 동기화
  var delImgRes = await storeNewDevice.deleteReceiptImage(upRes.imagePath);
  assert(delImgRes.ok === true && !Object.prototype.hasOwnProperty.call(okSb._storage, upRes.imagePath),
    "영수증 삭제 시 Storage 이미지 제거");
  await storeNewDevice.saveSync({ items: [], receipts: [] }, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-29");
  assert(okSb._db.inventory_items.length === 0 && okSb._db.receipts.length === 0 && okSb._db.receipt_items.length === 0,
    "삭제된 아이템/영수증/라인 원격 정리 확인");

  // 로그아웃 시 local 모드로 안전 복귀 + 공용 기기 보호를 위해 원격 캐시 비움
  activeSession = null;
  var logoutRes = await storeNewDevice.onSessionChange(null, 0, "2026-11-29");
  assert(logoutRes.mode === "local" && logoutRes.loggedOut === true, "로그아웃 시 로컬 모드 복귀");
  assert(logoutRes.state.items.length === 0 && logoutRes.state.receipts.length === 0, "로그아웃 시 원격 계정 캐시 초기화");
  console.log("  -> OK\n");

  // 5) cloudSynced SSOT (좀비 부활 차단) + client_*_key=null 잔여 행 삭제 + clearAllData 완전 클린업
  console.log("SupabaseAdapter — 좀비 부활 차단(cloudSynced) & clearAllData(DB+Storage+Local) 완전 클린업");
  var cleanMem = makeMemoryStorage();
  var cleanSb = makeMockSupabase({ schemaMissing: false });
  var cleanSession = { user: { id: uid1 } };
  var cleanStore = storeLib.createStore({
    storage: cleanMem,
    getSupabaseClient: function () { return cleanSb; },
    getSession: function () { return cleanSession; }
  });
  await cleanStore.onSessionChange(cleanSession, 0, "2026-11-29");
  var upClean = await cleanStore.uploadReceiptImage("rcpt_c1", VALID_JPEG_BASE64);
  await cleanStore.saveSync({
    items: [{ id: "c_milk", name: "유당프리 우유", price: 5.99, lastStore: "H-Mart", lastPurchaseDate: "2026-11-30", quantity: 1, cycleDays: 7, boughtDay: 0 }],
    receipts: [{ id: "rcpt_c1", storeName: "H-Mart", purchaseDate: "2026-11-30", imagePath: upClean.imagePath, addedItemIds: ["c_milk"], prevItemMap: {}, items: [{ id: "c_milk", name: "유당프리 우유", price: 5.99, quantity: 1, cycleDays: 7 }] }]
  }, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-30");
  // 원격 DB에 client_receipt_key=null인 예전 잔여 행이 있다고 가정
  cleanSb._db.receipts.push({ id: "legacy_null_key_uuid", user_id: uid1, client_receipt_key: null, store_name: "OldMart", purchased_at: "2026-11-01T00:00:00Z" });

  // clearAllData() 실행 -> DB + Storage + localStorage 전부 완전 삭제
  var clrRes = await cleanStore.clearAllData("2026-11-30");
  assert(clrRes.ok === true && clrRes.deletedImages === 1, "clearAllData Storage 이미지 1장 포함 삭제 성공");
  assert(cleanSb._db.inventory_items.length === 0 && cleanSb._db.receipts.length === 0 && cleanSb._db.receipt_items.length === 0,
    "clearAllData 원격 DB 테이블 0건 확인");
  assert(Object.keys(cleanSb._storage).length === 0, "clearAllData 원격 Storage 버킷 0건 확인");

  // 다른 탭(cloudSynced=true)의 오래된 localStorage 캐시가 남아 있어도 새로고침 시 좀비 부활 차단!
  cleanMem.setItem("nuvori_poc_state_v2", JSON.stringify({
    subMode: "inventory", recipeMode: "list", dayOffset: 0, cloudSynced: true,
    items: [{ id: "zombie_1", name: "좀비 우유", price: 4.5, cycleDays: 7, boughtDay: 0, lastPurchaseDate: "2026-11-30" }],
    receipts: [{ id: "zombie_rcpt", storeName: "H-Mart", purchaseDate: "2026-11-30", items: [{ name: "좀비 우유", price: 4.5 }] }]
  }));
  var reloadAfterClean = storeLib.createStore({
    storage: cleanMem,
    getSupabaseClient: function () { return cleanSb; },
    getSession: function () { return cleanSession; }
  });
  var ssotRes = await reloadAfterClean.onSessionChange(cleanSession, 0, "2026-11-30");
  assert(ssotRes.state.items.length === 0 && ssotRes.state.receipts.length === 0 && cleanSb._db.receipts.length === 0,
    "cloudSynced=true 브라우저는 삭제된 예전 데이터를 localStorage에서 부활시키지 않음");

  // 6) '안 살래요'(dismissed=true) 새로고침 생존 + 재구매(lastPurchaseDate 변경) 시 자동 해제
  var dMem = makeMemoryStorage();
  var dSb = makeMockSupabase({ schemaMissing: false });
  var dStore = storeLib.createStore({
    storage: dMem,
    getSupabaseClient: function () { return dSb; },
    getSession: function () { return cleanSession; }
  });
  await dStore.onSessionChange(cleanSession, 0, "2026-11-30");
  await dStore.saveSync({
    items: [{ id: "d_milk", name: "우유", price: 5.0, lastStore: "TJ", lastPurchaseDate: "2026-11-30", quantity: 1, cycleDays: 7, boughtDay: 0, dismissed: true }],
    receipts: []
  }, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-30");

  // 새로고침 시뮬레이션: 원격 DB에는 dismissed 컬럼이 없어도 nuvori_dismissed_v1으로 유지
  var dStoreReload = storeLib.createStore({
    storage: dMem,
    getSupabaseClient: function () { return dSb; },
    getSession: function () { return cleanSession; }
  });
  var dReloadRes = await dStoreReload.onSessionChange(cleanSession, 0, "2026-11-30");
  assert(dReloadRes.state.items[0].dismissed === true, "dismissed=true가 cloudSynced 새로고침 후에도 유지됨");

  // 재구매로 purchased_at이 2026-12-10으로 바뀌면 dismissed 자동 해제!
  dSb._db.inventory_items[0].purchased_at = "2026-12-10T00:00:00Z";
  var dStoreRepurchase = storeLib.createStore({
    storage: dMem,
    getSupabaseClient: function () { return dSb; },
    getSession: function () { return cleanSession; }
  });
  var dRepRes = await dStoreRepurchase.onSessionChange(cleanSession, 0, "2026-12-10");
  assert(dRepRes.state.items[0].dismissed === false, "재구매(lastPurchaseDate 변경) 시 dismissed 자동 해제");
  console.log("  -> OK\n");

  // 6) 0005 food_categories DB 마스터 연동 + ensure_ingredient_with_category + 0005 미적용 시 무중단 0003 폴백
  console.log("SupabaseAdapter — 0005 food_categories 마스터 로드 & category_code 라운드트립 & 무중단 폴백");
  var fp = globalThis.NuvoriFoodPriors;
  fp.resetToBuiltinPriors();
  var sb0005 = makeMockSupabase({
    schemaMissing: false,
    foodCategories: [
      {
        code: "pickled_banchan",
        label_ko: "절임반찬 (DB 시드)",
        default_storage: "fridge",
        base_cycle_days: 14,
        opened_shelf_life_days: 21,
        unopened_shelf_life_days: 75,
        default_pack_amount: 250,
        default_pack_group: "weight_g",
        observed_sample_count: 0,
        observed_median_cycle_days: null,
        source_ref: "DB Master Seed"
      }
    ]
  });
  var store0005 = storeLib.createStore({
    storage: makeMemoryStorage(),
    getSupabaseClient: function () { return sb0005; },
    getSession: function () { return cleanSession; }
  });
  await store0005.onSessionChange(cleanSession, 0, "2026-11-30");
  assert(fp.resolveFoodPrior({ name: "대림 선 꼬들무" }).baseCycleDays === 14,
    "로그인 시 DB food_categories 마스터 값(14일)이 런타임 Prior KB에 자동 반영됨");
  var save0005 = await store0005.saveSync({
    items: [{
      id: "kk_1", name: "대림 선 꼬들무", price: 3.99, lastStore: "H-Mart",
      lastPurchaseDate: "2026-11-30", quantity: 1, categoryCode: "pickled_banchan",
      cycleDays: 14, storageLocation: "fridge", boughtDay: 0
    }],
    receipts: [{
      id: "rcpt_kk", storeName: "H-Mart", purchaseDate: "2026-11-30",
      addedItemIds: ["kk_1"], prevItemMap: {},
      items: [{ id: "kk_1", name: "대림 선 꼬들무", price: 3.99, quantity: 1, categoryCode: "pickled_banchan", cycleDays: 14 }]
    }]
  }, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-30");
  assert(save0005.ok === true, "0005 모드 저장 성공");
  assert(sb0005._db.inventory_items[0].category_code === "pickled_banchan", "inventory_items.category_code 저장");
  assert(sb0005._db.receipt_items[0].category_code === "pickled_banchan", "receipt_items.category_code 저장");
  assert(sb0005._db.ingredients[0].category_code === "pickled_banchan" && sb0005._db.ingredients[0].opened_shelf_life_days === 21,
    "ensure_ingredient_with_category로 ingredients 마스터에 category_code + opened_shelf_life_days 저장");

  // 0005 미적용 원격 DB (0003/0004만 적용된 상태)에서도 크래시·로컬강등 없이 무중단 동작!
  fp.resetToBuiltinPriors();
  var sbPre0005 = makeMockSupabase({ schemaMissing: false, categorySchemaMissing: true });
  var storePre0005 = storeLib.createStore({
    storage: makeMemoryStorage(),
    getSupabaseClient: function () { return sbPre0005; },
    getSession: function () { return cleanSession; }
  });
  var preLoad = await storePre0005.onSessionChange(cleanSession, 0, "2026-11-30");
  assert(preLoad.mode === "supabase", "0005 미적용 상태에서도 Supabase 모드 유지 (로컬 강등 없음)");
  var preSave = await storePre0005.saveSync({
    items: [{
      id: "kk_pre", name: "대림 선 꼬들무", price: 3.99, lastStore: "H-Mart",
      lastPurchaseDate: "2026-11-30", quantity: 1, categoryCode: "pickled_banchan",
      cycleDays: 12, storageLocation: "fridge", boughtDay: 0
    }],
    receipts: []
  }, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-30");
  assert(preSave.ok === true && sbPre0005._db.inventory_items.length === 1,
    "0005 미적용 시 category_code 자동 생략 + ensure_ingredient 폴백으로 정상 저장");
  assert(!Object.prototype.hasOwnProperty.call(sbPre0005._db.inventory_items[0], "category_code"),
    "0005 미적용 폴백 시 category_code 컬럼 미전송 확인");
  fp.resetToBuiltinPriors();
  console.log("  -> OK\n");

  // 7) 영수증 rawName 보존 + Supabase 라운드트립 (정규화 name ↔ 원문 raw_name 무손실 매핑)
  console.log("LocalStorage & SupabaseAdapter — receipt item rawName 보존 및 별칭 라운드트립");
  var sbAlias = makeMockSupabase({ schemaMissing: false });
  var memAlias = makeMemoryStorage();
  var storeAlias = storeLib.createStore({
    storage: memAlias,
    getSupabaseClient: function () { return sbAlias; },
    getSession: function () { return cleanSession; }
  });
  await storeAlias.onSessionChange(cleanSession, 0, "2026-11-30");
  var saveAlias = await storeAlias.saveSync({
    items: [{
      id: "milk_1", name: "우유", price: 5.99, lastStore: "Costco",
      lastPurchaseDate: "2026-11-30", quantity: 1, sizeValue: 1.89, sizeUnit: "l",
      categoryCode: "milk_fresh_dairy", cycleDays: 8, storageLocation: "fridge", boughtDay: 0
    }],
    receipts: [{
      id: "rcpt_alias", storeName: "Costco", purchaseDate: "2026-11-30",
      addedItemIds: ["milk_1"], prevItemMap: {},
      items: [{
        id: "milk_1", name: "우유", rawName: "KS ORG WHOLE MLK 64OZ",
        price: 5.99, quantity: 1, sizeValue: 1.89, sizeUnit: "l",
        categoryCode: "milk_fresh_dairy", cycleDays: 8
      }]
    }]
  }, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-11-30");
  assert(saveAlias.ok === true, "별칭 포함 영수증 저장 성공");
  assert(sbAlias._db.receipt_items[0].raw_name === "KS ORG WHOLE MLK 64OZ",
    "Supabase receipt_items.raw_name에 원문 저장");
  assert(sbAlias._db.ingredients[0].name === "우유",
    "Supabase ingredients 마스터에는 정규화 이름('우유') 저장");

  // 새 기기에서 로그인 로드 시 canonical name('우유')과 rawName('KS ORG WHOLE MLK 64OZ') 모두 복원
  var storeAliasDevice2 = storeLib.createStore({
    storage: makeMemoryStorage(),
    getSupabaseClient: function () { return sbAlias; },
    getSession: function () { return cleanSession; }
  });
  var reloadAlias = await storeAliasDevice2.onSessionChange(cleanSession, 0, "2026-11-30");
  assert(reloadAlias.mode === "supabase" && reloadAlias.state.receipts.length === 1, "새 기기 영수증 로드 성공");
  var loadedLine = reloadAlias.state.receipts[0].items[0];
  assert(loadedLine.name === "우유" && loadedLine.rawName === "KS ORG WHOLE MLK 64OZ" && loadedLine.id === "milk_1",
    "새 기기 로드 시 정규화 name('우유') + 원문 rawName('KS ORG WHOLE MLK 64OZ') 모두 무손실 복원");
  console.log("  -> OK\n");

  // 8) stapleOverride / stapleTier 클라이언트 사이드카 영속성 (Supabase 재로드 후에도 유지 + 로그아웃 시 클린업)
  console.log("LocalStorage & SupabaseAdapter — stapleOverride/stapleTier 유지 및 로그아웃 초기화");
  var spMem = makeMemoryStorage();
  var spSb = makeMockSupabase({ schemaMissing: false });
  var spStore = storeLib.createStore({
    storage: spMem,
    getSupabaseClient: function () { return spSb; },
    getSession: function () { return cleanSession; }
  });
  await spStore.onSessionChange(cleanSession, 0, "2026-12-10");
  await spStore.saveSync({
    items: [
      { id: "mc_1", name: "마스카포네 치즈", price: 6.49, lastPurchaseDate: "2026-11-20", cycleDays: 21, boughtDay: -20, stapleTier: "specialty", stapleOverride: "occasional" },
      { id: "eg_1", name: "계란", price: 5.99, lastPurchaseDate: "2026-11-15", cycleDays: 12, boughtDay: -25, stapleTier: "core_staple", stapleOverride: "staple" }
    ],
    receipts: []
  }, { subMode: "inventory", recipeMode: "list", dayOffset: 0 }, "2026-12-10");
  // 동일 브라우저 재시작(새 Store 인스턴스로 Supabase 로드) → stapleOverride/stapleTier 복원!
  var spStoreReload = storeLib.createStore({
    storage: spMem,
    getSupabaseClient: function () { return spSb; },
    getSession: function () { return cleanSession; }
  });
  var spReloadRes = await spStoreReload.onSessionChange(cleanSession, 0, "2026-12-10");
  var reMc = spReloadRes.state.items.find(function (x) { return x.id === "mc_1"; });
  var reEg = spReloadRes.state.items.find(function (x) { return x.id === "eg_1"; });
  assert(reMc && reMc.stapleOverride === "occasional" && reMc.stapleTier === "specialty",
    "Supabase 재로드 후에도 마스카포네 stapleOverride='occasional' 유지");
  assert(reEg && reEg.stapleOverride === "staple" && reEg.stapleTier === "core_staple",
    "Supabase 재로드 후에도 계란 stapleOverride='staple' 유지");
  // 로그아웃 시 사이드카 캐시 클린업
  await spStoreReload.onSessionChange(null, 0, "2026-12-10");
  assert(!spMem.getItem("nuvori_staple_prefs_v1") || spMem.getItem("nuvori_staple_prefs_v1") === "{}",
    "로그아웃 시 staple_prefs 캐시 안전 초기화");
  console.log("  -> OK\n");

  // 9) 중복 client_item_key / client_receipt_key 방어 및 연속 영수증 수정 동기화 (23505 차단)
  console.log("SupabaseAdapter — 중복 client_key 방어 & 연속 영수증 수정 저장 안정성");
  var dupMem = makeMemoryStorage();
  var dupSb = makeMockSupabase({ schemaMissing: false });
  var dupStore = storeLib.createStore({
    storage: dupMem,
    getSupabaseClient: function () { return dupSb; },
    getSession: function () { return cleanSession; }
  });
  await dupStore.onSessionChange(cleanSession, 0, "2026-12-10");
  var dupSave = await dupStore.saveSync({
    items: [
      { id: "same_key", name: "사과", price: 3.99, lastPurchaseDate: "2026-12-10", cycleDays: 12, boughtDay: 0 },
      { id: "same_key", name: "우유", price: 4.50, lastPurchaseDate: "2026-12-05", cycleDays: 8, boughtDay: -5 }
    ],
    receipts: [
      { id: "dup_rcpt", storeName: "H-Mart", purchaseDate: "2026-12-10", items: [{ id: "same_key", name: "사과", price: 3.99, quantity: 1, cycleDays: 12 }] },
      { id: "dup_rcpt", storeName: "H-Mart", purchaseDate: "2026-12-10", items: [{ id: "same_key", name: "사과", price: 3.99, quantity: 1, cycleDays: 12 }] }
    ]
  }, { subMode: "receipt", recipeMode: "list", dayOffset: 0 }, "2026-12-10");
  assert(dupSave.ok === true && dupSb._db.inventory_items.length === 1 && dupSb._db.receipts.length === 1,
    "중복 client_item_key / client_receipt_key 입력 시 23505 오류 없이 안전 중복 제거 저장");
  console.log("  -> OK\n");

  console.log("========================================");
  console.log("총 " + (passed + failed) + " assertions — 통과 " + passed + ", 실패 " + failed);
  if (failed > 0) process.exit(1);
}

runAll();
