# Nuvori — 스마트 장보기 (iPhone PWA + Netlify Serverless OCR)

영수증 사진을 찍으면 **언제(`purchaseDate`) · 어디서(`storeName`) · 어떤 품목을 얼마에(`items/price`)** 샀는지 Gemini 2.5 Flash로 추출하여 인벤토리 DB에 적재하고, 가구별 소비주기를 기반으로 **부족한 품목(`⚠️ 부족하다`)**과 **사야 할 품목(`🛒 사야 한다`) + 합계**를 자동 계산하는 웹앱입니다.

## 디렉토리 구조
- [`model/README.md`](model/README.md): **인벤토리 · 장보기 예측 모델 완벽 가이드** (2축 직교 모델 · 47종 유통기한 캡 · 기회 정규화 베이지안 습관 추론 · 손계산 예시)
- `model/`: 순수 JS 예측 엔진(`hsmm-engine.js`), 47종 식료품 Prior KB(`food-priors.js`), 파라미터 대조표(`PARAMETERS.md`), 단위 테스트(`tests/run-tests.js`)
- `web/index.html`: 모바일 PWA 프론트엔드 (영수증 비식품 경고 · 2축 인벤토리 · 옵션 C 필터 · 쇼핑 리스트 · Supabase 동기화)
- `api/parse-receipt.mjs`: Netlify Serverless OCR 함수 (Gemini 2.5 Flash, 비식품 자동 격리 및 US POS 약어 보정)
- `packages/`: 저장소 어댑터(`store/`), 영수증 도메인 서비스(`receipt-service/`), API 클라이언트(`api-client/`)
- `db/migrations/`: Supabase 스키마 및 47종 카테고리 마스터 SQL 마이그레이션
- `netlify.toml`: 정적 배포 경로(`web`) 및 Serverless Functions(`api`) 설정

## GitHub + Netlify 배포 순서

### 1. GitHub 레포지토리 푸시
GitHub에서 새 빈 레포지토리(예: `nuvori`)를 만든 뒤 아래 명령어를 실행합니다:
```bash
cd ~/nuvori
git remote add origin https://github.com/<본인_깃허브_ID>/nuvori.git
git push -u origin main
```

### 2. Netlify 연동 및 API Key 설정
1. [Netlify 대시보드](https://app.netlify.com) 접속 → **Add new site** → **Import an existing project** → **GitHub**에서 `nuvori` 선택 후 **Deploy** 클릭 (설정은 `netlify.toml`이 자동 적용됨)
2. **Site configuration** → **Environment variables** → **Add a variable** 클릭:
   - **Key**: `GEMINI_API_KEY`
   - **Value**: 본인의 Gemini API Key 입력 후 저장
3. **Deploys** 탭에서 **Trigger deploy → Deploy site**를 한 번 눌러 환경변수를 반영합니다.

### 3. iPhone 홈 화면에 앱으로 설치
1. 배포된 `https://<사이트명>.netlify.app` 주소를 **iPhone Safari**로 엽니다.
2. 하단 **공유 버튼 `[↑]`** → **`홈 화면에 추가(Add to Home Screen)`**를 탭합니다.
3. 홈 화면에 생성된 **Nuvori** 아이콘을 눌러 전체화면 네이티브 앱 모드로 사용합니다.
