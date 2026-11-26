# Y.NULL · 모바일 ERP

와이널(Y.NULL) 재고·매출·전표 모바일 웹앱(PWA).
빌드 도구 없이 **HTML / CSS / JavaScript + Supabase JS v2(CDN)** 만으로 동작하며, GitHub Pages에서 바로 실행됩니다.

- 앱 주소: <https://ynullstudio.github.io/ynull-mobile/>

## 화면

| 탭 | 내용 |
| --- | --- |
| **요약** | 상품·주문·전표·거래처 건수, 재고 수량·평가액, 최근 주문, 최근 입출고 |
| **상품·재고** | 상품 검색/목록(이미지·가격·재고 배지), 최근 입출고 내역 |
| **주문** | 주문 목록(거래처·상태·금액·품목 수), 항목 탭 시 품목 상세 |
| **전표·거래처** | 전표(판매/매입·상태·금액)와 거래처(연락처·주소) 목록 |

- 이메일·비밀번호 로그인(`supabase.auth.signInWithPassword`), 세션은 기기에 유지되고 자동 갱신됩니다.
- 우측 상단 새로고침, 하단 탭바, 항목을 누르면 상세 시트가 열립니다.
- 다크/라이트 테마는 기기 설정을 따릅니다. 아이폰에서 **홈 화면에 추가**하면 전체 화면 앱처럼 실행됩니다.

## 컬럼 자동 감지

테이블 컬럼명을 코드에 고정하지 않았습니다. 각 테이블에서 실제 컬럼을 읽어

- 이름/제목, 코드·번호, 상태, 유형(입출고·판매/매입), 수량, 단가, 금액, 날짜, 이미지 URL

역할을 자동으로 찾아 렌더링합니다. Supabase 스키마가 바뀌거나 컬럼명이 달라도 화면이 깨지지 않습니다.
금액·수량은 한국식 콤마(`1,234,000원`)로 표시하고, 이미지 URL 컬럼이 있으면 썸네일로 보여줍니다.

## 파일

```
index.html   로그인 화면 + 앱 셸 + 하단 탭바
styles.css   모바일 퍼스트 다크/라이트 UI
app.js       Supabase 연동, 컬럼 자동 감지, 4개 탭 렌더링
manifest.json  PWA 메타데이터
sw.js        서비스 워커(앱 셸 캐시, API 응답은 캐시하지 않음)
icons/       앱 아이콘(192/512/maskable/애플터치/파비콘)
```

## 설정

`app.js` 맨 위 `CONFIG`만 고치면 됩니다.

```js
const CONFIG = {
  supabaseUrl: 'https://<project>.supabase.co',
  supabaseKey: '<publishable/anon key>',
  rowLimit: 200,      // 탭마다 불러오는 최근 행 수
  cacheMs: 60000,     // 새로고침 전 캐시 유효 시간
};
```

- 사용하는 테이블: `products`, `orders`, `order_items`, `partners`, `slips`, `slip_items`, `stock_moves`
- 모든 테이블이 RLS 활성 상태이며 `authenticated` 역할만 읽습니다. 그래서 로그인 전에는 데이터가 보이지 않습니다.
- publishable key는 공개되어도 되는 키입니다(권한은 RLS가 결정). **service_role / secret 키는 절대 넣지 마세요.**

## 미리보기

로그인 없이 화면 구성을 보고 싶으면 주소 뒤에 `?demo=1`을 붙입니다.
예: `https://ynullstudio.github.io/ynull-mobile/?demo=1` — 샘플 데이터로 모든 탭이 동작합니다.

## 배포

`main` 브랜치 루트를 GitHub Pages 소스로 사용합니다. 파일을 수정해 `main`에 푸시하면 1분 안에 반영됩니다.

```bash
git add -A && git commit -m "update" && git push
```

> 서비스 워커 캐시 때문에 변경이 바로 안 보이면 새로고침을 두 번 하거나, `sw.js`의 `VERSION` 값을 올려 주세요.
