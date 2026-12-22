/*
 * Nuvori Food Category Prior Knowledge Base (46 Categories)
 * ----------------------------------------------------------------------------
 * 외부 공신력 자료(USDA FoodKeeper API 기준 + 한국 식약처 식품안전나라 소비기한 참고값)와
 * 일반 가구(2인 기준, 표준 1팩)의 섭취 속도를 결합한 결정론적 Prior KB.
 *
 * 핵심 설계 원칙:
 *   1) 미개봉 유통기한(unopenedShelfLifeDays) != 소비주기(baseCycleDays).
 *      소비주기 초기값은 항상 개봉 후 보관 상한(openedShelfLifeDays)을 넘지 않도록 캡을 씌운다.
 *      (예: 꼬들무·단무지 미개봉 75일이지만, 개봉 후 소비주기 Prior는 12일 / 상한 21일)
 *   2) OCR(Gemini)이 자유 숫자로 소비주기를 환각하는 대신 46개 표준 카테고리 중 하나를 분류하면,
 *      이 KB가 결정론적으로 baseCycleDays · defaultStorage · 기준 패키지 용량을 산출한다.
 *   3) Supabase 마스터 테이블(public.food_categories)이 로드되면 applyRemoteCategoryPriors()로
 *      DB 마스터 값 및 익명 집계 보정치(observed_median_cycle_days, n >= 5)를 동적 반영한다.
 *
 * DOM / localStorage / 외부 라이브러리 의존 없음 (Browser IIFE + Node CJS/ESM 공용).
 */
(function () {
  "use strict";

  var VALID_STORAGES = ["fridge", "freezer", "pantry"];
  var VALID_PACK_GROUPS = ["weight_g", "volume_ml", "count"];
  var CATEGORY_CODE_RE = /^[a-z0-9_]{2,48}$/;

  // 46개 표준 식료품 카테고리 시드 (db/migrations/0005_food_category_priors.sql 과 1:1 일치)
  var BUILTIN_CATEGORIES = [
    // ── 1. 신선 채소 · 과일 (Produce) ─────────────────────────────────────
    {
      code: "leafy_greens",
      labelKo: "잎채소 · 샐러드",
      defaultStorage: "fridge",
      baseCycleDays: 5,
      openedShelfLifeDays: 6,
      unopenedShelfLifeDays: 7,
      defaultPackAmount: 200,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Leafy greens 3-7d refrigerated)",
      keywords: [
        "시금치", "베이비 시금치", "상추", "깻잎", "쌈채소", "샐러드", "양상추", "로메인",
        "루꼴라", "케일", "청경채", "배추", "알배추", "봄동", "미나리", "부추", "쑥갓", "근대",
        "spinach", "lettuce", "salad", "arugula", "kale", "romaine", "bok choy", "spring mix"
      ],
      excludeKeywords: ["김치", "냉동", "분말", "가루", "드레싱"]
    },
    {
      code: "fresh_herbs",
      labelKo: "신선 허브 · 향신채",
      defaultStorage: "fridge",
      baseCycleDays: 7,
      openedShelfLifeDays: 10,
      unopenedShelfLifeDays: 14,
      defaultPackAmount: 50,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Fresh herbs 7-10d refrigerated)",
      keywords: [
        "고수", "실란트로", "바질", "파슬리", "로즈마리", "민트", "타임", "딜", "대파", "쪽파", "실파",
        "cilantro", "basil", "parsley", "rosemary", "mint", "thyme", "green onion", "scallion", "chive"
      ],
      excludeKeywords: ["건조", "분말", "가루", "페스토", "소스", "차", "티백", "껌", "gum", "스피어민트", "spearmint", "페퍼민트", "peppermint", "치약", "사탕", "캔디", "초코", "아이스크림"]
    },
    {
      code: "sprouts_bean",
      labelKo: "콩나물 · 숙주",
      defaultStorage: "fridge",
      baseCycleDays: 4,
      openedShelfLifeDays: 5,
      unopenedShelfLifeDays: 6,
      defaultPackAmount: 300,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Bean sprouts 2-5d) & 식약처 냉장 기준",
      keywords: ["콩나물", "숙주", "숙주나물", "새싹채소", "bean sprout", "sprouts"],
      excludeKeywords: ["무침", "국밥"]
    },
    {
      code: "mushrooms",
      labelKo: "버섯류",
      defaultStorage: "fridge",
      baseCycleDays: 6,
      openedShelfLifeDays: 7,
      unopenedShelfLifeDays: 10,
      defaultPackAmount: 200,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Fresh mushrooms 4-7d refrigerated)",
      keywords: [
        "버섯", "팽이버섯", "새송이", "느타리", "표고버섯", "양송이", "만가닥", "목이버섯",
        "mushroom", "enoki", "shiitake", "portobello", "cremini"
      ],
      excludeKeywords: ["건표고", "말린", "건조", "통조림", "스프"]
    },
    {
      code: "soft_berries",
      labelKo: "베리류 · 무른 과일",
      defaultStorage: "fridge",
      baseCycleDays: 4,
      openedShelfLifeDays: 5,
      unopenedShelfLifeDays: 7,
      defaultPackAmount: 300,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Strawberries/Berries 3-7d refrigerated)",
      keywords: [
        "딸기", "블루베리", "라즈베리", "블랙베리", "체리", "포도", "청포도", "적포도", "샤인머스캣", "샤인머스켓", "머스캣", "머스켓", "캔디스냅", "캔디 스냅", "무화과", "구아바",
        "strawberry", "strawberries", "blueberry", "blueberries", "raspberry", "blackberry", "berries", "cherry", "grape", "grapes", "muscat", "candy snap", "fig", "figs", "guava"
      ],
      excludeKeywords: ["냉동", "잼", "주스", "요거트", "우유", "건포도", "시럽", "맛", "빵", "bread", "케이크", "cake", "머핀", "muffin", "파이", "pie", "타르트", "쿠키", "cookie", "크래커", "cracker", "초코", "초콜릿", "chocolate", "tru fru", "트루프루"]
    },
    {
      code: "stone_tropical_fruit",
      labelKo: "바나나 · 아보카도 · 열대/핵과",
      defaultStorage: "pantry",
      baseCycleDays: 5,
      openedShelfLifeDays: 7,
      unopenedShelfLifeDays: 7,
      defaultPackAmount: 500,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Bananas/Avocados/Peaches 3-7d)",
      keywords: [
        "아보카도", "바나나", "복숭아", "자두", "망고", "파인애플", "키위", "멜론", "수박", "참외", "감", "홍시",
        "avocado", "banana", "peach", "plum", "mango", "pineapple", "kiwi", "melon", "watermelon", "papaya"
      ],
      excludeKeywords: ["냉동", "주스", "칩", "말린", "건조", "통조림", "우유", "오일", "기름", "빵", "bread", "케이크", "cake", "소시지", "sausage", "saus", "소스", "sauce", "초코", "초콜릿", "chocolate", "타코", "taco"]
    },
    {
      code: "hard_fruit",
      labelKo: "사과 · 배 · 감귤류",
      defaultStorage: "fridge",
      baseCycleDays: 12,
      openedShelfLifeDays: 21,
      unopenedShelfLifeDays: 30,
      defaultPackAmount: 1000,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Apples/Citrus 2-4w refrigerated)",
      keywords: [
        "사과", "배", "오렌지", "귤", "감귤", "만다린", "한라봉", "천혜향", "레드향", "레몬", "라임", "자몽", "석류", "단감", "대봉감",
        "apple", "pear", "orange", "mandarin", "tangerine", "clementine", "satsuma", "lemon", "lime", "grapefruit", "citrus", "persimmon"
      ],
      excludeKeywords: ["주스", "식초", "잼", "청", "차", "탄산", "맛", "배추", "배달", "빵", "bread", "케이크", "cake", "파이", "pie", "타르트", "소스", "sauce"]
    },
    {
      code: "fruiting_veg",
      labelKo: "토마토 · 오이 · 호박 · 고추",
      defaultStorage: "fridge",
      baseCycleDays: 7,
      openedShelfLifeDays: 10,
      unopenedShelfLifeDays: 14,
      defaultPackAmount: 400,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Tomatoes/Cucumbers/Peppers 5-10d)",
      keywords: [
        "토마토", "방울토마토", "로마토마토", "오이", "애호박", "단호박", "주키니", "가지", "파프리카", "피망",
        "청양고추", "풋고추", "오이고추", "고추", "옥수수", "콩깍지", "완두콩",
        "tomato", "cucumber", "zucchini", "eggplant", "bell pepper", "jalapeno", "chili pepper", "squash", "corn"
      ],
      excludeKeywords: ["소스", "케첩", "페이스트", "통조림", "고추장", "고춧가루", "피클", "오이지", "장아찌", "냉동", "주스", "juice"]
    },
    {
      code: "cruciferous_stalk_veg",
      labelKo: "브로콜리 · 양배추 · 셀러리",
      defaultStorage: "fridge",
      baseCycleDays: 8,
      openedShelfLifeDays: 12,
      unopenedShelfLifeDays: 14,
      defaultPackAmount: 400,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Broccoli/Cabbage/Celery 7-14d refrigerated)",
      keywords: [
        "브로콜리", "콜리플라워", "양배추", "적양배추", "셀러리", "아스파라거스", "청경채", "연근", "우엉",
        "broccoli", "cauliflower", "cabbage", "celery", "asparagus", "brussels sprout"
      ],
      excludeKeywords: ["김치", "냉동", "피클", "조림"]
    },
    {
      code: "root_allium_veg",
      labelKo: "양파 · 감자 · 당근 · 무 · 마늘",
      defaultStorage: "pantry",
      baseCycleDays: 14,
      openedShelfLifeDays: 21,
      unopenedShelfLifeDays: 30,
      defaultPackAmount: 1000,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Onions/Potatoes/Carrots/Garlic 2-4w)",
      keywords: [
        "양파", "적양파", "감자", "고구마", "당근", "다진마늘", "통마늘", "깐마늘", "마늘", "생강", "통무", "조선무", "알타리", "비트",
        "onion", "potato", "sweet potato", "carrot", "garlic", "ginger", "radish", "daikon", "beet"
      ],
      excludeKeywords: ["꼬들무", "단무지", "쌈무", "무말랭이", "무절임", "깍두기", "총각김치", "칩", "과자", "가루", "분말", "냉동", "무항생제", "무가당", "무염"]
    },

    // ── 2. 정육 · 해산물 · 두부 · 유제품 · 계란 ───────────────────────────
    {
      code: "fresh_fish_seafood",
      labelKo: "생선 · 신선 해산물",
      defaultStorage: "fridge",
      baseCycleDays: 4,
      openedShelfLifeDays: 4,
      unopenedShelfLifeDays: 5,
      defaultPackAmount: 350,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Fresh fish & shellfish 1-3d refrigerated)",
      keywords: [
        "연어", "고등어", "갈치", "삼치", "광어", "우럭", "생선", "횟감", "새우", "오징어", "낙지", "쭈꾸미",
        "문어", "조개", "바지락", "홍합", "굴", "전복", "꽃게", "대게",
        "salmon", "mackerel", "cod", "tilapia", "tuna steak", "fish fillet", "shrimp", "squid", "clam", "mussel", "oyster", "seafood"
      ],
      excludeKeywords: ["냉동", "통조림", "참치캔", "캔", "어묵", "오뎅", "맛살", "굴소스", "액젓", "젓갈", "멸치", "오징어채", "진미채", "포"]
    },
    {
      code: "fresh_poultry_meat",
      labelKo: "정육 · 닭고기 · 돼지 · 소고기",
      defaultStorage: "fridge",
      baseCycleDays: 6,
      openedShelfLifeDays: 6,
      unopenedShelfLifeDays: 7,
      defaultPackAmount: 500,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Fresh poultry 1-2d, beef/pork 3-5d refrigerated)",
      keywords: [
        "삼겹살", "목살", "항정살", "앞다리살", "돼지고기", "돈육", "대패삼겹", "소고기", "한우", "와규", "불고기",
        "등심", "안심", "차돌박이", "양지", "갈비", "다짐육", "햄버거패티", "햄버거 패티", "닭가슴살", "닭다리", "닭안심", "닭고기", "생닭", "오리고기", "고기",
        "pork", "beef", "wagyu", "chicken", "turkey", "steak", "ground beef", "ground pork", "hamburger patty", "ribeye", "brisket", "meat"
      ],
      excludeKeywords: ["냉동", "육수", "라면", "만두", "통조림", "스팸", "소시지", "sausage", "saus", "햄", "베이컨", "육포", "소스", "양념", "고기만두", "타코", "taco", "tacos", "버거", "burger", "너겟", "nugget", "스트립", "strip", "키트", "kit", "도시락", "샐러드"]
    },
    {
      code: "deli_ham_sausage",
      labelKo: "햄 · 소시지 · 베이컨",
      defaultStorage: "fridge",
      baseCycleDays: 10,
      openedShelfLifeDays: 10,
      unopenedShelfLifeDays: 21,
      defaultPackAmount: 300,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Opened bacon/sausage/deli meat 5-7d; 식약처 냉장가공육)",
      keywords: [
        "베이컨", "소시지", "비엔나", "프랑크", "후랑크", "슬라이스햄", "김밥햄", "샌드위치햄", "로인햄", "살라미", "페퍼로니", "프로슈토", "훈제오리",
        "bacon", "sausage", "saus", "sausg", "hot dog", "deli ham", "turkey breast", "salami", "pepperoni", "prosciutto", "bologna"
      ],
      excludeKeywords: ["스팸", "리챔", "런천미트", "통조림", "캔"]
    },
    {
      code: "tofu_soy_curd",
      labelKo: "두부 · 순두부 · 묵",
      defaultStorage: "fridge",
      baseCycleDays: 7,
      openedShelfLifeDays: 7,
      unopenedShelfLifeDays: 23,
      defaultPackAmount: 350,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Opened tofu 3-5d) & 식약처 소비기한 참고값(두부 23일)",
      keywords: ["두부", "순두부", "연두부", "부침두부", "찌개두부", "도토리묵", "청포묵", "곤약", "tofu", "silken tofu"],
      excludeKeywords: ["양념", "소스", "유부", "과자", "두부과자", "건두부", "포두부"]
    },
    {
      code: "milk_fresh_dairy",
      labelKo: "우유 · 두유 · 식물성 밀크",
      defaultStorage: "fridge",
      baseCycleDays: 8,
      openedShelfLifeDays: 10,
      unopenedShelfLifeDays: 14,
      defaultPackAmount: 1000,
      defaultPackGroup: "volume_ml",
      sourceRef: "USDA FoodKeeper (Fresh milk ~7d past purchase) & 가구 표준 소비주기",
      keywords: [
        "우유", "저지방우유", "무지방우유", "락토프리", "유당프리", "두유", "오트밀크", "아몬드밀크", "아몬드브리즈", "생크림", "휘핑크림",
        "whole milk", "skim milk", "oat milk", "almond milk", "soy milk", "half and half", "heavy cream", "lactaid", "milk", "mlk"
      ],
      excludeKeywords: ["연유", "분유", "코코넛밀크", "밀크티", "초콜릿", "과자", "빵", "아이스크림", "요거트"]
    },
    {
      code: "yogurt_kefir",
      labelKo: "요거트 · 발효유",
      defaultStorage: "fridge",
      baseCycleDays: 8,
      openedShelfLifeDays: 10,
      unopenedShelfLifeDays: 21,
      defaultPackAmount: 450,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Yogurt 1-2w refrigerated)",
      keywords: ["요거트", "그릭요거트", "요구르트", "야쿠르트", "비요뜨", "케피어", "액티비아", "불가리스", "yogurt", "greek yogurt", "kefir"],
      excludeKeywords: ["아이스크림", "파우더", "캔디"]
    },
    {
      code: "eggs",
      labelKo: "계란 · 메추리알",
      defaultStorage: "fridge",
      baseCycleDays: 12,
      openedShelfLifeDays: 28,
      unopenedShelfLifeDays: 35,
      defaultPackAmount: 12,
      defaultPackGroup: "count",
      sourceRef: "USDA FoodKeeper (Fresh shell eggs 3-5w refrigerated)",
      keywords: ["계란", "달걀", "유정란", "무항생제란", "목초란", "특란", "대란", "왕란", "구운계란", "훈제란", "반숙란", "메추리알", "eggs", "egg", "organic eggs"],
      excludeKeywords: ["과자", "빵", "국수", "면", "말이", "장조림", "에그타르트"]
    },
    {
      code: "cheese_butter",
      labelKo: "치즈 · 버터 · 마가린",
      defaultStorage: "fridge",
      baseCycleDays: 21,
      openedShelfLifeDays: 30,
      unopenedShelfLifeDays: 60,
      defaultPackAmount: 250,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Hard/shredded cheese & butter 3-4w+ refrigerated)",
      keywords: [
        "치즈", "슬라이스치즈", "모짜렐라", "체다치즈", "크림치즈", "파마산", "리코타", "부라타", "마스카포네", "하바티", "고르곤졸라", "브리치즈", "까망베르", "염소치즈", "페타치즈", "스트링치즈", "크렘프레슈", "크렘 프레슈",
        "버터", "무염버터", "가염버터", "발효버터", "마가린", "기버터",
        "cheese", "mozzarella", "cheddar", "parmesan", "cream cheese", "mascarpone", "ricotta", "burrata", "havarti", "creme fraiche", "cremefraiche", "gorgonzola", "brie", "camembert", "feta", "goat cheese", "butter", "cultured butter", "margarine"
      ],
      excludeKeywords: ["과자", "볼", "라면", "케이크", "피자", "땅콩버터", "피넛버터", "아몬드버터", "소스"]
    },

    // ── 3. 한국 반찬 · 절임 · 김치 · 어묵 ─────────────────────────────────
    {
      code: "pickled_banchan",
      labelKo: "절임반찬 (단무지·꼬들무·장아찌·피클)",
      defaultStorage: "fridge",
      baseCycleDays: 12,
      openedShelfLifeDays: 21,
      unopenedShelfLifeDays: 75,
      defaultPackAmount: 250,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Opened pickles) & 식약처 절임류 기준 + 소포장 반찬 소비주기",
      keywords: [
        "꼬들무", "꼬들단무지", "단무지", "김밥단무지", "쌈무", "치킨무", "무절임", "오이지", "장아찌",
        "깻잎장아찌", "마늘장아찌", "양파장아찌", "고추장아찌", "무말랭이", "락교", "초생강", "피클", "오이피클", "할라피뇨", "올리브절임",
        "pickled radish", "danmuji", "takuan", "pickle", "pickles", "jalapeno slice", "olives", "capers"
      ],
      excludeKeywords: ["올리브유", "올리브오일"]
    },
    {
      code: "kimchi_fermented",
      labelKo: "김치류",
      defaultStorage: "fridge",
      baseCycleDays: 21,
      openedShelfLifeDays: 60,
      unopenedShelfLifeDays: 120,
      defaultPackAmount: 1000,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Kimchi refrigerated) & 식약처 포장김치 기준 + 가구 소비주기",
      keywords: [
        "김치", "배추김치", "포기김치", "맛김치", "총각김치", "알타리김치", "깍두기", "열무김치",
        "파김치", "갓김치", "백김치", "물김치", "동치미", "볶음김치", "묵은지",
        "kimchi", "napa cabbage kimchi", "radish kimchi", "sauerkraut"
      ],
      excludeKeywords: ["라면", "사발면", "컵라면", "만두", "볶음밥", "찌개", "전"]
    },
    {
      code: "fresh_banchan_namul",
      labelKo: "신선 반찬 · 나물 · 젓갈 · 조림",
      defaultStorage: "fridge",
      baseCycleDays: 5,
      openedShelfLifeDays: 7,
      unopenedShelfLifeDays: 12,
      defaultPackAmount: 200,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Prepared deli sides 3-5d) & 한국 반찬 냉장 소비 기준",
      keywords: [
        "나물", "무침", "시금치나물", "콩나물무침", "고사리", "도라지", "진미채", "오징어채", "멸치볶음",
        "장조림", "연근조림", "콩자반", "메추리알조림", "간장게장", "양념게장", "게장", "새우장",
        "젓갈", "명란젓", "오징어젓", "낙지젓", "창난젓", "계란말이", "잡채", "김밥", "도시락", "샐러드팩",
        "타코", "타코키트", "스트리트 타코", "델리", "샌드위치",
        "banchan", "namul", "jeotgal", "prepared salad", "deli side", "street tacos", "taco kit", "sandwich"
      ],
      excludeKeywords: ["액젓", "까나리액젓", "멸치액젓", "참치액"]
    },
    {
      code: "fish_cake_surimi",
      labelKo: "어묵 · 맛살 · 유부",
      defaultStorage: "fridge",
      baseCycleDays: 10,
      openedShelfLifeDays: 14,
      unopenedShelfLifeDays: 42,
      defaultPackAmount: 300,
      defaultPackGroup: "weight_g",
      sourceRef: "식약처 소비기한 참고값(어묵 42일) & 개봉 후 냉장 소비주기",
      keywords: ["어묵", "오뎅", "사각어묵", "종합어묵", "맛살", "크래미", "게맛살", "유부", "유부초밥", "fish cake", "odeng", "imitation crab", "surimi"],
      excludeKeywords: ["냉동", "탕", "스프"]
    },

    // ── 4. 베이커리 · 면 · 떡 · 냉동식품 ─────────────────────────────────
    {
      code: "bread_bakery",
      labelKo: "식빵 · 베이커리 · 토르티야",
      defaultStorage: "pantry",
      baseCycleDays: 6,
      openedShelfLifeDays: 7,
      unopenedShelfLifeDays: 10,
      defaultPackAmount: 450,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Commercial bread 5-7d pantry)",
      keywords: [
        "식빵", "모닝빵", "바게트", "베이글", "크루아상", "크로와상", "호밀빵", "통밀빵", "브리오슈", "번", "토르티야", "또띠아", "난", "피타", "빵", "케이크", "머핀", "도넛", "레이디핑거",
        "bread", "bagel", "baguette", "croissant", "tortilla", "pita", "bun", "buns", "roll", "muffin", "brioche", "sourdough", "ladyfinger", "ladyfi"
      ],
      excludeKeywords: ["빵가루", "냉동", "믹스", "호빵"]
    },
    {
      code: "fresh_noodles_ricecake",
      labelKo: "생면 · 우동 · 떡류",
      defaultStorage: "fridge",
      baseCycleDays: 10,
      openedShelfLifeDays: 14,
      unopenedShelfLifeDays: 35,
      defaultPackAmount: 400,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Fresh pasta/noodles) & 식약처 생면·떡류 기준",
      keywords: [
        "떡국떡", "떡볶이떡", "가래떡", "조랭이떡", "인절미", "백설기", "떡",
        "생면", "생우동", "우동사리", "칼국수", "생칼국수", "냉면사리", "쫄면", "수제비", "쌀국수면", "라멘생면",
        "fresh noodle", "udon", "tteok", "rice cake", "fresh pasta", "gnocchi"
      ],
      excludeKeywords: ["건면", "냉동", "떡볶이소스", "과자", "쌀과자", "어묵"]
    },
    {
      code: "instant_noodles_ramen",
      labelKo: "라면 · 컵라면 · 즉석면",
      defaultStorage: "pantry",
      baseCycleDays: 21,
      openedShelfLifeDays: 30,
      unopenedShelfLifeDays: 180,
      defaultPackAmount: 5,
      defaultPackGroup: "count",
      sourceRef: "식약처 소비기한 참고값(유탕면 180-291일) & 가구 1멀티팩 소비주기",
      keywords: [
        "라면", "신라면", "진라면", "짜파게티", "너구리", "불닭볶음면", "안성탕면", "삼양라면", "비빔면",
        "컵라면", "사발면", "육개장사발면", "짜장면", "instant ramen", "ramen", "cup noodle", "instant noodle"
      ],
      excludeKeywords: ["생면"]
    },
    {
      code: "dried_pasta_noodles",
      labelKo: "파스타 · 소면 · 건면 · 당면",
      defaultStorage: "pantry",
      baseCycleDays: 24,
      openedShelfLifeDays: 60,
      unopenedShelfLifeDays: 365,
      defaultPackAmount: 500,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Dry pasta 1-2y pantry) & 가구 소비주기",
      keywords: [
        "파스타", "스파게티", "펜네", "푸실리", "링귀니", "마카로니", "소면", "중면", "국수", "메밀면", "당면", "쌀국수", "에그누들",
        "pasta", "spaghetti", "penne", "fusilli", "macaroni", "linguine", "vermicelli", "glass noodle", "soba", "somen"
      ],
      excludeKeywords: ["소스", "생면", "컵라면", "라면"]
    },
    {
      code: "frozen_dumplings_meals",
      labelKo: "냉동만두 · 냉동 간편식",
      defaultStorage: "freezer",
      baseCycleDays: 21,
      openedShelfLifeDays: 45,
      unopenedShelfLifeDays: 180,
      defaultPackAmount: 700,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Frozen meals/dumplings 3-6m freezer) & 가구 소비주기",
      keywords: [
        "만두", "왕교자", "교자", "군만두", "물만두", "김치만두", "고기만두", "냉동피자", "냉동볶음밥",
        "돈까스", "치킨너겟", "너겟", "핫도그", "감자튀김", "해쉬브라운", "타코야끼", "냉동치킨", "에어프라이어",
        "dumpling", "mandu", "gyoza", "frozen pizza", "frozen meal", "chicken nugget", "french fries", "tater tots", "frozen fried rice"
      ],
      excludeKeywords: ["만두피"]
    },
    {
      code: "frozen_meat_seafood",
      labelKo: "냉동 정육 · 냉동 해산물",
      defaultStorage: "freezer",
      baseCycleDays: 25,
      openedShelfLifeDays: 60,
      unopenedShelfLifeDays: 180,
      defaultPackAmount: 600,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Frozen meat/fish 3-6m freezer)",
      keywords: [
        "냉동삼겹", "냉동대패", "냉동닭", "냉동소고기", "냉동새우", "자숙새우", "칵테일새우", "냉동오징어", "냉동고등어", "냉동연어", "해물모듬",
        "frozen shrimp", "frozen chicken", "frozen beef", "frozen salmon", "frozen fish", "seafood mix"
      ],
      excludeKeywords: []
    },
    {
      code: "frozen_veg_fruit",
      labelKo: "냉동 채소 · 냉동 과일",
      defaultStorage: "freezer",
      baseCycleDays: 25,
      openedShelfLifeDays: 60,
      unopenedShelfLifeDays: 240,
      defaultPackAmount: 500,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Frozen vegetables & fruit 8-10m freezer)",
      keywords: [
        "냉동블루베리", "냉동딸기", "냉동망고", "냉동베리", "냉동브로콜리", "냉동야채", "냉동채소", "냉동시금치", "냉동옥수수", "에다마메", "완두콩냉동",
        "frozen berries", "frozen blueberry", "frozen mango", "frozen broccoli", "frozen vegetable", "frozen spinach", "frozen corn", "edamame"
      ],
      excludeKeywords: []
    },
    {
      code: "ice_cream_dessert",
      labelKo: "아이스크림 · 냉동 디저트",
      defaultStorage: "freezer",
      baseCycleDays: 14,
      openedShelfLifeDays: 30,
      unopenedShelfLifeDays: 90,
      defaultPackAmount: 500,
      defaultPackGroup: "volume_ml",
      sourceRef: "USDA FoodKeeper (Ice cream 2-3m freezer)",
      keywords: ["아이스크림", "하겐다즈", "벤앤제리스", "젤라또", "샤베트", "빙수", "아이스바", "트루프루", "초코베리", "초코 베리", "ice cream", "gelato", "sorbet", "popsicle", "tru fru"],
      excludeKeywords: []
    },

    // ── 5. 통조림 · 곡물 · 건어물 · 간식 · 음료 ──────────────────────────
    {
      code: "canned_fish_meat",
      labelKo: "참치캔 · 스팸 · 육류/어류 통조림",
      defaultStorage: "pantry",
      baseCycleDays: 28,
      openedShelfLifeDays: 45,
      unopenedShelfLifeDays: 730,
      defaultPackAmount: 4,
      defaultPackGroup: "count",
      sourceRef: "USDA FoodKeeper (Canned fish/meat 2-5y pantry) & 가구 소비주기",
      keywords: [
        "참치캔", "동원참치", "사조참치", "고추참치", "라이트스탠다드", "스팸", "리챔", "런천미트", "꽁치통조림", "고등어통조림", "골뱅이",
        "canned tuna", "spam", "canned salmon", "sardines", "canned chicken"
      ],
      excludeKeywords: ["회", "스테이크", "참치액"]
    },
    {
      code: "canned_veg_beans",
      labelKo: "스위트콘 · 콩 · 토마토 통조림 · 즉석밥",
      defaultStorage: "pantry",
      baseCycleDays: 24,
      openedShelfLifeDays: 45,
      unopenedShelfLifeDays: 365,
      defaultPackAmount: 400,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Canned vegetables/beans/broth 1-2y pantry)",
      keywords: [
        "스위트콘", "옥수수캔", "토마토캔", "홀토마토", "병아리콩", "강낭콩", "검은콩캔", "베이크드빈", "코코넛밀크",
        "햇반", "오뚜기밥", "즉석밥", "즉석카레", "3분카레", "3분짜장", "레토르트", "사골곰탕", "육수팩", "치킨스톡",
        "canned corn", "canned tomato", "crushed tomato", "chickpeas", "black beans", "coconut milk", "chicken broth", "beef broth", "instant rice"
      ],
      excludeKeywords: []
    },
    {
      code: "rice_grains",
      labelKo: "쌀 · 잡곡 · 현미 · 콩류",
      defaultStorage: "pantry",
      baseCycleDays: 35,
      openedShelfLifeDays: 90,
      unopenedShelfLifeDays: 365,
      defaultPackAmount: 4000,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (White/brown rice 6m-2y pantry) & 가구 소비주기",
      keywords: [
        "백미", "경기미", "이천쌀", "고시히카리", "현미", "찹쌀", "흑미", "잡곡", "보리", "귀리쌀", "퀴노아", "렌틸콩", "쌀",
        "white rice", "brown rice", "jasmine rice", "basmati", "sushi rice", "quinoa", "lentils", "barley", "rice"
      ],
      excludeKeywords: ["쌀국수", "쌀과자", "쌀식초", "떡", "햇반", "즉석밥", "볶음밥", "라이스페이퍼", "쌀뜨물"]
    },
    {
      code: "flour_baking",
      labelKo: "밀가루 · 부침/튀김가루 · 베이킹",
      defaultStorage: "pantry",
      baseCycleDays: 60,
      openedShelfLifeDays: 120,
      unopenedShelfLifeDays: 270,
      defaultPackAmount: 1000,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (All-purpose flour 6-8m pantry)",
      keywords: [
        "밀가루", "중력분", "강력분", "박력분", "부침가루", "튀김가루", "전분", "감자전분", "옥수수전분", "빵가루", "핫케이크믹스", "팬케이크믹스", "베이킹파우더", "이스트",
        "flour", "baking powder", "baking soda", "cornstarch", "panko", "breadcrumbs", "pancake mix"
      ],
      excludeKeywords: []
    },
    {
      code: "cereal_oats_granola",
      labelKo: "시리얼 · 오트밀 · 그래놀라",
      defaultStorage: "pantry",
      baseCycleDays: 21,
      openedShelfLifeDays: 45,
      unopenedShelfLifeDays: 180,
      defaultPackAmount: 500,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Opened cereal/oats 2-3m pantry)",
      keywords: ["시리얼", "콘푸로스트", "그래놀라", "오트밀", "뮤즐리", "cereal", "granola", "oatmeal", "rolled oats", "muesli"],
      excludeKeywords: ["오트밀크"]
    },
    {
      code: "dried_seaweed_seafood",
      labelKo: "김 · 미역 · 다시마 · 멸치 · 건어물",
      defaultStorage: "pantry",
      baseCycleDays: 30,
      openedShelfLifeDays: 60,
      unopenedShelfLifeDays: 270,
      defaultPackAmount: 100,
      defaultPackGroup: "weight_g",
      sourceRef: "식약처 조미김·건어물 소비기한 기준 & 가구 소비주기",
      keywords: [
        "조미김", "도시락김", "김밥김", "재래김", "돌김", "김자반", "파래김", "건미역", "자른미역", "미역", "다시마",
        "국물멸치", "잔멸치", "멸치", "건새우", "황태채", "북어채", "마른오징어", "가쓰오부시",
        "seaweed", "nori", "laver", "wakame", "kelp", "kombu", "dried anchovy", "bonito"
      ],
      excludeKeywords: ["김치", "김밥", "멸치액젓", "멸치볶음"]
    },
    {
      code: "snacks_crackers",
      labelKo: "과자 · 스낵 · 초콜릿 · 디저트",
      defaultStorage: "pantry",
      baseCycleDays: 10,
      openedShelfLifeDays: 21,
      unopenedShelfLifeDays: 150,
      defaultPackAmount: 150,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Opened chips/crackers/cookies 1-3w pantry)",
      keywords: [
        "과자", "감자칩", "포카칩", "새우깡", "초코파이", "쿠키", "비스킷", "크래커", "프레첼", "팝콘", "젤리", "초콜릿", "사탕", "캔디", "단백질바", "프로틴바", "에너지바",
        "chips", "crackers", "cookies", "biscuit", "pretzel", "popcorn", "chocolate", "candy", "gummy", "protein bar", "snack"
      ],
      excludeKeywords: ["아이스크림", "초코우유"]
    },
    {
      code: "nuts_dried_fruit",
      labelKo: "견과류 · 건과일 · 씨앗",
      defaultStorage: "pantry",
      baseCycleDays: 25,
      openedShelfLifeDays: 60,
      unopenedShelfLifeDays: 180,
      defaultPackAmount: 300,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Nuts & dried fruit 2-6m pantry/fridge)",
      keywords: [
        "아몬드", "호두", "캐슈넛", "피스타치오", "땅콩", "마카다미아", "하루견과", "견과류", "믹스넛", "건포도", "건크랜베리", "대추", "치아씨드", "참깨", "볶음깨", "통깨",
        "almond", "walnut", "cashew", "pistachio", "peanut", "pecan", "mixed nuts", "raisin", "dried cranberry", "chia seed", "sesame seed"
      ],
      excludeKeywords: ["아몬드밀크", "아몬드브리즈", "땅콩버터", "피넛버터", "참기름"]
    },
    {
      code: "coffee_tea",
      labelKo: "커피 · 원두 · 차",
      defaultStorage: "pantry",
      baseCycleDays: 21,
      openedShelfLifeDays: 45,
      unopenedShelfLifeDays: 180,
      defaultPackAmount: 450,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Opened ground/whole coffee 2-4w quality)",
      keywords: [
        "원두", "커피원두", "드립커피", "캡슐커피", "믹스커피", "인스턴트커피", "카누", "콜드브루", "커피",
        "녹차", "홍차", "보리차", "옥수수수염차", "둥굴레차", "허브티", "티백", "말차",
        "coffee", "espresso", "cold brew", "k-cup", "nespresso", "green tea", "black tea", "matcha", "tea bag"
      ],
      excludeKeywords: ["커피우유"]
    },
    {
      code: "beverages_juice_soda",
      labelKo: "생수 · 주스 · 탄산 · 음료",
      defaultStorage: "fridge",
      baseCycleDays: 10,
      openedShelfLifeDays: 14,
      unopenedShelfLifeDays: 180,
      defaultPackAmount: 1500,
      defaultPackGroup: "volume_ml",
      sourceRef: "USDA FoodKeeper (Opened juice 7-10d refrigerated) & 가구 소비주기",
      keywords: [
        "생수", "삼다수", "탄산수", "스파클링", "콜라", "사이다", "제로콜라", "오렌지주스", "사과주스", "주스",
        "식혜", "수정과", "이온음료", "포카리", "콤부차", "아이스티", "밀크티", "코코넛워터", "음료",
        "sparkling water", "mineral water", "soda", "cola", "coke", "sprite", "orange juice", "apple juice", "juice", "kombucha", "coconut water", "iced tea"
      ],
      excludeKeywords: ["레몬즙", "매실청"]
    },

    // ── 6. 오일 · 양념 · 장류 · 소스 · 스프레드 ──────────────────────────
    {
      code: "cooking_oil",
      labelKo: "식용유 · 올리브유 · 참기름",
      defaultStorage: "pantry",
      baseCycleDays: 60,
      openedShelfLifeDays: 120,
      unopenedShelfLifeDays: 365,
      defaultPackAmount: 500,
      defaultPackGroup: "volume_ml",
      sourceRef: "USDA FoodKeeper (Opened cooking oil 3-5m pantry)",
      keywords: [
        "올리브유", "올리브오일", "엑스트라버진", "식용유", "카놀라유", "해바라기유", "포도씨유", "아보카도오일", "콩기름", "참기름", "들기름", "고추기름",
        "olive oil", "avocado oil", "canola oil", "vegetable oil", "sesame oil", "cooking oil"
      ],
      excludeKeywords: []
    },
    {
      code: "liquid_condiments_sauces",
      labelKo: "간장 · 굴소스 · 식초 · 액젓 · 요리소스",
      defaultStorage: "pantry",
      baseCycleDays: 60,
      openedShelfLifeDays: 120,
      unopenedShelfLifeDays: 365,
      defaultPackAmount: 500,
      defaultPackGroup: "volume_ml",
      sourceRef: "USDA FoodKeeper (Opened soy/cooking sauces 3-12m) & 가구 소비주기",
      keywords: [
        "양조간장", "진간장", "국간장", "조림간장", "맛간장", "간장", "굴소스", "피쉬소스", "멸치액젓", "까나리액젓", "액젓", "참치액", "연두",
        "식초", "사과식초", "현미식초", "발사믹", "맛술", "미림", "청주", "요리당", "올리고당", "물엿", "매실청", "쯔유", "돈까스소스", "스테이크소스", "우스터소스", "스리라차", "핫소스", "칠리소스",
        "파스타소스", "토마토소스", "알프레도소스", "불고기양념", "갈비양념", "찌개양념", "양념소스", "페스토",
        "soy sauce", "oyster sauce", "fish sauce", "vinegar", "balsamic", "mirin", "teriyaki", "sriracha", "hot sauce", "bbq sauce", "pasta sauce", "marinara", "pesto"
      ],
      excludeKeywords: ["간장게장", "간장새우"]
    },
    {
      code: "korean_pastes_jang",
      labelKo: "고추장 · 된장 · 쌈장",
      defaultStorage: "fridge",
      baseCycleDays: 60,
      openedShelfLifeDays: 180,
      unopenedShelfLifeDays: 365,
      defaultPackAmount: 500,
      defaultPackGroup: "weight_g",
      sourceRef: "식약처 장류 소비기한 기준 & 개봉 후 냉장 소비주기",
      keywords: ["고추장", "초고추장", "된장", "재래된장", "쌈장", "청국장", "춘장", "미소된장", "gochujang", "doenjang", "ssamjang", "miso paste"],
      excludeKeywords: []
    },
    {
      code: "refrigerated_condiments",
      labelKo: "마요네즈 · 케첩 · 드레싱",
      defaultStorage: "fridge",
      baseCycleDays: 45,
      openedShelfLifeDays: 60,
      unopenedShelfLifeDays: 180,
      defaultPackAmount: 400,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Opened mayonnaise 2m refrigerated; dressings 1-3m)",
      keywords: [
        "마요네즈", "케첩", "케찹", "머스타드", "허니머스타드", "홀그레인", "드레싱", "참깨드레싱", "오리엔탈드레싱", "시저드레싱", "타르타르", "와사비", "생와사비", "겨자", "살사", "후무스", "과카몰리",
        "mayonnaise", "mayo", "ketchup", "mustard", "salad dressing", "ranch", "wasabi", "salsa", "hummus"
      ],
      excludeKeywords: []
    },
    {
      code: "dry_spices_seasonings",
      labelKo: "소금 · 설탕 · 후추 · 고춧가루 · 향신료",
      defaultStorage: "pantry",
      baseCycleDays: 60,
      openedShelfLifeDays: 180,
      unopenedShelfLifeDays: 730,
      defaultPackAmount: 250,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Spices/salt/sugar 1-2y+ pantry) & 가구 소비주기",
      keywords: [
        "소금", "천일염", "맛소금", "꽃소금", "히말라야솔트", "설탕", "백설탕", "흑설탕", "알룰로스", "스테비아",
        "후추", "통후추", "고춧가루", "카레가루", "카레여왕", "하이라이스", "다시다", "미원", "코인육수", "치킨파우더", "파프리카가루", "커민", "계피", "시나몬", "허브솔트",
        "salt", "sugar", "black pepper", "red pepper flakes", "curry powder", "paprika", "cumin", "cinnamon", "garlic powder", "seasoning", "spice"
      ],
      excludeKeywords: ["소금빵"]
    },
    {
      code: "jam_spreads_honey",
      labelKo: "잼 · 땅콩버터 · 꿀 · 스프레드",
      defaultStorage: "fridge",
      baseCycleDays: 45,
      openedShelfLifeDays: 90,
      unopenedShelfLifeDays: 365,
      defaultPackAmount: 350,
      defaultPackGroup: "weight_g",
      sourceRef: "USDA FoodKeeper (Opened jam/jelly 3-6m fridge; peanut butter 2-3m)",
      keywords: [
        "딸기잼", "블루베리잼", "사과잼", "마멀레이드", "잼", "땅콩버터", "피넛버터", "아몬드버터", "누텔라", "카야잼", "꿀", "아카시아꿀", "메이플시럽", "시럽",
        "jam", "jelly", "marmalade", "peanut butter", "almond butter", "nutella", "honey", "maple syrup"
      ],
      excludeKeywords: []
    },

    // ── 7. 기본 폴백 (미분류 식료품) ──────────────────────────────────────
    {
      code: "other_grocery",
      labelKo: "기타 식료품",
      defaultStorage: "pantry",
      baseCycleDays: 10,
      openedShelfLifeDays: 30,
      unopenedShelfLifeDays: 60,
      defaultPackAmount: null,
      defaultPackGroup: null,
      sourceRef: "Nuvori Default Grocery Prior (Uncategorized Cap 30d)",
      keywords: [],
      excludeKeywords: []
    }
  ];

  var categoryMap = {};

  function cloneCategory(cat) {
    return {
      code: cat.code,
      labelKo: cat.labelKo,
      defaultStorage: cat.defaultStorage,
      baseCycleDays: cat.baseCycleDays,
      openedShelfLifeDays: cat.openedShelfLifeDays,
      unopenedShelfLifeDays: cat.unopenedShelfLifeDays,
      defaultPackAmount: cat.defaultPackAmount,
      defaultPackGroup: cat.defaultPackGroup,
      observedSampleCount: Number(cat.observedSampleCount) || 0,
      observedMedianCycleDays: (cat.observedMedianCycleDays !== undefined && cat.observedMedianCycleDays !== null)
        ? Number(cat.observedMedianCycleDays)
        : null,
      sourceRef: cat.sourceRef || "",
      keywords: Array.isArray(cat.keywords) ? cat.keywords.slice() : [],
      excludeKeywords: Array.isArray(cat.excludeKeywords) ? cat.excludeKeywords.slice() : [],
      fromRemoteDb: Boolean(cat.fromRemoteDb)
    };
  }

  function resetToBuiltinPriors() {
    categoryMap = {};
    for (var i = 0; i < BUILTIN_CATEGORIES.length; i++) {
      var c = cloneCategory(BUILTIN_CATEGORIES[i]);
      categoryMap[c.code] = c;
    }
  }

  resetToBuiltinPriors();

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function getCategory(code) {
    if (typeof code !== "string") return null;
    var clean = code.trim().toLowerCase();
    return categoryMap[clean] ? cloneCategory(categoryMap[clean]) : null;
  }

  function listCategoryCodes() {
    var out = [];
    for (var i = 0; i < BUILTIN_CATEGORIES.length; i++) {
      out.push(BUILTIN_CATEGORIES[i].code);
    }
    var keys = Object.keys(categoryMap);
    for (var j = 0; j < keys.length; j++) {
      if (out.indexOf(keys[j]) === -1) out.push(keys[j]);
    }
    return out;
  }

  function listCategories() {
    return listCategoryCodes().map(function (code) {
      return cloneCategory(categoryMap[code]);
    });
  }

  // Supabase public.food_categories 마스터 테이블 행을 런타임 Prior KB에 안전하게 병합한다.
  // 클라이언트/외부 입력을 맹신하지 않고 코드 형식·수치 범위·ENUM 허용목록을 모두 검증한다.
  function applyRemoteCategoryPriors(rows) {
    if (!Array.isArray(rows)) return { appliedCount: 0 };
    var applied = 0;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row || typeof row !== "object") continue;
      var code = typeof row.code === "string" ? row.code.trim().toLowerCase() : "";
      if (!CATEGORY_CODE_RE.test(code)) continue;

      var baseCycle = Number(row.base_cycle_days);
      var openedCap = Number(row.opened_shelf_life_days);
      if (!isFinite(baseCycle) || baseCycle < 1 || baseCycle > 365) continue;
      if (!isFinite(openedCap) || openedCap < 1 || openedCap > 3650) continue;

      var unopenedRaw = row.unopened_shelf_life_days;
      var unopened = (unopenedRaw !== null && unopenedRaw !== undefined && isFinite(Number(unopenedRaw)) && Number(unopenedRaw) >= 1)
        ? Math.min(3650, Math.round(Number(unopenedRaw)))
        : null;

      var storage = VALID_STORAGES.indexOf(row.default_storage) !== -1 ? row.default_storage : "fridge";
      var packAmt = (row.default_pack_amount !== null && row.default_pack_amount !== undefined && isFinite(Number(row.default_pack_amount)) && Number(row.default_pack_amount) > 0)
        ? Number(row.default_pack_amount)
        : null;
      var packGrp = VALID_PACK_GROUPS.indexOf(row.default_pack_group) !== -1 ? row.default_pack_group : null;
      if (packAmt === null || packGrp === null) {
        packAmt = null;
        packGrp = null;
      }

      var obsCount = Math.max(0, Math.round(Number(row.observed_sample_count) || 0));
      var obsMedRaw = row.observed_median_cycle_days;
      var obsMed = (obsMedRaw !== null && obsMedRaw !== undefined && isFinite(Number(obsMedRaw)) && Number(obsMedRaw) >= 1 && Number(obsMedRaw) <= 365)
        ? Number(obsMedRaw)
        : null;

      var existing = categoryMap[code];
      var merged = existing ? cloneCategory(existing) : {
        code: code,
        labelKo: code,
        defaultStorage: storage,
        baseCycleDays: Math.round(baseCycle),
        openedShelfLifeDays: Math.round(openedCap),
        unopenedShelfLifeDays: unopened,
        defaultPackAmount: packAmt,
        defaultPackGroup: packGrp,
        observedSampleCount: obsCount,
        observedMedianCycleDays: obsMed,
        sourceRef: "",
        keywords: [],
        excludeKeywords: [],
        fromRemoteDb: true
      };

      if (typeof row.label_ko === "string" && row.label_ko.trim()) {
        merged.labelKo = row.label_ko.trim().slice(0, 80);
      }
      merged.defaultStorage = storage;
      merged.baseCycleDays = Math.round(baseCycle);
      merged.openedShelfLifeDays = Math.round(openedCap);
      if (unopened !== null) merged.unopenedShelfLifeDays = unopened;
      merged.defaultPackAmount = packAmt;
      merged.defaultPackGroup = packGrp;
      merged.observedSampleCount = obsCount;
      merged.observedMedianCycleDays = obsMed;
      if (typeof row.source_ref === "string" && row.source_ref.trim()) {
        merged.sourceRef = row.source_ref.trim().slice(0, 160);
      }
      merged.fromRemoteDb = true;

      categoryMap[code] = merged;
      applied++;
    }
    return { appliedCount: applied };
  }

  function isAsciiWord(str) {
    return /^[a-z0-9\s-]+$/.test(str);
  }

  function matchesKeyword(haystackLower, haystackCompact, kwLower) {
    if (!kwLower) return false;
    if (isAsciiWord(kwLower)) {
      var escaped = kwLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      var re = new RegExp("(^|[^a-z0-9])" + escaped + "($|[^a-z0-9])", "i");
      return re.test(haystackLower);
    }
    if (haystackLower.indexOf(kwLower) !== -1) return true;
    var kwCompact = kwLower.replace(/\s+/g, "");
    if (kwCompact.length >= 2 && haystackCompact.indexOf(kwCompact) !== -1) return true;
    return false;
  }

  // 완제품·가공 형태 카테고리: 복합 품목명(예: "체리 무화과 빵", "파인애플 소시지", "사과 주스")에서
  // 원재료 과일/채소/생고기보다 최종 제품 형태가 우선 매칭되도록 가산점을 부여한다.
  var PRODUCT_FORM_CATEGORIES = {
    bread_bakery: true,
    deli_ham_sausage: true,
    beverages_juice_soda: true,
    liquid_condiments_sauces: true,
    refrigerated_condiments: true,
    jam_spreads_honey: true,
    frozen_dumplings_meals: true,
    frozen_meat_seafood: true,
    frozen_veg_fruit: true,
    ice_cream_dessert: true,
    snacks_crackers: true,
    fresh_banchan_namul: true,
    pickled_banchan: true,
    kimchi_fermented: true,
    instant_noodles_ramen: true,
    dried_pasta_noodles: true,
    canned_fish_meat: true,
    canned_veg_beans: true,
    flour_baking: true
  };

  function hasExcludeKeywordMatch(cat, s, sCompact) {
    if (!cat || !Array.isArray(cat.excludeKeywords)) return false;
    for (var e = 0; e < cat.excludeKeywords.length; e++) {
      var ex = String(cat.excludeKeywords[e] || "").toLowerCase();
      if (ex && matchesKeyword(s, sCompact, ex)) {
        return true;
      }
    }
    return false;
  }

  function hasPositiveKeywordMatch(cat, s, sCompact) {
    if (!cat || !Array.isArray(cat.keywords) || cat.keywords.length === 0) return false;
    if (hasExcludeKeywordMatch(cat, s, sCompact)) return false;
    for (var k = 0; k < cat.keywords.length; k++) {
      var kw = String(cat.keywords[k] || "").toLowerCase();
      if (kw && matchesKeyword(s, sCompact, kw)) return true;
    }
    return false;
  }

  // 품목명 → 가장 구체적인 카테고리 추론 (최장 키워드 매칭 + 헤드명사/완제품 우선 + 부정어 가드)
  function inferCategoryByName(name) {
    var s = String(name || "").trim().toLowerCase();
    if (!s) return null;
    var sCompact = s.replace(/\s+/g, "");

    var bestCat = null;
    var bestScore = 0;

    var codes = listCategoryCodes();
    for (var i = 0; i < codes.length; i++) {
      var cat = categoryMap[codes[i]];
      if (!cat || cat.code === "other_grocery" || !Array.isArray(cat.keywords) || cat.keywords.length === 0) {
        continue;
      }

      if (hasExcludeKeywordMatch(cat, s, sCompact)) continue;

      for (var k = 0; k < cat.keywords.length; k++) {
        var kw = String(cat.keywords[k] || "").toLowerCase();
        if (!kw) continue;
        if (matchesKeyword(s, sCompact, kw)) {
          // 더 긴(구체적인) 키워드 매칭에 높은 점수 부여 (예: "꼬들무" > "무", "올리브유" > "올리브")
          var kwCompact = kw.replace(/\s+/g, "");
          var isHeadSuffix = (s.length >= kw.length && s.slice(s.length - kw.length) === kw) ||
            (kwCompact.length >= 1 && sCompact.length >= kwCompact.length && sCompact.slice(sCompact.length - kwCompact.length) === kwCompact);
          var score = kw.length * 10 + (s === kw ? 50 : 0) + (isHeadSuffix ? 25 : 0) + (PRODUCT_FORM_CATEGORIES[cat.code] ? 15 : 0);
          if (score > bestScore) {
            bestScore = score;
            bestCat = cat;
          }
        }
      }
    }

    return bestCat ? cloneCategory(bestCat) : null;
  }

  // DB 익명 집계(n >= 5)가 존재하면 사전값(baseCycleDays)과 Empirical Bayes 블렌드
  function computeCalibratedBaseCycle(cat) {
    var base = Math.max(1, Math.round(Number(cat.baseCycleDays) || 10));
    var n = Number(cat.observedSampleCount) || 0;
    var obs = Number(cat.observedMedianCycleDays);
    if (n >= 5 && isFinite(obs) && obs >= 1) {
      // 가중치: prior 강도 m=10, 표본이 쌓일수록 익명 중앙값으로 점진 수렴
      var priorWeight = 10;
      var blended = (priorWeight * base + n * obs) / (priorWeight + n);
      return Math.max(1, Math.round(blended));
    }
    return base;
  }

  // 상비성(Replenishment Prior) 3단계 — 소진 속도(cycleDays)와 완전히 독립된 재구매 사전확률 축
  //   - core_staple (0.85): 계란·우유·양파·대파·마늘·두부·쌀·김치·식용유·간장·소금·생수 등
  //   - regular     (0.50): 일반 식재료 (2회+ 반복 구매 시 개인 상비품으로 자동 승격)
  //   - specialty   (0.10): 특정 요리/베이킹/디저트용 재료 (마스카포네·리코타·생크림·허브·베이킹·미분류 등)
  //                         → 1회 구매만으로는 절대 '부족/사야 함' 알림을 띄우지 않음!
  var VALID_STAPLE_TIERS = ["core_staple", "regular", "specialty"];

  var STAPLE_TIER_PRIORS = {
    core_staple: 0.85,
    regular: 0.50,
    specialty: 0.10
  };

  var CATEGORY_STAPLE_TIER = {
    eggs: "core_staple",
    milk_fresh_dairy: "core_staple",
    tofu_soy_curd: "core_staple",
    rice_grains: "core_staple",
    kimchi_fermented: "core_staple",
    korean_pastes_jang: "core_staple",
    cooking_oil: "core_staple",
    fresh_herbs: "specialty",
    flour_baking: "specialty",
    ice_cream_dessert: "specialty",
    jam_spreads_honey: "specialty",
    other_grocery: "specialty"
  };

  // 카테고리 기본값보다 우선해 '필요할 때만 사는 특수/요리 전용 재료(specialty)'로 분류하는 키워드
  var SPECIALTY_ITEM_KEYWORDS = [
    // 특수 치즈 · 베이킹/디저트 유제품
    "마스카포네", "mascarpone", "리코타", "ricotta", "부라타", "burrata", "고르곤졸라", "gorgonzola",
    "브리치즈", "까망베르", "camembert", "염소치즈", "goat cheese", "페타", "feta", "블루치즈", "blue cheese",
    "그뤼에르", "gruyere", "에멘탈", "고다치즈", "파르미지아노", "생크림", "휘핑크림", "heavy cream", "whipping cream",
    "사워크림", "sour cream", "크렘프레슈", "creme fraiche", "cremefraiche", "버터밀크", "buttermilk", "연유", "condensed milk", "클로티드크림",
    // 베이킹 · 디저트 재료
    "레이디핑거", "ladyfinger", "사보이아르디", "코코아파우더", "cocoa powder", "바닐라익스트랙", "vanilla extract",
    "베이킹파우더", "baking powder", "베이킹소다", "baking soda", "이스트", "yeast", "젤라틴", "gelatin",
    "아몬드가루", "almond flour", "슈가파우더", "powdered sugar", "초코칩", "chocolate chip", "마시멜로", "marshmallow",
    "파이생지", "타르트", "마카롱", "티라미수", "말차파우더", "트루프루", "tru fru",
    // 특수 허브 · 가니쉬 · 희소 채소 (단, 민트는 스피어민트/페퍼민트 오매칭 방지를 위해 별도 경계 매칭)
    "바질", "basil", "로즈마리", "rosemary", "타임", "thyme", "딜", "dill", "생민트", "애플민트", "민트잎", "fresh mint", "파슬리", "parsley",
    "고수", "실란트로", "cilantro", "레몬그라스", "lemongrass", "세이지", "오레가노", "루꼴라", "arugula",
    "아티초크", "펜넬", "엔다이브", "라디치오", "샬롯", "shallot",
    // 특정 요리/에스닉/이벤트 식재료
    "트러플", "truffle", "사프란", "saffron", "케이퍼", "caper", "엔초비", "앤초비", "anchovy",
    "타히니", "tahini", "코코넛밀크", "coconut milk", "라이스페이퍼", "rice paper", "월남쌈",
    "피쉬소스", "fish sauce", "타피오카", "tapioca", "가쓰오부시", "bonito", "하몽", "프로슈토", "prosciutto",
    "살라미", "salami", "파테", "캐비어", "푸아그라", "미소된장", "와사비", "생와사비", "홀그레인",
    "발사믹", "balsamic", "페스토", "pesto", "살사", "salsa", "후무스", "hummus", "과카몰리", "guacamole",
    "또띠아", "tortilla", "타코", "나초", "레몬즙", "라임즙", "메이플시럽", "maple syrup", "누텔라", "nutella",
    "양고기", "lamb", "오리고기", "duck", "전복", "abalone", "랍스터", "lobster", "킹크랩", "대게",
    "관자", "scallop", "명란", "성게", "장어", "eel"
  ];

  // core_staple 카테고리 내부에서 맛/기호 변형으로 일반(regular) 취급할 키워드
  var REGULAR_DOWNGRADE_KEYWORDS = [
    "초코우유", "딸기우유", "바나나우유", "커피우유", "chocolate milk", "strawberry milk", "banana milk",
    "메추리알", "quail egg", "훈제란", "구운계란", "반숙란", "두부면", "유부",
    "퀴노아", "quinoa", "렌틸", "lentil", "고추기름", "chili oil", "들기름",
    "흑설탕", "코쿠토", "kokuto", "dark brown sugar", "바닐라설탕"
  ];

  // regular 카테고리 내부에서 대부분 가정의 핵심 상비품(core_staple)으로 승격할 키워드
  var CORE_STAPLE_PROMOTE_KEYWORDS = [
    "양파", "onion", "대파", "green onion", "scallion", "마늘", "다진마늘", "garlic",
    "감자", "potato", "당근", "carrot",
    "생수", "삼다수", "mineral water",
    "양조간장", "진간장", "국간장", "간장", "soy sauce",
    "소금", "천일염", "salt", "설탕", "sugar", "후추", "black pepper", "고춧가루"
  ];

  function resolveStapleTier(name, categoryCode, hintTier) {
    var s = String(name || "").trim().toLowerCase();
    var sCompact = s.replace(/\s+/g, "");
    var cat = (typeof categoryCode === "string" && categoryCode.trim()) ? categoryCode.trim().toLowerCase() : "other_grocery";
    var validHint = (typeof hintTier === "string" && VALID_STAPLE_TIERS.indexOf(hintTier.trim().toLowerCase()) !== -1)
      ? hintTier.trim().toLowerCase()
      : null;

    // 1) 품목 단위 특수/요리 전용(specialty) 키워드가 최우선 (예: 마스카포네, 생크림, 바질, 트러플)
    if (s) {
      for (var i = 0; i < SPECIALTY_ITEM_KEYWORDS.length; i++) {
        if (matchesKeyword(s, sCompact, SPECIALTY_ITEM_KEYWORDS[i])) {
          return { stapleTier: "specialty", staplePrior: STAPLE_TIER_PRIORS.specialty, tierSource: "keyword_specialty" };
        }
      }
      // 생허브 "민트"는 스피어민트 껌·페퍼민트 티·민트초코 오매칭을 막기 위해 단독 단어 + 비스낵/음료일 때만 specialty
      if (
        cat !== "snacks_crackers" &&
        cat !== "beverages_juice_soda" &&
        cat !== "coffee_tea" &&
        cat !== "ice_cream_dessert" &&
        (matchesExactWord(s, "민트") || matchesExactWord(s, "mint"))
      ) {
        return { stapleTier: "specialty", staplePrior: STAPLE_TIER_PRIORS.specialty, tierSource: "keyword_specialty" };
      }
      // 2) 맛/기호 변형은 core_staple에서 regular로 하향 (예: 초코우유, 훈제란)
      for (var d = 0; d < REGULAR_DOWNGRADE_KEYWORDS.length; d++) {
        if (matchesKeyword(s, sCompact, REGULAR_DOWNGRADE_KEYWORDS[d])) {
          return { stapleTier: "regular", staplePrior: STAPLE_TIER_PRIORS.regular, tierSource: "keyword_regular" };
        }
      }
      // 3) 핵심 기본 식재료 승격 (양파·대파·마늘·감자·당근·생수·간장·소금·설탕·고춧가루)
      //    단, 스낵/빵/과자/반찬 카테고리(예: 감자칩, 소금빵, 간장게장)는 오승격 차단
      var nonStaplePromotableCats = {
        snacks_crackers: true,
        bread_bakery: true,
        fresh_banchan_namul: true,
        pickled_banchan: true,
        ice_cream_dessert: true,
        frozen_dumplings_meals: true,
        instant_noodles_ramen: true
      };
      if (!nonStaplePromotableCats[cat]) {
        for (var p = 0; p < CORE_STAPLE_PROMOTE_KEYWORDS.length; p++) {
          if (matchesKeyword(s, sCompact, CORE_STAPLE_PROMOTE_KEYWORDS[p])) {
            return { stapleTier: "core_staple", staplePrior: STAPLE_TIER_PRIORS.core_staple, tierSource: "keyword_core" };
          }
        }
      }
    }

    // 4) 카테고리 기본값: core_staple / specialty 는 결정론적 KB 우선
    var catDefault = CATEGORY_STAPLE_TIER[cat] || "regular";
    if (catDefault === "core_staple") {
      return { stapleTier: "core_staple", staplePrior: STAPLE_TIER_PRIORS.core_staple, tierSource: "category_core" };
    }
    if (cat !== "other_grocery" && catDefault === "specialty") {
      return { stapleTier: "specialty", staplePrior: STAPLE_TIER_PRIORS.specialty, tierSource: "category_specialty" };
    }

    // 5) 롱테일/미분류(other_grocery) 또는 regular 카테고리에서 LLM OCR이 판정한 stapleTier가 있으면 반영
    if (validHint) {
      return { stapleTier: validHint, staplePrior: STAPLE_TIER_PRIORS[validHint], tierSource: "llm_hint" };
    }

    return { stapleTier: catDefault, staplePrior: STAPLE_TIER_PRIORS[catDefault], tierSource: "category_default" };
  }

  // 결정론적 Prior 해석기:
  //   입력: { name, categoryCode, rawCycleDays, householdSize, stapleTier }
  //   출력: { categoryCode, categoryLabelKo, baseCycleDays, openedShelfLifeDays,
  //           unopenedShelfLifeDays, defaultStorage, baselineSizeAmount,
  //           baselineSizeGroup, stapleTier, staplePrior, priorSource }
  function resolveFoodPrior(input) {
    var opts = input || {};
    var name = String(opts.name || "").trim();
    var reqCode = typeof opts.categoryCode === "string" ? opts.categoryCode.trim().toLowerCase() : "";
    var rawCycle = Number(opts.rawCycleDays);
    var householdSize = Number(opts.householdSize);

    var byCode = (reqCode && categoryMap[reqCode]) ? categoryMap[reqCode] : null;
    var byName = name ? inferCategoryByName(name) : null;
    var nameLower = name.toLowerCase();
    var nameCompact = nameLower.replace(/\s+/g, "");

    var chosen = null;
    var priorSource = "fallback";

    // 기존 저장/OCR categoryCode가 품목명과 정면 충돌하는 경우(예: "체리 무화과 빵"에 soft_berries,
    // "포도/만다린"에 stone_tropical_fruit, "파인애플 소시지"에 liquid_condiments_sauces) byName으로 안전 교정
    var codeContradictedByName = false;
    if (byCode && byCode.code !== "other_grocery" && byName && byName.code !== byCode.code) {
      if (hasExcludeKeywordMatch(byCode, nameLower, nameCompact)) {
        codeContradictedByName = true;
      } else if (
        !hasPositiveKeywordMatch(byCode, nameLower, nameCompact) &&
        (
          PRODUCT_FORM_CATEGORIES[byName.code] ||
          (byCode.code === "stone_tropical_fruit" && (byName.code === "soft_berries" || byName.code === "hard_fruit"))
        )
      ) {
        codeContradictedByName = true;
      }
    }

    if (byCode && byCode.code !== "other_grocery" && !codeContradictedByName) {
      chosen = byCode;
      priorSource = (byCode.observedSampleCount >= 5 && byCode.observedMedianCycleDays !== null)
        ? "db_calibrated"
        : (byCode.fromRemoteDb ? "db_category_kb" : "category_kb");
    } else if (byName) {
      chosen = byName;
      priorSource = (byName.observedSampleCount >= 5 && byName.observedMedianCycleDays !== null)
        ? "db_calibrated"
        : (byName.fromRemoteDb ? "db_keyword_kb" : "keyword_kb");
    } else {
      chosen = categoryMap.other_grocery;
      priorSource = "fallback";
    }

    var openedCap = Math.max(1, Math.round(Number(chosen.openedShelfLifeDays) || 30));
    var baseCycle;
    if (chosen.code === "other_grocery") {
      // 미분류 품목은 LLM의 미개봉 유통기한 환각(예: 90일)을 막기 위해 [3, 30]일로 상한 캡 적용
      baseCycle = (isFinite(rawCycle) && rawCycle >= 1)
        ? Math.round(clamp(rawCycle, 3, openedCap))
        : chosen.baseCycleDays;
    } else {
      baseCycle = computeCalibratedBaseCycle(chosen);
      // 소비주기는 개봉 후 보관 상한을 넘지 않는다
      baseCycle = Math.min(baseCycle, openedCap);
    }

    // 가구원 수 보정 (기본 2인 가구 기준 = 1.0x; 1인 가구는 길게, 4인 가구는 짧게)
    if (isFinite(householdSize) && householdSize >= 1 && householdSize <= 10 && householdSize !== 2) {
      var hsScale = Math.pow(2 / clamp(householdSize, 1, 6), 0.45);
      baseCycle = Math.max(1, Math.min(openedCap, Math.round(baseCycle * hsScale)));
    }

    var tierInfo = resolveStapleTier(name, chosen.code, opts.stapleTier);

    return {
      categoryCode: chosen.code,
      categoryLabelKo: chosen.labelKo,
      baseCycleDays: baseCycle,
      openedShelfLifeDays: openedCap,
      unopenedShelfLifeDays: chosen.unopenedShelfLifeDays || null,
      defaultStorage: VALID_STORAGES.indexOf(chosen.defaultStorage) !== -1 ? chosen.defaultStorage : "fridge",
      baselineSizeAmount: chosen.defaultPackAmount || null,
      baselineSizeGroup: chosen.defaultPackGroup || null,
      stapleTier: tierInfo.stapleTier,
      staplePrior: tierInfo.staplePrior,
      sourceRef: chosen.sourceRef || "",
      priorSource: priorSource
    };
  }

  // 기초·신선 식재료 카테고리 (브랜드보다 식재료 정체성이 우선 → 인벤토리에 짧은 정규화 이름 권장)
  var BASIC_STAPLE_CATEGORIES = {
    leafy_greens: true,
    fresh_herbs: true,
    sprouts_bean: true,
    mushrooms: true,
    soft_berries: true,
    stone_tropical_fruit: true,
    hard_fruit: true,
    fruiting_veg: true,
    cruciferous_stalk_veg: true,
    root_allium_veg: true,
    fresh_fish_seafood: true,
    fresh_poultry_meat: true,
    tofu_soy_curd: true,
    milk_fresh_dairy: true,
    eggs: true,
    rice_grains: true,
    cooking_oil: true
  };

  // Hard Veto 수식어: 두 품목 간 이 토큰 집합이 다르면 텍스트가 비슷해도 자동 병합 금지
  var VARIANT_MODIFIERS = [
    "초코", "딸기", "바나나", "커피", "바닐라", "블루베리", "망고", "복숭아", "그릭", "플레인",
    "저지방", "무지방", "락토프리", "유당프리", "두유", "오트", "아몬드", "코코넛",
    "배추", "총각", "알타리", "열무", "깍두기", "파김치", "갓김치", "백김치", "물김치", "동치미", "묵은지",
    "매운", "순한", "안매운", "불닭", "짜장", "치즈", "김치만두", "고기만두", "물만두", "군만두", "왕교자",
    "진라면", "신라면", "너구리", "짜파게티", "안성탕면", "비빔면", "삼양라면",
    "삼겹살", "목살", "항정살", "앞다리", "등심", "안심", "차돌", "갈비", "닭가슴살", "닭다리", "다짐육", "패티", "햄버거", "와규", "로스트",
    "간장게장", "양념게장", "진간장", "국간장", "양조간장", "참기름", "들기름", "올리브", "아보카도", "카놀라",
    "고추장", "된장", "쌈장", "청국장",
    "chocolate", "strawberry", "vanilla", "banana", "skim", "lowfat", "oat", "almond", "soy", "spicy", "mild", "greek", "patty", "wagyu", "roast"
  ];

  function isBasicStapleCategory(categoryCode) {
    return Boolean(typeof categoryCode === "string" && BASIC_STAPLE_CATEGORIES[categoryCode.trim().toLowerCase()]);
  }

  // 영수증/제품명에서 POS 코드·세금 플래그·끝의 용량/개수 찌꺼기만 안전하게 제거
  function cleanDisplayName(rawName) {
    var s = String(rawName || "").trim();
    if (!s) return "";
    var original = s;
    // 앞쪽 POS 상품코드 (#12345 등) 제거
    s = s.replace(/^#\d+\s+/, "");
    // 뒤쪽 POS 세금/푸드스탬프 단일 문자 플래그 (예: " F", " T", " E") 제거
    s = s.replace(/\s+[FTEft]$/, "");
    // 끝의 괄호/대괄호 용량·개수·보관/원산지 태그 제거: (1.89L), [500g], (12구), (5봉지), (냉동) 등
    var sizeParenRe = /\s*[(\[]\s*\d+(?:\.\d+)?\s*(?:g|kg|oz|lb|lbs|ml|l|fl\s*oz|gal|ct|pk|ea|pack|개입|개|구|봉|봉지|팩|입|단|병|캔|통|묶음)\s*(?:[×x*]\s*\d+)?\s*[)\]]\s*$/i;
    var tagParenRe = /\s*[(\[]\s*(?:냉동|냉장|실온|국산|국내산|수입산|생물|손질|세척)\s*[)\]]\s*$/i;
    var sizeBareRe = /\s*(?:[×x*]\s*)?\d+(?:\.\d+)?\s*(?:g|kg|oz|lb|lbs|ml|l|fl\s*oz|gal|ct|pk|ea|pack|개입|개|구|봉|봉지|팩|입|단|병|캔|통|묶음)(?:\s*[×x*]\s*\d+)?\s*$/i;
    var multBareRe = /\s*[×x*]\s*\d+\s*$/i;
    var prev = "";
    for (var pass = 0; pass < 4 && s !== prev; pass++) {
      prev = s;
      s = s.replace(sizeParenRe, "").trim();
      s = s.replace(tagParenRe, "").trim();
      s = s.replace(sizeBareRe, "").trim();
      s = s.replace(multBareRe, "").trim();
    }
    s = s.replace(/\s+/g, " ").trim();
    return s || original;
  }

  // 기초·신선 식재료 카테고리별 정규화 사전 (카테고리 내부에서만 동작하므로 교차 오매칭 원천 차단)
  // 변형·품종·부위 규칙을 일반 식재료보다 먼저 배치해 초코우유/순두부/삼겹살 등을 안전하게 구분한다.
  var STAPLE_CANONICAL_RULES = {
    milk_fresh_dairy: [
      { canonical: "초코우유", keys: ["초코우유", "초코", "chocolate"] },
      { canonical: "딸기우유", keys: ["딸기우유", "딸기", "strawberry"] },
      { canonical: "바나나우유", keys: ["바나나우유", "바나나", "banana"] },
      { canonical: "커피우유", keys: ["커피우유", "커피", "coffee"] },
      { canonical: "유당프리 우유", keys: ["유당프리", "락토프리", "소화가 잘되는", "lactose free", "lactaid"] },
      { canonical: "무지방 우유", keys: ["무지방", "skim", "fat free"] },
      { canonical: "저지방 우유", keys: ["저지방", "lowfat", "low fat", "1%", "2%"] },
      { canonical: "오트밀크", keys: ["오트밀크", "오트", "oat milk", "oatmilk"] },
      { canonical: "아몬드밀크", keys: ["아몬드밀크", "아몬드브리즈", "아몬드", "almond milk", "almondmilk"] },
      { canonical: "두유", keys: ["두유", "soy milk", "soymilk"] },
      { canonical: "생크림", keys: ["생크림", "휘핑크림", "heavy cream", "whipping cream"] },
      { canonical: "하프앤하프", keys: ["하프앤하프", "half and half", "half & half"] },
      { canonical: "우유", keys: ["우유", "milk", "mlk"] }
    ],
    eggs: [
      { canonical: "메추리알", keys: ["메추리알", "quail egg"] },
      { canonical: "훈제란", keys: ["훈제란", "smoked egg"] },
      { canonical: "구운계란", keys: ["구운계란", "구운란", "맥반석"] },
      { canonical: "반숙란", keys: ["반숙란", "감동란"] },
      { canonical: "계란", keys: ["계란", "달걀", "유정란", "무항생제란", "목초란", "특란", "대란", "왕란", "초란", "eggs", "egg"] }
    ],
    tofu_soy_curd: [
      { canonical: "순두부", keys: ["순두부", "soft tofu", "silken tofu"] },
      { canonical: "연두부", keys: ["연두부"] },
      { canonical: "두부면", keys: ["두부면", "tofu noodle"] },
      { canonical: "두부", keys: ["두부", "tofu"] }
    ],
    leafy_greens: [
      { canonical: "시금치", keys: ["시금치", "spinach"] },
      { canonical: "로메인", keys: ["로메인", "romaine"] },
      { canonical: "양상추", keys: ["양상추", "iceberg"] },
      { canonical: "상추", keys: ["상추", "lettuce"] },
      { canonical: "깻잎", keys: ["깻잎", "perilla"] },
      { canonical: "청경채", keys: ["청경채", "bok choy", "pak choi"] },
      { canonical: "알배추", keys: ["알배추", "알배기"] },
      { canonical: "배추", keys: ["배추", "napa cabbage"] },
      { canonical: "케일", keys: ["케일", "kale"] },
      { canonical: "루꼴라", keys: ["루꼴라", "arugula"] },
      { canonical: "부추", keys: ["부추", "chives", "chive"] },
      { canonical: "미나리", keys: ["미나리", "water dropwort"] },
      { canonical: "봄동", keys: ["봄동"] },
      { canonical: "쑥갓", keys: ["쑥갓", "chrysanthemum"] },
      { canonical: "근대", keys: ["근대", "chard"] },
      { canonical: "아욱", keys: ["아욱"] },
      { canonical: "샐러드 채소", keys: ["샐러드", "어린잎", "spring mix", "salad mix", "baby greens"] }
    ],
    fresh_herbs: [
      { canonical: "고수", keys: ["고수", "실란트로", "cilantro", "coriander"] },
      { canonical: "바질", keys: ["바질", "basil"] },
      { canonical: "파슬리", keys: ["파슬리", "parsley"] },
      { canonical: "민트", keys: ["민트", "애플민트", "mint"] },
      { canonical: "로즈마리", keys: ["로즈마리", "rosemary"] },
      { canonical: "타임", keys: ["타임", "thyme"] },
      { canonical: "딜", keys: ["딜", "dill"] }
    ],
    sprouts_bean: [
      { canonical: "숙주", keys: ["숙주", "mung bean sprout"] },
      { canonical: "콩나물", keys: ["콩나물", "soybean sprout", "bean sprout"] }
    ],
    mushrooms: [
      { canonical: "팽이버섯", keys: ["팽이", "enoki"] },
      { canonical: "새송이버섯", keys: ["새송이", "king oyster"] },
      { canonical: "표고버섯", keys: ["표고", "shiitake"] },
      { canonical: "느타리버섯", keys: ["느타리", "oyster mushroom"] },
      { canonical: "양송이버섯", keys: ["양송이", "button mushroom", "cremini", "portobello"] },
      { canonical: "만가닥버섯", keys: ["만가닥", "shimeji"] },
      { canonical: "목이버섯", keys: ["목이"] }
    ],
    root_allium_veg: [
      { canonical: "쪽파", keys: ["쪽파", "실파"] },
      { canonical: "대파", keys: ["대파", "green onion", "scallion"] },
      { canonical: "양파", keys: ["양파", "onion"] },
      { canonical: "다진마늘", keys: ["다진마늘", "minced garlic"] },
      { canonical: "마늘", keys: ["마늘", "garlic"] },
      { canonical: "생강", keys: ["생강", "ginger"] },
      { canonical: "고구마", keys: ["고구마", "sweet potato"] },
      { canonical: "감자", keys: ["감자", "potato"] },
      { canonical: "당근", keys: ["당근", "carrot"] },
      { canonical: "연근", keys: ["연근", "lotus root"] },
      { canonical: "우엉", keys: ["우엉", "burdock"] },
      { canonical: "비트", keys: ["비트", "beet"] },
      { canonical: "무", keys: ["조선무", "다발무", "세척무", "흙무", "무우", "korean radish", "daikon", "radish"], exactWord: "무" }
    ],
    fruiting_veg: [
      { canonical: "방울토마토", keys: ["방울토마토", "대추토마토", "cherry tomato", "grape tomato"] },
      { canonical: "토마토", keys: ["토마토", "tomato"] },
      { canonical: "애호박", keys: ["애호박", "zucchini"] },
      { canonical: "단호박", keys: ["단호박", "kabocha"] },
      { canonical: "오이", keys: ["오이", "cucumber"] },
      { canonical: "가지", keys: ["가지", "eggplant"] },
      { canonical: "청양고추", keys: ["청양고추", "청양"] },
      { canonical: "아삭이고추", keys: ["아삭이고추", "오이고추"] },
      { canonical: "꽈리고추", keys: ["꽈리고추"] },
      { canonical: "홍고추", keys: ["홍고추"] },
      { canonical: "고추", keys: ["풋고추", "고추", "jalapeno", "chili pepper"] },
      { canonical: "파프리카", keys: ["파프리카", "피망", "bell pepper"] },
      { canonical: "옥수수", keys: ["옥수수", "corn"] }
    ],
    cruciferous_stalk_veg: [
      { canonical: "양배추", keys: ["양배추", "cabbage"] },
      { canonical: "브로콜리", keys: ["브로콜리", "broccoli"] },
      { canonical: "콜리플라워", keys: ["콜리플라워", "cauliflower"] },
      { canonical: "셀러리", keys: ["셀러리", "celery"] },
      { canonical: "아스파라거스", keys: ["아스파라거스", "asparagus"] },
      { canonical: "그린빈", keys: ["그린빈", "green bean"] }
    ],
    soft_berries: [
      { canonical: "딸기", keys: ["딸기", "strawberry"] },
      { canonical: "블루베리", keys: ["블루베리", "blueberry"] },
      { canonical: "라즈베리", keys: ["라즈베리", "raspberry"] },
      { canonical: "블랙베리", keys: ["블랙베리", "blackberry"] },
      { canonical: "샤인머스캣", keys: ["샤인머스캣", "샤인머스켓", "머스캣", "머스켓", "shine muscat", "shn msct", "muscat"] },
      { canonical: "포도", keys: ["포도", "청포도", "적포도", "캔디 스냅", "캔디스냅", "로열 포도", "candy snap", "royal grape", "grape", "grapes"] },
      { canonical: "무화과", keys: ["무화과", "figs", "fig"] },
      { canonical: "구아바", keys: ["구아바", "guava"] },
      { canonical: "체리", keys: ["체리", "cherry"] }
    ],
    stone_tropical_fruit: [
      { canonical: "아보카도", keys: ["아보카도", "avocado"] },
      { canonical: "바나나", keys: ["바나나", "banana"] },
      { canonical: "복숭아", keys: ["복숭아", "천도", "peach", "nectarine"] },
      { canonical: "망고", keys: ["망고", "mango"] },
      { canonical: "수박", keys: ["수박", "watermelon"] },
      { canonical: "참외", keys: ["참외", "korean melon"] },
      { canonical: "멜론", keys: ["멜론", "메론", "cantaloupe", "honeydew", "melon"] },
      { canonical: "파인애플", keys: ["파인애플", "pineapple"] },
      { canonical: "키위", keys: ["키위", "kiwi"] },
      { canonical: "자두", keys: ["자두", "plum"] }
    ],
    hard_fruit: [
      { canonical: "사과", keys: ["사과", "부사", "후지", "apple"] },
      { canonical: "배", keys: ["신고배", "황금배", "asian pear", "pear"], exactWord: "배" },
      { canonical: "오렌지", keys: ["오렌지", "네이블", "orange"] },
      { canonical: "귤", keys: ["감귤", "만다린", "한라봉", "천혜향", "레드향", "노지귤", "tangerine", "mandarin", "clementine", "satsuma"], exactWord: "귤" },
      { canonical: "레몬", keys: ["레몬", "lemon"] },
      { canonical: "라임", keys: ["라임", "lime"] },
      { canonical: "자몽", keys: ["자몽", "grapefruit"] },
      { canonical: "감", keys: ["단감", "대봉감", "홍시", "persimmon"], exactWord: "감" }
    ],
    fresh_poultry_meat: [
      { canonical: "삼겹살", keys: ["삼겹살", "삼겹", "pork belly"] },
      { canonical: "목살", keys: ["목살", "목심", "pork butt", "pork shoulder"] },
      { canonical: "항정살", keys: ["항정살", "항정"] },
      { canonical: "앞다리살", keys: ["앞다리살", "앞다리", "전지"] },
      { canonical: "갈비", keys: ["갈비", "short rib", "ribs"] },
      { canonical: "차돌박이", keys: ["차돌박이", "차돌"] },
      { canonical: "등심", keys: ["등심", "채끝", "ribeye", "sirloin"] },
      { canonical: "안심", keys: ["안심", "tenderloin"] },
      { canonical: "불고기", keys: ["불고기", "bulgogi"] },
      { canonical: "햄버거 패티", keys: ["햄버거 패티", "햄버거패티", "버거 패티", "버거패티", "소고기 패티", "hamburger patty", "hamburger pa", "beef patty", "burger patty"] },
      { canonical: "다짐육", keys: ["다짐육", "간고기", "ground beef", "ground pork", "ground turkey"] },
      { canonical: "와규 소고기", keys: ["와규", "wagyu", "wag tt rst", "wagyu chuck"] },
      { canonical: "닭가슴살", keys: ["닭가슴살", "chicken breast"] },
      { canonical: "닭다리", keys: ["닭다리", "닭봉", "닭윙", "닭날개", "chicken thigh", "drumstick", "chicken wing"] },
      { canonical: "닭안심", keys: ["닭안심"] },
      { canonical: "닭고기", keys: ["생닭", "닭고기", "영계", "whole chicken", "chicken"] },
      { canonical: "소고기", keys: ["소고기", "쇠고기", "한우", "국거리", "beef"] },
      { canonical: "돼지고기", keys: ["돼지고기", "한돈", "pork"] }
    ],
    fresh_fish_seafood: [
      { canonical: "연어", keys: ["연어", "salmon"] },
      { canonical: "고등어", keys: ["고등어", "mackerel"] },
      { canonical: "갈치", keys: ["갈치"] },
      { canonical: "조기", keys: ["조기", "굴비"] },
      { canonical: "삼치", keys: ["삼치"] },
      { canonical: "오징어", keys: ["오징어", "squid"] },
      { canonical: "낙지", keys: ["낙지"] },
      { canonical: "문어", keys: ["문어", "octopus"] },
      { canonical: "새우", keys: ["새우", "shrimp"] },
      { canonical: "전복", keys: ["전복", "abalone"] },
      { canonical: "조개", keys: ["바지락", "조개", "모시조개", "clam"] },
      { canonical: "홍합", keys: ["홍합", "mussel"] },
      { canonical: "굴", keys: ["생굴", "석화", "oyster"], exactWord: "굴" },
      { canonical: "꽃게", keys: ["꽃게", "crab"] },
      { canonical: "광어", keys: ["광어"] }
    ],
    rice_grains: [
      { canonical: "현미", keys: ["현미", "brown rice"] },
      { canonical: "찹쌀", keys: ["찹쌀", "sweet rice", "glutinous rice"] },
      { canonical: "흑미", keys: ["흑미", "black rice"] },
      { canonical: "잡곡", keys: ["잡곡", "오곡", "mixed grain"] },
      { canonical: "퀴노아", keys: ["퀴노아", "quinoa"] },
      { canonical: "렌틸콩", keys: ["렌틸", "lentil"] },
      { canonical: "쌀", keys: ["백미", "경기미", "이천쌀", "고시히카리", "신동진", "white rice", "jasmine rice", "sushi rice", "basmati", "rice"], exactWord: "쌀" }
    ],
    cooking_oil: [
      { canonical: "올리브유", keys: ["올리브유", "올리브오일", "엑스트라버진", "olive oil"] },
      { canonical: "참기름", keys: ["참기름", "sesame oil"] },
      { canonical: "들기름", keys: ["들기름", "perilla oil"] },
      { canonical: "아보카도 오일", keys: ["아보카도오일", "아보카도 오일", "avocado oil"] },
      { canonical: "포도씨유", keys: ["포도씨유", "grapeseed oil"] },
      { canonical: "카놀라유", keys: ["카놀라유", "canola oil"] },
      { canonical: "고추기름", keys: ["고추기름", "chili oil"] },
      { canonical: "식용유", keys: ["식용유", "해바라기유", "콩기름", "vegetable oil", "cooking oil"] }
    ]
  };

  function matchesExactWord(str, word) {
    if (!word) return false;
    var tokens = str.split(/[\s\-_/.,()[\]{}'"]+/).filter(Boolean);
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i] === word) return true;
    }
    return false;
  }

  // 하이브리드 제품명 정규화:
  // - 기초·신선 식재료(우유·계란·두부·시금치·대파 등): 짧은 표준 식재료명으로 정규화 (맛·부위·종류 변형은 유지)
  // - 일반 버터·플레인 그릭요거트: 영문/브랜드 표기를 한글 표준명으로 통일 (특수 치즈·맛 변형은 그대로 보존)
  // - 브랜드/맛이 정체성인 가공식품·반찬(신라면·비비고 왕교자·대림 선 꼬들무 등): 브랜드·제품명은 유지하고 용량/POS 찌꺼기만 제거
  function canonicalizeItemName(rawName, categoryCode) {
    var cleaned = cleanDisplayName(rawName);
    if (!cleaned) return "";
    var prior = resolveFoodPrior({ name: cleaned, categoryCode: categoryCode });
    var cat = prior ? prior.categoryCode : "other_grocery";
    var lower = cleaned.toLowerCase();
    var compact = lower.replace(/\s+/g, "");

    // 일반 버터 (땅콩·아몬드·애플버터 및 치즈 제외) → '무염 버터' 또는 '버터'
    if (cat === "cheese_butter") {
      var isPlainButter = (matchesKeyword(lower, compact, "버터") || matchesKeyword(lower, compact, "butter")) &&
        !matchesKeyword(lower, compact, "치즈") && !matchesKeyword(lower, compact, "cheese") &&
        !matchesKeyword(lower, compact, "땅콩") && !matchesKeyword(lower, compact, "피넛") &&
        !matchesKeyword(lower, compact, "아몬드") && !matchesKeyword(lower, compact, "peanut") &&
        !matchesKeyword(lower, compact, "almond") && !matchesKeyword(lower, compact, "apple");
      if (isPlainButter) {
        if (matchesKeyword(lower, compact, "무염") || matchesKeyword(lower, compact, "unsalted")) {
          return "무염 버터";
        }
        return "버터";
      }
      return cleaned;
    }

    // 플레인 그릭 요거트 (맛 변형 제외) → '그릭 요거트'
    if (cat === "yogurt_kefir") {
      var isGreek = matchesKeyword(lower, compact, "그릭") || matchesKeyword(lower, compact, "greek");
      var hasFlavor = ["딸기", "블루베리", "바닐라", "복숭아", "망고", "초코", "꿀", "허니", "strawberry", "blueberry", "vanilla", "peach", "mango", "honey", "chocolate"]
        .some(function (fl) { return matchesKeyword(lower, compact, fl); });
      if (isGreek && !hasFlavor) {
        return "그릭 요거트";
      }
      return cleaned;
    }

    if (!isBasicStapleCategory(cat)) {
      return cleaned;
    }
    var rules = STAPLE_CANONICAL_RULES[cat];
    if (!Array.isArray(rules) || rules.length === 0) {
      return cleaned;
    }
    for (var i = 0; i < rules.length; i++) {
      var rule = rules[i];
      if (rule.exactWord && matchesExactWord(lower, rule.exactWord)) {
        return rule.canonical;
      }
      var keys = rule.keys || [];
      for (var j = 0; j < keys.length; j++) {
        if (matchesKeyword(lower, compact, keys[j])) {
          return rule.canonical;
        }
      }
    }
    return cleaned;
  }

  // 비식품(생활용품·세면용품·화장품·세제·의약품·반려동물·껌) 결정론적 감지기
  var NON_FOOD_FOOD_EXCEPTIONS = [
    "xanthan gum", "guar gum", "잔탄검", "구아검", "gummy", "젤리",
    "sponge cake", "스펀지 케이크", "스펀지케이크",
    "rice paper", "라이스페이퍼", "월남쌈",
    "lettuce wrap", "tortilla wrap", "chicken wrap", "랩 샌드위치",
    "cocoa butter", "코코아버터"
  ];

  var NON_FOOD_RULES = [
    {
      reason: "세면·욕실용품",
      keys: [
        "rainbath", "rainbth", "neut rainbth", "neutrogena", "뉴트로지나", "뉴트레인",
        "super nature", "수퍼 네이처", "슈퍼 네이처", "슈퍼네이처",
        "shampoo", "conditioner", "body wash", "bodywash", "shower gel", "bath gel",
        "hand wash", "hand soap", "bar soap", "toothpaste", "toothbrush", "mouthwash", "dental floss",
        "deodorant", "body lotion", "sunscreen", "razor", "shaving cream", "tampon", "sanitary pad",
        "diaper", "baby wipe", "wipes", "facial tissue", "kleenex",
        "샴푸", "컨디셔너", "린스", "트리트먼트", "바디워시", "샤워젤", "비누", "핸드워시",
        "치약", "칫솔", "가글", "구강청결제", "데오드란트", "바디로션", "선크림", "면도기", "기저귀", "물티슈", "생리대", "화장지", "휴지"
      ]
    },
    {
      reason: "화장품·스킨케어",
      keys: [
        "cleanser", "facial wash", "face wash", "moisturizer", "lip balm", "mascara", "foundation", "skincare", "cosmetic",
        "클렌저", "폼클렌징", "세럼", "화장품", "립밤", "마스크팩", "스킨로션"
      ]
    },
    {
      reason: "세제·생활용품",
      keys: [
        "detergent", "laundry", "fabric softener", "dryer sheet", "dish soap", "dishwasher", "bleach", "lysol", "clorox", "windex",
        "paper towel", "toilet paper", "bath tissue", "trash bag", "garbage bag", "ziploc", "aluminum foil", "plastic wrap", "parchment paper", "cling wrap",
        "aa battery", "aaa battery", "batteries", "light bulb",
        "세제", "세탁세제", "섬유유연제", "주방세제", "식기세척기", "락스", "표백제", "키친타월", "키친타올",
        "두루마리", "쓰레기봉투", "지퍼백", "알루미늄호일", "쿠킹호일", "종이호일", "수세미", "건전지", "전구"
      ]
    },
    {
      reason: "의약품·건강용품",
      keys: [
        "tylenol", "advil", "ibuprofen", "acetaminophen", "aspirin", "nyquil", "dayquil", "benadryl", "zyrtec", "claritin", "band-aid", "bandage", "thermometer",
        "타이레놀", "진통제", "감기약", "소화제", "해열제", "반창고", "파스"
      ]
    },
    {
      reason: "반려동물용품",
      keys: [
        "dog food", "cat food", "cat litter", "pet treat", "puppy", "kibble",
        "강아지사료", "고양이사료", "고양이모래", "배변패드", "강아지간식", "고양이간식"
      ]
    },
    {
      reason: "비식재료(껌)",
      keys: [
        "extra spearmint", "spearmint gum", "peppermint gum", "chewing gum", "bubble gum", "orbit gum", "trident gum",
        "스피어민트 껌", "자일리톨 껌", "풍선껌"
      ],
      exactWords: ["gum", "껌"]
    }
  ];

  function detectNonFoodItem(name, rawName) {
    var combined = (String(name || "") + " " + String(rawName || "")).trim().toLowerCase();
    if (!combined) return { isNonFood: false, reason: null };
    var compact = combined.replace(/\s+/g, "");

    for (var ex = 0; ex < NON_FOOD_FOOD_EXCEPTIONS.length; ex++) {
      if (matchesKeyword(combined, compact, NON_FOOD_FOOD_EXCEPTIONS[ex])) {
        return { isNonFood: false, reason: null };
      }
    }

    for (var i = 0; i < NON_FOOD_RULES.length; i++) {
      var rule = NON_FOOD_RULES[i];
      var keys = rule.keys || [];
      for (var j = 0; j < keys.length; j++) {
        if (matchesKeyword(combined, compact, keys[j])) {
          return { isNonFood: true, reason: rule.reason };
        }
      }
      var exacts = rule.exactWords || [];
      for (var w = 0; w < exacts.length; w++) {
        if (matchesExactWord(combined, exacts[w])) {
          return { isNonFood: true, reason: rule.reason };
        }
      }
    }
    return { isNonFood: false, reason: null };
  }

  // OCR 수량(quantity) × 팩 내부 입수(sizeValue) 이중 곱셈 방지 및 PINT/절삭 단위 보정
  function sanitizeQuantityAndSize(quantity, sizeValue, sizeUnit, rawName) {
    var qNum = Number(quantity);
    var safeQty = (isFinite(qNum) && qNum >= 1 && qNum <= 20) ? Math.round(qNum) : 1;
    var sNum = (sizeValue === null || sizeValue === undefined || sizeValue === "") ? null : Number(sizeValue);
    var safeSize = (sNum !== null && isFinite(sNum) && sNum > 0) ? Math.round(sNum * 1000) / 1000 : null;
    var safeUnit = (typeof sizeUnit === "string" && sizeUnit.trim()) ? sizeUnit.trim().toLowerCase() : null;
    var raw = String(rawName || "").trim();

    if (safeSize === null) {
      safeUnit = null;
    }

    // 1) "HEAVY CREAM PINT" 같이 1 pack으로 파싱된 PINT 표기 → 16 fl_oz (473ml)
    if (raw && /\bpint\b/i.test(raw) && (safeUnit === "pack" || safeUnit === null) && (safeSize === 1 || safeSize === null)) {
      safeSize = 16;
      safeUnit = "fl_oz";
    }

    // 2) "BRIOCHE BUNS 4 PK", "CORN ON THE COB SWEET 4P", "POTATO SWEET MURASAKI 3"처럼
    //    1팩 내부 개수를 quantity와 sizeValue에 동시에 넣은 이중 곱셈(4×4=16)을 1팩 × N개로 교정.
    //    단, "3 @ $0.23" 같은 명시적 복수 구매 영수증 라인은 건드리지 않는다.
    var hasMultiBuySyntax = /\b\d+\s*[@x×]\s*\$?\d/i.test(raw) || /\bqty\s*:?\s*\d+/i.test(raw);
    if (
      !hasMultiBuySyntax &&
      safeQty > 1 &&
      safeSize !== null &&
      safeQty === Math.round(safeSize) &&
      (safeUnit === "pack" || safeUnit === "ea")
    ) {
      var packPattern = new RegExp("(^|\\s)" + safeQty + "\\s*(pk|p|ct|pack|ea|개입|입|구|개)($|\\s)", "i");
      var trailingCount = new RegExp("\\s" + safeQty + "$");
      if (safeUnit === "pack" || (raw && (packPattern.test(raw) || trailingCount.test(raw)))) {
        safeQty = 1;
        safeUnit = "ea";
      }
    }

    return {
      quantity: safeQty,
      sizeValue: safeSize,
      sizeUnit: safeSize !== null ? safeUnit : null
    };
  }

  // 결정론적 중복 비교 키: 용량·공백·괄호·특수문자 제거 + 소문자화
  function computeNormalizationKey(name) {
    var cleaned = cleanDisplayName(name);
    if (!cleaned) return "";
    return cleaned
      .toLowerCase()
      .replace(/[\s\-_/.,()[\]{}'"!@#$%^&*+=~`|\\:;<>?]+/g, "");
  }

  // 상점명 정규화 키 (H-Mart == H Mart == hmart)
  function computeStoreKey(storeName) {
    return String(storeName || "")
      .trim()
      .toLowerCase()
      .replace(/[\s\-_.'",()]+/g, "");
  }

  function extractVariantModifiers(name) {
    var s = String(name || "").toLowerCase();
    var sCompact = s.replace(/\s+/g, "");
    var found = {};
    for (var i = 0; i < VARIANT_MODIFIERS.length; i++) {
      var mod = VARIANT_MODIFIERS[i];
      if (matchesKeyword(s, sCompact, mod)) {
        found[mod] = true;
      }
    }
    return found;
  }

  function hasVariantConflict(nameA, nameB) {
    var a = extractVariantModifiers(nameA);
    var b = extractVariantModifiers(nameB);
    var k;
    for (k in a) {
      if (Object.prototype.hasOwnProperty.call(a, k) && !b[k]) return true;
    }
    for (k in b) {
      if (Object.prototype.hasOwnProperty.call(b, k) && !a[k]) return true;
    }
    return false;
  }

  function tokenizeCoreName(name) {
    var cleaned = cleanDisplayName(name).toLowerCase();
    var rawTokens = cleaned.split(/[\s\-_/.,()[\]{}'"]+/).filter(function (t) {
      return t.length >= 2 && t !== "유기농" && t !== "국산" && t !== "신선" && t !== "organic" && t !== "fresh";
    });
    return rawTokens;
  }

  // 기존 영수증 이력(rawName/name → itemId)으로부터 매장별·전역 별칭(Alias) 인덱스 구축
  function buildAliasMapFromReceipts(receipts, existingItems) {
    var byStoreAndRaw = {};
    var byGlobalRaw = {};
    var itemById = {};
    var itemByName = {};
    var items = Array.isArray(existingItems) ? existingItems : [];
    for (var i = 0; i < items.length; i++) {
      if (!items[i]) continue;
      if (items[i].id) itemById[items[i].id] = items[i];
      if (items[i].name) itemByName[items[i].name] = items[i];
    }

    var rcpts = Array.isArray(receipts) ? receipts : [];
    // 최신 영수증이 앞에 있으므로 뒤에서부터 순회해 최신 매핑이 우선하도록 함
    for (var r = rcpts.length - 1; r >= 0; r--) {
      var rcpt = rcpts[r];
      if (!rcpt || !Array.isArray(rcpt.items)) continue;
      var sKey = computeStoreKey(rcpt.storeName);
      for (var j = 0; j < rcpt.items.length; j++) {
        var line = rcpt.items[j];
        if (!line) continue;
        var target = (line.id && itemById[line.id]) || (line.name && itemByName[line.name]) || null;
        if (!target) continue;
        var rawCandidates = [line.rawName, line.name];
        for (var c = 0; c < rawCandidates.length; c++) {
          var rk = computeNormalizationKey(rawCandidates[c]);
          if (!rk) continue;
          if (sKey) byStoreAndRaw[sKey + "|" + rk] = target.id;
          byGlobalRaw[rk] = target.id;
        }
      }
    }
    return { byStoreAndRaw: byStoreAndRaw, byGlobalRaw: byGlobalRaw };
  }

  // 엔티티 매칭 엔진 (Hard Veto + Store Alias + 결정론적 정규화 키 + 애매 후보 제안)
  function findMatchingInventoryItem(candidate, existingItems, options) {
    var items = Array.isArray(existingItems) ? existingItems : [];
    var opts = options || {};
    if (!candidate || items.length === 0) {
      return { matchedItem: null, matchType: "none", suggestedItem: null };
    }

    var candName = String(candidate.name || "").trim();
    var candRaw = String(candidate.rawName || "").trim();
    var candCat = resolveFoodPrior({ name: candName || candRaw, categoryCode: candidate.categoryCode }).categoryCode;
    var explicitId = candidate.matchedItemId || candidate.id || "";
    var explicitUser = Boolean(opts.explicitUserSelection);

    function getItemCategory(it) {
      return resolveFoodPrior({ name: it.name, categoryCode: it.categoryCode }).categoryCode;
    }

    function passesHardVeto(it) {
      if (!it || !it.name) return false;
      var itCat = getItemCategory(it);
      if (candCat !== "other_grocery" && itCat !== "other_grocery" && candCat !== itCat) {
        return false;
      }
      if (hasVariantConflict(candName || candRaw, it.name)) {
        return false;
      }
      return true;
    }

    // 1) 명시적 ID (사용자 직접 선택 또는 LLM matchedItemId — LLM 결과는 Hard Veto 검증 필수)
    if (explicitId) {
      for (var a = 0; a < items.length; a++) {
        if (items[a] && items[a].id === explicitId) {
          if (explicitUser || passesHardVeto(items[a])) {
            return { matchedItem: items[a], matchType: explicitUser ? "user_selected" : "id", suggestedItem: null };
          }
          break;
        }
      }
    }

    // 2) 완전 이름 일치
    if (candName) {
      for (var b = 0; b < items.length; b++) {
        if (items[b] && items[b].name === candName) {
          return { matchedItem: items[b], matchType: "exact", suggestedItem: null };
        }
      }
    }

    // 3) 매장/전역 Alias 캐시 매칭 (이전 영수증의 rawName/name 이력 기반)
    var aliasMap = opts.aliasMap || (Array.isArray(opts.receipts) ? buildAliasMapFromReceipts(opts.receipts, items) : null);
    if (aliasMap) {
      var sKey = computeStoreKey(opts.storeName);
      var keysToTry = [computeNormalizationKey(candRaw), computeNormalizationKey(candName)].filter(Boolean);
      for (var k = 0; k < keysToTry.length; k++) {
        var aliasId = (sKey && aliasMap.byStoreAndRaw[sKey + "|" + keysToTry[k]]) || aliasMap.byGlobalRaw[keysToTry[k]] || null;
        if (aliasId) {
          var aliasTarget = items.find(function (x) { return x && x.id === aliasId; });
          if (aliasTarget && passesHardVeto(aliasTarget)) {
            return { matchedItem: aliasTarget, matchType: "alias", suggestedItem: null };
          }
        }
      }
    }

    // 4) 결정론적 정규화 키 일치 (띄어쓰기·괄호·용량 표기 흔들림 자동 병합 + Hard Veto)
    var candNormKey = computeNormalizationKey(candName);
    if (candNormKey) {
      for (var d = 0; d < items.length; d++) {
        if (!items[d] || !items[d].name) continue;
        if (computeNormalizationKey(items[d].name) === candNormKey && passesHardVeto(items[d])) {
          return { matchedItem: items[d], matchType: "norm_key", suggestedItem: null };
        }
      }
    }

    // 5) 애매한 유사 품목 후보 제안 (자동 병합하지 않고 검수 창에서 1탭 선택 유도)
    var candTokens = tokenizeCoreName(candName || candRaw);
    var bestSuggested = null;
    var bestScore = 0;
    for (var s = 0; s < items.length; s++) {
      var it = items[s];
      if (!passesHardVeto(it)) continue;
      var itCat = getItemCategory(it);
      var sameSpecificCat = candCat !== "other_grocery" && candCat === itCat;
      var itTokens = tokenizeCoreName(it.name);
      var overlap = 0;
      for (var t1 = 0; t1 < candTokens.length; t1++) {
        for (var t2 = 0; t2 < itTokens.length; t2++) {
          if (
            candTokens[t1] === itTokens[t2] ||
            (candTokens[t1].length >= 2 && itTokens[t2].indexOf(candTokens[t1]) !== -1) ||
            (itTokens[t2].length >= 2 && candTokens[t1].indexOf(itTokens[t2]) !== -1)
          ) {
            overlap++;
            break;
          }
        }
      }
      var score = 0;
      if (overlap > 0) {
        score = overlap * 20 + (sameSpecificCat ? 15 : 0);
      } else if (sameSpecificCat && isBasicStapleCategory(candCat)) {
        // 기초 식재료(예: 우유 카테고리 내 '서울우유' vs '유기농 우유')는 같은 카테고리만으로도 제안
        score = 12;
      }
      if (score > bestScore) {
        bestScore = score;
        bestSuggested = it;
      }
    }

    return { matchedItem: null, matchType: "none", suggestedItem: bestSuggested };
  }

  // 기존 저장된 인벤토리 품목의 하이브리드 이름 정규화 + 안전 중복 병합 (원문 rawName 무손실 보존)
  function normalizeAndDeduplicateInventory(items, receipts, options) {
    var list = Array.isArray(items) ? items : [];
    var rcptList = Array.isArray(receipts) ? receipts : [];
    var opts = options || {};
    var inferThumbKeyFn = typeof opts.inferThumbKey === "function" ? opts.inferThumbKey : null;
    var changed = false;
    var renamedCount = 0;
    var mergedCount = 0;

    // 1) 개별 품목명 하이브리드 정규화 + 연결 영수증 라인에 원문 rawName 보존
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || typeof item.name !== "string") continue;
      var oldName = item.name.trim();
      if (!oldName) continue;
      var canon = canonicalizeItemName(oldName, item.categoryCode);
      if (!canon || canon === oldName) continue;

      for (var r = 0; r < rcptList.length; r++) {
        var rcpt = rcptList[r];
        if (!rcpt || !Array.isArray(rcpt.items)) continue;
        for (var j = 0; j < rcpt.items.length; j++) {
          var line = rcpt.items[j];
          if (!line) continue;
          if ((line.id && item.id && line.id === item.id) || line.name === oldName) {
            if (!line.rawName) line.rawName = oldName;
            if (!line.id && item.id) line.id = item.id;
            line.name = canon;
          }
        }
      }

      item.name = canon;
      if (inferThumbKeyFn && (!item.thumbKey || item.thumbKey === "default_item")) {
        item.thumbKey = inferThumbKeyFn(canon);
      }
      renamedCount++;
      changed = true;
    }

    // 2) 정규화 후 동일 normKey로 합쳐지는 기존 중복 품목 안전 병합 (카테고리·수식어 Hard Veto 준수)
    function itemCategory(it) {
      return resolveFoodPrior({ name: it.name, categoryCode: it.categoryCode }).categoryCode;
    }
    function isFresher(cand, existing) {
      var d1 = typeof cand.lastPurchaseDate === "string" ? cand.lastPurchaseDate : "";
      var d2 = typeof existing.lastPurchaseDate === "string" ? existing.lastPurchaseDate : "";
      if (d1 !== d2) return d1 > d2;
      if (!cand.isManuallyAdded && existing.isManuallyAdded) return true;
      return false;
    }

    var survivors = [];
    var absorbedToSurvivor = {};
    var absorbedNameToSurvivor = {};
    var absorbedSnapshot = {};

    for (var k = 0; k < list.length; k++) {
      var cand = list[k];
      if (!cand || !cand.name) continue;
      var candKey = computeNormalizationKey(cand.name);
      var candCat = itemCategory(cand);
      var hitIdx = -1;

      if (candKey) {
        for (var s = 0; s < survivors.length; s++) {
          var ex = survivors[s];
          if (computeNormalizationKey(ex.name) !== candKey) continue;
          var exCat = itemCategory(ex);
          if (candCat !== "other_grocery" && exCat !== "other_grocery" && candCat !== exCat) continue;
          if (hasVariantConflict(cand.name, ex.name)) continue;
          hitIdx = s;
          break;
        }
      }

      if (hitIdx === -1) {
        survivors.push(cand);
      } else {
        var existing = survivors[hitIdx];
        var winner = existing;
        var loser = cand;
        if (isFresher(cand, existing)) {
          winner = cand;
          loser = existing;
          survivors[hitIdx] = winner;
        }
        if (loser.cycleDaysManual && !winner.cycleDaysManual && loser.cycleDays >= 1) {
          winner.cycleDays = loser.cycleDays;
          winner.cycleDaysManual = true;
        }
        if ((!winner.categoryCode || winner.categoryCode === "other_grocery") && loser.categoryCode) {
          winner.categoryCode = loser.categoryCode;
        }
        if (loser.id) {
          absorbedToSurvivor[loser.id] = winner;
          try { absorbedSnapshot[loser.id] = JSON.parse(JSON.stringify(loser)); } catch (_) { absorbedSnapshot[loser.id] = loser; }
        }
        if (loser.name) {
          absorbedNameToSurvivor[loser.name] = winner;
        }
        mergedCount++;
        changed = true;
      }
    }

    // 체인 해소 (A -> B -> C 인 경우 최종 survivor로 단일화)
    function resolveFinalSurvivor(id) {
      var cur = absorbedToSurvivor[id];
      var guard = 0;
      while (cur && cur.id && absorbedToSurvivor[cur.id] && guard < 10) {
        cur = absorbedToSurvivor[cur.id];
        guard++;
      }
      return cur || null;
    }

    if (mergedCount > 0) {
      list.splice(0, list.length);
      for (var si = 0; si < survivors.length; si++) {
        list.push(survivors[si]);
      }

      var creatorReceiptsBySurvivorId = {};
      for (var rr = 0; rr < rcptList.length; rr++) {
        var rec = rcptList[rr];
        if (!rec) continue;

        if (Array.isArray(rec.items)) {
          for (var li = 0; li < rec.items.length; li++) {
            var ln = rec.items[li];
            if (!ln) continue;
            var target = ln.id ? resolveFinalSurvivor(ln.id) : null;
            if (!target && !ln.id && ln.name && absorbedNameToSurvivor[ln.name]) {
              var nameTarget = absorbedNameToSurvivor[ln.name];
              target = (nameTarget && nameTarget.id && resolveFinalSurvivor(nameTarget.id)) || nameTarget;
            }
            if (target) {
              if (!ln.rawName) ln.rawName = ln.name;
              ln.id = target.id;
              ln.name = target.name;
            }
          }
        }

        if (Array.isArray(rec.addedItemIds)) {
          var nextAdded = [];
          for (var ai = 0; ai < rec.addedItemIds.length; ai++) {
            var aid = rec.addedItemIds[ai];
            var mapped = resolveFinalSurvivor(aid);
            var finalId = mapped ? mapped.id : aid;
            if (nextAdded.indexOf(finalId) === -1) nextAdded.push(finalId);
          }
          rec.addedItemIds = nextAdded;
          for (var na = 0; na < nextAdded.length; na++) {
            var sid = nextAdded[na];
            if (!creatorReceiptsBySurvivorId[sid]) creatorReceiptsBySurvivorId[sid] = [];
            creatorReceiptsBySurvivorId[sid].push(rec);
          }
        }

        if (rec.prevItemMap && typeof rec.prevItemMap === "object") {
          var prevKeys = Object.keys(rec.prevItemMap);
          for (var pk = 0; pk < prevKeys.length; pk++) {
            var oldKey = prevKeys[pk];
            var mappedPrev = resolveFinalSurvivor(oldKey);
            if (mappedPrev && mappedPrev.id && mappedPrev.id !== oldKey) {
              if (!rec.prevItemMap[mappedPrev.id]) {
                var snap = rec.prevItemMap[oldKey];
                if (snap && typeof snap === "object") {
                  snap.id = mappedPrev.id;
                  snap.name = mappedPrev.name;
                  rec.prevItemMap[mappedPrev.id] = snap;
                }
              }
              delete rec.prevItemMap[oldKey];
            }
          }
        }
      }

      // 복수 영수증이 동일 survivor.id를 addedItemIds로 갖고 있으면 가장 오래된 영수증에만 생성 책임을 남긴다
      var creatorIds = Object.keys(creatorReceiptsBySurvivorId);
      for (var ci = 0; ci < creatorIds.length; ci++) {
        var cid = creatorIds[ci];
        var recs = creatorReceiptsBySurvivorId[cid];
        if (recs.length <= 1) continue;
        recs.sort(function (a, b) {
          return String(a.purchaseDate || "").localeCompare(String(b.purchaseDate || ""));
        });
        for (var rx = 1; rx < recs.length; rx++) {
          var newerRec = recs[rx];
          newerRec.addedItemIds = newerRec.addedItemIds.filter(function (x) { return x !== cid; });
          if (!newerRec.prevItemMap || typeof newerRec.prevItemMap !== "object") newerRec.prevItemMap = {};
          if (!newerRec.prevItemMap[cid]) {
            // 직전 상태를 추정할 스냅샷이 있으면 보관
            var fallbackSnap = null;
            for (var ak in absorbedSnapshot) {
              if (Object.prototype.hasOwnProperty.call(absorbedSnapshot, ak)) {
                var fin = resolveFinalSurvivor(ak);
                if (fin && fin.id === cid) {
                  fallbackSnap = absorbedSnapshot[ak];
                  break;
                }
              }
            }
            if (fallbackSnap) {
              var cloneSnap = JSON.parse(JSON.stringify(fallbackSnap));
              cloneSnap.id = cid;
              cloneSnap.name = survivors.find(function (x) { return x.id === cid; }).name;
              newerRec.prevItemMap[cid] = cloneSnap;
            }
          }
        }
      }
    }

    return {
      changed: changed,
      renamedCount: renamedCount,
      mergedCount: mergedCount,
      items: list,
      receipts: rcptList
    };
  }

  var api = {
    BUILTIN_CATEGORIES: BUILTIN_CATEGORIES,
    VALID_STORAGES: VALID_STORAGES,
    VALID_STAPLE_TIERS: VALID_STAPLE_TIERS,
    getCategory: getCategory,
    listCategoryCodes: listCategoryCodes,
    listCategories: listCategories,
    inferCategoryByName: inferCategoryByName,
    resolveStapleTier: resolveStapleTier,
    resolveFoodPrior: resolveFoodPrior,
    applyRemoteCategoryPriors: applyRemoteCategoryPriors,
    resetToBuiltinPriors: resetToBuiltinPriors,
    isBasicStapleCategory: isBasicStapleCategory,
    cleanDisplayName: cleanDisplayName,
    canonicalizeItemName: canonicalizeItemName,
    computeNormalizationKey: computeNormalizationKey,
    computeStoreKey: computeStoreKey,
    hasVariantConflict: hasVariantConflict,
    detectNonFoodItem: detectNonFoodItem,
    sanitizeQuantityAndSize: sanitizeQuantityAndSize,
    buildAliasMapFromReceipts: buildAliasMapFromReceipts,
    findMatchingInventoryItem: findMatchingInventoryItem,
    normalizeAndDeduplicateInventory: normalizeAndDeduplicateInventory
  };

  if (typeof window !== "undefined") {
    window.NuvoriFoodPriors = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
