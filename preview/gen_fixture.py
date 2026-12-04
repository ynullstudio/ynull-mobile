#!/usr/bin/env python3
"""미리보기 하네스용 고정 데이터 생성 (branch feat/daimaru-cost, 배포 대상 아님).

11월 판매 집계는 Supabase 에서 읽은 실제 값(상품별 code·name·cost·qty·amount)이고,
그룹을 slip 300(0원 전표)에 붙여 전표 합계는 실제 14장 전표 그대로 둔다.
12월은 전표 #304(대낮 54,000 · 2003 데님 45장).
"""
import json, os

GROUPS = [
    ("2002", "아카이브 코듀로이 벨트고리 코튼 스판 팬츠", 22405, 268, 7504000, "소라", "S"),
    ("101", "프리마리오 와이드 카펜터 데님팬츠", 32400, 96, 3984000, "연청", "M"),
    ("113", "아카이브 딥브이 맨투맨 기모ver", 17500, 213, 3834000, "소라", "FREE"),
    ("100", "프리마리오 와이드 카펜터 데님팬츠", 26800, 106, 3816000, "흑청", "M"),
    ("100", "프리마리오 와이드 카펜터 데님팬츠", 26400, 105, 3727500, "진청", "M"),
    ("1003", "트렌디 루즈핏 세미 와이드 데님 팬츠", 16405, 126, 2394000, "중청", "롱S"),
    ("2003", "아카이브 자수 패치 데님", 21940, 68, 2108000, "연청", "S"),
    ("1000-9", "트렌디 앵클 트임 팬츠", 13481, 92, 1472000, "검정", "M"),
    ("108", "아카이브 딥브이 맨투맨", 15500, 67, 1072000, "퍼플", "FREE"),
    ("1000-7", "트렌디 카프리 트임 팬츠", 13018, 6, 93000, "검정", "S"),
    ("112", "아카이브 오프숄더 긴팔", 15000, 3, 45000, "네이비", "FREE"),
    ("", "양기모 벨트고리 와이드 샘플", 0, 1, 30000, "", ""),
    ("1000-5", "트렌디 바이커 트임 팬츠", 12554, 2, 30000, "검정", "S"),
    ("1002", "트렌디 논페이드 트임 팬츠", 14635, 1, 17000, "논페이드", "S"),
    ("110", "아카이브 브이넥 슬림 긴팔", 12000, 1, 13000, "블랙", "FREE"),
    ("1001-5", "트랜디 바이커 트임 팬츠", 12918, -1, -15000, "아이", "XS"),
    ("2001", "아카이브 다잉 비죠 와이드 팬츠", 26364, -1, -31000, "올리브", "FREE"),
    ("1001-7", "트렌디 카프리 트임 팬츠", 13372, -3, -46500, "아이", "XL"),
    ("102", "아카이브 오프숄더 반팔", 13000, -4, -56000, "민트", "FREE"),
    ("2000", "아카이브 난스판 골지 코튼 와이드 팬츠", 20984, -3, -72000, "카멜", "S"),
    ("106", "아카이브 스타 오프숄더 반팔", 13000, -9, -117000, "소라", "FREE"),
    ("1001-9", "트렌디 앵클 트임 팬츠", 13826, -34, -544000, "아이", "M"),
]

SLIPS = [
    (287, "2026-11-03", 11032500, 1103250, 2), (289, "2026-11-03", 495000, 49500, 2),
    (290, "2026-11-03", 896000, 89600, 3), (292, "2026-11-06", 6115000, 611500, 3),
    (293, "2026-11-12", 0, 0, 73), (295, "2026-11-18", 1264000, 126400, 3),
    (296, "2026-11-05", -452500, -45250, 2), (297, "2026-11-25", 947500, 94750, 2),
    (298, "2026-11-25", 2108000, 210800, 3), (299, "2026-11-25", 1153500, 115350, 3),
    (300, "2026-11-26", 0, 0, 3), (301, "2026-11-30", 2045000, 204500, 3),
    (302, "2026-11-29", 3430000, 343000, 3), (303, "2026-11-30", 224000, 22400, 3),
]

products, items = [], []
weight_slips = [s for s in SLIPS if s[2] > 0]
total_pos = sum(s[2] for s in weight_slips)


def alloc_all(value):
    """slip 금액 비중으로 나누고 마지막 조각에서 나머지를 맞춤 (합계 보존)"""
    out, acc = [], 0
    for k, (_sid, _d, t, _v, _p) in enumerate(weight_slips):
        if k == len(weight_slips) - 1:
            out.append(value - acc)
        else:
            x = int(round(value * t / total_pos))
            out.append(x)
            acc += x
    return out


for i, (code, name, cost, qty, amount, color, size) in enumerate(GROUPS):
    pid = 501 + i
    # 하네스 변형 B: 110 브이넥 슬림 긴팔 원가를 0으로 두고 「원가 미입력」 화면을 본다
    if code:  # 품번 없는 샘플은 실제 DB처럼 상품 미연결로 둔다 (「품목 미연결」 화면 확인)
        products.append({"id": pid, "code": code, "name": name, "color": color, "size": size,
                         "cost": cost, "price": 0, "stock": 0})
    qs, amts = alloc_all(qty), alloc_all(amount)
    for k, (sid, _d, t, _v, _p) in enumerate(weight_slips):
        q, a = qs[k], amts[k]
        # 수량이 적은 품목은 쪼개지 않고 가장 큰 전표(287)에 몰아 준다 — 화면 건수 왜곡 방지
        if abs(qty) < 20:
            if k != 0:
                continue
            q, a = qty, amount
        if q == 0 and a == 0:
            continue
        items.append({"slip_id": sid, "product_id": pid, "code": code, "name": name, "color": color,
                      "size": size, "qty": q, "price": (round(a / q) if q else 0), "amount": a})

slips = [{"id": sid, "date": d, "time": "12:00:00", "partner_id": p, "kind": "판매", "memo": "",
          "total": t, "vat": v, "payment": 0, "discount": 0} for sid, d, t, v, p in SLIPS]

# 12월 — 전표 #304
slips.append({"id": 304, "date": "2026-12-03", "time": "10:03:00", "partner_id": 73, "kind": "판매",
              "memo": "대납 54,000 + 부가세 5,400", "total": 54000, "vat": 5400, "payment": 0, "discount": 0})
products.append({"id": 600, "code": "2003", "name": "아카이브 자수 패치 데님", "color": "연청", "size": "S",
                 "cost": 21940, "price": 31000, "stock": 2})
items.append({"slip_id": 304, "product_id": 600, "code": "2003", "name": "아카이브 자수 패치 데님",
              "color": "연청", "size": "S", "qty": 45, "price": 1200, "amount": 54000})

base = {"slips": slips, "items": items, "products": products,
        "partners": [{"id": 2, "name": "프리마리오"}, {"id": 3, "name": "트렌디어패럴"}, {"id": 73, "name": "KEH"}],
        "error": None}

# 변형 B — 같은 데이터에서 110 상품 원가만 0으로 (원가 미입력 모달 확인용)
import copy
miss = copy.deepcopy(base)
for p in miss["products"]:
    if p["id"] == 515:  # 110 브이넥 슬림 긴팔
        p["cost"] = 0

out = "window.__YPOS_PREVIEW__ = {\n  real: %s,\n  missing: %s,\n  bankTx: []\n};\n" % (
    json.dumps(base, ensure_ascii=False, separators=(",", ":")),
    json.dumps(miss, ensure_ascii=False, separators=(",", ":")),
)
path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "preview-fixture.js")
open(path, "w", encoding="utf-8").write(out)
print("wrote", path, len(out), "bytes")
print("11월 매출", sum(s["total"] for s in base["slips"] if s["date"].startswith("2026-11")))
print("11월 원가", sum(p["cost"] * i["qty"] for p in base["products"] for i in base["items"]
                     if i["product_id"] == p["id"] and i["slip_id"] != 304))
