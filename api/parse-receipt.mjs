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

export function normalizeParsedPayload(parsed, fallbackDate) {
  const isValid = Boolean(parsed && parsed.isValidGroceryReceipt !== false);
  const rawItems = Array.isArray(parsed && parsed.items) ? parsed.items : [];
  const items = isValid
    ? rawItems
        .map((it) => {
          if (!it || typeof it !== "object") return null;
          const name = typeof it.name === "string" ? it.name.trim().slice(0, 120) : "";
          if (!name) return null;
          const priceNum = Number(it.price);
          const qtyNum = Number(it.quantity);
          const cycleNum = Number(it.cycleDays);
          const rawCat = typeof it.categoryCode === "string" ? it.categoryCode.trim().toLowerCase() : "";
          const validCat = ALLOWED_CATEGORY_CODES.has(rawCat) ? rawCat : null;
          const sizeValNum = it.sizeValue === null || it.sizeValue === undefined || it.sizeValue === ""
            ? null
            : Number(it.sizeValue);
          const sizeUnit = normalizeSizeUnit(it.sizeUnit);
          const validSizeValue =
            sizeValNum !== null && Number.isFinite(sizeValNum) && sizeValNum > 0 && sizeUnit
              ? Math.round(sizeValNum * 1000) / 1000
              : null;

          // 결정론적 Prior KB 조회: 미개봉 유통기한 환각(예: 꼬들무 90일)을 차단하고
          // 카테고리별 실제 소비주기(개봉 후 보관 상한 캡 포함) 및 권장 보관 위치를 산출한다.
          const prior = foodPriors.resolveFoodPrior({
            name,
            categoryCode: validCat,
            rawCycleDays: Number.isFinite(cycleNum) && cycleNum >= 1 ? Math.round(cycleNum) : null
          });

          // OCR 환각 방어: 중량(예: 200g, 300g)이나 상품코드가 quantity로 오인식된 경우(20 초과) 1로 안전 보정
          const safeQuantity =
            Number.isFinite(qtyNum) && qtyNum >= 1 && qtyNum <= 20
              ? Math.round(qtyNum)
              : 1;

          return {
            name,
            price: Number.isFinite(priceNum) && priceNum >= 0 ? Math.round(priceNum * 100) / 100 : 0,
            quantity: safeQuantity,
            sizeValue: validSizeValue,
            sizeUnit: validSizeValue !== null ? sizeUnit : null,
            categoryCode: prior.categoryCode,
            storageLocation: prior.defaultStorage,
            cycleDays: prior.baseCycleDays
          };
        })
        .filter(Boolean)
    : [];

  const purchaseDate =
    typeof (parsed && parsed.purchaseDate) === "string" && ISO_DATE_RE.test(parsed.purchaseDate.trim())
      ? parsed.purchaseDate.trim()
      : fallbackDate;

  return {
    isValidGroceryReceipt: isValid && items.length > 0,
    reason: typeof (parsed && parsed.reason) === "string" ? parsed.reason.trim().slice(0, 200) : "",
    storeName: typeof (parsed && parsed.storeName) === "string" ? parsed.storeName.trim().slice(0, 120) : "",
    purchaseDate,
    items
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
    const safeTodayIso = typeof todayIso === "string" && ISO_DATE_RE.test(todayIso.trim())
      ? todayIso.trim()
      : new Date().toISOString().slice(0, 10);

    const promptText =
      "당신은 고정밀 마트 영수증 OCR 파서입니다. 이미지를 분석하여 다음 JSON 형식으로만 응답하세요:\n" +
      "1. isValidGroceryReceipt: 영수증이 아닌 일반 사진(풍경, 인물, 사물 등)이거나 식료품이 전혀 없는 무관한 영수증(주유소, 주차권, 의류, 전자제품, 약국 등)이면 false로 설정하고 items는 빈 배열([])로 반환하세요.\n" +
      "2. reason: isValidGroceryReceipt가 false일 때 사용자에게 보여줄 짧은 한국어 사유. 정상 식료품 영수증이면 빈 문자열('')로 두세요.\n" +
      "3. storeName: 영수증에 실제로 인쇄된 상점/마트 이름 (예: Trader Joe's, H-Mart, Costco, Whole Foods, 이마트 등)\n" +
      "4. purchaseDate: 영수증에 인쇄된 구매일자 YYYY-MM-DD 형식 (식별 불가 시 '" + safeTodayIso + "'. 월/일만 있고 연도가 생략된 경우 반드시 기준일 '" + safeTodayIso + "'의 연도를 사용하고, 기준일보다 미래 날짜는 반환하지 마세요)\n" +
      "5. items: 영수증에 **실제로 적혀 있는 식료품/식재료/음료 행만** 빠짐없이 정확히 추출하세요.\n" +
      "   - 주의 1 (환각 금지): 영수증에 적혀 있지 않은 품목을 절대 추측해서 넣지 마세요. 기존 품목 목록(" + safeExistingNames.join(", ") + ")과 실제로 같은 식품일 때만 이름을 맞추고, 다른 식품이면 영수증에 적힌 실제 품목명을 한국어로 읽기 쉽게 적어주세요.\n" +
      "   - 주의 2 (수량/중량 행 병합): '2 @ $1.99' 또는 '1.45 lb @ $2.99/lb' 같은 단가 보조 행은 별도 품목으로 분리하지 말고 해당 품목의 최종 결제 금액(price) 하나로 합치세요.\n" +
      "   - 주의 3 (비식품 제외): 쇼핑백/봉투값(BAG FEE), 공병보증금(CRV/DEPOSIT), 세금(TAX), 소계(SUBTOTAL), 합계(TOTAL), 할인(DISCOUNT/SAVINGS), 카드결제 내역은 절대 포함하지 마세요.\n" +
      "   - price: 해당 품목의 최종 금액(숫자, 원화 영수증이면 1350으로 나눈 달러 환산 소수점 둘째자리 값).\n" +
      "   - quantity: 영수증에서 실제로 결제한 팩/개수(1~20 사이의 정수, 대부분 1). 예: '2 @ $3.99'면 quantity=2, '1.45 lb' 무게 판매 단일 품목이면 quantity=1. 품목명에 적힌 중량(예: 200g, 300g, 500ml)이나 1팩 내부 입수(예: 12구, 5입)는 절대 quantity가 아니라 sizeValue/sizeUnit에 넣으세요.\n" +
      "   - sizeValue: 영수증에 명시된 1개당 용량/중량 숫자(예: '16 oz'→16, '1.89L'→1.89, '1.45 lb'→1.45, '12ct'→12). 영수증에 용량/무게 표기가 전혀 없으면 null.\n" +
      "   - sizeUnit: sizeValue의 표준 단위. 반드시 ['g','kg','oz','lb','ml','l','fl_oz','gal','ea','pack','bunch'] 중 하나를 선택하고, sizeValue가 null이면 null.\n" +
      "   - categoryCode: 가장 알맞은 표준 식품 카테고리 코드 1개 선택 (예: 꼬들무·단무지·장아찌·피클='pickled_banchan', 김치='kimchi_fermented', 나물·조림·젓갈·게장='fresh_banchan_namul', 어묵·맛살='fish_cake_surimi', 두부='tofu_soy_curd', 우유·두유='milk_fresh_dairy', 계란='eggs', 잎채소='leafy_greens', 라면='instant_noodles_ramen', 냉동만두='frozen_dumplings_meals', 참치캔·스팸='canned_fish_meat', 간장·굴소스·양념소스='liquid_condiments_sauces', 고추장·된장='korean_pastes_jang', 식용유·올리브유='cooking_oil', 해당 없음='other_grocery').\n" +
      "   - cycleDays: 미개봉 유통기한이 아닌, 일반 2인 가구가 1팩을 개봉 후 다 먹는 현실적인 소비주기 일수(1~60 사이 정수; 소포장 반찬·절임류 10~14일, 잎채소/생선 4~5일, 우유/두부/육류 6~10일, 라면/김치/냉동만두 21일, 양념/오일 60일).";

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
                storeName: { type: "STRING" },
                purchaseDate: { type: "STRING" },
                items: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      name: { type: "STRING" },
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
                      cycleDays: { type: "INTEGER" }
                    },
                    required: ["name", "price", "categoryCode", "cycleDays"]
                  }
                }
              },
              required: ["isValidGroceryReceipt", "reason", "storeName", "purchaseDate", "items"]
            }
          }
        })
      });

      if (geminiRes.ok) {
        const data = await geminiRes.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        try {
          const parsedJson = JSON.parse(rawText);
          const normalized = normalizeParsedPayload(parsedJson, safeTodayIso);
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
