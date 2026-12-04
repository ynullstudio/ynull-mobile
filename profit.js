'use strict';

/* =========================================================================
   Y.POS · 이번 달 수익 (대표님 실수령)
   ─ app.js 의 규칙·유틸을 그대로 쓰고, 탭 하나와 요약 카드만 덧붙입니다.
   ─ 전표·상품 데이터는 읽기만 합니다(스키마·데이터 변경 없음).
   ─ 배분 설정과 공동 지출은 이 기기(localStorage)에만 저장합니다.

   계산 (2026-12-04 밤 대표님 확정 · 이 순서 그대로)
     ① 매출(공급가) − 원가 = 마진        (다이마루 / 데님·직기로 나눠 집계)
     ② 마진 − 공동 지출(퀵비·사입 화물비·월세) = 전체 이익
     ③ 전체 이익 − 세금(전체 이익 × 10%) = 세후
     ④ 다이마루 마진은 100% 대표님 · 데님·직기 세후 풀만 디자이너 35% / 대표님 65%
     ⑤ 대표님 몫(데님·직기 65% + 다이마루 100%) − 대표님 단독 지출(리스 + 카드값) = 대표님 실수령
   ─ 부가세는 손익이 아닙니다. 매출세액은 고객에게 받아 대신 납부하는 통과 항목이라
     이익에서 빼지 않고(빼면 이중 차감) 「현금 유출(손익 아님)」 카드에만 씁니다.
   ─ 공동 지출은 디자이너와 나누고(2단계), 리스료·카드값은 대표님 몫에서만 뺍니다(5단계).
   ========================================================================= */

const PROFIT_STORE = { settings: 'ypos.profit.settings.v1', shared: 'ypos.profit.shared.v1', prepaid: 'ypos.profit.prepaid.v1' };

const PROFIT_DEFAULTS = {
  designerRate: 35, // 세후 이익 중 디자이너 몫 (%)
  taxRate: 10, // 전체 이익에 대한 세금 (%)
  vatRate: 10, // 부가세율 (%)
  vatType: '일반', // 일반 | 간이
  simpleRate: 15, // 간이과세 업종 부가율 (%)
  costPath: 'a', // a 상품 원가 | b 매입 전표 역산
  cardManual: 0, // 대표님 단독 지출 — 카드값 수동 입력 (0·빈칸이면 입출금 자동 연동)
  leaseCash: 617733, // 대표님 단독 지출 — 차량 리스 실제 출금 (현금)
};

/* 예전 기본값 — 카드값을 월 평균 1,200,000원으로 고정하던 값. 자동 연동으로 바뀌면서
   저장된 설정에 이 값이 남아 있어도 수동 입력으로 되살리지 않습니다. */
const PROFIT_CARD_LEGACY = 1200000;

/* 차량 리스 세금계산서 합계금액 — 실제 출금과의 차이는 전기차 보조금 분할분 */
const PROFIT_LEASE_INVOICE = 709400; // 709,400 − 91,667 = 617,733

/* 공동 지출 — 이익에서 빼는 비용은 월세만 남깁니다.
   2026-12-05 대표님: 「퀵비·샘플비 같은 거는 그냥 원가 빵이 맞아. 내가 이미 냈으니까」
   이미 통장에서 나간 대납·샘플비를 공동지출로 또 빼면 이중 차감입니다.
   퀵비·사입 화물비·샘플비는 「대납·미수」로 분리해 손익 밖에서 보여 줍니다. */
const PROFIT_SHARED_ROWS = [
  { key: 'rent', label: '월세', hint: '사무실 월세' },
];

const PROFIT_PREPAID_ROWS = [
  { key: 'quick', label: '퀵비', hint: '퀵·택배 등 발송비' },
  { key: 'freight', label: '사입 화물비', hint: '원단·부자재 사입 운송비' },
  { key: 'sample', label: '샘플비', hint: '샘플 제작·발송비 (브랜드 청구분)' },
];

const PROFIT_PREPAID_STATUS = ['대납 중', '회수 완료', '못 받음'];

const PROFIT_STATE = { month: null, sharedOpen: false };

/* ── 저장 (이 기기) ──────────────────────────────────────────── */
function profitRead(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (err) {
    return fallback;
  }
}

function profitWrite(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (err) {
    return false;
  }
}

const profitPct = (value, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(0, n));
};

/* 금액(원) — 저장·입력 모두 원 단위 정수 */
const profitMoney = (value, fallback) => {
  const n = num(value);
  if (n === null || !Number.isFinite(n)) return fallback;
  return Math.max(0, Math.round(n));
};

/* 반올림 — 적자(음수)에서도 부호 대칭이 되게 */
const profitRound = (value) => {
  const n = Number(value) || 0;
  return n < 0 ? -Math.round(-n) : Math.round(n);
};

/* ── 카테고리 (2026-12-04 대표님 지시) ───────────────────────
   「직기랑, 데님, 아니면 다이마루, 니트, 이런 식으로 카테고리 정할 수 있게」
   상품마다 대표님이 카테고리를 직접 정하고(products.category 에 저장 → 다른 기기에서도 유지),
   저장된 값이 없을 때만 소재·품번 규칙으로 자동 판정합니다.
   · 분배 기준은 카테고리 단위 — 데님·직기는 디자이너와 35:65, 나머지는 100% 대표님.
     (어느 카테고리가 분배 대상인지는 수익 설정의 카테고리 목록에서 켜고 끕니다.)
   · 자동 판정 순서: ① 편물(니트) 소재 단어 → 다이마루 → ② 직물 소재·직기 단어 → 데님/직기
     → ③ 이름으로 안 갈리면 품번(3자리 100~999 = 다이마루, 4자리 = 직기, 데님 단어가 있으면 데님).
     「와이드」·「벨트고리」 같은 실루엣 단어는 판정에 쓰지 않습니다. */
const PROFIT_CATS = ['다이마루', '데님', '직기', '기타'];
const PROFIT_CAT_SPLIT_DEFAULT = { '다이마루': false, '데님': true, '직기': true, '기타': false };
const PROFIT_LINE = { daimaru: '다이마루', woven: '데님·직기' };
const PROFIT_KNIT_RE = /양기모|기모|골지|니트|스웨트|맨투맨|후드|반팔|긴팔|티셔츠|나시|카디건|가디건|원피스/i;
const PROFIT_DENIM_RE = /데님|청바지|진청|연청/i;
const PROFIT_WOVEN_RE = /데님|청바지|진청|연청|트윌|슬랙스|자켓|직기|카프리|바이커|앵클|플리츠/i;

function profitCatAuto(code, name) {
  const nm = String(name || '');
  if (PROFIT_KNIT_RE.test(nm)) return '다이마루';
  if (PROFIT_WOVEN_RE.test(nm)) return PROFIT_DENIM_RE.test(nm) ? '데님' : '직기';
  const head = String(code || '').split('-')[0].replace(/[^0-9]/g, '');
  const n = Number(head);
  if (!Number.isFinite(n) || n <= 0) return '직기';
  return n >= 100 && n < 1000 ? '다이마루' : '직기';
}

/* 대표님이 저장한 카테고리 → 없으면 자동 판정 */
function profitCatOf(product, code, name) {
  const saved = product ? String(product.category || '').trim() : '';
  if (PROFIT_CATS.includes(saved)) return saved;
  return profitCatAuto((product && product.code) || code || '', (product && product.name) || name || '');
}

const profitLineOf = profitCatAuto;

function profitCardManualOf(src) {
  const saved = src && typeof src === 'object' ? src : {};
  if (saved.cardManual !== undefined && saved.cardManual !== null && saved.cardManual !== '') {
    return profitMoney(saved.cardManual, 0);
  }
  const legacy = profitMoney(saved.cardMonthly, 0);
  return legacy > 0 && legacy !== PROFIT_CARD_LEGACY ? legacy : 0;
}

function profitSettings() {
  const saved = profitRead(PROFIT_STORE.settings, {});
  const src = saved && typeof saved === 'object' ? saved : {};
  return {
    designerRate: profitPct(src.designerRate, PROFIT_DEFAULTS.designerRate),
    taxRate: profitPct(src.taxRate, PROFIT_DEFAULTS.taxRate),
    vatRate: profitPct(src.vatRate, PROFIT_DEFAULTS.vatRate),
    vatType: src.vatType === '간이' ? '간이' : '일반',
    simpleRate: profitPct(src.simpleRate, PROFIT_DEFAULTS.simpleRate),
    costPath: src.costPath === 'b' ? 'b' : 'a',
    /* 카드값: 값이 있으면 수동, 0·빈칸이면 입출금(bank_tx) 자동 연동.
       예전 설정(cardMonthly)은 기본값 1,200,000만 자동으로 넘기고, 직접 바꾼 값만 수동으로 살립니다. */
    cardManual: profitCardManualOf(src),
    leaseCash: profitMoney(src.leaseCash, PROFIT_DEFAULTS.leaseCash),
    /* 카테고리별 디자이너 분배 여부 — { '다이마루': false, '데님': true, '직기': true, '기타': false } */
    catSplit: profitCatSplitOf(src.catSplit),
  };
}

/* 카테고리 분배 대상 목록 (저장값 + 기본값) */
function profitCatSplitOf(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  PROFIT_CATS.forEach((cat) => {
    out[cat] = src[cat] === undefined || src[cat] === null
      ? PROFIT_CAT_SPLIT_DEFAULT[cat] === true
      : src[cat] === true;
  });
  return out;
}

const profitCatSplit = (settings) => profitCatSplitOf(settings && settings.catSplit);
const profitCatIsSplit = (settings, cat) => profitCatSplit(settings)[cat] === true;

/* 분배 대상 카테고리 이름 묶음 — 예: 「데님·직기」 / 「다이마루·기타」 */
function profitCatNames(settings, wantSplit) {
  const split = profitCatSplit(settings);
  const hit = PROFIT_CATS.filter((cat) => (split[cat] === true) === Boolean(wantSplit));
  return hit.length ? hit.join('·') : (wantSplit ? '분배 대상' : '대표님 100%');
}

function profitSaveSettings(patch) {
  const next = Object.assign(profitSettings(), patch || {});
  if (patch && patch.catSplit) next.catSplit = Object.assign({}, next.catSplit, patch.catSplit);
  profitWrite(PROFIT_STORE.settings, next);
  return next;
}

/* 공동 지출 기본값 — 2026-11 실측(대표님 확인)
   월세는 부가세 포함 532,000 → 공급가 483,636 + 부가세 48,364
   퀵·사입 화물비는 150,000 예상 (사입 화물비는 계산서 미발행) */
const PROFIT_SHARED_DEFAULTS = {
  quick: { amount: 150000, vatIncluded: false, invoice: true },
  freight: { amount: 150000, vatIncluded: false, invoice: false },
  rent: { amount: 532000, vatIncluded: true, invoice: true },
};

function profitSharedItem(raw, fallback) {
  if (typeof raw === 'number') return { amount: Math.max(0, Math.round(raw)), vatIncluded: false, invoice: true };
  const src = raw && typeof raw === 'object' ? raw : fallback;
  return {
    amount: Math.max(0, Math.round(Number(src.amount) || 0)),
    vatIncluded: src.vatIncluded === true,
    invoice: src.invoice !== false,
  };
}

function profitSharedOf(month) {
  const all = profitRead(PROFIT_STORE.shared, {});
  const saved = (all && typeof all === 'object' && all[month]) || null;
  const out = {};
  PROFIT_SHARED_ROWS.forEach((it) => {
    out[it.key] = profitSharedItem(saved ? saved[it.key] : null, PROFIT_SHARED_DEFAULTS[it.key]);
  });
  return out;
}

function profitSaveShared(month, values) {
  const all = profitRead(PROFIT_STORE.shared, {});
  const next = all && typeof all === 'object' ? all : {};
  const row = {};
  PROFIT_SHARED_ROWS.forEach((it) => {
    const v = values && values[it.key];
    row[it.key] = profitSharedItem(v, PROFIT_SHARED_DEFAULTS[it.key]);
  });
  next[month] = row;
  profitWrite(PROFIT_STORE.shared, next);
  return row;
}

/* ── 대납·미수 (손익 제외) ──────────────────────────────────────
   2026-12-05 대표님 규칙: 퀵비·샘플비·사입 화물비는 이미 통장에서 나간 돈이라
   상품 원가도, 공동지출도 아닙니다(원가 0이 맞음). 브랜드에 청구해 돌려받으면
   회수, 못 받으면 그때 비용, 차액이 붙으면 차액만 수익. 마진·이익 계산에는 들어가지 않습니다. */
function profitPrepaidItem(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  return {
    paid: Math.max(0, Math.round(Number(v.paid) || 0)),
    recovered: Math.max(0, Math.round(Number(v.recovered) || 0)),
    status: PROFIT_PREPAID_STATUS.includes(String(v.status || '')) ? String(v.status) : '대납 중',
  };
}

function profitPrepaidOf(month) {
  const all = profitRead(PROFIT_STORE.prepaid, {});
  const saved = (all && typeof all === 'object' && all[month]) || null;
  const out = {};
  PROFIT_PREPAID_ROWS.forEach((it) => { out[it.key] = profitPrepaidItem(saved ? saved[it.key] : null); });
  return out;
}

function profitSavePrepaid(month, values) {
  const all = profitRead(PROFIT_STORE.prepaid, {});
  const next = all && typeof all === 'object' ? all : {};
  const row = {};
  PROFIT_PREPAID_ROWS.forEach((it) => { row[it.key] = profitPrepaidItem(values && values[it.key]); });
  next[month] = row;
  profitWrite(PROFIT_STORE.prepaid, next);
  return row;
}

function profitPrepaidTotals(values) {
  let paid = 0;
  let recovered = 0;
  PROFIT_PREPAID_ROWS.forEach((it) => {
    const v = (values && values[it.key]) || { paid: 0, recovered: 0 };
    paid += Number(v.paid) || 0;
    recovered += Number(v.recovered) || 0;
  });
  return { paid, recovered, open: Math.max(0, paid - recovered) };
}

/* 입력값 → 공급가·부가세 (부가세 포함이면 환산, 계산서 미발행이면 부가세 없음) */
function profitSharedCalc(shared, settings) {
  const rate = (settings.vatRate || 0) / 100;
  const items = PROFIT_SHARED_ROWS.map((it) => {
    const v = shared && shared[it.key] ? shared[it.key] : PROFIT_SHARED_DEFAULTS[it.key];
    const amount = Math.max(0, Math.round(Number(v.amount) || 0));
    const invoice = v.invoice !== false;
    const vatIncluded = invoice && v.vatIncluded === true;
    let supply = amount;
    let vat = 0;
    if (invoice) {
      if (vatIncluded && rate > 0) {
        supply = Math.round(amount / (1 + rate));
        vat = amount - supply;
      } else {
        supply = amount;
        vat = Math.round(amount * rate);
      }
    }
    return {
      key: it.key,
      label: it.label,
      hint: it.hint,
      amount,
      supply,
      vat,
      invoice,
      vatIncluded,
      deductible: invoice ? vat : 0,
    };
  });
  return {
    items,
    totalSupply: items.reduce((a, x) => a + x.supply, 0),
    deductible: items.reduce((a, x) => a + x.deductible, 0),
  };
}

/* ── 월 계산 ────────────────────────────────────────────────── */
const profitMonthNow = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

function profitMonthBounds(month) {
  const [y, m] = month.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const monthEnd = `${month}-${String(lastDay).padStart(2, '0')}`;
  const isNow = month === profitMonthNow();
  const end = isNow ? todayISO() : monthEnd;
  return { start: `${month}-01`, end, monthEnd, isNow, lastDay };
}

function profitMonthLabel(month) {
  const [y, m] = month.split('-').map(Number);
  return `${y}년 ${m}월`;
}

function profitShiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

const profitDayLabel = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;

function profitPeriodText(month, bounds) {
  const days = Number(bounds.end.slice(8, 10));
  return `${profitDayLabel(bounds.start)}~${profitDayLabel(bounds.end)} · ${days}일`;
}

/* ── 카드값 — 통장 입출금(bank_tx) 자동 연동 ──────────────────
   카드대금은 결제일에 통장에서 한 번에 빠져나갑니다.
   · 그 달에 출금 기록이 아직 없으면 0원 — 빠지기 전까지는 이익으로 남겨 둡니다.
   · 출금이 잡힌 날부터 그 금액만큼 유동현금에서 뺍니다.
   · 분류(cat)가 '경비-카드대금'이거나, 받는분·메모에 카드사 이름이 있으면 카드값으로 봅니다.
   · 입금(카드 취소·환불)은 되돌립니다. */
const PROFIT_CARD_RE = /카드출금|카드대금|카드결제|카드청구|국민카드|kb카드|신한카드|삼성카드|현대카드|롯데카드|하나카드|비씨카드|bc카드|우리카드|농협카드|nh카드/i;

function profitCardRow(row) {
  if (!row) return false;
  const cat = String(row.cat || '').trim();
  if (cat === '제외') return false;
  if (/카드/.test(cat)) return true;
  return PROFIT_CARD_RE.test(`${row.name || ''} ${row.memo || ''}`);
}

function profitCardSum(rows, month) {
  const m = String(month || '');
  let total = 0;
  let count = 0;
  (rows || []).forEach((r) => {
    if (!r || !String(r.date || '').startsWith(m)) return;
    if (!profitCardRow(r)) return;
    const amount = Math.abs(Number(r.amount) || 0);
    const kind = String(r.kind || '');
    if (kind === '입금') { total -= amount; return; }
    if (kind !== '출금') return;
    total += amount;
    count += 1;
  });
  return { total: Math.max(0, Math.round(total)), count };
}

/* 그 달 카드값을 이 기기에서 볼 수 있는 통장 기록으로 계산 — 입출금 권한이 없으면 null */
async function profitCardAuto(month, force) {
  if (typeof bankCheckAccess !== 'function' || typeof bankRows !== 'function') return null;
  try {
    const access = await bankCheckAccess(force);
    if (access !== true) return null;
    return profitCardSum(await bankRows(`${month}-01`), month);
  } catch (err) {
    return null;
  }
}

/* 카드값 줄에 붙는 설명 */
function profitCardText(calc) {
  if (calc.cardSource === 'manual') return '직접 입력한 금액입니다 (입출금 자동 연동 꺼짐)';
  if (!calc.cardLinked) return '입출금 기록을 볼 수 없어 0원으로 계산했습니다';
  if (!calc.cardCount) return '아직 출금 없음 · 0원';
  return `실제 통장 출금 기준 · ${n0(calc.cardCount)}건`;
}

const profitPctText = (n, digits) => {
  const v = Number(n) || 0;
  const s = v.toFixed(digits === undefined ? 1 : digits);
  return `${s.replace(/\.0$/, '')}%`;
};

/* ── 데이터 (읽기 전용) ─────────────────────────────────────── */
loaders.profitSlips = () => fetchAll('slips', (q) => q
  .select('id,date,time,partner_id,kind,memo,total,vat,payment,discount')
  .order('date', { ascending: true })
  .order('id', { ascending: true }));

loaders.profitItems = () => fetchAll('slip_items', (q) => q
  .select('id,slip_id,product_id,code,name,color,size,qty,price,amount')
  .order('id', { ascending: true }));

async function profitLoad(force) {
  const [sRes, iRes, pRes, nRes] = await Promise.all([
    settle(data('profitSlips', force)),
    settle(data('profitItems', force)),
    settle(data('products', force)),
    settle(data('partners', force)),
  ]);
  /* 이름 연결 규칙 — 기존 `settings` 표의 한 행(JSON)에서 읽습니다 */
  const aRes = await settle(sb.from('settings').select('key,value').eq('key', PROFIT_ALIAS_SETTING).limit(1));
  const aRows = aRes.ok && aRes.value && Array.isArray(aRes.value.data) ? aRes.value.data : [];
  const aliasRow = aRows[0] || null;
  const aliases = profitAliasRowsFromJson(aliasRow ? aliasRow.value : '');
  profitSetAliases(aliases);
  return {
    slips: sRes.ok ? sRes.value : [],
    items: iRes.ok ? iRes.value : [],
    products: pRes.ok ? pRes.value : [],
    partners: nRes.ok ? nRes.value : [],
    aliases,
    error: !sRes.ok ? sRes.error : (!iRes.ok ? iRes.error : null),
  };
}

/* ── 이름 연결(별칭) 규칙 ───────────────────────────────────
   2026-12-05 대표님: 「이름 연결 하나 추가해 놓고 하면 내가 원가 0원으로 만들 수 있는 거잖아」
   전표 품명(색·사이즈 제거) 을 한 번 등록하면 그 이름은 앞으로 항상 그 규칙으로 계산합니다.
   우선순위: ① 이름 연결 → ② 상품 category/cost → ③ 자동 유추.
   저장은 앱이 이미 쓰는 `settings` 표의 `profit_aliases` 한 행(JSON) — 스키마 변경 없음.
   2026-12-05: 새 표(DDL)를 만들지 않고 기존 저장소를 쓰도록 바꿈. */
const PROFIT_ALIAS_SETTING = 'profit_aliases';
let PROFIT_ALIAS_MAP = new Map();

function profitAliasKeyOf(name) {
  return profitNormText(name);
}

function profitSetAliases(rows) {
  const map = new Map();
  (rows || []).forEach((r) => {
    const k = String((r && r.alias_key) || '').trim();
    if (k) map.set(k, { kind: r.kind === 'product' ? 'product' : 'zero', product_id: r.product_id === null || r.product_id === undefined ? null : Number(r.product_id), label: r.label || '' });
  });
  PROFIT_ALIAS_MAP = map;
  return map;
}

function profitAliasRowsFromJson(raw) {
  try {
    const obj = JSON.parse(raw || '{}') || {};
    return Object.keys(obj).map((k) => ({
      alias_key: k,
      kind: obj[k] && obj[k].kind === 'product' ? 'product' : 'zero',
      product_id: obj[k] ? obj[k].product_id : null,
      label: (obj[k] && obj[k].label) || '',
    }));
  } catch (err) {
    return [];
  }
}

function profitAliasJson(map) {
  const out = {};
  (map || new Map()).forEach((v, k) => { out[k] = { kind: v.kind, product_id: v.product_id || null, label: v.label || '' }; });
  return JSON.stringify(out);
}

function profitAliasOf(item) {
  const k = profitAliasKeyOf(item && item.name);
  return k ? (PROFIT_ALIAS_MAP.get(k) || null) : null;
}

/* ── 품목 ↔ 상품 연결 ───────────────────────────────────────── */
const profitItemKey = (x) => [x.code || '', x.color || '', x.size || ''].join('|');

/* 계산용 줄 키 — 상품이 붙었으면 상품 id, 안 붙었으면 품번·색·사이즈.
   품번이 비어 있는 줄은 품명까지 넣어, 서로 다른 품명(예: 「…스트라이프 자수」와
   「⋯초코 단가라 자수」)이 한 줄로 합쳐지지 않게 합니다. 2026-12-05 사고 재발 방지. */
function profitLineKey(item, product) {
  if (product) return `p${product.id}`;
  const code = String((item && item.code) || '').trim();
  return `k${profitItemKey(item)}${code ? '' : '|' + profitNormText(item && item.name)}`;
}

/* 색상·사이즈로만 갈라져 전표 품목이 상품에 안 붙는 일을 줄입니다.
   품명에서 색·사이즈 토큰을 떼어낸 「품번+정규화 품명」 키로도 맞춰 봅니다. */
const PROFIT_SIZE_TOKENS = new Set(['xs', 's', 'm', 'l', 'xl', 'xxl', 'xxxl', '2xl', '3xl', '4xl', 'free', '프리', 'f',
  '숏', '롱', '숏s', '숏m', '숏l', '롱s', '롱m', '롱l', '숏xs', '롱xs', '숏xl', '롱xl', '기본', '정']);
const PROFIT_COLOR_TOKENS = new Set(['블랙', '검정', '흑', '화이트', '흰색', '아이보리', '크림', '베이지', '브라운', '카키',
  '네이비', '레드', '빨강', '핑크', '그레이', '회색', '차콜', '연청', '흑청', '진청', '청', '아이', '소라', '하늘', '멜란지',
  '노랑', '옐로', '그린', '민트', '퍼플', '버건디', '와인', '오렌지', '코랄', '라벤더', '스카이', '데님', '딥블루', '인디고',
  '애쉬', '샌드', '모카', '오트밀', '샴페인', '실버', '골드', '블루', '카멜', '버터', '라이트', '다크']);

function profitNormName(value) {
  const tokens = String(value || '')
    .toLowerCase()
    .replace(/[\(\)\[\]{}·,._\-\/\\|:;'"!?]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    /* 색·사이즈·숫자만 있는 토큰은 품명 비교에서 뺀다 */
    .filter((t) => !PROFIT_SIZE_TOKENS.has(t) && !PROFIT_COLOR_TOKENS.has(t) && !/^\d+$/.test(t));
  return tokens.join(' ');
}

function profitNormalizeCode(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, '');
}

function profitProductMaps(products) {
  const byId = new Map();
  const byKey = new Map();
  const byCode = new Map();
  const byName = new Map();
  (products || []).forEach((p) => {
    if (!byId.has(p.id)) byId.set(p.id, p);
    const k = profitItemKey(p);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(p);
    const code = profitNormalizeCode(p.code);
    if (code) {
      if (!byCode.has(code)) byCode.set(code, []);
      byCode.get(code).push(p);
    }
    const nm = profitNormName(p.name);
    if (nm) {
      if (!byName.has(nm)) byName.set(nm, []);
      byName.get(nm).push(p);
    }
  });
  return { byId, byKey, byCode, byName };
}

/* 같은 후보들이 원가까지 같으면 색상만 달라도 안심하고 붙일 수 있습니다 */
function profitSameCost(list) {
  const costs = new Set((list || []).map((p) => Number(p.cost) || 0));
  return costs.size === 1 ? Number((list || [])[0].cost) || 0 : null;
}

function profitPickByColorSize(list, item) {
  if (!list || !list.length) return null;
  const color = String(item.color || '').trim();
  const size = String(item.size || '').trim();
  let pool = list;
  if (color) {
    const hit = pool.filter((p) => String(p.color || '').trim() === color);
    if (hit.length) pool = hit;
  }
  if (size) {
    const hit = pool.filter((p) => String(p.size || '').trim() === size);
    if (hit.length) pool = hit;
  }
  return pool.length === 1 ? pool[0] : null;
}

/* 자동 매칭 해제 목록 — 계산에서만 빼고 전표·상품은 건드리지 않습니다(이 기기 설정) */
let PROFIT_IGNORE_CACHE = null;
function profitReadIgnore() {
  const saved = profitRead(PROFIT_STORE.settings, {});
  const list = saved && Array.isArray(saved.matchIgnore) ? saved.matchIgnore : [];
  return list.map((x) => Number(x)).filter((x) => Number.isFinite(x));
}
function profitIsIgnored(id) {
  if (id === null || id === undefined) return false;
  const list = PROFIT_IGNORE_CACHE || profitReadIgnore();
  return list.includes(Number(id));
}
function profitIgnoreMatch(ids) {
  const saved = profitRead(PROFIT_STORE.settings, {});
  const base = saved && typeof saved === 'object' ? saved : {};
  const cur = new Set(profitReadIgnore());
  (ids || []).forEach((id) => { if (id !== null && id !== undefined) cur.add(Number(id)); });
  profitWrite(PROFIT_STORE.settings, Object.assign({}, base, { matchIgnore: Array.from(cur) }));
  PROFIT_IGNORE_CACHE = Array.from(cur);
}

/* 자동 매칭 — ① 저장된 product_id ② 품번+색+사이즈 ③ 품번(색상 무시) ④ 정규화 품명
   반환: { product, kind: 'id'|'key'|'code'|'name'|'none', reason, confident, candidates }
   kind 가 id 가 아니면 「자동 매칭」으로 화면에 표시하고 근거를 같이 보여 줍니다. */
function profitMatchProduct(item, maps) {
  const pid = item.product_id;
  if (pid !== null && pid !== undefined && maps.byId.has(pid)) {
    return { product: maps.byId.get(pid), kind: 'id', reason: '전표에 연결됨', confident: true, candidates: [] };
  }
  const keyList = maps.byKey.get(profitItemKey(item));
  if (keyList && keyList.length) {
    if (keyList.length === 1) return { product: keyList[0], kind: 'key', reason: '품번·색·사이즈 일치', confident: true, candidates: keyList };
    const sameName = keyList.filter((p) => String(p.name || '') === String(item.name || ''));
    if (sameName.length === 1) return { product: sameName[0], kind: 'key', reason: '품번·품명 일치', confident: true, candidates: sameName };
  }
  if (profitIsIgnored(item.id)) {
    return { product: null, kind: 'none', reason: '자동 매칭 해제됨', confident: false, candidates: [] };
  }
  const code = profitNormalizeCode(item.code);
  if (code && maps.byCode.has(code)) {
    const list = maps.byCode.get(code);
    if (list.length === 1) return { product: list[0], kind: 'code', reason: `품번 ${item.code}`, confident: true, candidates: list };
    const byName = list.filter((p) => profitNormName(p.name) === profitNormName(item.name));
    if (byName.length === 1) return { product: byName[0], kind: 'code', reason: `품번 ${item.code} · 품명 일치`, confident: true, candidates: byName };
    const same = profitSameCost(list);
    if (same !== null) {
      return { product: list[0], kind: 'code', reason: `품번 ${item.code} · 색상만 다름 (원가 같음)`, confident: true, candidates: list };
    }
    const picked = profitPickByColorSize(list, item);
    if (picked) return { product: picked, kind: 'code', reason: `품번 ${item.code} · 색·사이즈 일치`, confident: true, candidates: list };
    return { product: null, kind: 'none', reason: `품번 ${item.code} 후보 ${list.length}개 — 원가가 달라 선택 필요`, confident: false, candidates: list };
  }
  const nm = profitNormName(item.name);
  if (nm && maps.byName.has(nm)) {
    const list = maps.byName.get(nm);
    if (list.length === 1) return { product: list[0], kind: 'name', reason: '품명 일치 (색상만 다름)', confident: true, candidates: list };
    const same = profitSameCost(list);
    if (same !== null) return { product: list[0], kind: 'name', reason: `품명 일치 · 후보 ${list.length}개 (원가 같음)`, confident: true, candidates: list };
    const picked = profitPickByColorSize(list, item);
    if (picked) return { product: picked, kind: 'name', reason: '품명·색·사이즈 일치', confident: true, candidates: list };
    return { product: null, kind: 'none', reason: `품명 후보 ${list.length}개 — 원가가 달라 선택 필요`, confident: false, candidates: list };
  }
  /* 품명 한쪽이 다른 쪽을 통째로 담고 있을 때만 (예: 「트렌디 스트라이프 데님」↔「트렌디 스트라이프 데님 팬츠」) */
  if (nm.length >= 6) {
    const hit = [];
    maps.byName.forEach((list, keyName) => {
      if (keyName.length < 4) return;
      if (keyName.includes(nm) || nm.includes(keyName)) hit.push(...list);
    });
    const uniq = Array.from(new Map(hit.map((p) => [p.id, p])).values());
    if (uniq.length === 1) return { product: uniq[0], kind: 'name', reason: '품명 부분 일치', confident: false, candidates: uniq };
    if (uniq.length > 1) {
      const same = profitSameCost(uniq);
      return { product: same !== null ? uniq[0] : null, kind: same !== null ? 'name' : 'none',
        reason: `품명 부분 일치 후보 ${uniq.length}개`, confident: same !== null, candidates: uniq };
    }
  }
  return { product: null, kind: 'none', reason: '맞는 상품 없음', confident: false, candidates: [] };
}

function profitResolveProduct(item, maps) {
  return profitMatchProduct(item, maps).product;
}

/* 상품 원가(a) 또는 매입 전표 역산(b) 단가 */
function profitUnitCost(item, costPath, maps, buyAvg) {
  /* ① 이름 연결 규칙이 있으면 그것이 최우선 */
  const alias = profitAliasOf(item);
  if (alias && alias.kind === 'zero') {
    return { unit: 0, product: null, match: { kind: 'alias', reason: '이름 연결 · 원가 0', confident: true, candidates: [] }, source: '이름 연결 · 원가 0', alias };
  }
  if (alias && alias.kind === 'product' && maps.byId.has(alias.product_id)) {
    const ap = maps.byId.get(alias.product_id);
    const ac = Number(ap.cost);
    return {
      unit: Number.isFinite(ac) && ac > 0 ? ac : null,
      product: ap,
      match: { kind: 'alias', reason: '이름 연결', confident: true, candidates: [ap] },
      source: Number.isFinite(ac) && ac > 0 ? '이름 연결 · 상품 원가' : '이름 연결 · 상품 원가 없음',
      alias,
    };
  }
  const match = profitMatchProduct(item, maps);
  const product = match.product;
  if (costPath === 'b') {
    const bucket = product ? `p${product.id}` : `k${profitItemKey(item)}`;
    const avg = buyAvg.get(bucket);
    return { unit: avg && avg > 0 ? avg : null, product, match, source: avg && avg > 0 ? '매입 평균' : '매입 이력 없음' };
  }
  const cost = product ? Number(product.cost) : NaN;
  const hasCost = Number.isFinite(cost) && cost > 0;
  const auto = match.kind !== 'id' && match.kind !== 'key';
  return {
    unit: hasCost ? cost : null,
    product,
    match,
    source: !product ? '품목 미연결' : hasCost ? (auto ? `${match.reason} · 상품 원가` : '상품 원가') : '상품 원가 없음',
  };
}

/* 매입 전표 품목의 가중평균 단가 (해당 월 말일까지 누적) */
function profitBuyAverage(ctx, endDate, maps) {
  const buyIds = new Set(
    ctx.slips.filter((s) => String(s.kind || '').trim() === '매입' && s.date <= endDate).map((s) => s.id),
  );
  const acc = new Map();
  ctx.items.forEach((item) => {
    if (!buyIds.has(item.slip_id)) return;
    const qty = Number(item.qty) || 0;
    const amount = Number(item.amount) || 0;
    if (qty <= 0) return;
    const product = profitResolveProduct(item, maps);
    const bucket = product ? `p${product.id}` : `k${profitItemKey(item)}`;
    const row = acc.get(bucket) || { qty: 0, amount: 0 };
    row.qty += qty;
    row.amount += amount;
    acc.set(bucket, row);
  });
  const out = new Map();
  acc.forEach((row, bucket) => {
    if (row.qty > 0 && row.amount > 0) out.set(bucket, row.amount / row.qty);
  });
  return out;
}

/* ── 계산 ──────────────────────────────────────────────────── */
function profitCalc(month, ctx) {
  const settings = ctx.settings || profitSettings();
  if (ctx.aliases) profitSetAliases(ctx.aliases);
  PROFIT_IGNORE_CACHE = profitReadIgnore();
  const bounds = profitMonthBounds(month);
  const inRange = (d) => d && d >= bounds.start && d <= bounds.end;
  const kindOf = (s) => String(s.kind || '').trim();

  const sales = ctx.slips.filter((s) => inRange(s.date) && (kindOf(s) === '판매' || kindOf(s) === '반품'));
  const buys = ctx.slips.filter((s) => inRange(s.date) && kindOf(s) === '매입');

  const itemsBySlip = new Map();
  ctx.items.forEach((item) => {
    if (!itemsBySlip.has(item.slip_id)) itemsBySlip.set(item.slip_id, []);
    itemsBySlip.get(item.slip_id).push(item);
  });

  const maps = profitProductMaps(ctx.products);
  const buyAvg = settings.costPath === 'b' ? profitBuyAverage(ctx, bounds.end, maps) : new Map();

  let supply = 0;
  let saleQty = 0;
  let cost = 0;
  let costedQty = 0;
  let missQty = 0;
  let missAmount = 0;
  let missItems = 0;
  let noItemCount = 0;
  let noItemAmount = 0;

  /* 카테고리별(다이마루·데님·직기·기타) — 같은 순환 안에서 함께 쌓습니다 */
  const catQty = {};
  const catAmount = {};
  const catCost = {};
  PROFIT_CATS.forEach((cat) => { catQty[cat] = 0; catAmount[cat] = 0; catCost[cat] = 0; });

  const groups = new Map();
  const misses = [];
  const costTargets = new Map();
  const autoMatched = new Map();
  const negativeSlips = [];
  const slipRows = [];

  sales.forEach((slip) => {
    const back = kindOf(slip) === '반품';
    const sign = back ? -1 : 1;
    /* 판매 전표의 반품 줄은 음수 금액 그대로, kind='반품' 전표는 음수로 정규화 */
    const total = back ? -Math.abs(Number(slip.total) || 0) : Number(slip.total) || 0;
    supply += total;

    const its = itemsBySlip.get(slip.id) || [];
    slipRows.push({ slip, total, itemCount: its.length });

    if (!its.length) {
      /* 0원 전표(입금·지급)는 원가를 잡을 매출이 아니므로 제외 */
      if (Math.abs(total) > 0) {
        noItemCount += 1;
        noItemAmount += total;
      }
      return;
    }

    let slipCost = 0;
    its.forEach((item) => {
      const qty = sign * (Number(item.qty) || 0);
      const amount = sign * (Number(item.amount) || 0);
      const resolved = profitUnitCost(item, settings.costPath, maps, buyAvg);
      const product = resolved.product;
      const key = profitLineKey(item, product);
      const group = groups.get(key) || {
        key,
        code: (product && product.code) || item.code || '',
        name: (product && product.name) || item.name || '',
        color: (product && product.color) || item.color || '',
        size: (product && product.size) || item.size || '',
        qty: 0,
        amount: 0,
        cost: 0,
        unit: resolved.unit,
        missed: 0,
        cat: profitCatOf(product, item.code, item.name),
        alias: resolved.alias || null,
      };
      const cat = group.cat;

      saleQty += qty;
      group.qty += qty;
      group.amount += amount;
      catQty[cat] += qty;
      catAmount[cat] += amount;

      if (resolved.unit === null) {
        missQty += qty;
        missAmount += amount;
        missItems += 1;
        group.missed += 1;
        misses.push({
          code: item.code || '',
          name: item.name || '',
          color: item.color || '',
          size: item.size || '',
          qty,
          amount,
          reason: resolved.source,
        });
        /* 원가 미입력 시트 — 상품별로 묶어 원가를 입력하게 */
        const tKey = profitLineKey(item, product);
        const target = costTargets.get(tKey) || {
          key: tKey,
          productId: product ? product.id : null,
          code: (product && product.code) || item.code || '',
          name: (product && product.name) || item.name || '',
          color: item.color || '',
          size: item.size || '',
          cat,
          alias: resolved.alias || null,
          productCode: (product && product.code) || item.code || '',
          productName: (product && product.name) || item.name || '',
          itemIds: [],
          itemNames: [],
          candidate: null,
          candidateCount: 0,
          qty: 0,
          amount: 0,
          lines: 0,
        };
        if (item.id !== undefined && item.id !== null) target.itemIds.push(item.id);
        const iname = String(item.name || '').trim();
        if (iname && !target.itemNames.includes(iname)) target.itemNames.push(iname);
        /* 자동 매칭 후보 — 미연결 줄에 미리 선택해 두어 한 번에 저장할 수 있게 */
        if (!target.productId && !target.candidate && resolved.match) {
          const cands = resolved.match.candidates || [];
          target.candidateCount = cands.length;
          if (cands.length) {
            target.candidate = {
              id: cands[0].id,
              name: cands[0].name || item.name || '',
              code: cands[0].code || item.code || '',
              reason: resolved.match.reason || '',
            };
          }
        }
        target.qty += qty;
        target.amount += amount;
        target.lines += 1;
        costTargets.set(tKey, target);
      } else {
        const lineCostValue = resolved.unit * qty;
        cost += lineCostValue;
        costedQty += qty;
        slipCost += lineCostValue;
        group.cost += lineCostValue;
        catCost[cat] += lineCostValue;
        if (group.unit === null || group.unit === undefined) group.unit = resolved.unit;
        /* 품번·품명으로 자동 붙은 줄 — 화면에 근거와 함께 보여 주고 바로 「연결로 저장」할 수 있게 모아 둡니다 */
        const mm = resolved.match;
        if (mm && (mm.kind === 'code' || mm.kind === 'name') && product) {
          const aKey = `${mm.kind}|${product.id}|${mm.reason}`;
          const row = autoMatched.get(aKey) || {
            key: aKey,
            kind: mm.kind,
            reason: mm.reason,
            productId: product.id,
            code: product.code || item.code || '',
            name: product.name || item.name || '',
            itemCode: item.code || '',
            itemName: item.name || '',
            itemIds: [],
            qty: 0,
            amount: 0,
            unit: resolved.unit,
          };
          if (item.id !== undefined && item.id !== null) row.itemIds.push(item.id);
          row.qty += qty;
          row.amount += amount;
          autoMatched.set(aKey, row);
        }
      }
      groups.set(key, group);
    });

    if (slipCost > 0 && total > 0 && slipCost > total) {
      negativeSlips.push({ slip, total, cost: slipCost });
    }
  });

  supply = Math.round(supply);
  cost = Math.round(cost);
  saleQty = Math.round(saleQty);
  costedQty = Math.round(costedQty);
  missQty = Math.round(missQty);
  missAmount = Math.round(missAmount);
  noItemAmount = Math.round(noItemAmount);

  /* 부가세 */
  let vatOut = 0;
  let vatIn = 0;
  let vatEstimated = false;
  let vatInZero = 0;
  const vatRows = [];

  if (settings.vatType === '간이') {
    vatOut = Math.round(supply * (settings.simpleRate / 100) * (settings.vatRate / 100));
    vatIn = 0;
    vatEstimated = true;
  } else {
    sales.forEach((slip) => {
      const back = kindOf(slip) === '반품';
      const total = back ? -Math.abs(Number(slip.total) || 0) : Number(slip.total) || 0;
      const vat = num(slip.vat);
      /* 값이 없거나, 금액이 있는데 0으로 비어 있으면 10%로 추정 */
      if (vat === null || (vat === 0 && Math.abs(total) > 0)) {
        vatEstimated = true;
        vatOut += calcVat(total);
      } else {
        vatOut += vat;
      }
    });
    buys.forEach((slip) => {
      const total = Number(slip.total) || 0;
      const vat = num(slip.vat);
      if (vat === null) {
        vatEstimated = true;
        vatIn += calcVat(total);
      } else {
        vatIn += vat;
      }
      if (total > 0 && !(Number(slip.vat) > 0)) vatInZero += 1;
    });
    sales.forEach((slip) => {
      const back = kindOf(slip) === '반품';
      vatRows.push({
        id: slip.id,
        kind: back ? '반품' : '판매',
        date: slip.date,
        partner_id: slip.partner_id,
        total: back ? -Math.abs(Number(slip.total) || 0) : Number(slip.total) || 0,
        vat: num(slip.vat),
      });
    });
    buys.forEach((slip) => {
      vatRows.push({
        id: slip.id,
        kind: '매입',
        date: slip.date,
        partner_id: slip.partner_id,
        total: Number(slip.total) || 0,
        vat: num(slip.vat),
      });
    });
    vatRows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  }

  vatOut = Math.round(vatOut);
  vatIn = Math.round(vatIn);

  /* 공동 지출 → 전체 이익 → 세금 → 세후 65:35 → 대표님 단독 지출 */
  const sharedCalc = profitSharedCalc(ctx.shared || profitSharedOf(month), settings);
  const shared = sharedCalc.totalSupply;
  const vatInSlips = vatIn;
  /* 간이과세는 매입세액을 공제하지 않으므로 공동 지출 부가세도 더하지 않습니다.
     부가세는 손익이 아니라 「현금 유출」 카드에만 씁니다. */
  const vatInShared = settings.vatType !== '간이' ? sharedCalc.deductible : 0;
  vatIn += vatInShared;
  const vat = vatOut - vatIn;

  const margin = supply - cost;
  const totalProfit = margin - shared;
  /* 이익이 없으면 세금은 0 (음수 이익에 세금을 더해 주지 않음) */
  const tax = totalProfit > 0 ? Math.round(totalProfit * (settings.taxRate / 100)) : 0;
  const afterTax = totalProfit - tax;

  /* 카테고리 집계 — 분배 대상(데님·직기)과 대표님 100%(다이마루·기타)로 나눕니다.
     전체 마진 = 분배 대상 마진 + 대표님 100% 마진 (1원도 새지 않도록 나머지를 분배 대상에) */
  const cats = PROFIT_CATS.map((cat) => ({
    cat,
    split: profitCatIsSplit(settings, cat),
    qty: Math.round(catQty[cat] || 0),
    supply: Math.round(catAmount[cat] || 0),
    cost: Math.round(catCost[cat] || 0),
    margin: profitRound((catAmount[cat] || 0) - (catCost[cat] || 0)),
  }));
  const sumCats = (list) => list.reduce((a, c) => ({
    qty: a.qty + c.qty,
    supply: a.supply + c.supply,
    cost: a.cost + c.cost,
    margin: a.margin + c.margin,
  }), { qty: 0, supply: 0, cost: 0, margin: 0 });
  const ownerOnly = sumCats(cats.filter((c) => !c.split));
  const splitOnly = {
    qty: saleQty - ownerOnly.qty,
    supply: supply - ownerOnly.supply,
    cost: cost - ownerOnly.cost,
    margin: margin - ownerOnly.margin,
  };
  /* 화면 호환 — daimaru = 대표님 100% 몫, woven = 분배 대상 */
  const daimaru = ownerOnly;
  const woven = splitOnly;

  /* 대표님 100% 카테고리(다이마루·기타)는 세금만 빼고 디자이너와 나누지 않습니다.
     디자이너는 분배 대상 카테고리(데님·직기) 세후 풀에서만 나누고, 둘의 합이 세후 이익과
     1원까지 맞도록 대표님 몫을 「세후 이익 − 디자이너 몫」으로 잡습니다. */
  const taxRate = settings.taxRate / 100;
  const daimaruShare = ownerOnly.margin > 0 ? profitRound(ownerOnly.margin * (1 - taxRate)) : ownerOnly.margin;
  const wovenPool = afterTax - daimaruShare;
  const designer = profitRound(wovenPool * (settings.designerRate / 100));
  const owner = afterTax - designer;

  /* 대표님 단독 지출 — 디자이너와 나누지 않고 대표님 65% 몫에서만 뺍니다 */
  const lease = settings.leaseCash;
  /* 카드값 — 수동 입력이 있으면 그 값을, 없으면 그 달 통장 카드대금 출금을 자동으로 */
  const cardLinked = Boolean(ctx.card && typeof ctx.card === 'object');
  const cardBankTotal = cardLinked ? Math.max(0, Math.round(Number(ctx.card.total) || 0)) : 0;
  const cardBankCount = cardLinked ? Math.max(0, Math.round(Number(ctx.card.count) || 0)) : 0;
  const cardManual = settings.cardManual > 0 ? settings.cardManual : 0;
  const card = cardManual > 0 ? cardManual : cardBankTotal;
  const cardSource = cardManual > 0 ? 'manual' : 'auto';
  const cardCount = cardSource === 'auto' ? cardBankCount : 0;
  const ownerExpense = lease + card;
  const net = owner - ownerExpense; // 적자여도 0으로 막지 않습니다

  const deficit = net < 0; // 대표님 실수령 적자
  const afterTaxDeficit = afterTax < 0;
  /* 총 지출 = 원가 + 공동 지출 + 세금 + 디자이너 몫 + 리스 + 카드 (= 매출 − 실수령) */
  const totalExpense = cost + shared + tax + designer + ownerExpense;

  const uncovered = missAmount + noItemAmount;

  return {
    month,
    bounds,
    settings,
    partners: ctx.partners || [],
    sales,
    buys,
    supply,
    saleQty,
    cost,
    costedQty,
    missQty,
    missAmount,
    missItems,
    noItemCount,
    noItemAmount,
    uncovered,
    margin,
    daimaru,
    woven,
    cats,
    ownerOnly,
    daimaruShare,
    wovenPool,
    shared,
    sharedItems: sharedCalc.items,
    sharedVat: vatInShared,
    totalProfit,
    tax,
    afterTax,
    designer,
    owner,
    lease,
    card,
    cardCount,
    cardSource,
    cardLinked,
    ownerExpense,
    net,
    totalExpense,
    deficit,
    afterTaxDeficit,
    vatOut,
    vatIn,
    vatInSlips,
    vat,
    vatEstimated,
    vatInZero,
    rate: {
      margin: supply ? (margin / supply) * 100 : 0,
      cost: saleQty ? (costedQty / saleQty) * 100 : 0,
      /* 원가율 = 원가 ÷ 매출 (금액 기준). 「원가 반영」은 원가가 잡힌 매출 비중이라 다릅니다. */
      costAmount: supply ? (cost / supply) * 100 : 0,
      amountCovered: supply ? ((supply - uncovered) / supply) * 100 : 100,
    },
    groups: Array.from(groups.values()).sort((a, b) => b.amount - a.amount),
    misses,
    autoMatched: Array.from(autoMatched.values()).sort((a, b) => b.amount - a.amount),
    costTargets: Array.from(costTargets.values()).sort((a, b) => b.amount - a.amount),
    negativeSlips,
    vatRows,
    slipRows,
  };
}

/* ── 화면 조각 ──────────────────────────────────────────────── */
const profitIcon = {
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15.75a3.75 3.75 0 1 0 0-7.5 3.75 3.75 0 0 0 0 7.5z"/><path d="M19.5 12a7.5 7.5 0 0 0-.11-1.29l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.5 7.5 0 0 0-1.12-.65l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.4.18-.78.4-1.12.65l-2.39-.96a.5.5 0 0 0-.6.22L3.96 8.49a.5.5 0 0 0 .12.64l2.03 1.58A7.5 7.5 0 0 0 6 12c0 .44.04.87.11 1.29l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .6.22l2.39-.96c.34.25.72.47 1.12.65l.36 2.54a.5.5 0 0 0 .5.42h3.84a.5.5 0 0 0 .5-.42l.36-2.54c.4-.18.78-.4 1.12-.65l2.39.96a.5.5 0 0 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58c.07-.42.11-.85.11-1.29z"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
  left: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>',
  right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
};

const profitAmount = (v, forceSign) => {
  const n = Math.round(Number(v) || 0);
  if (n === 0) return '0원';
  const body = `${nf.format(Math.abs(n))}원`;
  if (n < 0) return `−${body}`;
  return forceSign ? `+${body}` : body;
};

/* 금액이 작으면 정확히, 크면 만·억 단위로 */
const profitShort = (v) => (Math.abs(Number(v) || 0) >= 10000000 ? wonShort(v) : won(v));

function profitTone(v) {
  return Number(v) < 0 ? ' is-neg' : '';
}

function profitMonthBar(calc, months, month) {
  const idx = months.indexOf(month);
  const prev = idx > 0 ? months[idx - 1] : null;
  const next = idx >= 0 && idx < months.length - 1 ? months[idx + 1] : null;
  return `<div class="pnl-monthbar">
    <button type="button" class="pnl-monthbtn" data-profit-month="${prev || ''}" ${prev ? '' : 'disabled'} aria-label="이전 달">${profitIcon.left}</button>
    <div class="pnl-monthlabel">
      <b>${esc(profitMonthLabel(month))}</b>
      <span>${esc(profitPeriodText(month, calc.bounds))}${calc.bounds.isNow ? ' · 이번 달' : ''}</span>
    </div>
    <button type="button" class="pnl-monthbtn" data-profit-month="${next || ''}" ${next ? '' : 'disabled'} aria-label="다음 달">${profitIcon.right}</button>
  </div>`;
}

function profitHero(calc) {
  const { net, owner, settings, lease, card, totalExpense, afterTax, designer } = calc;
  const oRate = profitPctText(100 - settings.designerRate, 0);
  const ownerCats = profitCatNames(settings, false);
  const note = `세후 ${profitAmount(afterTax)} − 디자이너 ${profitAmount(designer)} − 리스 ${profitAmount(lease)} − 카드 ${profitAmount(card)}`;
  const warnLines = [];
  if (calc.negativeSlips.length) {
    warnLines.push(`역마진 전표 ${n0(calc.negativeSlips.length)}건 포함 — 아래 원가 산정을 확인해 주세요.`);
  }
  if (calc.rate.amountCovered < 60) {
    warnLines.push(`원가 반영 ${profitPctText(calc.rate.amountCovered)} — 원가 미입력분이 커서 마진·실수령이 실제보다 큽니다.`);
  }
  const negWarn = warnLines.length
    ? `<p class="pnl-hero-warn">${warnLines.map(esc).join('<br />')}</p>`
    : '';
  return `<section class="pnl-hero${profitTone(net)}">
    <div class="pnl-hero-top">
      <span class="pnl-eyebrow">${esc(profitMonthLabel(calc.month))} · 대표님 실수령</span>
      <button type="button" class="pnl-gear" data-profit-settings aria-label="수익 설정">${profitIcon.gear}</button>
    </div>
    <strong class="pnl-net">${profitAmount(net)}</strong>
    <div class="pnl-hero-sub">
      <div><span>남은 금액 · 내 ${oRate} + ${esc(ownerCats)}</span><b>${profitAmount(owner)}</b></div>
      <div><span>총 지출</span><b>${profitAmount(totalExpense)}</b></div>
    </div>
    <p class="pnl-hero-note">${note}${calc.deficit ? ' <span class="pnl-deficit">적자</span>' : ''}</p>
    ${negWarn}
  </section>`;
}

function profitRowHtml(row, calc) {
  const amount = profitAmount(row.value);
  const toggle = row.expandable
    ? `<button type="button" class="pnl-toggle" data-profit-toggle-shared aria-label="공동 지출 펼치기">${PROFIT_STATE.sharedOpen ? profitIcon.down : profitIcon.chevron}</button>`
    : '';
  const action = row.actionHtml || (row.action
    ? `<button type="button" class="pnl-link" data-profit-${row.action}>상세</button>`
    : '');
  const hint = row.hint ? `<p class="pnl-hint">${row.hint}</p>` : '';
  let sub = '';
  if (row.expandable && PROFIT_STATE.sharedOpen) {
    sub = `<div class="pnl-sub">${calc.sharedItems.map((it) => `
      <div class="pnl-subrow"><span>${esc(it.label)}${it.invoice ? '' : '<i class="pnl-mini">계산서 없음</i>'}</span><b>${profitAmount(it.supply)}</b></div>`).join('')}
      <div class="pnl-subrow is-total"><span>소계</span><b>${profitAmount(calc.shared)}</b></div>
      ${calc.sharedVat ? `<div class="pnl-subrow"><span>공동 지출 매입세액</span><b>+${won(calc.sharedVat)}</b></div>` : ''}
      <button type="button" class="btn-ghost btn-inline pnl-subbtn" data-profit-shared-edit>공동 지출 입력 · 수정</button>
    </div>`;
  }
  return `<div class="pnl-row${row.cls ? ' ' + row.cls : ''}${row.deduct ? '' : profitTone(row.value)}">
    <div class="pnl-line">
      <span class="pnl-label">${esc(row.label)}${row.tag || ''}</span>
      <span class="pnl-amounts"><span class="pnl-amount">${amount}</span>${toggle}${action}</span>
    </div>
    ${row.note ? `<p class="pnl-note">${row.note}</p>` : ''}
    ${row.afterHtml || ''}
    ${hint}
    ${sub}
  </div>`;
}

function profitRows(calc) {
  const { settings, rate } = calc;
  const dRate = profitPctText(settings.designerRate, settings.designerRate % 1 ? 1 : 0);
  const oRate = profitPctText(100 - settings.designerRate, (100 - settings.designerRate) % 1 ? 1 : 0);
  const tRate = profitPctText(settings.taxRate, settings.taxRate % 1 ? 1 : 0);
  const sharedNote = calc.sharedItems.map((it) => `${it.label} ${profitShort(it.supply)}`).join(' · ') + (calc.sharedVat ? ` · 매입세액 +${profitShort(calc.sharedVat)}` : '');
  const pathNote = settings.costPath === 'b' ? '매입 전표 품목 평균단가' : '상품 원가 × 판매 수량';
  const fixCount = calc.costTargets.length;
  const fixBtn = fixCount
    ? `<button type="button" class="pnl-fixbtn" data-profit-fix-cost>원가 미입력 ${n0(fixCount)}건 · 입력하기${profitIcon.chevron}</button>`
    : '';
  const ownerCats = profitCatNames(settings, false);
  const splitCats = profitCatNames(settings, true);
  const catNote = calc.cats.filter((c) => c.qty || c.supply || c.cost).map((c) => `${esc(c.cat)} ${profitShort(c.margin)}`).join(' · ');

  /* 1층 — 사업 손익(디자이너와 공동): 1~4단계 */
  const bizRows = [
    {
      label: '매출 (공급가)',
      value: calc.supply,
      note: `판매 전표 ${n0(calc.sales.length)}건 · ${n0(calc.saleQty)}장${calc.noItemCount ? ` · 품목 없는 전표 ${n0(calc.noItemCount)}건` : ''}`,
    },
    {
      label: '원가',
      value: -calc.cost,
      note: `${pathNote} · ${n0(calc.saleQty)}장 중 ${n0(calc.costedQty)}장에 원가 반영 (${profitPctText(rate.cost)})`,
      action: 'cost',
      afterHtml: fixBtn,
      deduct: true,
    },
    {
      label: '마진',
      value: calc.margin,
      note: `매출 ${profitShort(calc.supply)} − 원가 ${profitShort(calc.cost)} · 마진율 ${profitPctText(rate.margin)}<br />${catNote || '카테고리별 0원'}`,
      afterHtml: `<button type="button" class="pnl-fixbtn" data-profit-cats>카테고리별 보기 · 직접 바꾸기${profitIcon.chevron}</button>`,
      cls: 'is-key',
    },
    {
      label: '공동 지출',
      value: -calc.shared,
      note: sharedNote,
      expandable: true,
      deduct: true,
      hint: '디자이너와 공동 부담(마진에서 먼저 공제 → 65:35로 간접 분담)',
    },
    {
      label: '전체 이익',
      value: calc.totalProfit,
      note: `마진 ${profitShort(calc.margin)} − 공동 지출 ${profitShort(calc.shared)}`,
      cls: 'is-key',
    },
    {
      label: `세금 (전체 이익의 ${tRate})`,
      value: -calc.tax,
      deduct: true,
      note: calc.totalProfit > 0
        ? `전체 이익 × ${tRate} · 소득세 추정`
        : '이익이 없어 0원',
    },
    {
      label: '세후 이익',
      value: calc.afterTax,
      note: `전체 이익 ${profitShort(calc.totalProfit)} − 세금 ${profitShort(calc.tax)}`,
      cls: 'is-key',
      tag: calc.afterTaxDeficit ? '<span class="pnl-tag is-danger">적자</span>' : '',
    },
    {
      label: `${ownerCats} (내 100%)`,
      value: calc.daimaruShare,
      note: `${ownerCats} 마진 ${profitAmount(calc.daimaru.margin)} × (1 − 세율 ${tRate}) · 디자이너와 나누지 않습니다`,
      cls: 'is-split',
    },
    {
      label: `${splitCats} 세후 풀`,
      value: calc.wovenPool,
      note: `세후 이익 ${profitShort(calc.afterTax)} − ${ownerCats} ${profitShort(calc.daimaruShare)} · 이 금액만 디자이너와 나눔`,
      cls: 'is-split',
    },
    {
      label: `직원월급 (디자이너 ${dRate})`,
      value: calc.designer,
      note: `${splitCats} 세후 풀 ${profitShort(calc.wovenPool)}의 ${dRate} (${ownerCats} 100% 대표님) — 리스료·카드값은 디자이너 몫에 들어가지 않습니다`,
    },
    {
      label: `남은 금액 (내 ${oRate} + ${ownerCats} 100%)`,
      value: calc.owner,
      note: `${splitCats} ${oRate} + ${ownerCats} 100% · 세후 이익 ${profitShort(calc.afterTax)} − 직원월급 ${profitShort(calc.designer)}`,
      cls: 'is-key',
    },
  ];

  /* 2층 — 대표님 단독 지출: 5단계 */
  const ownRows = [
    {
      label: '차량 리스료 (현금)',
      value: -calc.lease,
      deduct: true,
      note: `세금계산서 ${won(PROFIT_LEASE_INVOICE)} − 전기차 보조금 분할 ${won(PROFIT_LEASE_INVOICE - calc.lease)} = 실제 출금 ${won(calc.lease)}`,
    },
    {
      label: '카드값 (월)',
      value: -calc.card,
      deduct: true,
      note: profitCardText(calc),
    },
    {
      label: '대표님 실수령',
      value: calc.net,
      note: `남은 금액 ${profitShort(calc.owner)} − 리스 ${profitShort(calc.lease)} − 카드 ${profitShort(calc.card)}`,
      cls: 'is-net',
      tag: calc.deficit ? '<span class="pnl-tag is-danger">적자</span>' : '',
    },
  ];

  const layer = (kind, tag, sub, rows, note) => `<div class="pnl-layer${kind === 'owner' ? ' is-owner' : ''}">
    <div class="pnl-layer-head"><span class="pnl-layer-tag">${esc(tag)}</span><span class="pnl-layer-sub">${esc(sub)}</span></div>
    ${rows.map((row) => profitRowHtml(row, calc)).join('')}
    <p class="pnl-layer-note">${note}</p>
  </div>`;

  return layer(
    'biz',
    '사업 손익',
    '디자이너와 공동 · 1~4단계',
    bizRows,
    '공동 지출은 이 층의 2단계에만 있습니다. 리스료·카드값은 여기에 없습니다 — 디자이너 몫은 리스·카드 이전 금액으로 정해집니다.',
  ) + layer(
    'owner',
    '대표님 단독 지출',
    `남은 금액(내 ${100 - settings.designerRate}% + ${profitCatNames(settings, false)})에서만 · 5단계`,
    ownRows,
    '공동 지출은 2단계, 리스료·카드값은 5단계에만 둡니다. 층을 섞으면 디자이너가 리스·카드값의 35%를 부당 부담합니다.',
  );
}

function profitCostCard(calc) {
  const { settings, rate } = calc;
  const missing = calc.uncovered;
  const coverage = Math.max(0, Math.min(100, rate.amountCovered));
  const seg = (value, label) => `<button type="button" data-profit-path="${value}" class="${settings.costPath === value ? 'is-active' : ''}">${label}</button>`;
  const warn = [];
  if (calc.noItemCount) {
    warn.push(`품목이 없는 판매 전표 ${n0(calc.noItemCount)}건(${profitShort(calc.noItemAmount)})은 원가를 잡을 수 없습니다.`);
  }
  if (calc.missItems) {
    warn.push(`원가 미입력 ${n0(calc.costTargets.length)}건(전표 줄 ${n0(calc.missItems)}줄 · ${profitShort(calc.missAmount)})은 원가 0으로 계산됩니다.`);
  }
  if (missing) {
    warn.push('그만큼 마진·실수령이 실제보다 크게 보입니다.');
  }
  return `<div class="card pnl-card">
    <div class="section-head" style="margin:0 0 9px"><h2>원가 산정</h2><span class="count">원가 반영 매출 ${profitPctText(coverage)}</span></div>
    <div class="seg pnl-seg" data-profit-path-seg>${seg('a', '상품 원가')}${seg('b', '매입 전표 역산')}</div>
    <div class="pnl-bar" role="img" aria-label="원가 반영 비중 ${profitPctText(coverage)}"><i style="width:${coverage}%"></i></div>
    <div class="stat-row"><span class="k">원가율 (원가 ÷ 매출)</span><span class="v">${profitPctText(rate.costAmount)}</span></div>
    <div class="stat-row"><span class="k">원가 반영 매출</span><span class="v">${profitPctText(coverage)} <i class="pnl-mini">${profitShort(calc.supply - missing)} / ${profitShort(calc.supply)}</i></span></div>
    <div class="stat-row"><span class="k">원가 반영 수량</span><span class="v">${n0(calc.costedQty)} / ${n0(calc.saleQty)}장 (${profitPctText(rate.cost)})</span></div>
    <div class="stat-row"><span class="k">원가 미입력</span><span class="v${calc.missItems ? ' pnl-warn-text' : ''}">${n0(calc.costTargets.length)}건 · ${profitAmount(calc.missAmount)}</span></div>
    <div class="stat-row"><span class="k">품목 없는 전표</span><span class="v${calc.noItemCount ? ' pnl-warn-text' : ''}">${n0(calc.noItemCount)}건 · ${profitAmount(calc.noItemAmount)}</span></div>
    ${warn.length ? `<div class="pnl-warn">${warn.map((t) => `<p>${esc(t)}</p>`).join('')}</div>` : ''}
    ${calc.negativeSlips.length ? `<div class="pnl-warn is-danger">
      <p><b>역마진 전표 ${n0(calc.negativeSlips.length)}건</b> — 원가가 매출보다 큽니다.</p>
      ${calc.negativeSlips.slice(0, 3).map((n) => `<p>#${n.slip.id} ${esc(profitPartnerName(calc, n.slip.partner_id))} · 매출 ${won(n.total)} / 원가 ${won(n.cost)}</p>`).join('')}
      <p>대납·용역 전표라면 품목을 빼거나 원가를 0으로 두는 게 맞습니다.</p>
    </div>` : ''}
    <div class="action-row" style="margin-top:10px">
      <button type="button" class="btn-ghost btn-inline" data-profit-cost>원가 상세</button>
      <button type="button" class="btn-ghost btn-inline" data-profit-edit-cost>원가 수정</button>
    </div>
    ${calc.costTargets.length ? `<button type="button" class="pnl-fixbtn" data-profit-fix-cost>원가 미입력 ${n0(calc.costTargets.length)}건 · 여기서 바로 입력${profitIcon.chevron}</button>` : ''}
  </div>`;
}

function profitPrepaidCard(month, calc) {
  const values = profitPrepaidOf(month);
  const t = profitPrepaidTotals(values);
  const rows = PROFIT_PREPAID_ROWS.map((it) => {
    const v = values[it.key];
    const open = Math.max(0, v.paid - v.recovered);
    const badge = v.paid === 0 ? '<span class="pnl-mini">기록 없음</span>'
      : v.status === '회수 완료' || open === 0 ? '<span class="pnl-tag">회수 완료</span>'
      : v.status === '못 받음' ? '<span class="pnl-tag is-danger">못 받음</span>'
      : v.recovered > 0 ? '<span class="pnl-tag">부분 회수</span>' : '<span class="pnl-tag">대납 中</span>';
    return `<div class="stat-row"><span class="k">${esc(it.label)} ${badge}</span><span class="v">나감 ${won(v.paid)} · 회수 ${won(v.recovered)}<br /><i class="pnl-mini">미회수 ${won(open)}</i></span></div>`;
  }).join('');
  return `<div class="card pnl-card">
    <div class="section-head" style="margin:0 0 9px"><h2>대납·미수 (손익 제외)</h2><span class="count">${profitMonthLabel(month)}</span></div>
    <div class="summary-strip cols-2">
      <div><span class="k">대납 中</span><span class="v">${won(t.open)}</span></div>
      <div><span class="k">이번 달 회수</span><span class="v">${won(t.recovered)}</span></div>
    </div>
    ${rows}
    <p class="pnl-note">퀵비·샘플비·사입 화물비는 이미 통장에서 나간 돈입니다. 원가나 공동지출로 또 빼면 이중 차감이므로 <b>이 칸은 마진·이익 계산에 들어가지 않습니다</b>. 브랜드에 청구해 돌아오면 회수, 못 받으면 그때 비용, 차액이 붙으면 차액만 수익입니다.</p>
    <div class="action-row" style="margin-top:10px">
      <button type="button" class="btn-ghost btn-inline" data-profit-prepaid>대납·미수 입력</button>
    </div>
  </div>`;
}

function profitVatCard(calc) {
  const { settings } = calc;
  const payLabel = calc.vat < 0 ? '부가세 환급 예상' : '부가세 납부 예상';
  return `<div class="card pnl-card">
    <div class="section-head" style="margin:0 0 9px"><h2>현금 유출 (손익 아님)</h2><span class="count">${esc(settings.vatType)}과세${settings.vatType === '간이' ? ' · 간이 계산' : ''}</span></div>
    <div class="stat-row"><span class="k">매출세액</span><span class="v">${won(calc.vatOut)}</span></div>
    <div class="stat-row"><span class="k">매입세액 (전표)</span><span class="v">${won(calc.vatInSlips)}</span></div>
    ${calc.sharedVat ? `<div class="stat-row"><span class="k">매입세액 (공동 지출)</span><span class="v">${won(calc.sharedVat)}</span></div>` : ''}
    <div class="pnl-subtotal" style="margin-top:8px"><span>${payLabel}</span><b>${won(calc.vat)}</b></div>
    <p class="pnl-note">매출세액은 고객에게 받아 대신 납부하는 돈이라 손익에서 빼지 않습니다(빼면 이중 차감). 이 금액은 위 사업 손익·실수령 계산에 들어가지 않고, 통장에서 나가는 현금으로만 봅니다.</p>
    ${calc.vatEstimated ? '<p class="pnl-note">부가세 필드가 비어 있거나 간이과세 기준이라 <b>추정</b>입니다.</p>' : ''}
    ${calc.vatInZero ? `<p class="pnl-note">매입세액 0원 매입 전표 ${n0(calc.vatInZero)}건 — 세금계산서를 받으면 부가세가 줄어듭니다.</p>` : ''}
    <p class="pnl-note">부가세 신고는 분기 기준입니다. 이 금액은 월 단위 참고값입니다.</p>
    <div class="action-row" style="margin-top:10px">
      <button type="button" class="btn-ghost btn-inline" data-profit-vat>부가세 상세</button>
    </div>
  </div>`;
}

function profitPartnerName(calc, partnerId) {
  const p = (calc.partners || []).find((x) => x.id === partnerId);
  return (p && p.name) || `거래처 ${partnerId}`;
}

async function renderProfit(force) {
  const view = document.getElementById('view');
  if (!view) return;
  const settings = profitSettings();
  if (!state.data.profitSlips) view.innerHTML = skeletonList(4);

  const ctx = await profitLoad(force);
  if (ctx.error) {
    view.innerHTML = errorHTML(ctx.error, '수익 데이터를 불러오는 중 문제가 발생했습니다.');
    return;
  }

  const now = profitMonthNow();
  const monthKeys = Array.from(new Set(
    ctx.slips.map((s) => String(s.date || '').slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)),
  ));
  monthKeys.push(now);
  monthKeys.sort();
  const months = Array.from(new Set(monthKeys));

  const requested = PROFIT_STATE.month;
  let month = requested && /^\d{4}-\d{2}$/.test(requested) ? requested : now;
  if (month > now) month = now;
  if (month < months[0]) month = months[0];
  PROFIT_STATE.month = month;

  const card = await profitCardAuto(month, force);
  const calc = profitCalc(month, { ...ctx, settings, shared: profitSharedOf(month), card });
  const hasSales = calc.sales.length > 0;

  view.innerHTML = `
    ${profitMonthBar(calc, months, month)}
    ${profitHero(calc)}
    <div class="card pnl-card pnl-pnl">
      ${profitRows(calc)}
    </div>
    ${hasSales ? '' : `<div class="pnl-empty">${esc(profitMonthLabel(month))}에는 아직 판매 전표가 없습니다. 월을 바꾸거나 전표를 등록해 주세요.</div>`}
    ${profitCostCard(calc)}
    ${profitPrepaidCard(month, calc)}
    ${profitVatCard(calc)}
    <p class="note">매출·원가는 공급가(부가세 제외) 기준입니다. 배분 설정과 공동 지출은 이 기기에만 저장됩니다.</p>
  `;
}

/* ── 시트: 공동 지출 ─────────────────────────────────────────── */
const PROFIT_SHARED_NOTES = {
  quick: '계산서 발행 — 공급가로 입력하면 부가세가 매입세액에 잡힙니다.',
  freight: '계산서 미발행 — 부가세 공제 없이 입력액 전액이 비용입니다.',
  rent: '부가세 포함 532,000을 넣으면 공급가 483,636으로 환산되고 부가세 48,364원은 매입세액으로 잡힙니다. 포함액을 그대로 비용에 넣으면 이중 차감됩니다.',
};

function profitSharedRowHtml(it) {
  return `<div class="pnl-share" data-profit-share-row="${it.key}">
    <label class="field">
      <span>${esc(it.label)} <i class="pnl-field-hint">${esc(it.hint)}</i></span>
      <input type="text" inputmode="numeric" autocomplete="off" data-profit-shared="${it.key}"
             value="${it.amount ? nf.format(it.amount) : ''}" placeholder="0" />
    </label>
    <div class="pnl-share-flags">
      <label class="pnl-check"><input type="checkbox" data-profit-shared-vatinc="${it.key}" ${it.vatIncluded ? 'checked' : ''} ${it.invoice ? '' : 'disabled'} /><span>부가세 포함</span></label>
      <label class="pnl-check"><input type="checkbox" data-profit-shared-invoice="${it.key}" ${it.invoice ? 'checked' : ''} /><span>계산서 발행</span></label>
    </div>
    <p class="pnl-share-conv" data-profit-share-conv="${it.key}">${profitSharedConvText(it)}</p>
    <p class="pnl-share-note">${esc(PROFIT_SHARED_NOTES[it.key] || '')}</p>
  </div>`;
}

function profitSharedConvText(it) {
  if (!it.invoice) return `계산서 미발행 · ${won(it.supply)} 전액 비용`;
  const vat = it.vat ? ` + 부가세 ${won(it.vat)} (매입세액)` : '';
  return `공급가 ${won(it.supply)}${vat}`;
}

function openProfitShared(month, onSaved) {
  const m = month || PROFIT_STATE.month || profitMonthNow();
  const settings = profitSettings();
  const values = profitSharedOf(m);
  const started = profitSharedCalc(values, settings);
  const rows = started.items.map(profitSharedRowHtml).join('');
  const view = {
    html: () => `${sheetHead(`${profitMonthLabel(m)} 공동 지출`, '퀵비 · 사입 화물비 · 월세')}
      <div class="pnl-shared-form">
        ${rows}
        <div class="pnl-subtotal">
          <span>공동 지출 소계</span><b data-profit-shared-total>${won(started.totalSupply)}</b>
        </div>
        <p class="pnl-share-vat" data-profit-shared-vat>매입세액 반영 ${won(started.deductible)}</p>
        <div class="pnl-sheet-actions">
          <button type="button" class="btn-primary btn-inline" data-profit-save-shared>저장</button>
          <button type="button" class="btn-ghost btn-inline" data-profit-copy-prev>지난달 값 불러오기</button>
        </div>
        <p class="note">비어 있으면 월세 532,000(부가세 포함 → 공급가 483,636)로 계산합니다. 퀵비·사입 화물비는 공동 지출이 아니라 「대납·미수」로 뻅니다(이중 차감 방지).</p>
        <p class="note">공동 지출은 마진에서 먼저 빠지고, 남은 전체 이익에서 세금을 뺀 뒤 65:35로 나눕니다. 부가세는 손익이 아니므로 여기서 빼지 않습니다.</p>
      </div>`,
    onSaved,
    month: m,
  };
  openSheet(view);
}

function profitReadSharedInputs(body) {
  const out = {};
  PROFIT_SHARED_ROWS.forEach((it) => {
    const el = body.querySelector(`[data-profit-shared="${it.key}"]`);
    const vatBox = body.querySelector(`[data-profit-shared-vatinc="${it.key}"]`);
    const invBox = body.querySelector(`[data-profit-shared-invoice="${it.key}"]`);
    out[it.key] = {
      amount: Math.max(0, Math.round(num(el ? el.value : 0) || 0)),
      vatIncluded: Boolean(vatBox && vatBox.checked),
      invoice: Boolean(invBox && invBox.checked),
    };
  });
  return out;
}

function profitSharedRefresh(body) {
  if (!body) return;
  const calc = profitSharedCalc(profitReadSharedInputs(body), profitSettings());
  calc.items.forEach((it) => {
    const conv = body.querySelector(`[data-profit-share-conv="${it.key}"]`);
    if (conv) conv.textContent = profitSharedConvText(it);
    const vatBox = body.querySelector(`[data-profit-shared-vatinc="${it.key}"]`);
    if (vatBox) {
      vatBox.disabled = !it.invoice;
      if (!it.invoice) vatBox.checked = false;
    }
  });
  const total = body.querySelector('[data-profit-shared-total]');
  if (total) total.textContent = won(calc.totalSupply);
  const vat = body.querySelector('[data-profit-shared-vat]');
  if (vat) vat.textContent = `매입세액 반영 ${won(calc.deductible)}`;
}

/* ── 시트: 대납·미수 ─────────────────────────────────────── */
function openProfitPrepaid(month, onSaved) {
  const m = month || PROFIT_STATE.month || profitMonthNow();
  const values = profitPrepaidOf(m);
  const rows = PROFIT_PREPAID_ROWS.map((it) => {
    const v = values[it.key];
    return `<div class="pnl-share" data-prepaid-row="${it.key}">
      <p class="pnl-share-note" style="margin:0 0 6px"><b>${esc(it.label)}</b> · ${esc(it.hint)}</p>
      <div class="form-grid">
        <label class="field"><span>나간 돈 (원)</span><input type="text" inputmode="numeric" value="${v.paid ? nf.format(v.paid) : ''}" placeholder="0" data-prepaid-paid="${it.key}" /></label>
        <label class="field"><span>회수한 돈 (원)</span><input type="text" inputmode="numeric" value="${v.recovered ? nf.format(v.recovered) : ''}" placeholder="0" data-prepaid-recovered="${it.key}" /></label>
      </div>
      <label class="field"><span>상태</span>
        <select data-prepaid-status="${it.key}">${PROFIT_PREPAID_STATUS.map((s) => `<option ${v.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
      </label>
    </div>`;
  }).join('');
  const view = {
    html: () => `${sheetHead(`${profitMonthLabel(m)} 대납·미수`, '퀵비 · 사입 화물비 · 샘플비 — 손익 밖', {})}
      <div class="pnl-shared-form">
        ${rows}
        <div class="pnl-subtotal"><span>미회수 잔액</span><b data-prepaid-total>${won(profitPrepaidTotals(values).open)}</b></div>
        <div class="pnl-sheet-actions">
          <button type="button" class="btn-primary btn-inline" data-profit-save-prepaid>저장</button>
        </div>
        <p class="note">나간 돈만 적으면 그대로 미회수로 잡힙니다. 브랜드에 청구해 들어오면 회수한 돈을 적고 상태를 바꾸세요. 이 금액은 마진·이익에 들어가지 않습니다.</p>
      </div>`,
    onSaved,
    month: m,
  };
  openSheet(view);
}

/* ── 시트: 설정 ────────────────────────────────────────────── */
/* 저장 뒤에 화면을 다시 그릴 곳(입출금 드릴다운 등)을 넘길 수 있습니다 */
function profitSavedHook() {
  const top = sheetState.stack.length ? sheetState.stack[sheetState.stack.length - 1] : null;
  return top && typeof top.onSaved === 'function' ? top.onSaved : null;
}

function profitAfterSave(message) {
  const hook = profitSavedHook();
  closeSheet();
  toast(message);
  if (state.tab === 'profit') renderProfit(false);
  if (hook) hook();
}

function openProfitSettings(onSaved) {
  const s = profitSettings();
  const seg = (kind, value, label, current) => `<button type="button" data-profit-${kind}="${value}" class="${current === value ? 'is-active' : ''}">${label}</button>`;
  const view = {
    html: () => `${sheetHead('수익 설정', '배분 비율 · 세율 · 부가세 · 단독 지출 · 원가 방식')}
      <div class="pnl-sheet">
        <div class="sheet-section-title"><span>배분</span><span class="count">세후 이익 기준</span></div>
        <label class="field"><span>디자이너 몫 (%)</span>
          <input type="text" inputmode="decimal" data-profit-set="designerRate" value="${s.designerRate}" /></label>
        <p class="pnl-field-note">세후 이익의 ${profitPctText(s.designerRate, 0)}가 디자이너 몫, 나머지 ${profitPctText(100 - s.designerRate, 0)}가 대표님 몫입니다. 리스료·카드값은 이 비율에 넣지 않고 대표님 몫에서만 뺍니다.</p>

        <div class="sheet-section-title"><span>세금</span><span class="count">전체 이익 기준</span></div>
        <label class="field"><span>세율 — 전체 이익의 (%)</span>
          <input type="text" inputmode="decimal" data-profit-set="taxRate" value="${s.taxRate}" /></label>

        <div class="sheet-section-title"><span>부가세</span><span class="count">${esc(s.vatType)}과세</span></div>
        <div class="seg pnl-seg" data-profit-vattype>${seg('vattype', '일반', '일반과세', s.vatType)}${seg('vattype', '간이', '간이과세', s.vatType)}</div>
        <label class="field"><span>부가세율 (%)</span>
          <input type="text" inputmode="decimal" data-profit-set="vatRate" value="${s.vatRate}" /></label>
        <label class="field" data-profit-simple-field ${s.vatType === '간이' ? '' : 'hidden'}>
          <span>간이과세 부가율 (%)</span>
          <input type="text" inputmode="decimal" data-profit-set="simpleRate" value="${s.simpleRate}" /></label>
        <p class="pnl-field-note">간이과세는 매출 공급가 × 부가율 × 부가세율로 계산하고 매입세액은 공제하지 않습니다(추정). 부가세는 손익에서 빼지 않고 화면 아래 「현금 유출」 카드에만 보여 줍니다.</p>

        <div class="sheet-section-title"><span>대표님 단독 지출</span><span class="count">65% 몫에서만 차감</span></div>
        <label class="field"><span>카드값 (월) — 입출금 자동 연동</span>
          <input type="text" inputmode="numeric" data-profit-set-money="cardManual" value="${s.cardManual ? nf.format(s.cardManual) : ''}" placeholder="0 (자동)" /></label>
        <p class="pnl-field-note">비워 두면(0) 입출금에 기록된 통장 거래에서 <b>그 달 카드대금 출금</b>을 자동으로 가져옵니다. 결제일 전에는 0원(이익 유지)으로 두고, 통장에서 빠져나간 날부터 유동현금에서 차감합니다. 직접 넣고 싶을 때만 금액을 적으세요.</p>
        <label class="field"><span>차량 리스료 (현금 · 월)</span>
          <input type="text" inputmode="numeric" data-profit-set-money="leaseCash" value="${nf.format(s.leaseCash)}" /></label>
        <p class="pnl-field-note">세금계산서 합계금액 ${won(PROFIT_LEASE_INVOICE)} − 전기차 보조금 분할 ${won(PROFIT_LEASE_INVOICE - s.leaseCash)} = 실제 출금 ${won(s.leaseCash)}. 통장에서 나가는 현금 기준으로 뺍니다.</p>

        <div class="sheet-section-title"><span>카테고리 · 디자이너 분배</span><span class="count">체크한 카테고리만 나눔</span></div>
        <div class="pnl-cat-settings">
          ${PROFIT_CATS.map((cat) => `<label class="pnl-cat-set">
            <span class="pnl-cat-set-name">${esc(cat)}</span>
            <span class="pnl-cat-set-sub">${s.catSplit[cat] ? '디자이너와 35:65' : '대표님 100%'}</span>
            <input type="checkbox" data-profit-catsplit="${esc(cat)}" ${s.catSplit[cat] ? 'checked' : ''} />
          </label>`).join('')}
        </div>
        <p class="pnl-field-note">체크한 카테고리의 마진만 디자이너와 나눕니다(기본: 데님·직기). 지금은 니트 생산권 전이라 니트는 다이마루로 묶여 있습니다. 나중에 니트를 나누고 싶으면 카테고리를 늘리고 여기서 체크하면 됩니다.</p>

        <div class="sheet-section-title"><span>원가</span></div>
        <div class="seg pnl-seg" data-profit-pathseg>${seg('path', 'a', '상품 원가', s.costPath)}${seg('path', 'b', '매입 전표 역산', s.costPath)}</div>
        <p class="pnl-field-note">상품 원가는 상품의 원가 × 판매 수량, 매입 전표 역산은 매입 전표 품목의 가중평균 단가를 씁니다.</p>

        <button type="button" class="btn-primary pnl-save" data-profit-save-settings>저장</button>
        <p class="note">설정은 이 기기에만 저장됩니다.</p>
      </div>`,
    onSaved,
  };
  openSheet(view);
}

/* ── 시트: 원가 상세 ───────────────────────────────────────── */
function openProfitCost(calc) {
  const groups = calc.groups.slice();
  PROFIT_COST_FIX.month = calc.month;
  PROFIT_COST_FIX.auto = calc.autoMatched || [];
  const max = 80;
  const rows = groups.slice(0, max).map((g) => {
    const opts = [g.color, g.size].filter(nonEmpty).join(' · ');
    const costText = g.missed && !g.cost ? '원가 미입력' : won(g.cost);
    const unitText = g.unit ? `${nf.format(Math.round(g.unit))}원` : '—';
    return `<div class="pnl-detail-row${g.missed ? ' is-miss' : ''}">
      <div class="pnl-detail-main">
        <span class="pnl-detail-code">${esc(g.code || '—')}</span>
        <span class="pnl-detail-name">${esc(g.name || '이름 없음')}</span>
        <span class="pnl-cat-chip is-flat">${esc(g.cat || '')}</span>
      </div>
      <div class="pnl-detail-sub">${opts ? esc(opts) + ' · ' : ''}${n0(g.qty)}장 × ${unitText}</div>
      <div class="pnl-detail-amount">${costText}</div>
    </div>`;
  }).join('');
  const autoRows = (calc.autoMatched || []).slice(0, 12).map((a) => `<div class="pnl-auto-row" data-auto-row="${esc(a.key)}">
      <div class="pnl-detail-main">
        <span class="pnl-detail-code">${esc(a.itemCode || '—')}</span>
        <span class="pnl-detail-name">${esc(a.itemName || '이름 없음')}</span>
        <span class="pnl-cat-chip is-auto">자동</span>
      </div>
      <div class="pnl-detail-sub">→ ${esc(a.name)} <i class="pnl-mini">${esc(a.reason)}</i> · ${n0(a.qty)}장 × ${won(a.unit)}</div>
      <div class="pnl-auto-actions">
        <button type="button" class="btn-ghost btn-inline" data-auto-save="${esc(a.key)}">연결로 저장</button>
        <button type="button" class="btn-ghost btn-inline" data-auto-change="${esc(a.key)}">다른 상품</button>
        <button type="button" class="btn-link" data-auto-off="${esc(a.key)}">해제</button>
      </div>
    </div>`).join('');
  const missRows = calc.misses.slice(0, 20).map((m) => {
    const opts = [m.color, m.size].filter(nonEmpty).join(' · ');
    return `<div class="pnl-detail-row is-miss">
      <div class="pnl-detail-main"><span class="pnl-detail-code">${esc(m.code || '—')}</span><span class="pnl-detail-name">${esc(m.name || '이름 없음')}</span></div>
      <div class="pnl-detail-sub">${opts ? esc(opts) + ' · ' : ''}${n0(m.qty)}장 · ${esc(m.reason)}</div>
      <div class="pnl-detail-amount">${profitAmount(m.amount)}</div>
    </div>`;
  }).join('');
  const view = {
    html: () => `${sheetHead('원가 상세', `${profitMonthLabel(calc.month)} · ${calc.settings.costPath === 'b' ? '매입 전표 역산' : '상품 원가'} 기준`, { actions: chip(`미입력 ${n0(calc.misses.length)}건`) })}
      ${calc.misses.length ? `<div class="sheet-section-title"><span>원가 미입력</span><span class="count">${n0(calc.misses.length)}건 · ${profitShort(calc.missAmount)}</span></div>
      <div class="pnl-detail">${missRows}</div>
      ${calc.misses.length > 20 ? `<p class="note">상위 20건만 표시했습니다.</p>` : ''}` : ''}
      ${calc.costTargets.length ? `<button type="button" class="pnl-fixbtn" data-profit-fix-cost>원가 미입력 ${n0(calc.costTargets.length)}건 · 입력하기${profitIcon.chevron}</button>` : ''}
      ${calc.autoMatched && calc.autoMatched.length ? `<div class="sheet-section-title"><span>자동 매칭으로 원가가 잡힌 줄</span><span class="count">${n0(calc.autoMatched.length)}건</span></div>
      <p class="pnl-field-note">품번·품명이 같고 색상·사이즈만 달라 전표에 연결되지 않았던 줄입니다. 이 상품 원가로 계산되었습니다 — 틀렸으면 「다른 상품」이나 「해제」를 누르세요.</p>
      <div class="pnl-auto-list">${autoRows}</div>
      ${calc.autoMatched.length > 12 ? `<p class="note">${n0(calc.autoMatched.length - 12)}건은 표시하지 않았습니다.</p>` : ''}
      <button type="button" class="btn-primary pnl-save" data-auto-save-all>자동 매칭 ${n0(calc.autoMatched.length)}건 전표에 연결로 저장</button>` : ''}
      <div class="sheet-section-title"><span>품목별 원가</span><span class="count">${n0(groups.length)}종</span></div>
      <div class="pnl-detail">${rows || emptyHTML('판매 품목이 없습니다')}</div>
      ${groups.length > max ? `<p class="note">${n0(groups.length - max)}종은 표시하지 않았습니다.</p>` : ''}
      <p class="note">원가 미입력 품목은 상품·재고 화면에서 원가를 넣으면 바로 반영됩니다.</p>`,
  };
  presentSheet(view);
}

/* ── 시트: 원가 미입력 상품 입력 (2026-12-04 대표님 지시) ──────
   「수익칸에서 원가 미입력칸은 원가 입력해서 맞출 수 있게 해줘」
   그 달 판매된 원가 미입력 상품을 모아 원가를 받고, products.cost 에 저장한 뒤
   보던 수익 화면(수익 탭·입출금 드릴다운)을 즉시 다시 계산합니다. */
const profitCostPrice = (t) => {
  const qty = Number(t && t.qty) || 0;
  if (!qty) return 0;
  return Math.abs(Math.round((Number(t.amount) || 0) / qty));
};

function profitCostFixRowHtml(t, picks) {
  const opts = [t.color, t.size].filter(nonEmpty).join(' · ');
  const pick = t.productId ? null : ((picks || {})[t.key] || null);
  const catChip = t.productId
    ? `<button type="button" class="pnl-cat-chip" data-cost-cat="${esc(t.key)}">${esc(t.cat)} <i>▾</i></button>`
    : `<span class="pnl-cat-chip is-miss">품목 미연결</span>`;
  const picker = t.productId ? '' : `<button type="button" class="pnl-link-row" data-cost-link="${esc(t.key)}">
      <span class="k">상품</span>
      <span class="v">${pick ? `${esc(pick.name)}${pick.code ? ` · ${esc(pick.code)}` : ''}` : '상품 고르기 — 품번·품명으로 찾기'}</span>
      <span class="go">${pick ? '바꾸기 ▾' : '고르기 ▾'}</span>
    </button>`;
  /* iOS Safari — type="number" 대신 text + inputmode=numeric (키패드·커서 문제 없이 숫자만 찍힘) */
  const initial = Number(t.cost) > 0 ? Math.round(Number(t.cost)) : 0;
  const input = `<label class="field"><span>원가 <i class="pnl-field-hint">1장 기준</i></span>
         <input type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="done"
                placeholder="0" value="${initial ? nf.format(initial) : ''}" data-cost-initial="${initial}" data-cost-input="${t.productId || ''}" data-cost-target="${esc(t.key)}" data-cost-qty="${t.qty}" /></label>`;
  /* 전표 품목 여러 줄이 한꺼번에 붙는 줄 — 품명이 다르면 저장 전에 눈에 보이게 */
  const names = Array.isArray(t.itemNames) ? t.itemNames.filter(nonEmpty) : [];
  const multi = names.length > 1
    ? `<p class="pnl-warn-text" style="margin:4px 0 0;font-size:12px">전표 품목 ${t.itemIds ? t.itemIds.length : names.length}줄이 함께 적용됩니다 — ${names.map(esc).join(' / ')}</p>`
    : '';
  const aliasChip = t.alias
    ? `<span class="pnl-cat-chip is-auto">이름 연결 · ${t.alias.kind === 'zero' ? '원가 0' : '상품'}</span>`
    : '';
  const aliasBtn = `<button type="button" class="btn-link" style="font-size:12px" data-cost-alias="${esc(t.key)}">${t.alias ? '이름 연결 바꾸기' : '이 이름 연결'}</button>`;
  return `<div class="pnl-fix-row${t.productId ? '' : ' is-miss'}" data-fix-row="${esc(t.key)}">
    <div class="pnl-fix-head">
      <span class="pnl-detail-code">${esc(t.code || '—')}</span>
      <span class="pnl-detail-name">${esc(t.name || '이름 없음')}</span>
      ${catChip}
    </div>
    <div class="pnl-fix-sub">${opts ? esc(opts) + ' · ' : ''}${n0(t.qty)}장 × ${won(profitCostPrice(t))} = ${profitAmount(t.amount)}</div>
    ${picker}
    ${input}
    ${multi}
    <div style="margin-top:6px;display:flex;gap:8px;align-items:center">${aliasChip}${aliasBtn}</div>
  </div>`;
}

/* 원가 미입력 시트 상태 — 카테고리·상품 연결·입력값을 이어 가기 위해 */
const PROFIT_COST_FIX = { month: null, targets: [], picks: {}, draft: {}, picked: null, pickProducts: [] };

async function profitWriteAlias(key, row) {
  try {
    const next = new Map(PROFIT_ALIAS_MAP);
    next.set(key, { kind: row.kind === 'product' ? 'product' : 'zero', product_id: row.kind === 'product' ? row.product_id : null, label: row.label || '' });
    const { error } = await sb.from('settings').upsert({ key: PROFIT_ALIAS_SETTING, value: profitAliasJson(next) }, { onConflict: 'key' });
    if (error) throw error;
    PROFIT_ALIAS_MAP = next;
    closeSheet();
    toast(row.kind === 'zero' ? '이 이름을 「원가 0」으로 연결했습니다' : `이 이름을 ${row.label || '상품'}에 연결했습니다`);
    if (state.tab === 'profit') renderProfit(true);
  } catch (err) {
    toast(`이름 연결을 저장하지 못했습니다 (${(err && err.message) || err})`, true);
  }
}

async function profitClearAlias(key) {
  try {
    const next = new Map(PROFIT_ALIAS_MAP);
    next.delete(key);
    const { error } = await sb.from('settings').upsert({ key: PROFIT_ALIAS_SETTING, value: profitAliasJson(next) }, { onConflict: 'key' });
    if (error) throw error;
    PROFIT_ALIAS_MAP = next;
    closeSheet();
    toast('이름 연결을 해제했습니다 — 원가 미입력으로 돌아갑니다');
    if (state.tab === 'profit') renderProfit(true);
  } catch (err) {
    toast(`해제하지 못했습니다 (${(err && err.message) || err})`, true);
  }
}

function openProfitAliasSheet(target) {
  const key = profitAliasKeyOf(target && target.name);
  if (!key) { toast('이름이 없는 줄은 연결할 수 없습니다', true); return; }
  const cur = PROFIT_ALIAS_MAP.get(key) || null;
  const same = (PROFIT_COST_FIX.targets || []).filter((t) => profitAliasKeyOf(t.name) === key);
  const count = same.reduce((s, t) => s + (Number(t.lines) || 1), 0) || 1;
  PROFIT_COST_FIX.aliasName = (target && target.name) || '';
  PROFIT_COST_FIX.aliasCount = count;
  PROFIT_COST_FIX.aliasTarget = target;
  presentSheet({
    html: () => `${sheetHead('이 이름 연결', `「${esc((target && target.name) || '')}」 · 이 이름 ${n0(count)}줄에 적용`, {})}
      <p class="pnl-field-note">색·사이즈를 뺀 이름으로 등록합니다. 앞으로 같은 이름의 전표 줄은 이 규칙으로 자동 계산되고 「원가 미입력」에서도 빠집니다. <b>다른 품명 줄에는 번지지 않습니다.</b></p>
      ${cur ? `<div class="pnl-subtotal"><span>지금 규칙</span><b>${cur.kind === 'zero' ? '원가 0' : `상품 ${esc(cur.label || cur.product_id)}`}</b></div>` : ''}
      <button type="button" class="btn-primary pnl-save" data-alias-zero="${esc(key)}">원가 0으로 고정 (대납·샘플·차감)</button>
      <button type="button" class="btn-ghost pnl-save" data-alias-pick="${esc(key)}">상품에 연결 (그 상품 원가 사용)</button>
      ${cur ? `<button type="button" class="btn-link" data-alias-clear="${esc(key)}">이 이름 연결 해제</button>` : ''}
      <p class="note">대납·샘플비처럼 이미 돈이 나간 줄은 「원가 0으로 고정」이 맞습니다. 누르면 이 이름 ${n0(count)}줄에만 적용됩니다.</p>`,
  });
}

/* 원가 입력·수정 — 이번 달 판매된 상품 전부(이미 원가가 있는 상품 포함)를 열어 고칩니다.
   2026-12-05 대표님: 「잘못 친 게 그대로 저장돼 버려서 수정이 안 된다」
   · 원가 미입력 시트는 cost=0 인 줄만 모으므로, 이미 값이 들어간 상품은 여기서 다시 엽니다.
   · 저장은 같은 `data-profit-save-cost` 경로를 씁니다(products.cost UPDATE). */
function profitCostEditRows(calc) {
  const rows = (calc.groups || [])
    .filter((g) => String(g.key || '').startsWith('p') && g.unit)
    .map((g) => ({
      key: g.key,
      productId: Number(String(g.key).slice(1)),
      code: g.code,
      name: g.name,
      color: g.color,
      size: g.size,
      cat: g.cat,
      qty: g.qty,
      amount: g.amount,
      lines: 1,
      cost: Math.round(Number(g.unit) || 0),
      alias: g.alias || null,
      itemIds: [],
      itemNames: [],
    }));
  (calc.costTargets || []).forEach((t) => rows.push(Object.assign({}, t, { cost: 0 })));
  return rows.sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0));
}

function openProfitCostEdit(calc, onSaved) {
  const rows = profitCostEditRows(calc);
  PROFIT_COST_FIX.month = calc.month;
  PROFIT_COST_FIX.targets = rows;
  PROFIT_COST_FIX.picks = {};
  PROFIT_COST_FIX.draft = {};
  const view = {
    html: () => `${sheetHead('원가 입력·수정', `${profitMonthLabel(calc.month)} 판매분 · 이미 저장된 원가도 여기서 바로 고칩니다`, { actions: chip(`${n0(rows.length)}건`) })}
      <div class="pnl-fix-form">
        ${rows.map((t) => profitCostFixRowHtml(t, {})).join('') || emptyHTML('판매 품목이 없습니다')}
        ${rows.length ? `<div class="pnl-subtotal"><span>바뀜 마진 영향</span><b data-cost-preview>0원</b></div>
        <p class="pnl-field-note" data-cost-preview-note>원가를 바꾸면 그만큼 마진이 바뀌고, 다이마루·데님 분배까지 다시 계산됩니다.</p>
        <button type="button" class="btn-primary pnl-save" data-profit-save-cost>저장</button>` : ''}
        <p class="note">저장하면 상품(products.cost)에 바로 기록되고, 보던 수익 화면이 즉시 다시 계산됩니다. 비우고 저장하면 그 상품은 「원가 미입력」으로 돌아갑니다.</p>
        <p class="note">원가는 1장 기준입니다. 여러 전표 줄이 한 상품에 묶이는 줄은 저장 전에 줄마다 확인을 뜨게 했습니다.</p>
      </div>`,
    month: calc.month,
    onSaved,
    after: (body) => {
      body.querySelectorAll('[data-cost-target]').forEach((el) => {
        const v = PROFIT_COST_FIX.draft[el.dataset.costTarget];
        if (v) el.value = v;
      });
      profitCostFixPreview(body);
    },
  };
  presentSheet(view);
}

function openProfitCostFix(calc, onSaved) {
  const targets = calc.costTargets || [];
  PROFIT_COST_FIX.month = calc.month;
  PROFIT_COST_FIX.targets = targets;
  /* 자동 매칭 후보가 있으면 미리 선택해 둔다 (선택만 하면 저장 가능) */
  const picks = PROFIT_COST_FIX.picks || {};
  targets.forEach((t) => {
    if (!t.productId && !picks[t.key] && t.candidate) picks[t.key] = t.candidate;
  });
  PROFIT_COST_FIX.picks = picks;
  const view = {
    html: () => `${sheetHead('원가 미입력 상품', `${profitMonthLabel(calc.month)} 판매분 · 원가를 넣으면 수익을 바로 다시 계산합니다`, { actions: chip(`${n0(targets.length)}건`) })}
      <div class="pnl-fix-form">
        ${targets.map((t) => profitCostFixRowHtml(t, picks)).join('') || emptyHTML('원가 미입력 상품이 없습니다')}
        ${targets.length ? `<div class="pnl-subtotal"><span>입력한 원가 (1장 × 판매수량)</span><b data-cost-preview>0원</b></div>
        <p class="pnl-field-note" data-cost-preview-note>원가를 넣으면 그만큼 마진이 줄고, 카테고리 분배까지 다시 계산됩니다.</p>
        <button type="button" class="btn-primary pnl-save" data-profit-save-cost>저장</button>` : ''}
        <p class="note">저장하면 상품(products.cost)에 바로 기록되고, 보던 수익 화면이 즉시 다시 계산됩니다. 판매단가는 이 달 전표 기준입니다.</p>
        <p class="note">「품목 미연결」 줄은 상품을 골라 주면 그 상품에 원가가 저장됩니다. 줄의 카테고리(다이마루·데님·직기·기타)를 누르면 분류도 바꿀 수 있습니다.</p>
      </div>`,
    month: calc.month,
    onSaved,
    /* 다시 그릴 때(상품을 고르고 돌아올 때) 입력해 둔 값을 되살린다 */
    after: (body) => {
      body.querySelectorAll('[data-cost-target]').forEach((el) => {
        const v = PROFIT_COST_FIX.draft[el.dataset.costTarget];
        if (v) el.value = v;
      });
      profitCostFixPreview(body);
    },
  };
  presentSheet(view);
}

function profitCostDraftRead(body) {
  const out = {};
  if (!body) return out;
  body.querySelectorAll('[data-cost-target]').forEach((el) => {
    const v = String(el.value || '').trim();
    if (v) out[el.dataset.costTarget] = v;
    else delete out[el.dataset.costTarget];
  });
  PROFIT_COST_FIX.draft = out;
  return out;
}

/* 원가를 저장·연결한 뒤 시트를 새 계산으로 다시 열기 */
async function profitReopenCostFix(message) {
  const month = PROFIT_STATE.month || PROFIT_COST_FIX.month;
  forget('profitItems');
  forget('products');
  const ctx = await profitLoad(true);
  const card = await profitCardAuto(month, true);
  const calc = profitCalc(month, { ...ctx, settings: profitSettings(), shared: profitSharedOf(month), card });
  closeSheet();
  openProfitCostFix(calc);
  if (message) toast(message);
  if (state.tab === 'profit') renderProfit(true);
}

/* ── 시트: 상품별 카테고리 한 눈에 보기·바꾸기 ─────────────────── */
function openProfitCatManage(calc) {
  const settings = calc.settings;
  const split = profitCatSplit(settings);
  const groups = calc.groups || [];
  const head = PROFIT_CATS.map((cat) => {
    const c = calc.cats.find((x) => x.cat === cat) || { margin: 0, qty: 0 };
    return `<div class="pnl-cat-sum"><span class="k">${esc(cat)}${split[cat] ? ' <i>나눔</i>' : ' <i>100%</i>'}</span><b>${profitAmount(c.margin)}</b><span class="pnl-cat-sum-sub">${n0(c.qty)}장</span></div>`;
  }).join('');
  const groupRows = groups.map((g) => {
    const pid = String(g.key || '').startsWith('p') ? Number(String(g.key).slice(1)) : null;
    const cat = g.cat || '기타';
    const chipHtml = g.missed && !g.unit
      ? `<span class="pnl-cat-chip is-miss">원가 미입력</span>`
      : '';
    return `<div class="pnl-cat-row">
      <div class="pnl-cat-row-main"><span class="pnl-detail-code">${esc(g.code || '—')}</span><span class="pnl-detail-name">${esc(g.name || '이름 없음')}</span></div>
      <div class="pnl-cat-row-sub">${n0(g.qty)}장 · 매출 ${profitShort(g.amount)} · 마진 ${profitShort(Number(g.amount) - Number(g.cost))}</div>
      <div class="pnl-cat-row-foot">
        ${pid ? `<button type="button" class="pnl-cat-chip" data-product-cat="${pid}" data-product-name="${esc(g.name || '')}" data-product-catnow="${esc(cat)}">${esc(cat)} <i>▾</i></button>` : `<span class="pnl-cat-chip is-miss" title="상품 미연결">${esc(cat)} · 미연결</span>`}
        ${chipHtml}
      </div>
    </div>`;
  }).join('');
  presentSheet({
    html: () => `${sheetHead('카테고리 · 상품별', `${profitMonthLabel(calc.month)} 판매분 · 누르면 그 상품의 카테고리를 바꿉니다`, { actions: chip(`${n0(groups.length)}종`) })}
      <div class="pnl-cat-sums">${head}</div>
      <p class="pnl-field-note">카테고리는 상품(products.category)에 저장됩니다. 자동 판정(소재·품번)이 틀린 상품은 여기서 바로 바꾸세요.</p>
      <div class="pnl-cat-rows">${groupRows || emptyHTML('판매 품목이 없습니다')}</div>
      <p class="note">「미연결」은 전표 품목이 상품에 이어지지 않은 줄입니다. 원가 미입력 시트에서 상품을 연결하면 카테고리도 같이 붙습니다.</p>`,
  });
}

/* ── 시트: 카테고리 고르기 (상품 단위 · products.category 에 저장) ── */
const PROFIT_CAT_VIEW = { productId: null, name: '', from: 'fix' };

function openProfitCatPick(opts) {
  const o = opts || {};
  PROFIT_CAT_VIEW.productId = o.productId;
  PROFIT_CAT_VIEW.name = o.name || '';
  PROFIT_CAT_VIEW.from = o.from || 'fix';
  const current = o.current || '';
  const split = profitCatSplit(profitSettings());
  const rows = PROFIT_CATS.map((cat) => {
    const on = current === cat;
    return `<button type="button" class="pnl-cat-opt${on ? ' is-active' : ''}" data-profit-cat-pick="${esc(cat)}">
      <span class="pnl-cat-opt-name">${esc(cat)}${on ? ' <i>✓</i>' : ''}</span>
      <span class="pnl-cat-opt-sub">${split[cat] ? '디자이너와 나눔' : '대표님 100%'}</span>
    </button>`;
  }).join('');
  presentSheet({
    html: () => `${sheetHead('카테고리', `${esc(o.name || '상품')} · 수익 분배 기준`)}
      <div class="pnl-cat-list">${rows}</div>
      <p class="note">카테고리는 상품에 저장되어 다른 기기에서도 그대로 쓰입니다. 어떤 카테고리를 디자이너와 나눌지는 수익 설정에서 바꿉니다.</p>`,
  });
}

/* ── 시트: 품목 미연결 줄에 상품 연결 ─────────────────────────── */
function profitNormText(s) {
  return String(s || '').toLowerCase().replace(/[\s()\[\]{}·,._\-\/]+/g, '');
}

function profitProductSuggest(target, products) {
  const wantName = profitNormText((target && target.productName) || (target && target.name) || '');
  const wantCode = profitNormText((target && target.productCode) || (target && target.code) || '');
  const tokens = String((target && target.productName) || (target && target.name) || '')
    .split(/[\s()\[\]{}·,._\/]+/).filter((x) => x.length >= 2).map(profitNormText);
  return (products || []).map((p) => {
    const pn = profitNormText(p.name);
    const pc = profitNormText(p.code);
    let score = 0;
    if (wantCode && pc && pc === wantCode) score += 60;
    if (wantName && pn && pn === wantName) score += 50;
    else if (wantName && pn && (pn.includes(wantName) || wantName.includes(pn))) score += 30;
    tokens.forEach((tk) => { if (tk && pn.includes(tk)) score += 5; });
    if (target && target.color && String(p.color || '') === String(target.color)) score += 4;
    if (target && target.size && String(p.size || '') === String(target.size)) score += 3;
    return { p, score };
  }).filter((x) => x.score >= 8).sort((a, b) => b.score - a.score);
}

function profitProductPickRow(p, target) {
  const opts = [p.color, p.size].filter(nonEmpty).join(' · ');
  const cat = profitCatOf(p, p.code, p.name);
  const saved = PROFIT_CATS.includes(String(p.category || '').trim());
  return `<button type="button" class="pnl-pick-row" data-cost-link-pick="${p.id}">
    <span class="pnl-pick-main">
      <span class="pnl-detail-code">${esc(p.code || '—')}</span>
      <span class="pnl-detail-name">${esc(p.name || '이름 없음')}</span>
    </span>
    <span class="pnl-pick-sub">${opts ? esc(opts) + ' · ' : ''}원가 ${p.cost ? won(p.cost) : '미입력'} · ${esc(cat)}${saved ? '' : ' (자동)'}</span>
    <span class="pnl-pick-go">연결</span>
  </button>`;
}

function profitProductPickListHtml(target, products, query, cat) {
  const q = String(query || '').trim();
  const catWanted = String(cat || '').trim();
  const pool = (products || []).filter((p) => (!catWanted ? true : profitCatOf(p, p.code, p.name) === catWanted));
  if (q) {
    const nq = profitNormText(q);
    const hit = pool.filter((p) => profitNormText(p.name).includes(nq)
      || profitNormText(p.code).includes(nq)
      || profitNormText(p.color).includes(nq)
      || profitNormText(p.size).includes(nq));
    return hit.length
      ? hit.slice(0, 40).map((p) => profitProductPickRow(p, target)).join('')
      : `<p class="note">「${esc(q)}」 로는 찾지 못했습니다. 다른 글자로 찾거나 카테고리 필터를 풀어 보세요.</p>`;
  }
  const sug = profitProductSuggest(target, pool).slice(0, 6);
  if (sug.length) return sug.map((x) => profitProductPickRow(x.p, target)).join('');
  /* 후보가 0건이어도 화면을 비우지 않음 — 전체 상품에서 직접 고르게 */
  const all = pool.slice().sort((a, b) => String(a.code || '').localeCompare(String(b.code || ''), 'ko'));
  return `<p class="pnl-field-note">자동 후보가 없습니다 — 전체 상품 ${n0(pool.length)}종을 그대로 보여 줍니다. 틀린 상품을 골라도 저장 전에 다시 바꿀 수 있습니다.</p>`
    + (all.length ? all.slice(0, 60).map((p) => profitProductPickRow(p, target)).join('') : '<p class="note">이 카테고리에 상품이 없습니다. 「전체」로 바꿔 보세요.</p>');
}

async function openProfitProductPick(target) {
  PROFIT_COST_FIX.picked = target;
  PROFIT_COST_FIX.linkCat = '';
  const ctx = await profitLoad(false);
  const products = ctx.products || [];
  const qty = Number(target && target.qty) || 0;
  presentSheet({
    html: () => `${sheetHead('상품 연결', `${esc((target && target.name) || '품목')} · ${n0(qty)}장`, { actions: chip('미연결') })}
      <p class="pnl-field-note">연결하면 이 전표 품목들이 그 상품에 붙고, 이 줄에서 원가를 바로 넣을 수 있습니다. 수익 계산에도 그 상품 원가로 잡힙니다.</p>
      <label class="field" style="margin-top:4px"><span>전체 상품 검색 (품번 · 품명 · 색상 · 사이즈)</span>
        <input type="search" autocomplete="off" data-cost-link-search placeholder="예: 양기모, 2003, 연청, FREE" /></label>
      <div class="seg pnl-seg" data-cost-link-cats style="margin:8px 0 2px">
        <button type="button" data-cost-link-cat="" class="is-active">전체 ${n0(products.length)}</button>
        ${PROFIT_CATS.map((c) => `<button type="button" data-cost-link-cat="${esc(c)}">${esc(c)}</button>`).join('')}
      </div>
      <div class="sheet-section-title"><span>같은 품번·이름 후보</span><span class="count">눌러서 연결</span></div>
      <div class="pnl-pick-list" data-cost-link-list>${profitProductPickListHtml(target, products, '', '')}</div>
      <p class="note">연결해도 상품 원가가 비어 있으면 원가 미입력 목록에 그대로 남습니다.</p>`,
    month: PROFIT_COST_FIX.month,
  });
  PROFIT_COST_FIX.pickProducts = products;
}

function profitCostFixPreview(body) {
  if (!body) return;
  const inputs = body.querySelectorAll('[data-cost-input]');
  if (!inputs.length) return;
  let sum = 0;
  let count = 0;
  inputs.forEach((el) => {
    const raw = String(el.value).trim().replace(/,/g, '');
    const initial = Number(el.dataset.costInitial) || 0;
    const v = raw === '' ? 0 : Number(raw);
    if (!Number.isFinite(v) || v < 0) return;
    if (initial === 0 && v <= 0) return;   /* 빈 줄은 건너뜀 */
    if (initial > 0 && v === initial) return; /* 안 바꿈 */
    sum += Math.round(v - initial) * (Number(el.dataset.costQty) || 0);
    count += 1;
  });
  const total = body.querySelector('[data-cost-preview]');
  if (total) total.textContent = profitAmount(-sum);
  const note = body.querySelector('[data-cost-preview-note]');
  if (note) {
    note.textContent = count
      ? `${n0(count)}건 바꿀 때 마진이 ${profitAmount(-sum)} 바뀝니다 · 다이마루·데님 분배까지 다시 계산됩니다.`
      : '원가를 바꾸면 그만큼 마진이 바뀌고, 다이마루·데님 분배까지 다시 계산됩니다.';
  }
}

/* ── 시트: 부가세 상세 ─────────────────────────────────────── */
function openProfitVat(calc) {
  const rows = calc.vatRows.slice(0, 80).map((r) => `<div class="pnl-detail-row">
      <div class="pnl-detail-main"><span class="pnl-detail-code">${r.kind === '매입' ? '매' : '판'}</span>
        <span class="pnl-detail-name">${esc(profitPartnerName(calc, r.partner_id))}</span></div>
      <div class="pnl-detail-sub">${esc(fmtDay(r.date))} · #${r.id} · 공급가 ${won(r.total)}</div>
      <div class="pnl-detail-amount">${r.vat === null ? '—' : won(r.vat)}</div>
    </div>`).join('');
  const view = {
    html: () => `${sheetHead('부가세 상세', `${profitMonthLabel(calc.month)} · 매출세액 − 매입세액`)}
      <div class="summary-strip cols-2">
        <div><span class="k">매출세액</span><span class="v">${won(calc.vatOut)}</span></div>
        <div><span class="k">매입세액</span><span class="v">${won(calc.vatIn)}</span></div>
      </div>
      <div class="pnl-subtotal"><span>${calc.vat < 0 ? '환급 예상' : '납부 예상'}</span><b>${won(calc.vat)}</b></div>
      <div class="sheet-section-title"><span>전표별</span><span class="count">${n0(calc.vatRows.length)}건</span></div>
      <div class="pnl-detail">${rows || emptyHTML(calc.settings.vatType === '간이' ? '간이과세는 전표별 매입세액을 쓰지 않습니다' : '전표가 없습니다')}</div>
      ${calc.vatRows.length > 80 ? '<p class="note">최근 80건만 표시했습니다.</p>' : ''}
      <p class="note">전표에 부가세가 비어 있거나 0원이면 공급가의 10%로 계산해 추정으로 표시합니다.</p>`,
  };
  presentSheet(view);
}

/* ── 동작(클릭·입력) ───────────────────────────────────────── */
async function profitHandleClick(e) {
  const monthBtn = e.target.closest('[data-profit-month]');
  if (monthBtn) {
    const value = monthBtn.dataset.profitMonth;
    if (!value) return true;
    PROFIT_STATE.month = value;
    renderProfit(false);
    return true;
  }

  if (e.target.closest('[data-profit-toggle-shared]')) {
    PROFIT_STATE.sharedOpen = !PROFIT_STATE.sharedOpen;
    renderProfit(false);
    return true;
  }

  if (e.target.closest('[data-profit-settings]')) {
    openProfitSettings();
    return true;
  }

  if (e.target.closest('[data-profit-shared-edit]')) {
    openProfitShared(PROFIT_STATE.month);
    return true;
  }

  const pathBtn = e.target.closest('[data-profit-path]');
  if (pathBtn && pathBtn.closest('[data-profit-path-seg], [data-profit-pathseg]')) {
    const value = pathBtn.dataset.profitPath;
    if (value === 'a' || value === 'b') {
      profitSaveSettings({ costPath: value });
      if (e.target.closest('#sheet-body')) {
        const body = document.getElementById('sheet-body');
        body.querySelectorAll('[data-profit-path]').forEach((b) => b.classList.toggle('is-active', b.dataset.profitPath === value));
      }
      renderProfit(false);
    }
    return true;
  }

  const vatTypeBtn = e.target.closest('[data-profit-vattype]');
  if (vatTypeBtn && vatTypeBtn.dataset.profitVattype) {
    const value = vatTypeBtn.dataset.profitVattype;
    const body = document.getElementById('sheet-body');
    body.querySelectorAll('[data-profit-vattype]').forEach((b) => b.classList.toggle('is-active', b.dataset.profitVattype === value));
    const field = body.querySelector('[data-profit-simple-field]');
    if (field) field.hidden = value !== '간이';
    return true;
  }

  if (e.target.closest('[data-profit-cost]')) {
    const ctx = await profitLoad(false);
    const card = await profitCardAuto(PROFIT_STATE.month, false);
    openProfitCost(profitCalc(PROFIT_STATE.month, { ...ctx, settings: profitSettings(), shared: profitSharedOf(PROFIT_STATE.month), card }));
    return true;
  }

  /* 원가 미입력 → 원가 입력 시트 (2026-12-04) */
  if (e.target.closest('[data-profit-fix-cost]')) {
    const ctx = await profitLoad(false);
    const card = await profitCardAuto(PROFIT_STATE.month, false);
    openProfitCostFix(profitCalc(PROFIT_STATE.month, { ...ctx, settings: profitSettings(), shared: profitSharedOf(PROFIT_STATE.month), card }));
    return true;
  }

  /* 원가 수정 — 이미 값이 있는 상품도 다시 열기 (2026-12-05) */
  if (e.target.closest('[data-profit-edit-cost]')) {
    const ctx = await profitLoad(false);
    const card = await profitCardAuto(PROFIT_STATE.month, false);
    openProfitCostEdit(profitCalc(PROFIT_STATE.month, { ...ctx, settings: profitSettings(), shared: profitSharedOf(PROFIT_STATE.month), card }));
    return true;
  }

  /* 카테고리별 한 눈에 보기 */
  if (e.target.closest('[data-profit-cats]')) {
    const ctx = await profitLoad(false);
    const card = await profitCardAuto(PROFIT_STATE.month, false);
    openProfitCatManage(profitCalc(PROFIT_STATE.month, { ...ctx, settings: profitSettings(), shared: profitSharedOf(PROFIT_STATE.month), card }));
    return true;
  }

  /* 원가 미입력 줄의 카테고리 바꾸기 */
  const costCat = e.target.closest('[data-cost-cat]');
  if (costCat) {
    const target = (PROFIT_COST_FIX.targets || []).find((t) => String(t.key) === costCat.dataset.costCat);
    if (target && target.productId) openProfitCatPick({ productId: target.productId, name: target.name, current: target.cat, from: 'fix' });
    return true;
  }

  /* 카테고리 목록에서 상품 카테고리 바꾸기 */
  const productCat = e.target.closest('[data-product-cat]');
  if (productCat) {
    const pid = Number(productCat.dataset.productCat);
    const p = ((state.data.products && state.data.products.rows) || []).find((x) => Number(x.id) === pid);
    openProfitCatPick({
      productId: pid,
      name: productCat.dataset.productName || (p && p.name) || '상품',
      current: productCat.dataset.productCatnow || (p && p.category) || '',
      from: 'manage',
    });
    return true;
  }

  /* 카테고리 저장 */
  const catPick = e.target.closest('[data-profit-cat-pick]');
  if (catPick) {
    const cat = catPick.dataset.profitCatPick;
    const pid = PROFIT_CAT_VIEW.productId;
    if (!pid) return true;
    catPick.disabled = true;
    try {
      const { data: rows, error } = await sb.from('products').update({ category: cat }).eq('id', pid).select('id,category');
      if (error) throw error;
      if (!rows || !rows.length) throw new Error('저장된 행이 없습니다(권한 확인 필요)');
      const cached = (state.data.products && state.data.products.rows) || [];
      const p = cached.find((x) => String(x.id) === String(pid));
      if (p) p.category = cat;
      forget('products');
      if (PROFIT_CAT_VIEW.from === 'fix') await profitReopenCostFix(`${cat}(으)로 저장했습니다`);
      else {
        closeSheet();
        toast(`카테고리를 ${cat}(으)로 저장했습니다`);
        if (state.tab === 'profit') renderProfit(true);
        if (state.tab === 'products') renderProducts(true);
      }
    } catch (err) {
      catPick.disabled = false;
      toast(`카테고리를 저장하지 못했습니다 (${(err && err.message) || err})`, true);
    }
    return true;
  }

  /* 이름 연결 — 전표 품명을 규칙으로 등록 */
  const costAlias = e.target.closest('[data-cost-alias]');
  if (costAlias) {
    const target = (PROFIT_COST_FIX.targets || []).find((t) => String(t.key) === costAlias.dataset.costAlias);
    if (target) openProfitAliasSheet(target);
    return true;
  }
  const aliasZero = e.target.closest('[data-alias-zero]');
  if (aliasZero) {
    const key = aliasZero.dataset.aliasZero;
    if (!window.confirm(`「${PROFIT_COST_FIX.aliasName || key}」 이름 ${n0(PROFIT_COST_FIX.aliasCount || 1)}줄을 「원가 0」으로 고정합니다.\n다른 품명 줄은 바뀌지 않습니다.`)) return true;
    await profitWriteAlias(key, { kind: 'zero', product_id: null, label: '원가 0' });
    return true;
  }
  const aliasClear = e.target.closest('[data-alias-clear]');
  if (aliasClear) {
    if (!window.confirm('이 이름 연결을 해제할까요? 해제하면 원가 미입력으로 돌아갑니다.')) return true;
    await profitClearAlias(aliasClear.dataset.aliasClear);
    return true;
  }
  const aliasPick = e.target.closest('[data-alias-pick]');
  if (aliasPick) {
    PROFIT_COST_FIX.aliasMode = aliasPick.dataset.aliasPick;
    closeSheet();
    await openProfitProductPick(PROFIT_COST_FIX.aliasTarget || { name: PROFIT_COST_FIX.aliasName, qty: 0 });
    return true;
  }

  /* 품목 미연결 줄 → 상품 연결 시트 */
  const linkBtn = e.target.closest('[data-cost-link]');
  if (linkBtn) {
    const target = (PROFIT_COST_FIX.targets || []).find((t) => String(t.key) === linkBtn.dataset.costLink);
    if (target) { PROFIT_COST_FIX.pickedFrom = 'fix'; await openProfitProductPick(target); }
    return true;
  }

  /* 자동 매칭 줄 → 다른 상품 */
  const autoChange = e.target.closest('[data-auto-change]');
  if (autoChange) {
    const row = (PROFIT_COST_FIX.auto || []).find((a) => String(a.key) === autoChange.dataset.autoChange);
    if (row) {
      PROFIT_COST_FIX.pickedFrom = 'auto';
      await openProfitProductPick({ key: row.key, name: row.itemName || row.name, code: row.itemCode || '', qty: row.qty, itemIds: row.itemIds || [] });
    }
    return true;
  }

  /* 상품 연결 선택 — 시트를 닫지 않고 그 줄만 바꿔서 입력값을 그대로 둔다 */
  const pickRow = e.target.closest('[data-cost-link-pick]');
  if (pickRow) {
    const pid = Number(pickRow.dataset.costLinkPick);
    /* 이름 연결 모드 — 전표 줄을 건드리지 않고 이름 규칙만 저장 */
    if (PROFIT_COST_FIX.aliasMode) {
      const akey = PROFIT_COST_FIX.aliasMode;
      const ap = (PROFIT_COST_FIX.pickProducts || []).find((x) => Number(x.id) === pid);
      const ok = window.confirm(`「${PROFIT_COST_FIX.aliasName || ''}」 이름 ${n0(PROFIT_COST_FIX.aliasCount || 1)}줄을\n상품 ${ap ? ap.name : pid}의 원가로 계산합니다. 이 줄들만 적용됩니다.`);
      if (!ok) return true;
      PROFIT_COST_FIX.aliasMode = null;
      await profitWriteAlias(akey, { kind: 'product', product_id: pid, label: ap ? ap.name : String(pid) });
      return true;
    }
    const target = PROFIT_COST_FIX.picked;
    const ids = ((target && target.itemIds) || []).map(Number).filter((x) => Number.isFinite(x));
    if (pickRow.dataset.busy === '1') return true;
    pickRow.dataset.busy = '1';
    try {
      if (!ids.length) throw new Error('연결할 전표 품목을 찾지 못했습니다');
      const { data: rows, error } = await sb.from('slip_items').update({ product_id: pid }).in('id', ids).select('id,product_id');
      if (error) throw error;
      if (!rows || rows.length !== ids.length) throw new Error(`전표 품목 ${ids.length}건 중 ${(rows || []).length}건만 저장됨`);
      const p = (PROFIT_COST_FIX.pickProducts || []).find((x) => Number(x.id) === pid) || null;
      if (target) {
        target.productId = pid;
        if (p) {
          target.cat = profitCatOf(p, p.code, p.name);
          target.code = p.code || target.code;
          target.name = p.name || target.name;
          PROFIT_COST_FIX.picks[target.key] = { id: pid, name: p.name || '', code: p.code || '' };
        }
      }
      forget('profitItems');
      if (PROFIT_COST_FIX.pickedFrom === 'auto') {
        closeSheet();
        toast(`상품 ${ids.length}건 연결로 저장했습니다`);
        if (state.tab === 'profit') renderProfit(true);
      } else {
        popSheet();
        toast(`상품 ${ids.length}건 연결 — 원가를 넣고 저장해 주세요`);
      }
    } catch (err) {
      pickRow.dataset.busy = '';
      toast(`상품 연결에 실패했습니다 (${(err && err.message) || err})`, true);
    }
    return true;
  }

  /* 자동 매칭 한 건 연결로 저장 */
  const autoSave = e.target.closest('[data-auto-save]');
  if (autoSave) {
    const row = (PROFIT_COST_FIX.auto || []).find((a) => String(a.key) === autoSave.dataset.autoSave);
    if (!row) return true;
    autoSave.disabled = true;
    try {
      const ids = (row.itemIds || []).map(Number).filter((x) => Number.isFinite(x));
      const { data: rows, error } = await sb.from('slip_items').update({ product_id: row.productId }).in('id', ids).select('id');
      if (error) throw error;
      if (!rows || rows.length !== ids.length) throw new Error(`전표 품목 ${ids.length}건 중 ${(rows || []).length}건만 저장됨`);
      forget('profitItems');
      await profitReopenCostFix(`전표 품목 ${ids.length}건을 상품에 연결로 저장했습니다`);
    } catch (err) {
      autoSave.disabled = false;
      toast(`연결로 저장하지 못했습니다 (${(err && err.message) || err})`, true);
    }
    return true;
  }

  /* 자동 매칭 전부 연결로 저장 */
  if (e.target.closest('[data-auto-save-all]')) {
    const btn = e.target.closest('[data-auto-save-all]');
    const rows = PROFIT_COST_FIX.auto || [];
    if (!rows.length) return true;
    btn.disabled = true;
    btn.textContent = '저장 중…';
    let done = 0;
    const failed = [];
    for (const row of rows) {
      const ids = (row.itemIds || []).map(Number).filter((x) => Number.isFinite(x));
      if (!ids.length) continue;
      try {
        const { data: saved, error } = await sb.from('slip_items').update({ product_id: row.productId }).in('id', ids).select('id');
        if (error) throw error;
        if (!saved || saved.length !== ids.length) throw new Error('일부만 저장됨');
        done += saved.length;
      } catch (err) {
        failed.push((err && err.message) || String(err));
      }
    }
    forget('profitItems');
    if (failed.length) {
      toast(`자동 매칭 ${n0(done)}건 저장 · ${n0(failed.length)}건 실패 (${failed[0]})`, true);
      btn.disabled = false;
      btn.textContent = `자동 매칭 ${n0(rows.length)}건 전표에 연결로 저장`;
    } else {
      await profitReopenCostFix(`자동 매칭 ${n0(done)}건을 전표에 연결로 저장했습니다`);
    }
    return true;
  }

  /* 자동 매칭 해제 (계산에서만 빠짐) */
  const autoOff = e.target.closest('[data-auto-off]');
  if (autoOff) {
    const row = (PROFIT_COST_FIX.auto || []).find((a) => String(a.key) === autoOff.dataset.autoOff);
    if (!row) return true;
    profitIgnoreMatch(row.itemIds || []);
    profitAfterSave('자동 매칭을 해제했습니다 — 원가 미입력으로 돌아갑니다');
    return true;
  }

  const saveCost = e.target.closest('[data-profit-save-cost]');
  if (saveCost) {
    const body = document.getElementById('sheet-body');
    profitCostDraftRead(body);
    const targets = PROFIT_COST_FIX.targets || [];
    const picks = PROFIT_COST_FIX.picks || {};
    const pick = [];
    let bad = false;
    body.querySelectorAll('[data-cost-input]').forEach((el) => {
      const raw = String(el.value).trim().replace(/,/g, '');
      if (raw === '') return;
      const v = Math.round(Number(raw));
      if (!Number.isFinite(v) || v <= 0) { bad = true; return; }
      const target = targets.find((t) => String(t.key) === String(el.dataset.costTarget)) || null;
      const pidFromRow = Number(el.dataset.costInput) || 0;
      const picked = picks[el.dataset.costTarget];
      /* 이미 같은 값이면 건너뜀 — 수정 시트에서 안 바꾼 줄을 다시 쓰지 않습니다 */
      const initial = Number(el.dataset.costInitial) || 0;
      if (initial > 0 && initial === v && (pidFromRow || (target && target.productId))) return;
      pick.push({ target, id: pidFromRow || (picked && picked.id) || 0, cost: v });
    });
    if (bad) { toast('원가는 1원 이상 숫자로 입력해 주세요', true); return true; }
    if (!pick.length) { toast('바뀐 원가가 없습니다', true); return true; }
    /* 여러 전표 줄이 한 상품에 함께 붙는 줄은 줄마다 따로 확인 — 2026-12-05 사고 재발 방지 */
    for (const u of pick) {
      if (!u.target || u.target.productId) continue;
      const linkIds = (u.target.itemIds || []).map(Number).filter((x) => Number.isFinite(x));
      if (linkIds.length <= 1) continue;
      const names = (u.target.itemNames && u.target.itemNames.length ? u.target.itemNames : [u.target.name || '']).filter(Boolean).join(' / ');
      const ok = window.confirm(`「${u.target.name || '미연결'}」 줄에 전표 품목 ${linkIds.length}개가 함께 연결됩니다.\n${names}\n\n이 줄들만 맞습니까? (취소하면 저장하지 않습니다)`);
      if (!ok) return true;
    }
    const noProduct = pick.filter((u) => !u.id);
    if (noProduct.length) {
      toast(`「${(noProduct[0].target && noProduct[0].target.name) || '미연결'}」 줄은 상품을 먼저 골라 주세요`, true);
      if (noProduct[0].target) { PROFIT_COST_FIX.pickedFrom = 'fix'; await openProfitProductPick(noProduct[0].target); }
      return true;
    }
    saveCost.disabled = true;
    saveCost.textContent = '저장 중…';
    const failed = [];
    for (const u of pick) {
      try {
        /* 전표 품목이 상품에 안 붙어 있으면 먼저 연결하고, 그 상품에 원가를 저장합니다 */
        if (u.target && !u.target.productId) {
          const ids = (u.target.itemIds || []).map(Number).filter((x) => Number.isFinite(x));
          const { data: linkRows, error: linkErr } = await sb.from('slip_items').update({ product_id: u.id }).in('id', ids).select('id');
          if (linkErr) throw linkErr;
          if (!linkRows || linkRows.length !== ids.length) throw new Error('전표 품목 연결이 일부만 저장됨');
          u.target.productId = u.id;
          forget('profitItems');
        }
        const { data: rows, error } = await sb.from('products').update({ cost: u.cost }).eq('id', u.id).select('id,cost');
        if (error) throw error;
        if (!rows || !rows.length) throw new Error('저장된 행이 없습니다. 권한을 확인해 주세요.');
        const p = ((state.data.products && state.data.products.rows) || []).find((x) => String(x.id) === String(u.id));
        if (p) p.cost = u.cost;
      } catch (err) {
        failed.push((err && err.message) || String(err));
      }
    }
    forget('products'); // 다음 계산은 DB에서 다시 읽어 맞춘다
    PROFIT_COST_FIX.draft = {};
    PROFIT_COST_FIX.picks = {};
    if (failed.length) {
      toast(`원가 ${n0(pick.length - failed.length)}건 저장 · ${n0(failed.length)}건 실패 (${failed[0]})`, true);
      saveCost.disabled = false;
      saveCost.textContent = '저장';
      if (state.tab === 'profit') renderProfit(true);
      if (typeof BANK_PROFIT_VIEW !== 'undefined' && BANK_PROFIT_VIEW.month) renderBank(document.getElementById('view'), true);
      return true;
    }
    profitAfterSave(`원가 ${n0(pick.length)}건을 저장했습니다`);
    return true;
  }

  if (e.target.closest('[data-profit-vat]')) {
    const ctx = await profitLoad(false);
    const card = await profitCardAuto(PROFIT_STATE.month, false);
    const calc = profitCalc(PROFIT_STATE.month, { ...ctx, settings: profitSettings(), shared: profitSharedOf(PROFIT_STATE.month), card });
    calc.partners = ctx.partners;
    openProfitVat(calc);
    return true;
  }

  if (e.target.closest('[data-profit-prepaid]')) {
    openProfitPrepaid(PROFIT_STATE.month);
    return true;
  }

  const savePrepaid = e.target.closest('[data-profit-save-prepaid]');
  if (savePrepaid) {
    const body = document.getElementById('sheet-body');
    const values = {};
    PROFIT_PREPAID_ROWS.forEach((it) => {
      const paidEl = body.querySelector(`[data-prepaid-paid="${it.key}"]`);
      const recEl = body.querySelector(`[data-prepaid-recovered="${it.key}"]`);
      const stEl = body.querySelector(`[data-prepaid-status="${it.key}"]`);
      values[it.key] = {
        paid: Math.max(0, Math.round(num(paidEl && paidEl.value) || 0)),
        recovered: Math.max(0, Math.round(num(recEl && recEl.value) || 0)),
        status: stEl ? stEl.value : '대납 중',
      };
    });
    const top = sheetState.stack.length ? sheetState.stack[sheetState.stack.length - 1] : null;
    profitSavePrepaid((top && top.month) || PROFIT_STATE.month, values);
    profitAfterSave('대납·미수를 저장했습니다');
    return true;
  }

  const saveShared = e.target.closest('[data-profit-save-shared]');
  if (saveShared) {
    const body = document.getElementById('sheet-body');
    const values = profitReadSharedInputs(body);
    const top = sheetState.stack.length ? sheetState.stack[sheetState.stack.length - 1] : null;
    profitSaveShared((top && top.month) || PROFIT_STATE.month, values);
    profitAfterSave('공동 지출을 저장했습니다');
    return true;
  }

  if (e.target.closest('[data-profit-copy-prev]')) {
    const body = document.getElementById('sheet-body');
    const top = sheetState.stack.length ? sheetState.stack[sheetState.stack.length - 1] : null;
    const prevMonth = profitShiftMonth((top && top.month) || PROFIT_STATE.month, -1);
    const prev = profitSharedOf(prevMonth);
    PROFIT_SHARED_ROWS.forEach((it) => {
      const v = prev[it.key] || {};
      const el = body.querySelector(`[data-profit-shared="${it.key}"]`);
      if (el) el.value = v.amount ? nf.format(v.amount) : '';
      const vatBox = body.querySelector(`[data-profit-shared-vatinc="${it.key}"]`);
      if (vatBox) vatBox.checked = v.vatIncluded === true;
      const invBox = body.querySelector(`[data-profit-shared-invoice="${it.key}"]`);
      if (invBox) invBox.checked = v.invoice !== false;
    });
    profitSharedRefresh(body);
    return true;
  }

  const saveSettings = e.target.closest('[data-profit-save-settings]');
  if (saveSettings) {
    const body = document.getElementById('sheet-body');
    const patch = {};
    body.querySelectorAll('[data-profit-set]').forEach((el) => {
      const key = el.dataset.profitSet;
      patch[key] = profitPct(num(el.value), PROFIT_DEFAULTS[key]);
    });
    body.querySelectorAll('[data-profit-set-money]').forEach((el) => {
      const key = el.dataset.profitSetMoney;
      patch[key] = profitMoney(el.value, PROFIT_DEFAULTS[key]);
    });
    const vatBtn = body.querySelector('[data-profit-vattype].is-active');
    if (vatBtn) patch.vatType = vatBtn.dataset.profitVattype === '간이' ? '간이' : '일반';
    const pathBtn2 = body.querySelector('[data-profit-pathseg] [data-profit-path].is-active');
    if (pathBtn2) patch.costPath = pathBtn2.dataset.profitPath === 'b' ? 'b' : 'a';
    const catSplitPatch = {};
    body.querySelectorAll('[data-profit-catsplit]').forEach((el) => { catSplitPatch[el.dataset.profitCatsplit] = el.checked; });
    if (Object.keys(catSplitPatch).length) patch.catSplit = catSplitPatch;
    profitSaveSettings(patch);
    profitAfterSave('수익 설정을 저장했습니다');
    return true;
  }

  return false;
}

function profitHandleInput(e) {
  if (e.target.closest('[data-cost-link-search]')) {
    const list = document.getElementById('sheet-body').querySelector('[data-cost-link-list]');
    if (list) list.innerHTML = profitProductPickListHtml(PROFIT_COST_FIX.picked, PROFIT_COST_FIX.pickProducts || [], e.target.value, PROFIT_COST_FIX.linkCat || '');
    return;
  }
  const linkCat = e.target.closest('[data-cost-link-cat]');
  if (linkCat) {
    PROFIT_COST_FIX.linkCat = linkCat.dataset.costLinkCat || '';
    const box = linkCat.closest('[data-cost-link-cats]');
    if (box) box.querySelectorAll('[data-cost-link-cat]').forEach((b) => b.classList.toggle('is-active', b === linkCat));
    const list = document.getElementById('sheet-body').querySelector('[data-cost-link-list]');
    const search = document.getElementById('sheet-body').querySelector('[data-cost-link-search]');
    if (list) list.innerHTML = profitProductPickListHtml(PROFIT_COST_FIX.picked, PROFIT_COST_FIX.pickProducts || [], search ? search.value : '', PROFIT_COST_FIX.linkCat);
    return;
  }
  if (e.target.closest('[data-cost-input]')) {
    const body = document.getElementById('sheet-body');
    profitCostDraftRead(body);
    profitCostFixPreview(body);
    return;
  }
  if (!e.target.closest('[data-profit-shared], [data-profit-shared-vatinc], [data-profit-shared-invoice]')) return;
  profitSharedRefresh(document.getElementById('sheet-body'));
}

/* ── 요약 카드 ─────────────────────────────────────────────── */
async function profitHomeCard(force) {
  if (state.tab !== 'home') return;
  if (!(await profitOwnerCheck(force))) return; // 대표 계정 전용
  const view = document.getElementById('view');
  if (!view || !view.querySelector('.tiles')) return;
  let ctx;
  try {
    ctx = await profitLoad(force);
  } catch (err) {
    return;
  }
  if (state.tab !== 'home') return;
  const now = profitMonthNow();
  const shared = profitSharedOf(now);
  const settings = profitSettings();
  if (!ctx.slips.length) return;
  const card = await profitCardAuto(now, force);
  const calc = profitCalc(now, { ...ctx, settings, shared, card });
  const label = `${profitMonthLabel(now)} · 이번 달`;
  const oRate = profitPctText(100 - settings.designerRate, 0);
  const node = document.createElement('div');
  node.className = 'pnl-homewrap';
  node.innerHTML = `<button type="button" class="pnl-home" data-goto="profit">
    <span class="pnl-home-top"><span class="pnl-home-eyebrow">대표님 실수령 <i>${esc(label)}</i>${calc.deficit ? '<em class="pnl-deficit">적자</em>' : ''}</span>${profitIcon.chevron}</span>
    <span class="pnl-home-net${profitTone(calc.net)}">${profitAmount(calc.net)}</span>
    <span class="pnl-home-sub">매출 ${profitShort(calc.supply)} · 마진 ${profitShort(calc.margin)} · 대표님 ${oRate} 몫 ${profitShort(calc.owner)}</span>
    <span class="pnl-home-sub muted">리스 ${profitShort(calc.lease)} · 카드 ${profitShort(calc.card)} · 총 지출 ${profitShort(calc.totalExpense)}</span>
  </button>`;
  const tiles = view.querySelector('.tiles');
  view.insertBefore(node, tiles);
}

/* ── 탭 등록 ───────────────────────────────────────────────── */
TAB_META.profit = { title: '이번 달 수익', sub: '매출 → 원가 → 공동 지출 → 65:35 → 실수령' };
RENDERERS.profit = renderProfit;

/* ── 대표 계정 전용 잠금 ──────────────────────────────────────
   수익 탭과 요약의 「대표님 실수령」 카드는 ypos_bank_owner() 가 참인 계정에만
   보입니다. 대표 판별은 bank.js 의 bankCheckAccess() 를 그대로 씁니다.
   · 확인 전이거나 false → 탭 버튼 숨김 · 카드 미렌더 · 탭 진입 차단(요약으로)
   · DB 함수가 아직 없거나(missing) 오류면 false 와 같이 숨김
   · 계정이 바뀌면(session user id 변경) 다시 확인합니다. */
const PROFIT_GATE = { owner: false, checked: false, uid: null };

function profitApplyOwnerUI(owner) {
  document.querySelectorAll('[data-tab="profit"]').forEach((btn) => { btn.hidden = !owner; });
  if (!owner && state.tab === 'profit') switchTab('home');
}

async function profitOwnerCheck(force) {
  const uid = (state.session && state.session.user && state.session.user.id) || null;
  if (!force && PROFIT_GATE.checked && PROFIT_GATE.uid === uid) return PROFIT_GATE.owner;
  let owner = false;
  let settled = false; // RPC 가 답을 줬는지(네트워크 오류면 다음 렌더에 다시 확인)
  try {
    if (typeof sb !== 'undefined' && sb && typeof sb.rpc === 'function') {
      const { data, error } = await sb.rpc('ypos_bank_owner');
      if (!error) {
        owner = data === true;
        settled = true;
      } else if (isMissingFunction(error)) {
        owner = false; // SQL 미적용 — 아직 대표 확인 불가
        settled = true;
      }
    } else if (typeof bankCheckAccess === 'function') {
      const v = await bankCheckAccess(true);
      owner = v === true;
      settled = v === true || v === false || v === 'missing';
    }
  } catch (err) {
    owner = false;
  }
  if (!settled) {
    PROFIT_GATE.owner = false;
    profitApplyOwnerUI(false);
    return false;
  }
  PROFIT_GATE.owner = owner;
  PROFIT_GATE.checked = true;
  PROFIT_GATE.uid = uid;
  profitApplyOwnerUI(owner);
  return owner;
}

/* 처음에는 숨김(index.html 에도 hidden) — owner 확인이 끝나면 버튼이 나타납니다 */
profitApplyOwnerUI(false);

const profitPrevSwitchTab = switchTab;
switchTab = function profitSwitchTabGuard(tab, force) {
  if (tab !== 'profit' || PROFIT_GATE.owner) return profitPrevSwitchTab(tab, force);
  if (!PROFIT_GATE.checked) {
    return profitOwnerCheck().then((owner) => profitPrevSwitchTab(owner ? 'profit' : 'home', force));
  }
  return profitPrevSwitchTab('home', force);
};

const profitPrevHome = RENDERERS.home;
RENDERERS.home = function profitHomeWrap(force) {
  return Promise.resolve(profitPrevHome(force)).then(() => {
    profitHomeCard(force).catch(() => {});
  });
};

/* 로그아웃하면 다시 잠급니다(다음 로그인 계정으로 재확인) */
function profitGateReset() {
  PROFIT_GATE.owner = false;
  PROFIT_GATE.checked = false;
  PROFIT_GATE.uid = null;
  profitApplyOwnerUI(false);
}
document.getElementById('logout-btn')?.addEventListener('click', profitGateReset);

document.getElementById('view')?.addEventListener('click', (e) => {
  profitHandleClick(e).catch(() => {});
});
document.getElementById('view')?.addEventListener('input', profitHandleInput);
document.getElementById('sheet-body')?.addEventListener('click', (e) => {
  profitHandleClick(e).catch(() => {});
});
document.getElementById('sheet-body')?.addEventListener('input', profitHandleInput);
document.getElementById('sheet-body')?.addEventListener('change', profitHandleInput);
