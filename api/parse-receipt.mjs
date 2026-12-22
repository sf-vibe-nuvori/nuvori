import foodPriors from "../model/food-priors.js";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif"
]);

const CATEGORY_ENUM = foodPriors.listCategoryCodes();
const ALLOWED_CATEGORY_CODES = new Set(CATEGORY_ENUM);
const STAPLE_TIER_ENUM = ["core_staple", "regular", "specialty"];
const ALLOWED_STAPLE_TIERS = new Set(STAPLE_TIER_ENUM);

const ALLOWED_SIZE_UNITS = new Set([
  "g",
  "kg",
  "oz",
  "lb",
  "ml",
  "l",
  "fl_oz",
  "gal",
  "ea",
  "pack",
  "bunch"
]);

const MAX_IMAGE_BASE64_LEN = 10 * 1024 * 1024; // 10MB base64 (~7.5MB decoded)
const MAX_RECEIPTS_PER_IMAGE = 10;
const MAX_ITEMS_PER_RECEIPT = 150;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store"
};

function normalizeSizeUnit(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, "_");
  if (!s) return null;
  if (ALLOWED_SIZE_UNITS.has(s)) return s;
  if (s === "gram" || s === "grams" || s === "gm") return "g";
  if (s === "kilogram" || s === "kilograms" || s === "kgs") return "kg";
  if (s === "ounce" || s === "ounces") return "oz";
  if (s === "lbs" || s === "pound" || s === "pounds") return "lb";
  if (s === "milliliter" || s === "milliliters" || s === "cc") return "ml";
  if (s === "liter" || s === "liters" || s === "litre" || s === "litres" || s === "lt") return "l";
  if (s === "floz" || s === "fl_oz" || s === "fluid_oz" || s === "fluid_ounce") return "fl_oz";
  if (s === "gallon" || s === "gallons") return "gal";
  if (s === "개" || s === "구" || s === "입" || s === "each" || s === "ct" || s === "count" || s === "pc" || s === "pcs") return "ea";
  if (s === "팩" || s === "봉" || s === "봉지" || s === "통" || s === "병" || s === "캔" || s === "pkg" || s === "pk" || s === "bag" || s === "box") return "pack";
  if (s === "단" || s === "묶음" || s === "송이" || s === "포기") return "bunch";
  return null;
}

function sanitizeExistingNames(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length && out.length < 100; i++) {
    if (typeof list[i] !== "string") continue;
    const cleaned = list[i].replace(/[\r\n\t<>"]/g, " ").trim().slice(0, 60);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function sanitizeExistingItems(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length && out.length < 100; i++) {
    const it = list[i];
    if (!it || typeof it !== "object") continue;
    const id = typeof it.id === "string" ? it.id.replace(/[\r\n\t<>"\s]/g, "").slice(0, 80) : "";
    const name = typeof it.name === "string" ? it.name.replace(/[\r\n\t<>"]/g, " ").trim().slice(0, 60) : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const rawCat = typeof it.categoryCode === "string" ? it.categoryCode.trim().toLowerCase() : "";
    const categoryCode = ALLOWED_CATEGORY_CODES.has(rawCat) ? rawCat : null;
    out.push({ id, name, categoryCode });
  }
  return out;
}

function normalizeExcludedNonFoodList(rawExcluded) {
  if (!Array.isArray(rawExcluded)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawExcluded.length && out.length < 50; i++) {
    const it = rawExcluded[i];
    if (!it || typeof it !== "object") continue;
    const rawName = typeof it.rawName === "string" ? it.rawName.trim().slice(0, 160) : "";
    const name = typeof it.name === "string" ? it.name.trim().slice(0, 120) : "";
    const display = name || rawName;
    if (!display) continue;
    const key = (rawName || display).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const priceNum = Number(it.price);
    const reason = typeof it.reason === "string" && it.reason.trim()
      ? it.reason.trim().slice(0, 80)
      : "비식품(생활·기타용품)";
    out.push({
      rawName: rawName || display,
      name: display,
      price: Number.isFinite(priceNum) && priceNum >= 0 ? Math.round(priceNum * 100) / 100 : 0,
      reason
    });
  }
  return out;
}

// 미국 마트 POS 약어/절삭 오역 결정론적 방어 (SAUS→소시지, 24자 절삭 1L→1LB)
function applyPosAbbreviationGuards(rawDisplay, rawNameStr, validCatHint, sizeValue, sizeUnit) {
  let display = rawDisplay;
  let catHint = validCatHint;
  let sVal = sizeValue;
  let sUnit = sizeUnit;
  const rawUpper = rawNameStr.toUpperCase();

  // 1) "PINEAPL SAUS", "CHKN SAUS" 등 SAUS(=Sausage)가 소스(Sauce)로 오역된 경우 교정
  if (/\bSAUS(G)?\b/.test(rawUpper) && !/\bSAUCE\b/.test(rawUpper)) {
    if (catHint === "liquid_condiments_sauces" || catHint === "other_grocery" || !catHint) {
      catHint = "deli_ham_sausage";
    }
    if (display && /소스/.test(display)) {
      display = display.replace(/소스/g, "소시지");
    }
  }

  // 2) Trader Joe's 등 24자 영수증 절삭: "A-TOMATO ROMA ORGANIC 1L"처럼 음료 키워드 없는 신선 농산물 끝의 1L → 1LB
  const isLiquidRaw = /\b(JUICE|MILK|MLK|WATER|SODA|TEA|COFFEE|BROTH|STOCK|OIL|SAUCE|CREAM|WINE|BEER|CIDER|DRINK|KOMBUCHA|PASSATA|PUREE)\b/.test(rawUpper);
  const isProduceRaw = /\b(TOMATO|ROMA|APPLE|BANANA|GRAPE|BERRY|CABBAGE|POTATO|ONION|CARROT|PEACH|PEAR|ORANGE|MANDARIN|PERSIMMON|AVOCADO|SPINACH|KALE|ROMAINE|LETTUCE)\b/.test(rawUpper);
  if (isProduceRaw && !isLiquidRaw && /\b1L$/.test(rawUpper)) {
    if (sUnit === "l" && sVal === 1) {
      sUnit = "lb";
    }
    if (catHint === "beverages_juice_soda" || /주스/.test(display)) {
      display = display.replace(/\s*주스/g, "").trim() || rawDisplay;
      catHint = null; // foodPriors.resolveFoodPrior가 품목명에서 올바른 농산물 카테고리를 추론하도록 위임
    }
  }

  return { display, catHint, sizeValue: sVal, sizeUnit: sUnit };
}

function normalizeSingleReceiptItems(rawItems, existingById, rawExcluded = []) {
  const excludedList = normalizeExcludedNonFoodList(rawExcluded);
  const excludedSeen = new Set(excludedList.map((x) => (x.rawName || x.name).toLowerCase()));
  const items = [];

  if (!Array.isArray(rawItems)) {
    return { items, excludedNonFood: excludedList };
  }

  for (let idx = 0; idx < rawItems.length && idx < MAX_ITEMS_PER_RECEIPT; idx++) {
    const it = rawItems[idx];
    if (!it || typeof it !== "object") continue;

    const rawNameStr = typeof it.rawName === "string" ? it.rawName.trim().slice(0, 160) : "";
    const rawDisplay = typeof it.name === "string" ? it.name.trim().slice(0, 120) : "";
    const rawCatHint = typeof it.categoryCode === "string" ? it.categoryCode.trim().toLowerCase() : "";
    const validCatHint = ALLOWED_CATEGORY_CODES.has(rawCatHint) ? rawCatHint : null;
    const priceNum = Number(it.price);
    const safePrice = Number.isFinite(priceNum) && priceNum >= 0 ? Math.round(priceNum * 100) / 100 : 0;

    // 1) 결정론적 비식품 2차 방어: LLM이 items에 넣었더라도 샴푸·바디워시·세제·화장품·껌이면 excludedNonFood로 격리
    const nonFoodCheck = typeof foodPriors.detectNonFoodItem === "function"
      ? foodPriors.detectNonFoodItem(rawDisplay, rawNameStr)
      : { isNonFood: false, reason: null };
    if (nonFoodCheck.isNonFood) {
      const exRaw = rawNameStr || rawDisplay;
      const exKey = exRaw.toLowerCase();
      if (exKey && !excludedSeen.has(exKey) && excludedList.length < 50) {
        excludedSeen.add(exKey);
        excludedList.push({
          rawName: exRaw,
          name: rawDisplay || rawNameStr,
          price: safePrice,
          reason: nonFoodCheck.reason || "비식품(생활·기타용품)"
        });
      }
      continue;
    }

    const sizeValNum = it.sizeValue === null || it.sizeValue === undefined || it.sizeValue === ""
      ? null
      : Number(it.sizeValue);
    const parsedSizeUnit = normalizeSizeUnit(it.sizeUnit);
    const parsedSizeVal =
      sizeValNum !== null && Number.isFinite(sizeValNum) && sizeValNum > 0 && parsedSizeUnit
        ? Math.round(sizeValNum * 1000) / 1000
        : null;

    // 2) 미국 POS 약어·절삭 오역 방어 (SAUS→소시지, 1L 절삭→1LB)
    const guarded = applyPosAbbreviationGuards(
      rawDisplay,
      rawNameStr,
      validCatHint,
      parsedSizeVal,
      parsedSizeVal !== null ? parsedSizeUnit : null
    );

    const name = foodPriors.canonicalizeItemName(guarded.display || rawNameStr, guarded.catHint).slice(0, 120);
    if (!name) continue;
    const rawName = (rawNameStr || rawDisplay).slice(0, 160);
    const cycleNum = Number(it.cycleDays);

    // 3) 수량 × 팩 내부 입수 이중 곱셈 방어 (예: 4 PK -> qty=1, sizeValue=4, sizeUnit="ea")
    const sanitizedPkg = typeof foodPriors.sanitizeQuantityAndSize === "function"
      ? foodPriors.sanitizeQuantityAndSize(it.quantity, guarded.sizeValue, guarded.sizeUnit, rawName)
      : {
          quantity: Number.isFinite(Number(it.quantity)) && Number(it.quantity) >= 1 && Number(it.quantity) <= 20 ? Math.round(Number(it.quantity)) : 1,
          sizeValue: guarded.sizeValue,
          sizeUnit: guarded.sizeUnit
        };

    const rawTier = typeof it.stapleTier === "string" ? it.stapleTier.trim().toLowerCase() : "";
    const validTierHint = ALLOWED_STAPLE_TIERS.has(rawTier) ? rawTier : null;

    // 결정론적 Prior KB 조회: 미개봉 유통기한 환각(예: 꼬들무 90일)을 차단하고
    // 카테고리별 실제 소비주기(개봉 후 보관 상한 캡 포함), 권장 보관 위치, 상비성 티어를 산출한다.
    const prior = foodPriors.resolveFoodPrior({
      name,
      categoryCode: guarded.catHint,
      stapleTier: validTierHint,
      rawCycleDays: Number.isFinite(cycleNum) && cycleNum >= 1 ? Math.round(cycleNum) : null
    });

    // LLM의 matchedItemId 검증: allow-list + Category Hard Veto + Variant Modifier Hard Veto
    let verifiedMatchedId = null;
    const candMatchId = typeof it.matchedItemId === "string" ? it.matchedItemId.trim() : "";
    if (candMatchId && existingById.has(candMatchId)) {
      const target = existingById.get(candMatchId);
      const targetCat = foodPriors.resolveFoodPrior({
        name: target.name,
        categoryCode: target.categoryCode
      }).categoryCode;
      const catConflict =
        prior.categoryCode !== "other_grocery" &&
        targetCat !== "other_grocery" &&
        prior.categoryCode !== targetCat;
      const variantConflict = foodPriors.hasVariantConflict(name, target.name);
      if (!catConflict && !variantConflict) {
        verifiedMatchedId = target.id;
      }
    }

    items.push({
      name,
      rawName,
      matchedItemId: verifiedMatchedId,
      price: safePrice,
      quantity: sanitizedPkg.quantity,
      sizeValue: sanitizedPkg.sizeValue,
      sizeUnit: sanitizedPkg.sizeUnit,
      categoryCode: prior.categoryCode,
      storageLocation: prior.defaultStorage,
      stapleTier: prior.stapleTier,
      cycleDays: prior.baseCycleDays
    });
  }

  return { items, excludedNonFood: excludedList };
}

export function normalizeParsedPayload(parsed, fallbackDate, existingItems = []) {
  const isValid = Boolean(parsed && parsed.isValidGroceryReceipt !== false);
  const safeExisting = sanitizeExistingItems(existingItems);
  const existingById = new Map(safeExisting.map((x) => [x.id, x]));

  const rawReceipts = [];
  if (isValid) {
    if (Array.isArray(parsed && parsed.receipts) && parsed.receipts.length > 0) {
      for (let i = 0; i < parsed.receipts.length && rawReceipts.length < MAX_RECEIPTS_PER_IMAGE; i++) {
        if (parsed.receipts[i] && typeof parsed.receipts[i] === "object") {
          rawReceipts.push(parsed.receipts[i]);
        }
      }
    } else if (Array.isArray(parsed && parsed.items) && parsed.items.length > 0) {
      // 레거시 단일 영수증 응답 형태 하위호환
      rawReceipts.push({
        storeName: parsed.storeName,
        purchaseDate: parsed.purchaseDate,
        items: parsed.items,
        excludedNonFood: parsed.excludedNonFood
      });
    }
  }

  const allExcludedFromDroppedReceipts = [];
  const receipts = rawReceipts
    .map((rcpt) => {
      const normalized = normalizeSingleReceiptItems(rcpt.items, existingById, rcpt.excludedNonFood);
      if (normalized.items.length === 0) {
        for (const ex of normalized.excludedNonFood) {
          allExcludedFromDroppedReceipts.push(ex);
        }
        return null;
      }
      const purchaseDate =
        typeof rcpt.purchaseDate === "string" && ISO_DATE_RE.test(rcpt.purchaseDate.trim())
          ? rcpt.purchaseDate.trim()
          : fallbackDate;
      return {
        storeName: typeof rcpt.storeName === "string" ? rcpt.storeName.trim().slice(0, 120) : "",
        purchaseDate,
        items: normalized.items,
        excludedNonFood: normalized.excludedNonFood
      };
    })
    .filter(Boolean);

  const first = receipts[0] || null;
  const fallbackStore = typeof (parsed && parsed.storeName) === "string" ? parsed.storeName.trim().slice(0, 120) : "";
  const fallbackPurchaseDate =
    typeof (parsed && parsed.purchaseDate) === "string" && ISO_DATE_RE.test(parsed.purchaseDate.trim())
      ? parsed.purchaseDate.trim()
      : fallbackDate;

  const topExcluded = first ? first.excludedNonFood : allExcludedFromDroppedReceipts;
  let finalReason = typeof (parsed && parsed.reason) === "string" ? parsed.reason.trim().slice(0, 200) : "";
  if (receipts.length === 0 && !finalReason && allExcludedFromDroppedReceipts.length > 0) {
    finalReason = "먹는 식재료가 아닌 비식품(" + allExcludedFromDroppedReceipts.map((x) => x.name).slice(0, 3).join(", ") + ")만 인식되어 제외했어요.";
  }

  return {
    isValidGroceryReceipt: isValid && receipts.length > 0,
    reason: finalReason,
    storeName: first ? first.storeName : fallbackStore,
    purchaseDate: first ? first.purchaseDate : fallbackPurchaseDate,
    items: first ? first.items : [],
    excludedNonFood: topExcluded,
    receipts
  };
}

export default async (req) => {
  // TODO(security): Enforce Supabase JWT authentication & per-user rate limiting once non-guest auth is mandatory.
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }

  try {
    let body;
    try {
      body = await req.json();
    } catch (_) {
      return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
        status: 400,
        headers: JSON_HEADERS
      });
    }

    const {
      imageBase64,
      mimeType = "image/jpeg",
      existingNames = [],
      existingItems = [],
      todayIso = ""
    } = body || {};

    const apiKey = (process.env.GEMINI_API_KEY || "").trim().replace(/^["']|["']$/g, "");

    if (!apiKey) {
      return new Response(
        JSON.stringify({ error: "Server missing GEMINI_API_KEY environment variable" }),
        { status: 500, headers: JSON_HEADERS }
      );
    }

    if (typeof imageBase64 !== "string" || !imageBase64) {
      return new Response(JSON.stringify({ error: "Missing imageBase64" }), {
        status: 400,
        headers: JSON_HEADERS
      });
    }

    if (imageBase64.length > MAX_IMAGE_BASE64_LEN) {
      return new Response(JSON.stringify({ error: "Image payload exceeds 10MB limit" }), {
        status: 413,
        headers: JSON_HEADERS
      });
    }

    const safeMimeType = ALLOWED_MIME_TYPES.has(mimeType) ? mimeType : "image/jpeg";
    const safeExistingNames = sanitizeExistingNames(existingNames);
    const safeExistingItems = sanitizeExistingItems(existingItems);
    const existingContextText = safeExistingItems.length > 0
      ? safeExistingItems.map((x) => `[id=${x.id}] ${x.name}${x.categoryCode ? ("(" + x.categoryCode + ")") : ""}`).join(", ")
      : safeExistingNames.join(", ");
    const safeTodayIso = typeof todayIso === "string" && ISO_DATE_RE.test(todayIso.trim())
      ? todayIso.trim()
      : new Date().toISOString().slice(0, 10);

    const promptText =
      "당신은 고정밀 마트 영수증 OCR 파서입니다. 이미지를 분석하여 다음 JSON 형식으로만 응답하세요:\n" +
      "1. isValidGroceryReceipt: 사진에 식료품 영수증이 하나도 없으면(일반 사진, 풍경, 인물, 사물, 또는 주유소·주차권·의류·전자제품·약국 등 식료품이 전혀 없는 영수증만 있는 경우) false로 설정하고 receipts는 빈 배열([])로 반환하세요.\n" +
      "2. reason: isValidGroceryReceipt가 false일 때 사용자에게 보여줄 짧은 한국어 사유. 정상 식료품 영수증이 1장 이상 있으면 빈 문자열('')로 두세요.\n" +
      "3. receipts (다중 영수증 분리 규칙 — 매우 중요):\n" +
      "   - 한 장의 사진 안에 **여러 장의 영수증(예: 나란히 놓인 2~5장)**이 함께 찍혀 있을 수 있습니다.\n" +
      "   - 사진에 보이는 **모든 식료품 영수증을 왼쪽→오른쪽(또는 위→아래) 순서로 빠짐없이 각각 별도의 receipts[] 원소로 분리**하세요.\n" +
      "   - 절대 한 장만 읽고 나머지 영수증을 무시하거나, 서로 다른 영수증(다른 종이·다른 상점·다른 결제일시·별도 합계 영역)의 품목을 하나로 합치지 마세요.\n" +
      "   - 반대로, 긴 영수증 한 장이 접히거나 위아래로 이어진 같은 결제 건이라면 하나로 유지하세요.\n" +
      "   - 사진에 식료품 영수증과 무관한 영수증(주유소·약국 등)이 섞여 있으면 식료품 영수증만 receipts[]에 포함하세요.\n" +
      "   - 각 receipts[] 원소는 다음 필드를 독립적으로 가집니다:\n" +
      "     * storeName: 해당 영수증에 실제로 인쇄된 상점/마트 이름 (예: Trader Joe's, H-Mart, Costco, Whole Foods, 이마트 등)\n" +
      "     * purchaseDate: 해당 영수증에 인쇄된 구매일자 YYYY-MM-DD 형식 (식별 불가 시 '" + safeTodayIso + "'. 월/일만 있고 연도가 생략된 경우 반드시 기준일 '" + safeTodayIso + "'의 연도를 사용하고, 기준일보다 미래 날짜는 반환하지 마세요)\n" +
      "     * items: 해당 영수증에 **실제로 적혀 있는 식료품/식재료/음료 행만** 빠짐없이 정확히 추출하세요.\n" +
      "       - 주의 1 (환각 금지): 영수증에 적혀 있지 않은 품목을 절대 추측해서 넣지 마세요.\n" +
      "       - 주의 2 (수량/중량 행 병합): '2 @ $1.99' 또는 '1.45 lb @ $2.99/lb' 같은 단가 보조 행은 별도 품목으로 분리하지 말고 해당 품목의 최종 결제 금액(price) 하나로 합치세요.\n" +
      "       - 주의 3 (영수증 행정 행 제외): 쇼핑백/봉투값(BAG FEE), 공병보증금(CRV/DEPOSIT), 세금(TAX), 소계(SUBTOTAL), 합계(TOTAL), 할인(DISCOUNT/SAVINGS), 카드결제 내역은 items와 excludedNonFood 양쪽 모두에서 완전히 제외하세요.\n" +
      "       - 주의 4 (비식품 분리 — 매우 중요): 샴푸·컨디셔너·바디워시·샤워젤·비누·치약·화장품(예: 'NEUT RAINBTH'=뉴트로지나 바디워시, 'SUPER NATURE'=샴푸/컨디셔너), 세제·키친타월·휴지·지퍼백·호일·건전지·생활용품, 의약품, 반려동물 사료/용품, 껌('EXTRA SPEARMINT')처럼 **먹는 식재료/음료가 아닌 상품은 절대 items에 넣지 말고 반드시 excludedNonFood[] 배열에 분리**하세요(각 항목에 rawName, name, price, reason 기재).\n" +
      "       - 주의 5 (미국 마트 POS 약어·절삭 주의):\n" +
      "         * 'SAUS'/'SAUSG'는 반드시 소시지(Sausage, categoryCode='deli_ham_sausage')이며 소스(Sauce)가 아닙니다 (예: 'PINEAPL SAUS' → '파인애플 소시지').\n" +
      "         * Trader Joe's 등 미국 영수증은 품목명이 24자에서 잘려 '1LB'가 '1L'로 끝날 수 있습니다. 토마토·채소·과일·고기 끝의 '1L'은 1리터 음료가 아니라 '1 lb' 무게입니다 (예: 'A-TOMATO ROMA ORGANIC 1L' → name='토마토', sizeValue=1, sizeUnit='lb', categoryCode='fruiting_veg', 절대 '토마토 주스' 아님).\n" +
      "         * 베이커리·델리·간식을 원재료로 오분류하지 마세요 (예: Costco 'CHERRY + FIG' → '체리 무화과 빵'[bread_bakery], 'STREET TACOS' → '타코 키트'[fresh_banchan_namul], 'TRU FRU' → '트루프루 초코 베리'[ice_cream_dessert, specialty]).\n" +
      "         * Costco 영수증에서 용량이 생략됐더라도 잘 알려진 대용량 표준 규격이 명확하면 sizeValue/sizeUnit을 기입하세요 (예: Costco 계란 $10+ → 24 ea, 그릭요거트 통 → 48 oz, 양파 포대 → 10 lb, 하바티 치즈 → 32 oz, 'PINT' → 16 fl_oz).\n" +
      "       - rawName: 영수증에 실제로 인쇄된 원문 품목 표기(축약어·브랜드·용량 그대로 보존, 예: 'KS ORG WHOLE MLK 64OZ', '대림선 꼬들무 250G').\n" +
      "       - name (하이브리드 정규화 규칙 — 인벤토리 표시용 한국어 이름):\n" +
      "         * 기초·신선 식재료(우유, 계란, 시금치, 양파, 감자, 두부, 삼겹살, 연어, 대파, 양배추, 사과, 바나나, 버터 등): 마트명·브랜드·용량 찌꺼기를 뺀 짧은 표준 식재료명 사용 (예: 'KS ORG WHOLE MLK 64OZ' → '우유', '풀무원 국산콩 두부 300g' → '두부', 'Euro Style Cultured Butter' → '버터'). 단, 종류·맛·부위가 명확히 다른 변형(초코우유, 유당프리 우유, 오트밀크, 두유, 그릭요거트, 목살 vs 삼겹살, 햄버거 패티 vs 와규 소고기)은 구분을 유지하세요.\n" +
      "         * 브랜드·맛이 정체성인 가공식품·반찬(신라면, 짜파게티, 비비고 왕교자, 대림 선 꼬들무, 동원 참치, 스팸 등): 브랜드·제품명은 유지하되 끝의 용량·개수·POS 코드('250g', '5봉지', '12oz', 'F')는 name에서 빼고 sizeValue/sizeUnit/quantity에 넣으세요.\n" +
      "       - matchedItemId: 아래 기존 인벤토리 품목 목록 중 **실제로 같은 식재료/제품**이면 해당 [id=...] 값을 넣으세요. 종류·맛·품종이 다르면(예: 일반 우유≠유당프리 우유, 초코우유≠우유, 배추김치≠총각김치, 햄버거 패티≠와규 로스트) 반드시 null로 두세요.\n" +
      "         기존 인벤토리 목록: " + (existingContextText || "(없음)") + "\n" +
      "       - price: 해당 품목의 최종 금액(숫자, 원화 영수증이면 1350으로 나눈 달러 환산 소수점 둘째자리 값).\n" +
      "       - quantity: 영수증에서 실제로 결제한 팩/개수(1~20 사이의 정수, 대부분 1). 예: '2 @ $3.99'면 quantity=2, '1.45 lb' 무게 판매 단일 품목이면 quantity=1. **중요: 'BRIOCHE BUNS 4 PK'($4.49), 'CORN SWEET 4P'($4.49), 'POTATO SWEET 3'($4.99)처럼 1봉지/1팩 내부 입수(4PK, 4P, 12구, 5입)는 절대 quantity와 sizeValue에 중복 기입하지 말고 quantity=1, sizeValue=4, sizeUnit='ea'로 넣으세요.**\n" +
      "       - sizeValue: 영수증에 명시된 1개당 용량/중량 숫자(예: '16 oz'→16, '1.89L'→1.89, '1.45 lb'→1.45, '12ct'→12). 영수증에 용량/무게 표기가 전혀 없으면 null.\n" +
      "       - sizeUnit: sizeValue의 표준 단위. 반드시 ['g','kg','oz','lb','ml','l','fl_oz','gal','ea','pack','bunch'] 중 하나를 선택하고, sizeValue가 null이면 null.\n" +
      "       - categoryCode: 가장 알맞은 표준 식품 카테고리 코드 1개 선택 (예: 꼬들무·단무지·장아찌·피클='pickled_banchan', 김치='kimchi_fermented', 나물·조림·젓갈·게장='fresh_banchan_namul', 어묵·맛살='fish_cake_surimi', 두부='tofu_soy_curd', 우유·두유='milk_fresh_dairy', 계란='eggs', 잎채소='leafy_greens', 라면='instant_noodles_ramen', 냉동만두='frozen_dumplings_meals', 참치캔·스팸='canned_fish_meat', 간장·굴소스·양념소스='liquid_condiments_sauces', 고추장·된장='korean_pastes_jang', 식용유·올리브유='cooking_oil', 해당 없음='other_grocery').\n" +
      "       - stapleTier: 이 품목의 가정 상비성 3단계 중 하나 선택:\n" +
      "         * 'core_staple': 대부분 가정에서 떨어지면 바로 다시 사는 핵심 상비 식재료 (계란, 우유, 양파, 대파, 마늘, 두부, 쌀, 김치, 식용유, 간장, 소금, 생수)\n" +
      "         * 'regular': 일상적으로 사지만 가구마다 빈도가 다른 일반 식재료·가공식품 (채소, 과일, 고기, 생선, 일반 치즈/버터, 라면, 만두, 반찬)\n" +
      "         * 'specialty': 특정 요리·디저트·베이킹·이벤트용으로 가끔 사는 특수 재료 (마스카포네·리코타·부라타·생크림, 레이디핑거·베이킹파우더·코코아파우더, 생허브(바질·로즈마리·고수), 트러플·케이퍼·엔초비·코코넛밀크·라이스페이퍼 등 — 소진돼도 자동으로 사라고 추천하면 안 되는 품목)\n" +
      "       - cycleDays: 미개봉 유통기한이 아닌, 일반 2인 가구가 1팩을 개봉 후 다 먹는 현실적인 소비주기 일수(1~60 사이 정수; 소포장 반찬·절임류 10~14일, 잎채소/생선 4~5일, 우유/두부/육류 6~10일, 라면/김치/냉동만두 21일, 양념/오일 60일).";

    const models = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-3.5-flash-lite"];
    let lastStatus = 502;
    let lastErrorText = "";

    for (const modelName of models) {
      const geminiUrl =
        "https://generativelanguage.googleapis.com/v1beta/models/" +
        modelName +
        ":generateContent?key=" +
        encodeURIComponent(apiKey);

      const geminiRes = await fetch(geminiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: promptText },
                { inlineData: { mimeType: safeMimeType, data: imageBase64 } }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: {
                isValidGroceryReceipt: { type: "BOOLEAN" },
                reason: { type: "STRING" },
                receipts: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      storeName: { type: "STRING" },
                      purchaseDate: { type: "STRING" },
                      items: {
                        type: "ARRAY",
                        items: {
                          type: "OBJECT",
                          properties: {
                            name: { type: "STRING" },
                            rawName: { type: "STRING", nullable: true },
                            matchedItemId: { type: "STRING", nullable: true },
                            price: { type: "NUMBER" },
                            quantity: { type: "INTEGER" },
                            sizeValue: { type: "NUMBER", nullable: true },
                            sizeUnit: {
                              type: "STRING",
                              nullable: true,
                              enum: ["g", "kg", "oz", "lb", "ml", "l", "fl_oz", "gal", "ea", "pack", "bunch"]
                            },
                            categoryCode: {
                              type: "STRING",
                              enum: CATEGORY_ENUM
                            },
                            stapleTier: {
                              type: "STRING",
                              enum: STAPLE_TIER_ENUM
                            },
                            cycleDays: { type: "INTEGER" }
                          },
                          required: ["name", "price", "categoryCode", "stapleTier", "cycleDays"]
                        }
                      },
                      excludedNonFood: {
                        type: "ARRAY",
                        items: {
                          type: "OBJECT",
                          properties: {
                            rawName: { type: "STRING" },
                            name: { type: "STRING" },
                            price: { type: "NUMBER" },
                            reason: { type: "STRING" }
                          },
                          required: ["rawName", "name", "reason"]
                        }
                      }
                    },
                    required: ["storeName", "purchaseDate", "items"]
                  }
                }
              },
              required: ["isValidGroceryReceipt", "reason", "receipts"]
            }
          }
        })
      });

      if (geminiRes.ok) {
        const data = await geminiRes.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        try {
          const parsedJson = JSON.parse(rawText);
          const normalized = normalizeParsedPayload(parsedJson, safeTodayIso, safeExistingItems);
          return new Response(JSON.stringify(normalized), {
            status: 200,
            headers: JSON_HEADERS
          });
        } catch (_) {
          return new Response(rawText, {
            status: 200,
            headers: JSON_HEADERS
          });
        }
      } else {
        lastStatus = geminiRes.status;
        try {
          const errJson = await geminiRes.json();
          lastErrorText = errJson?.error?.message || ("HTTP " + geminiRes.status);
        } catch (_) {
          lastErrorText = "HTTP " + geminiRes.status;
        }
      }
    }

    return new Response(
      JSON.stringify({
        error: "Gemini upstream error",
        upstreamStatus: lastStatus,
        detail: lastErrorText
      }),
      {
        status: 502,
        headers: JSON_HEADERS
      }
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: "Internal receipt parser error" }), {
      status: 500,
      headers: JSON_HEADERS
    });
  }
};
