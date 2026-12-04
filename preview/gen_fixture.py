#!/usr/bin/env python3
# 미리보기 하네스용 고정 데이터 생성 (work/ypos-profit-2026-12-04/recalc.py 의 11월 집계 사용)
#   · 11월 전표·원가 집계는 recalc.py 에 들어 있는 실제 DB 값 그대로
#   · 12월은 전표 #304(대납 54,000 · 2003 데님 45장)와 #444·#445(11월 미지급 매입 2건)
#   · 은행 기록은 대표님 통장정리(2026-12-04)에 적힌 실제 금액만 사용
import json, os, re

BASE = os.path.dirname(os.path.abspath(__file__))
src = open('/workspace/work/ypos-profit-2026-12-04/recalc.py', encoding='utf-8').read()
src = src.split('sales = [s for s in slips')[0]
ns = {}
exec(src, ns)
slips_raw = ns['slips']      # [id, date, kind, total, vat]
prod = ns['prod']            # product_id(str) -> [cost, qty, amount]

partners = {2: '프리마리오', 3: '트렌디어패럴', 73: 'KEH', 212: '바이오테크', 219: '미주자수', 31: '제이엔비'}
sales = [s for s in slips_raw if s[2] == '판매']
buys = [s for s in slips_raw if s[2] == '매입']
PARTNER_OF = {287: 2, 289: 2, 290: 3, 292: 3, 293: 73, 295: 3, 296: 2, 297: 2,
              298: 3, 299: 3, 300: 3, 301: 3, 302: 3, 303: 3}

slips = []
for sid, date, kind, total, vat in slips_raw:
    slips.append({'id': sid, 'date': date, 'time': '12:00:00', 'partner_id': PARTNER_OF.get(sid),
                  'kind': kind, 'memo': '', 'total': total, 'vat': vat, 'payment': 0, 'discount': 0})

# 11월 매입 2건(미주자수 92,400 · 바이오테크 880,000) — 12/4 통장정리에서 등록된 전표
slips.append({'id': 444, 'date': '2026-11-30', 'time': '23:59:00', 'partner_id': 219, 'kind': '매입',
              'memo': '11월분 미지급 (12/4 통장정리 반영 · 세금계산서 수신)', 'total': 84000, 'vat': 8400, 'payment': 0, 'discount': 0})
slips.append({'id': 445, 'date': '2026-11-30', 'time': '23:59:00', 'partner_id': 212, 'kind': '매입',
              'memo': '11월 청구서 미지급 (12/4 통장정리 반영)', 'total': 800000, 'vat': 80000, 'payment': 0, 'discount': 0})
# 12월
slips.append({'id': 304, 'date': '2026-12-03', 'time': '10:03:00', 'partner_id': 73, 'kind': '판매',
              'memo': '대납 54,000 + 부가세 5,400 · 12/3 세금계산서 175,560 발행완료', 'total': 54000, 'vat': 5400, 'payment': 0, 'discount': 0})
slips.append({'id': 446, 'date': '2026-12-03', 'time': '23:59:00', 'partner_id': 21, 'kind': '매입',
              'memo': '현금지급(대표 개인 계좌 · 통장 밖)', 'total': 0, 'vat': 0, 'payment': 0, 'discount': 0})

items = []
for pid, (cost, qty, amount) in prod.items():
    if qty == 0 and amount == 0:
        continue
    items.append({'slip_id': 287, 'product_id': int(pid), 'code': '', 'name': '', 'color': '', 'size': '',
                  'qty': qty, 'price': (amount / qty) if qty else 0, 'amount': amount})
# 상품 미연결 1건(품목 없음) — slip 289
items.append({'slip_id': 289, 'product_id': None, 'code': '', 'name': '', 'color': '', 'size': '',
              'qty': 1, 'price': 30000, 'amount': 30000})
# 12월 #304 — 2003 데님 45장 (원가 21,940)
items.append({'slip_id': 304, 'product_id': 26, 'code': '2003', 'name': '아카이브 자수 패치 데님', 'color': '연청', 'size': 'S',
              'qty': 45, 'price': 1200, 'amount': 54000})

products = []
for pid, (cost, qty, amount) in prod.items():
    products.append({'id': int(pid), 'code': '', 'name': '상품 %s' % pid, 'color': '', 'size': '',
                     'cost': cost, 'price': 0, 'stock': 0})
products.append({'id': 21, 'code': '피닉스', 'name': '피닉스', 'color': '', 'size': '', 'cost': 0, 'price': 0, 'stock': 0})

bank_tx = [
    # 대표자 넣은 돈 / 뺀 돈 (통장정리 원문) + 12/3 회수 → 15,017,997
    {'id': 1, 'date': '2026-11-28', 'time': '10:00:00', 'kind': '입금', 'amount': 23645016, 'balance': None,
     'name': '염승재', 'memo': '대표자 대여금 — 사업자 통장에 넣은 돈 합계 (7/29 개설 ~ 12/03)', 'cat': '대표자',
     'partner_id': None, 'slip_id': None},
    {'id': 2, 'date': '2026-12-01', 'time': '09:00:00', 'kind': '출금', 'amount': 10368350, 'balance': None,
     'name': '염승재', 'memo': '대표자 인출 — 개인 사용분', 'cat': '대표자', 'partner_id': None, 'slip_id': None},
    {'id': 3, 'date': '2026-12-03', 'time': '18:40:00', 'kind': '입금', 'amount': 1741331, 'balance': 9259569,
     'name': '염승재',
     'memo': '피닉스 현금을 개인 계좌로 보내던 돈 중 통장으로 회수 — 7/31~8/6분 6,822,900과 8/13~8/21분 2,672,460에서 이미 받은 금액을 뺀 나머지, 대표자 대여금 상환으로 정리',
     'cat': '대표자', 'partner_id': None, 'slip_id': None},
    # 12월 경비·거래처 기록 몇 건 (통장정리 원문 금액)
    {'id': 4, 'date': '2026-12-03', 'time': '09:41:00', 'kind': '출금', 'amount': 110000, 'balance': 8924569,
     'name': '강인구(광기획)', 'memo': '광패턴 11월 패턴비 (명세표 없음)', 'cat': '경비-기타경비', 'partner_id': None, 'slip_id': None},
    {'id': 5, 'date': '2026-12-03', 'time': '09:43:00', 'kind': '출금', 'amount': 50600, 'balance': 8873969,
     'name': '문용건', 'memo': '미르부자재 11월 부자재', 'cat': '경비-기타경비', 'partner_id': None, 'slip_id': None},
    {'id': 6, 'date': '2026-12-02', 'time': '15:54:00', 'kind': '출금', 'amount': 440440, 'balance': 8924569,
     'name': '손점수', 'memo': '제이앤비 11월 완성비', 'cat': '경비-기타경비', 'partner_id': 31, 'slip_id': None},
    {'id': 7, 'date': '2026-12-01', 'time': '11:20:00', 'kind': '입금', 'amount': 5000000, 'balance': 9365009,
     'name': '(주)트렌디어패럴', 'memo': '11월 납품 대금 일부', 'cat': '거래처', 'partner_id': 3, 'slip_id': 301},
    {'id': 8, 'date': '2026-11-25', 'time': '13:05:00', 'kind': '입금', 'amount': 1264000, 'balance': 4365009,
     'name': '(주)트렌디어패럴', 'memo': '10월 잔금', 'cat': '거래처', 'partner_id': 3, 'slip_id': 295},
]

fixture = {
    'profit': {'slips': slips, 'items': items, 'products': products,
               'partners': [{'id': k, 'name': v, 'kind': None} for k, v in partners.items()],
               'error': None},
    'bankTx': bank_tx,
}

out = os.path.join(BASE, 'fixture.js')
with open(out, 'w', encoding='utf-8') as fh:
    fh.write('/* 미리보기 하네스용 고정 데이터 — 실제 DB 아님 (work/ypos-profit-2026-12-04/gen_fixture.py 생성) */\n')
    fh.write('window.__YPOS_FIXTURE__ = ')
    fh.write(json.dumps(fixture, ensure_ascii=False, indent=0))
    fh.write(';\n')
print('saved', out, os.path.getsize(out))
print('sales', len(sales), 'buys', len(buys), 'slips', len(slips), 'items', len(items), 'products', len(products))
