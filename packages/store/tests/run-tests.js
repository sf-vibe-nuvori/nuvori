/*
 * Nuvori Inventory Store 단위 테스트 (LocalStorageAdapter + SupabaseAdapter + Fallback)
 * 실행: node packages/store/tests/run-tests.js
 */
"use strict";

if (typeof globalThis.window === "undefined") {
  globalThis.window = globalThis;
}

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

// ── 경량 Mock Supabase Client (0003 스키마 지원 / 미적용 시뮬레이션 둘 다 지원) ──
function makeMockSupabase(opts) {
  var o = opts || {};
  var schemaMissing = Boolean(o.schemaMissing);
  var db = {
    stores: [],
    ingredients: [],
    inventory_items: [],
    receipts: [],
    receipt_items: []
  };
  var seq = 1;

  function makeQuery(table) {
    var filters = [];
    var op = "select";
    var payload = null;
    var wantSingle = false;

    function exec() {
      if (schemaMissing) {
        return Promise.resolve({
          data: null,
          error: { code: "42703", message: "column inventory_items.size_value does not exist" }
        });
      }
      if (op === "select") {
        var rows = db[table].filter(function (row) {
          return filters.every(function (f) {
            if (f.type === "eq") return row[f.col] === f.val;
            if (f.type === "in") return f.val.indexOf(row[f.col]) !== -1;
            return true;
          });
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
        var list = Array.isArray(payload) ? payload : [payload];
        var out = [];
        list.forEach(function (row) {
          var keyCol = table === "inventory_items" ? "client_item_key" : "client_receipt_key";
          var idx = db[table].findIndex(function (e) {
            return e.user_id === row.user_id && e[keyCol] === row[keyCol];
          });
          if (idx !== -1) {
            db[table][idx] = Object.assign({}, db[table][idx], row);
            out.push(db[table][idx]);
          } else {
            var created = Object.assign({ id: "uuid_" + (seq++) }, row);
            db[table].push(created);
            out.push(created);
          }
        });
        return Promise.resolve({ data: wantSingle ? out[0] : out, error: null });
      }
      if (op === "insert") {
        var ins = Array.isArray(payload) ? payload : [payload];
        ins.forEach(function (row) {
          db[table].push(Object.assign({ id: "uuid_" + (seq++) }, row));
        });
        return Promise.resolve({ data: ins, error: null });
      }
      if (op === "delete") {
        db[table] = db[table].filter(function (row) {
          var matches = filters.every(function (f) {
            if (f.type === "eq") return row[f.col] === f.val;
            if (f.type === "in") return f.val.indexOf(row[f.col]) !== -1;
            return true;
          });
          return !matches;
        });
        return Promise.resolve({ data: null, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    }

    var builder = {
      select: function () { return builder; },
      upsert: function (p) { op = "upsert"; payload = p; return builder; },
      insert: function (p) { op = "insert"; payload = p; return builder; },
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
    from: function (table) { return makeQuery(table); },
    rpc: function (fnName, args) {
      if (schemaMissing) {
        return Promise.resolve({ data: null, error: { code: "42883", message: "function public." + fnName + " does not exist" } });
      }
      if (fnName === "ensure_store") {
        var foundS = db.stores.find(function (s) { return s.name.toLowerCase() === args.p_name.toLowerCase(); });
        if (foundS) return Promise.resolve({ data: foundS.id, error: null });
        var newS = { id: seq++, name: args.p_name };
        db.stores.push(newS);
        return Promise.resolve({ data: newS.id, error: null });
      }
      if (fnName === "ensure_ingredient") {
        var foundI = db.ingredients.find(function (i) { return i.name.toLowerCase() === args.p_name.toLowerCase(); });
        if (foundI) return Promise.resolve({ data: foundI.id, error: null });
        var newI = { id: seq++, name: args.p_name, default_unit: args.p_default_unit, shelf_life_days: args.p_shelf_life_days };
        db.ingredients.push(newI);
        return Promise.resolve({ data: newI.id, error: null });
      }
      return Promise.resolve({ data: null, error: { code: "42883", message: "unknown rpc" } });
    }
  };
}

async function runAll() {
  // 1) LocalStorage 레거시 데이터 하위호환 (quantity/size 없는 구 JSON 로드)
  console.log("LocalStorageAdapter — 레거시 하위호환 & 데모 제거");
  var mem = makeMemoryStorage();
  mem.setItem("nuvori_poc_state_v2", JSON.stringify({
    subMode: "buy",
    recipeMode: "list",
    dayOffset: 3,
    items: [
      { id: "eggs", name: "유기농 계란 (12구)", price: 5.5, cycleDays: 10, boughtDay: 0, lastPurchaseDate: "2026-11-02" }, // 구 데모 → 제거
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
  var session = { user: { id: "user-uuid-1" } };
  var storeFallback = storeLib.createStore({
    storage: mem,
    getSupabaseClient: function () { return brokenSb; },
    getSession: function () { return session; }
  });
  var fbRes = await storeFallback.onSessionChange(session, 0, "2026-11-29");
  assert(fbRes.mode === "local_fallback" && fbRes.degraded === true, "0003 미적용 시 local_fallback 전환");
  assert(fbRes.state.items.length === 1 && fbRes.state.items[0].name === "오트밀크", "폴백 시 로컬 데이터 무손실 유지");
  console.log("  -> OK\n");

  // 3) Supabase 정상 연동: 로그인 시 로컬→원격 1회 동기화 + quantity/size 왕복 + 삭제 동기화
  console.log("SupabaseAdapter — 로그인 머지 + RPC + quantity/size 라운드트립 + 로그아웃");
  var okSb = makeMockSupabase({ schemaMissing: false });
  var mem2 = makeMemoryStorage();
  var activeSession = { user: { id: "user-uuid-1" } };
  var storeRemote = storeLib.createStore({
    storage: mem2,
    getSupabaseClient: function () { return okSb; },
    getSession: function () { return activeSession; }
  });

  // 비로그인 상태에서 로컬에 1개 저장
  await storeRemote.saveSync({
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

  // 로그인 → 로컬 데이터 자동 Supabase 업로드
  var loginRes = await storeRemote.onSessionChange(activeSession, 0, "2026-11-29");
  assert(loginRes.mode === "supabase" && loginRes.migratedFromLocal === true, "로그인 시 Supabase 모드 전환 & 로컬 머지");
  assert(okSb._db.stores.length === 1 && okSb._db.ingredients.length === 1, "ensure_store / ensure_ingredient RPC 호출 확인");
  assert(okSb._db.inventory_items.length === 1 && okSb._db.inventory_items[0].size_value === 64 && okSb._db.inventory_items[0].size_unit === "fl_oz",
    "Supabase inventory_items에 quantity/size_value/size_unit 저장");
  assert(okSb._db.receipt_items.length === 1 && okSb._db.receipt_items[0].quantity === 2,
    "Supabase receipt_items에 quantity 저장");

  // 새 기기(빈 localStorage)에서 동일 계정 로그인 → 원격에서 완벽 복원
  var storeNewDevice = storeLib.createStore({
    storage: makeMemoryStorage(),
    getSupabaseClient: function () { return okSb; },
    getSession: function () { return activeSession; }
  });
  var reloadRes = await storeNewDevice.onSessionChange(activeSession, 0, "2026-11-29");
  assert(reloadRes.mode === "supabase" && reloadRes.state.items.length === 1, "새 기기에서 원격 아이템 로드");
  assert(reloadRes.state.items[0].quantity === 2 && reloadRes.state.items[0].sizeValue === 64 && reloadRes.state.items[0].sizeUnit === "fl_oz",
    "새 기기에서도 quantity/sizeValue/sizeUnit 무손실 복원");
  assert(reloadRes.state.receipts.length === 1 && reloadRes.state.receipts[0].items[0].sizeUnit === "fl_oz",
    "새 기기에서도 영수증 라인 복원");

  // 로그아웃 시 local 모드로 안전 복귀 + 공용 기기 보호를 위해 원격 캐시 비움
  activeSession = null;
  var logoutRes = await storeNewDevice.onSessionChange(null, 0, "2026-11-29");
  assert(logoutRes.mode === "local" && logoutRes.loggedOut === true, "로그아웃 시 로컬 모드 복귀");
  assert(logoutRes.state.items.length === 0 && logoutRes.state.receipts.length === 0, "로그아웃 시 원격 계정 캐시 초기화");
  console.log("  -> OK\n");

  console.log("========================================");
  console.log("총 " + (passed + failed) + " assertions — 통과 " + passed + ", 실패 " + failed);
  if (failed > 0) process.exit(1);
}

runAll();
