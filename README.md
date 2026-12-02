# Y.POS · 와이널 모바일 ERP

와이널(Y.NULL) 재고·미송·전표·보류 모바일/데스크톱 웹앱(PWA).
빌드 도구 없이 **HTML / CSS / JavaScript + Supabase JS v2(CDN)** 만으로 동작하며, GitHub Pages에서 바로 실행됩니다.

- 앱 주소: <https://ynullstudio.github.io/ynull-mobile/>

## 화면

| 탭 | 내용 |
| --- | --- |
| **요약** | 상품·미송·전표·보류 건수, 재고 수량·평가액, 최근 전표, 최근 미송 주문 |
| **상품·재고** | 품번·품명·색상·사이즈·재고·단가 목록 + 검색/재고 필터, 상세에서 재고·단가 수정, 입출고 내역 |
| **주문·미송** | 거래처명·날짜·미송 수량·금액 목록 + 거래처 필터, 새 주문 등록, **미송 출고**, 상세에서 주문 수량 수정·`출고 → 판매 전표`·`+ 보류` |
| **전표·거래처** | 거래처명·메모·품목 수량·금액 목록 + 거래처 필터, 새 전표 등록(품목 여러 줄), 전표 상세(품번·색상·사이즈·수량·단가·금액) |
| **보류** | 불량 반품 보류함. 보류 등록, 수량 수정, 불량 확정(음수 전표 자동 생성)·정상 복귀, 처리 완료 내역 |

- 거래처는 숫자 ID 대신 항상 **거래처명**으로 표시됩니다.
- PC(≥900px)에서는 좌측 사이드바 + 넓은 대시보드로 바뀌고, 상세는 우측 드로어로 열립니다.
- 이메일·비밀번호 로그인(`supabase.auth.signInWithPassword`), 세션은 기기에 유지되고 자동 갱신됩니다.
- 다크/라이트 테마는 기기 설정을 따릅니다. 아이폰에서 **홈 화면에 추가**하면 전체 화면 앱처럼 실행됩니다.

## 전표·출고 규칙 (데스크탑 재고매출관리.py 와 같음)

- 전표 등록 = 데스크탑 `DB.save_slip`: `slips`·`slip_items` 를 넣고 상품 재고(`products.stock`)를 판매 수량만큼 빼고(반품은 더함),
  주문에서 불러온 줄(`order_item_id`)은 `order_items.shipped` 를 올려 미송을 줄입니다.
- 반품은 데스크탑처럼 `kind='판매'` + 음수 수량으로 저장합니다(예전 모바일의 `kind='반품'` 전표는 그대로 표시만).
- 부가세는 거래처 설정(`partners.vat`)대로, 데스크탑 `calc_vat` 와 같은 반올림. 입력자(`created_by`)는 로그인 사용자
  (Supabase 사용자 이름 `user_metadata.name`, 없으면 이메일 @ 앞부분).
- 미송 = `qty − shipped`, 마감(`closed=1`) 줄은 0. 출고는 한 번에 한 거래처, 수량은 남은 미송으로 채워지고 고칠 수 있습니다.
- 저장은 DB 함수 `ypos_save_sale_slip` 하나로 합니다(한 트랜잭션 — 중간에 끊기면 아무것도 저장되지 않음).
  함수는 `sql/ypos_save_sale_slip.sql` 을 `Supabase → SQL Editor` 에서 1회 실행하면 생깁니다(표는 안 바꿈).
- 함수가 아직 없으면 예전 방식으로 저장합니다: 재고·출고 수량을 "읽은 값이 그대로일 때만 쓰기"로 바꾸고,
  중간에 실패하면 이미 바꾼 값과 전표를 되돌립니다(트랜잭션은 아님).
- 불량 확정 전표는 데스크탑 v1.34 와 같게 재고·미송을 건드리지 않고, 전표 줄에 상품·주문 연결을 남기지 않습니다.

## 보류함 테이블 (1회 생성)

`보류` 탭 첫 진입 시 테이블이 없으면 안내 배너와 함께 생성 SQL이 표시됩니다.
`Supabase → SQL Editor`에 붙여넣고 실행하면 바로 사용할 수 있습니다. (SQL 원문은 `app.js`의 `HOLDS_SQL`)

- `defect_holds`: `id, partner_id, product_id, order_item_id, qty, unit_price, reason, memo, status(pending|confirmed|released), hold_date, confirmed_slip_id, created_at, resolved_at`
- `status='pending'` → 보류 중, `confirmed` → 불량 확정(음수 판매 전표 생성), `released` → 정상 복귀

## 파일

```
index.html   로그인 화면 + 앱 셸 + 하단 탭바 + PC 사이드바
styles.css   모바일 퍼스트 + PC(≥900px) 레이아웃
app.js       Supabase 연동, 5개 탭, 쓰기(전표·주문·보류·재고) 기능
manifest.json  PWA 메타데이터
sw.js        서비스 워커(앱 셸 캐시, API 응답은 캐시하지 않음)
icons/       앱 아이콘
```

## 설정

`app.js` 맨 위 `CONFIG`만 고치면 됩니다.

```js
const CONFIG = {
  supabaseUrl: 'https://<project>.supabase.co',
  supabaseKey: '<publishable/anon key>',
  pageSize: 1000,     // 한 번에 가져오는 행 수(초과 시 자동 페이지네이션)
  ttl: 60000,         // 새로고침 전 캐시 유효 시간
  slipLimit: 300,     // 전표 목록 최대 건수
};
```

- 사용하는 테이블: `products`, `orders`, `order_items`, `partners`, `slips`, `slip_items`, `stock_moves`, `defect_holds`
- 모든 테이블이 RLS 활성 상태이며 `authenticated` 역할만 읽고 씁니다.
- publishable key는 공개되어도 되는 키입니다(권한은 RLS가 결정). **service_role / secret 키는 절대 넣지 마세요.**

## 배포

`main` 브랜치 루트를 GitHub Pages 소스로 사용합니다. 파일을 수정해 `main`에 푸시하면 1분 안에 반영됩니다.

```bash
git add -A && git commit -m "update" && git push
```

> 서비스 워커 캐시 때문에 변경이 바로 안 보이면 `sw.js`의 `VERSION`(현재 `ynull-v7`)과
> `index.html`의 `app.js?v=` / `styles.css?v=` 값을 함께 올려 주세요.
