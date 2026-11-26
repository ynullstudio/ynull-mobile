'use strict';

/* =========================================================================
   Y.NULL 모바일 ERP — app.js
   순수 HTML/CSS/JS + Supabase JS v2 (CDN). 빌드 도구 없음.

   · 테이블 컬럼명을 하드코딩하지 않습니다. 각 테이블의 실제 컬럼을 읽어
     이름/코드/상태/수량/금액/날짜/이미지 역할을 자동 감지해 렌더링합니다.
   · 그래서 Supabase 스키마가 바뀌어도 화면이 깨지지 않습니다.
   ========================================================================= */

const CONFIG = {
  supabaseUrl: 'https://hledgxnadxsgthuomokr.supabase.co',
  supabaseKey: 'sb_publishable_KB--zL1UGWmhct3WM5dgfA_9d-qMGVW',
  rowLimit: 200,
  cacheMs: 60 * 1000,
};

const PARAMS = new URLSearchParams(location.search);
const DEMO = PARAMS.has('demo');

const TAB_META = {
  home: { title: '요약', sub: '오늘의 현황' },
  products: { title: '상품·재고', sub: '상품 목록과 입출고' },
  orders: { title: '주문', sub: '주문과 품목' },
  docs: { title: '전표·거래처', sub: '전표와 거래처' },
};

const state = {
  session: null,
  tab: 'home',
  productsSegment: 'list',
  docsSegment: 'slips',
  query: '',
  cache: {},
  counts: {},
  countsAt: 0,
  schema: {},
  rows: {},
  demo: DEMO,
};

let sb = null;

/* =========================================================================
   컬럼 역할 감지
   ========================================================================= */
const HINTS = {
  title: ['product_name', 'item_name', 'partner_name', 'customer_name', 'name', 'title', 'nm', 'display_name', 'label', '상품명', '품명', '이름'],
  code: ['product_code', 'item_code', 'sku', 'barcode', 'order_no', 'order_number', 'order_code', 'slip_no', 'slip_number', 'invoice_no', 'doc_no', 'code', 'number', 'no'],
  status: ['order_status', 'slip_status', 'payment_status', 'status', 'state', 'progress', '상태'],
  kind: ['move_type', 'direction', 'type', 'kind', 'category', 'division', '구분', '유형'],
  amount: ['total_amount', 'grand_total', 'total_price', 'net_amount', 'total', 'amount', 'sum', '합계', '금액'],
  price: ['unit_price', 'sale_price', 'selling_price', 'supply_price', 'cost_price', 'price', 'cost', '단가', '판매가'],
  qty: ['stock_qty', 'current_stock', 'quantity', 'qty', 'stock', 'on_hand', 'inventory', 'count', '재고', '수량'],
  image: ['image_url', 'photo_url', 'thumbnail_url', 'thumb_url', 'img_url', 'picture_url', 'logo_url', 'image', 'photo', 'thumbnail', 'img', 'picture'],
  date: ['order_date', 'slip_date', 'moved_at', 'occurred_at', 'issued_at', 'transaction_date', 'created_at', 'updated_at', 'date', 'datetime', 'timestamp', '일자', '날짜'],
  partner: ['partner_name', 'customer_name', 'client_name', 'vendor_name', 'supplier_name', 'partner', 'customer', 'client', 'vendor', 'supplier', '거래처', '고객'],
  memo: ['memo', 'note', 'notes', 'description', 'remark', 'remarks', 'comment', '비고', '메모'],
  phone: ['phone', 'tel', 'mobile', 'contact', 'hp', '전화'],
  email: ['email', 'mail', '이메일'],
  address: ['address', 'addr', '주소'],
};

const LABELS = {
  id: 'ID', created_at: '생성일', updated_at: '수정일', deleted_at: '삭제일',
  name: '이름', product_name: '상품명', item_name: '품명', title: '제목', display_name: '표시명',
  code: '코드', sku: 'SKU', product_code: '상품코드', item_code: '품목코드', barcode: '바코드',
  price: '단가', unit_price: '단가', sale_price: '판매가', selling_price: '판매가', cost: '원가', cost_price: '원가', supply_price: '공급가',
  quantity: '수량', qty: '수량', stock: '재고', stock_qty: '재고수량', current_stock: '현재고', min_stock: '안전재고', safety_stock: '안전재고',
  total_amount: '합계금액', total: '합계', amount: '금액', subtotal: '소계', tax: '세액', vat: '부가세', discount: '할인',
  status: '상태', state: '상태', type: '유형', kind: '유형', move_type: '입출고 구분', direction: '방향', category: '분류',
  partner_id: '거래처 ID', partner_name: '거래처', partner: '거래처', customer: '고객', customer_name: '고객', vendor: '공급처', supplier: '공급처',
  order_id: '주문 ID', order_no: '주문번호', slip_id: '전표 ID', slip_no: '전표번호', product_id: '상품 ID',
  order_date: '주문일', slip_date: '전표일', moved_at: '입출고일', occurred_at: '발생일', transaction_date: '거래일', date: '일자', issued_at: '발행일',
  memo: '메모', note: '비고', notes: '비고', description: '설명', remark: '비고',
  image_url: '이미지', photo_url: '사진', thumbnail_url: '썸네일', logo_url: '로고',
  phone: '전화', tel: '전화', mobile: '휴대폰', email: '이메일', address: '주소',
  biz_no: '사업자번호', business_no: '사업자번호', ceo: '대표자', owner: '대표자', contact: '담당자',
  qty_in: '입고', qty_out: '출고', in_qty: '입고', out_qty: '출고',
  user_id: '사용자 ID', created_by: '등록자', role: '권한',
};

const norm = (k) => String(k).toLowerCase();
const nonEmpty = (v) => v !== null && v !== undefined && v !== '';

function detectKey(keys, hints, rows) {
  if (!keys || !keys.length) return null;
  const active = keys.filter((k) => rows.some((r) => nonEmpty(r[k])));
  for (const h of hints) {
    const k = active.find((k) => norm(k) === h);
    if (k) return k;
  }
  for (const h of hints) {
    const k = active.find((k) => norm(k).startsWith(h + '_') || norm(k).endsWith('_' + h));
    if (k) return k;
  }
  for (const h of hints) {
    const k = active.find((k) => norm(k).includes(h));
    if (k) return k;
  }
  return null;
}

function buildSchema(rows) {
  const keys = [];
  const seen = new Set();
  rows.slice(0, 40).forEach((r) => {
    Object.keys(r).forEach((k) => {
      if (!seen.has(k)) { seen.add(k); keys.push(k); }
    });
  });
  const pick = (hints) => detectKey(keys, hints, rows);
  const s = { keys, hasData: rows.length > 0 };
  s.id = pick(['id']);
  s.title = pick(HINTS.title);
  s.code = pick(HINTS.code);
  s.status = pick(HINTS.status);
  s.kind = pick(HINTS.kind);
  s.amount = pick(HINTS.amount);
  s.price = pick(HINTS.price);
  s.qty = pick(HINTS.qty);
  s.image = pick(HINTS.image);
  s.date = pick(HINTS.date);
  s.partner = pick(HINTS.partner);
  s.memo = pick(HINTS.memo);
  s.phone = pick(HINTS.phone);
  s.email = pick(HINTS.email);
  s.address = pick(HINTS.address);
  return s;
}

const schemaOf = (table) => state.schema[table] || { keys: [] };

/* =========================================================================
   포매터
   ========================================================================= */
const nf = new Intl.NumberFormat('ko-KR');

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[,\s₩원]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function fmtNum(v) {
  const n = num(v);
  return n === null ? esc(String(v)) : nf.format(n);
}

function fmtMoney(v) {
  const n = num(v);
  if (n === null) return nonEmpty(v) ? esc(String(v)) : '';
  return nf.format(Math.round(n)) + '원';
}

function fmtCompactMoney(v) {
  const n = num(v);
  if (n === null) return '—';
  const abs = Math.abs(n);
  if (abs >= 100000000) return (n / 100000000).toFixed(abs >= 1000000000 ? 0 : 1).replace(/\.0$/, '') + '억원';
  if (abs >= 10000) return nf.format(Math.round(n / 10000)) + '만원';
  return nf.format(Math.round(n)) + '원';
}

function toDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return isNaN(v) ? null : v;
  if (typeof v === 'number') {
    if (v > 1e12) return new Date(v);
    if (v > 1e9) return new Date(v * 1000);
    return null;
  }
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(s + 'T00:00:00');
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function fmtDate(v, opts) {
  const d = toDate(v);
  if (!d) return nonEmpty(v) ? esc(String(v)) : '';
  const o = opts || {};
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  let s;
  if (d.getFullYear() === now.getFullYear()) s = `${d.getMonth() + 1}/${d.getDate()}`;
  else s = `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
  const hasTime = o.time !== false && (d.getHours() !== 0 || d.getMinutes() !== 0);
  if (hasTime) s += ` ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return s;
}

function timeAgo(v) {
  const d = toDate(v);
  if (!d) return '';
  const diff = Date.now() - d.getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}시간 전`;
  const day = Math.floor(hour / 24);
  if (day < 7) return `${day}일 전`;
  return fmtDate(v, { time: false });
}

function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function labelFor(key) {
  const k = norm(key);
  if (LABELS[k]) return LABELS[k];
  const cleaned = k
    .replace(/_id$/, ' ID')
    .replace(/_/g, ' ')
    .replace(/\bid\b/g, 'ID');
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

const val = (row, key) => (key ? row[key] : null);

function isUrlLike(v) {
  return typeof v === 'string' && (/^https?:\/\//i.test(v) || /^\/[^\s]+\.(png|jpe?g|webp|gif|svg|avif)(\?.*)?$/i.test(v) || /^data:image\//i.test(v));
}

function toneFor(v) {
  const s = String(v || '').toLowerCase();
  if (!s) return 'neutral';
  if (/(cancel|reject|fail|error|void|refund|취소|반려|실패|오류|환불|미납)/.test(s)) return 'danger';
  if (/(complete|done|paid|approved|success|shipped|완료|승인|정산|결제|출고완료|배송)/.test(s)) return 'ok';
  if (/(pending|wait|hold|progress|partial|ready|대기|진행|부분|접수|미결|보류|예정)/.test(s)) return 'warn';
  return 'neutral';
}

const badge = (text, tone) => (nonEmpty(text) ? `<span class="badge badge-${tone || 'neutral'}">${esc(text)}</span>` : '');
const chevron = `<span class="chev"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg></span>`;

/* =========================================================================
   Supabase 접근
   ========================================================================= */
const DEMO_DATA = {
  products: [
    { id: 'pr-1', name: '에티오피아 예가체프 원두 1kg', code: 'BEAN-ETH-1K', price: 32000, stock: 18, status: '판매중', category: '원두', image_url: 'https://picsum.photos/seed/bean1/200/200', created_at: '2026-11-24T09:20:00+09:00' },
    { id: 'pr-2', name: '콜롬비아 수프리모 원두 1kg', code: 'BEAN-COL-1K', price: 28000, stock: 4, status: '판매중', category: '원두', created_at: '2026-11-23T14:05:00+09:00' },
    { id: 'pr-3', name: 'Y.NULL 드립백 10입', code: 'DRIP-10', price: 15000, stock: 0, status: '품절', category: '드립백', created_at: '2026-11-20T11:40:00+09:00' },
    { id: 'pr-4', name: '케냐 AA 원두 500g', code: 'BEAN-KEN-500', price: 21000, stock: 27, status: '판매중', category: '원두', created_at: '2026-11-18T16:10:00+09:00' },
  ],
  partners: [
    { id: 'pt-1', name: '카페 무중력', phone: '02-555-0188', email: 'hello@mujoong.co.kr', address: '서울 마포구 월드컵로 12', memo: '월 정기 발주', created_at: '2026-09-02T10:00:00+09:00' },
    { id: 'pt-2', name: '그린빈 로스터스', phone: '031-777-2211', email: 'order@greenbean.kr', address: '경기 성남시 분당구 판교로 88', memo: '원두 납품', created_at: '2026-08-11T10:00:00+09:00' },
    { id: 'pt-3', name: '스튜디오 온도', phone: '010-3344-7788', email: 'studio@ondo.kr', address: '서울 성동구 성수이로 51', memo: '', created_at: '2026-07-21T10:00:00+09:00' },
  ],
  orders: [
    { id: 'or-1', order_no: '2026-1126-001', partner_name: '카페 무중력', status: '완료', total_amount: 640000, order_date: '2026-11-26T10:12:00+09:00' },
    { id: 'or-2', order_no: '2026-1126-002', partner_name: '그린빈 로스터스', status: '진행중', total_amount: 315000, order_date: '2026-11-26T15:48:00+09:00' },
    { id: 'or-3', order_no: '2026-1125-004', partner_name: '스튜디오 온도', status: '대기', total_amount: 84000, order_date: '2026-11-25T09:03:00+09:00' },
  ],
  order_items: [
    { id: 'oi-1', order_id: 'or-1', product_name: '에티오피아 예가체프 원두 1kg', quantity: 20, unit_price: 32000, amount: 640000 },
    { id: 'oi-2', order_id: 'or-2', product_name: '케냐 AA 원두 500g', quantity: 15, unit_price: 21000, amount: 315000 },
    { id: 'oi-3', order_id: 'or-3', product_name: '콜롬비아 수프리모 원두 1kg', quantity: 3, unit_price: 28000, amount: 84000 },
  ],
  slips: [
    { id: 'sl-1', slip_no: 'S-2026-0041', partner_name: '카페 무중력', type: '판매', status: '정산완료', total_amount: 640000, slip_date: '2026-11-26T10:20:00+09:00' },
    { id: 'sl-2', slip_no: 'S-2026-0040', partner_name: '그린빈 로스터스', type: '매입', status: '미정산', total_amount: 1200000, slip_date: '2026-11-25T13:00:00+09:00' },
    { id: 'sl-3', slip_no: 'S-2026-0039', partner_name: '스튜디오 온도', type: '판매', status: '정산완료', total_amount: 84000, slip_date: '2026-11-24T17:30:00+09:00' },
  ],
  slip_items: [
    { id: 'si-1', slip_id: 'sl-1', product_name: '에티오피아 예가체프 원두 1kg', quantity: 20, unit_price: 32000, amount: 640000 },
    { id: 'si-2', slip_id: 'sl-2', product_name: '콜롬비아 수프리모 원두 1kg', quantity: 40, unit_price: 30000, amount: 1200000 },
  ],
  stock_moves: [
    { id: 'sm-1', product_id: 'pr-1', product_name: '에티오피아 예가체프 원두 1kg', move_type: '출고', quantity: 20, moved_at: '2026-11-26T10:25:00+09:00', memo: '카페 무중력 출고' },
    { id: 'sm-2', product_id: 'pr-2', product_name: '콜롬비아 수프리모 원두 1kg', move_type: '입고', quantity: 40, moved_at: '2026-11-25T13:10:00+09:00', memo: '그린빈 로스터스 입고' },
    { id: 'sm-3', product_id: 'pr-4', product_name: '케냐 AA 원두 500g', move_type: '출고', quantity: 15, moved_at: '2026-11-24T16:40:00+09:00', memo: '' },
    { id: 'sm-4', product_id: 'pr-3', product_name: 'Y.NULL 드립백 10입', move_type: '출고', quantity: 30, moved_at: '2026-11-23T11:20:00+09:00', memo: '재고 소진' },
  ],
};

async function countRows(table) {
  const cached = state.counts[table];
  if (cached !== undefined && Date.now() - state.countsAt < CONFIG.cacheMs) return cached;
  if (DEMO) {
    const n = (DEMO_DATA[table] || []).length;
    state.counts[table] = n;
    state.countsAt = Date.now();
    return n;
  }
  const { count, error } = await sb.from(table).select('*', { count: 'exact', head: true });
  if (error) throw error;
  state.counts[table] = count || 0;
  state.countsAt = Date.now();
  return count || 0;
}

async function fetchRows(table, opts) {
  const o = opts || {};
  const limit = o.limit || CONFIG.rowLimit;
  if (DEMO) return (DEMO_DATA[table] || []).slice(0, limit);
  const orderBy = o.orderBy === undefined ? 'created_at' : o.orderBy;
  if (orderBy) {
    const first = await sb.from(table).select('*').order(orderBy, { ascending: false, nullsFirst: false }).limit(limit);
    if (!first.error) return first.data || [];
  }
  const second = await sb.from(table).select('*').limit(limit);
  if (second.error) throw second.error;
  return second.data || [];
}

async function load(table, opts) {
  const o = opts || {};
  const cached = state.cache[table];
  if (cached && !o.force && Date.now() - cached.at < CONFIG.cacheMs) {
    state.schema[table] = state.schema[table] || buildSchema(cached.rows);
    return cached.rows;
  }
  const rows = (await fetchRows(table, o)) || [];
  const schema = buildSchema(rows);
  if (schema.date && rows.length > 1) {
    rows.sort((a, b) => {
      const da = toDate(a[schema.date]);
      const db = toDate(b[schema.date]);
      return (db ? db.getTime() : 0) - (da ? da.getTime() : 0);
    });
  }
  state.cache[table] = { rows, at: Date.now() };
  state.schema[table] = schema;
  return rows;
}

const settle = (p) => p.then((value) => ({ ok: true, value })).catch((error) => ({ ok: false, error }));

/* =========================================================================
   공통 UI 조각
   ========================================================================= */
function skeletonList(n) {
  let html = '<div class="skel-tiles">';
  for (let i = 0; i < 4; i += 1) html += '<div class="skel skel-tile"></div>';
  html += '</div>';
  for (let i = 0; i < (n || 3); i += 1) html += '<div class="skel skel-row"></div>';
  return html;
}

function emptyHTML(text, hint) {
  return `<div class="empty">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20.25 7.5l-.625 10.632a2.25 2.25 0 0 1-2.247 2.118H6.622a2.25 2.25 0 0 1-2.247-2.118L3.75 7.5M10 11.25h4"/></svg>
    <div>${esc(text || '표시할 항목이 없습니다')}</div>
    ${hint ? `<div class="muted" style="font-size:12px">${esc(hint)}</div>` : ''}
  </div>`;
}

function errorHTML(err, context) {
  const msg = (err && (err.message || err.error_description)) || String(err || '알 수 없는 오류');
  let hint = '';
  if (/permission denied|row-level security|rls|not authorized|jwt/i.test(msg)) hint = '로그인 세션 또는 테이블 접근 권한(RLS)을 확인해 주세요.';
  else if (/does not exist|schema cache|relation|column/i.test(msg)) hint = 'Supabase 테이블 구성이 예상과 다릅니다.';
  else if (/failed to fetch|network/i.test(msg)) hint = '네트워크 연결을 확인해 주세요.';
  return `<div class="card error-card">
    <div class="error-title">데이터를 불러오지 못했습니다</div>
    ${context ? `<p>${esc(context)}</p>` : ''}
    <p class="error-msg">${esc(msg)}</p>
    ${hint ? `<p class="muted">${esc(hint)}</p>` : ''}
    <button type="button" class="btn-ghost" data-retry>다시 시도</button>
  </div>`;
}

function toast(message, isError) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('is-error', !!isError);
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 2800);
}

const initials = (text) => {
  const s = String(text || '').trim();
  if (!s) return '·';
  return esc(s.slice(0, 1));
};

/* =========================================================================
   홈(요약)
   ========================================================================= */
async function renderHome(force) {
  const view = document.getElementById('view');
  if (!state.cache.products && !state.cache.orders) view.innerHTML = skeletonList(3);

  const [countsRes, pRes, oRes, sRes, ptRes, mRes] = await Promise.all([
    Promise.all(['products', 'orders', 'slips', 'partners'].map((t) => settle(countRows(t)).then((r) => [t, r]))),
    settle(load('products', { force })),
    settle(load('orders', { force })),
    settle(load('slips', { force })),
    settle(load('partners', { force })),
    settle(load('stock_moves', { force })),
  ]);

  const counts = {};
  countsRes.forEach(([t, r]) => { counts[t] = r.ok ? r.value : null; });

  const products = pRes.ok ? pRes.value : [];
  const orders = oRes.ok ? oRes.value : [];
  const slips = sRes.ok ? sRes.value : [];
  const partners = ptRes.ok ? ptRes.value : [];
  const moves = mRes.ok ? mRes.value : [];

  state.rows.products = products;
  state.rows.orders = orders;
  state.rows.slips = slips;
  state.rows.partners = partners;
  state.rows.stock_moves = moves;

  const pSchema = schemaOf('products');
  const totalQty = pSchema.qty ? products.reduce((a, r) => a + (num(r[pSchema.qty]) || 0), 0) : null;
  const totalValue = pSchema.qty && pSchema.price
    ? products.reduce((a, r) => a + (num(r[pSchema.qty]) || 0) * (num(r[pSchema.price]) || 0), 0)
    : null;
  const lowStock = pSchema.qty
    ? products.filter((r) => { const q = num(r[pSchema.qty]); return q !== null && q <= 5; }).length
    : null;

  const tiles = [
    { tab: 'products', label: '상품', value: counts.products, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.25 7.5l-.625 10.632a2.25 2.25 0 0 1-2.247 2.118H6.622a2.25 2.25 0 0 1-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z"/></svg>' },
    { tab: 'orders', label: '주문', value: counts.orders, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15.75 10.5V6a3.75 3.75 0 1 0-7.5 0v4.5m11.356-1.993 1.263 12c.07.665-.45 1.243-1.119 1.243H4.25a1.125 1.125 0 0 1-1.12-1.243l1.264-12A1.125 1.125 0 0 1 5.513 7.5h12.974c.576 0 1.059.435 1.119 1.007z"/></svg>' },
    { tab: 'docs', label: '전표', value: counts.slips, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9z"/></svg>' },
    { tab: 'docs', label: '거래처', value: counts.partners, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15 19.5v-1.875A3.375 3.375 0 0 0 11.625 14.25h-4.5A3.375 3.375 0 0 0 3.75 17.625V19.5M9.375 7.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm11.25 12v-1.875a3.375 3.375 0 0 0-2.531-3.25M15.75 4.86a3 3 0 0 1 0 5.28"/></svg>' },
  ];

  const tilesHTML = tiles.map((t) => `
    <button type="button" class="tile" data-goto="${t.tab}">
      <span class="tile-label">${t.icon}${esc(t.label)}</span>
      <span class="tile-value">${t.value === null ? '—' : nf.format(t.value)}<span class="unit">건</span></span>
    </button>`).join('');

  const stockCard = (totalQty !== null || totalValue !== null) ? `
    <div class="card">
      <div class="section-head" style="margin:0 0 6px"><h2>재고 현황</h2><span class="count">최근 ${products.length}건 기준</span></div>
      ${totalQty !== null ? `<div class="stat-row"><span class="k">총 재고 수량</span><span class="v">${nf.format(totalQty)}</span></div>` : ''}
      ${totalValue !== null ? `<div class="stat-row"><span class="k">재고 평가액</span><span class="v">${fmtCompactMoney(totalValue)}</span></div>` : ''}
      ${lowStock !== null ? `<div class="stat-row"><span class="k">재고 부족(5개 이하)</span><span class="v" style="color:${lowStock > 0 ? 'var(--warn)' : 'inherit'}">${nf.format(lowStock)}건</span></div>` : ''}
    </div>` : '';

  const recentOrders = orders.slice(0, 5);
  const recentMoves = moves.slice(0, 5);

  const firstErr = [pRes, oRes, sRes, ptRes].find((r) => !r.ok);
  const errBlock = firstErr ? errorHTML(firstErr.error, '요약 데이터를 불러오는 중 문제가 발생했습니다.') : '';

  view.innerHTML = `
    ${errBlock}
    <div class="tiles">${tilesHTML}</div>
    ${stockCard}
    <div class="section-head"><h2>최근 주문</h2><span class="count">${recentOrders.length ? timeAgo(recentOrders[0][schemaOf('orders').date]) : ''}</span></div>
    <div class="list">${recentOrders.length ? recentOrders.map((r, i) => orderCardHTML(r, schemaOf('orders'), i)).join('') : emptyHTML('아직 주문이 없습니다')}</div>
    <div class="section-head"><h2>최근 입출고</h2><span class="count">${recentMoves.length ? timeAgo(recentMoves[0][schemaOf('stock_moves').date]) : ''}</span></div>
    <div class="list">${recentMoves.length ? recentMoves.map((r, i) => moveCardHTML(r, schemaOf('stock_moves'), i)).join('') : emptyHTML('아직 입출고 기록이 없습니다')}</div>
    <p class="note">마지막 업데이트 ${new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} · 최근 ${CONFIG.rowLimit}건 기준</p>
  `;
}

/* =========================================================================
   상품·재고
   ========================================================================= */
function stockChip(qty, key) {
  if (qty === null) return '';
  const label = /stock|재고/i.test(String(key)) ? '재고' : '수량';
  const tone = qty <= 0 ? 'chip-danger' : qty <= 5 ? 'chip-warn' : 'chip-ok';
  return `<span class="chip ${tone}">${label} ${nf.format(qty)}</span>`;
}

function productCardHTML(row, s, idx) {
  const title = val(row, s.title) || val(row, s.code) || `상품 #${idx + 1}`;
  const code = s.code && s.code !== s.title ? val(row, s.code) : '';
  const price = s.price ? num(row[s.price]) : null;
  const qty = s.qty ? num(row[s.qty]) : null;
  const status = val(row, s.status);
  const image = s.image && isUrlLike(row[s.image]) ? row[s.image] : '';
  const date = s.date ? val(row, s.date) : null;

  return `<button type="button" class="item-card" data-detail="products" data-idx="${idx}">
    <span class="thumb">${image ? `<img src="${esc(image)}" alt="" loading="lazy" />` : initials(title)}</span>
    <span class="item-body">
      <span class="item-title"><span>${esc(title)}</span>${badge(status, toneFor(status))}</span>
      <span class="item-sub">
        ${code ? `<span>${esc(code)}</span>` : ''}
        ${qty !== null ? stockChip(qty, s.qty) : ''}
        ${date ? `<span>${esc(fmtDate(date, { time: false }))}</span>` : ''}
      </span>
    </span>
    <span class="item-meta">
      ${price !== null ? `<span class="item-amount">${fmtMoney(price)}</span>` : chevron}
    </span>
  </button>`;
}

function moveCardHTML(row, s, idx) {
  const title = val(row, s.title) || val(row, s.code) || '입출고';
  const kind = val(row, s.kind) || '';
  const qty = s.qty ? num(row[s.qty]) : null;
  const date = s.date ? val(row, s.date) : null;
  const memo = s.memo ? val(row, s.memo) : '';
  const isIn = /입고|매입|\bin\b|stock_in|purchase/i.test(String(kind));
  const isOut = !isIn && /출고|판매|\bout\b|stock_out|sale/i.test(String(kind));
  const tone = isIn ? 'chip-ok' : isOut ? 'chip-accent' : '';
  const sign = isIn ? '+' : isOut ? '−' : '';

  return `<button type="button" class="item-card" data-detail="stock_moves" data-idx="${idx}">
    <span class="thumb">${isIn ? '↓' : isOut ? '↑' : '↕'}</span>
    <span class="item-body">
      <span class="item-title"><span>${esc(title)}</span>${kind ? `<span class="chip ${tone}">${esc(kind)}</span>` : ''}</span>
      <span class="item-sub">${date ? `<span>${esc(fmtDate(date))}</span>` : ''}${memo ? `<span>· ${esc(String(memo).slice(0, 40))}</span>` : ''}</span>
    </span>
    ${qty !== null ? `<span class="item-meta"><span class="item-amount">${sign}${nf.format(qty)}</span></span>` : ''}
  </button>`;
}

function segHTML(kind) {
  const active = kind === 'products' ? state.productsSegment : state.docsSegment;
  const opts = kind === 'products' ? [['list', '상품'], ['moves', '입출고']] : [['slips', '전표'], ['partners', '거래처']];
  return `<div class="seg" data-seg="${kind}">${opts.map(([v, l]) =>
    `<button type="button" data-seg-value="${v}" class="${active === v ? 'is-active' : ''}">${l}</button>`).join('')}</div>`;
}

function filterRows(rows, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) => Object.values(r).some((v) => {
    if (v === null || v === undefined) return false;
    if (typeof v === 'object') return false;
    return String(v).toLowerCase().includes(q);
  }));
}

function productListHTML(rows) {
  if (!rows.length) return emptyHTML(state.query ? '검색 결과가 없습니다' : '등록된 상품이 없습니다');
  const s = schemaOf('products');
  return rows.map((r) => productCardHTML(r, s, state.rows.products.indexOf(r))).join('');
}

async function renderProducts(force) {
  const view = document.getElementById('view');
  if (!state.cache.products) view.innerHTML = skeletonList(4);

  const [pRes, mRes, cRes] = await Promise.all([
    settle(load('products', { force })),
    settle(load('stock_moves', { force })),
    settle(countRows('products')),
  ]);

  const products = pRes.ok ? pRes.value : [];
  const moves = mRes.ok ? mRes.value : [];
  state.rows.products = products;
  state.rows.stock_moves = moves;

  const body = state.productsSegment === 'list'
    ? `<div class="search">
         <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/></svg>
         <input id="product-search" type="search" placeholder="상품명 · 코드 검색" value="${esc(state.query)}" enterkeyhint="search" />
       </div>
       <div id="product-list" class="list">${productListHTML(filterRows(products, state.query))}</div>
       <p class="note">${cRes.ok && cRes.value !== null ? `전체 ${nf.format(cRes.value)}건 · ` : ''}최근 ${products.length}건 표시</p>`
    : `<div class="list">${moves.length ? moves.map((r, i) => moveCardHTML(r, schemaOf('stock_moves'), i)).join('') : emptyHTML('아직 입출고 기록이 없습니다')}</div>
       <p class="note">최근 ${moves.length}건 표시</p>`;

  view.innerHTML = `
    ${segHTML('products')}
    ${pRes.ok ? '' : errorHTML(pRes.error, 'products 테이블을 읽지 못했습니다')}
    ${body}
  `;

  const input = document.getElementById('product-search');
  if (input) {
    input.addEventListener('input', () => {
      state.query = input.value;
      const list = document.getElementById('product-list');
      if (list) list.innerHTML = productListHTML(filterRows(state.rows.products, state.query));
    });
  }
}

/* =========================================================================
   주문
   ========================================================================= */
function orderCardHTML(row, s, idx) {
  const title = val(row, s.partner) || val(row, s.title) || val(row, s.code) || `주문 #${idx + 1}`;
  const code = s.code && val(row, s.code) && s.code !== s.partner ? val(row, s.code) : '';
  const amount = s.amount ? num(row[s.amount]) : null;
  const status = val(row, s.status);
  const date = s.date ? val(row, s.date) : null;

  return `<button type="button" class="item-card" data-detail="orders" data-idx="${idx}">
    <span class="thumb">${initials(title)}</span>
    <span class="item-body">
      <span class="item-title"><span>${esc(title)}</span>${badge(status, toneFor(status))}</span>
      <span class="item-sub">${code ? `<span>${esc(code)}</span>` : ''}${date ? `<span>${esc(fmtDate(date))}</span>` : ''}</span>
    </span>
    <span class="item-meta">
      ${amount !== null ? `<span class="item-amount">${fmtMoney(amount)}</span>` : chevron}
      ${date ? `<span class="item-date">${esc(timeAgo(date))}</span>` : ''}
    </span>
  </button>`;
}

async function renderOrders(force) {
  const view = document.getElementById('view');
  if (!state.cache.orders) view.innerHTML = skeletonList(4);

  const [oRes, iRes, cRes] = await Promise.all([
    settle(load('orders', { force })),
    settle(load('order_items', { force })),
    settle(countRows('orders')),
  ]);

  const orders = oRes.ok ? oRes.value : [];
  const items = iRes.ok ? iRes.value : [];
  state.rows.orders = orders;
  state.rows.order_items = items;

  const s = schemaOf('orders');
  const is = schemaOf('order_items');
  const fk = detectKey(is.keys, ['order_id', 'order_no', 'order'], items);

  const totals = {};
  if (fk) {
    items.forEach((it) => {
      const k = it[fk];
      if (k === null || k === undefined) return;
      if (!totals[k]) totals[k] = { count: 0, amount: 0 };
      totals[k].count += 1;
      totals[k].amount += (num(is.amount ? it[is.amount] : null) || 0);
    });
  }

  const cards = orders.map((row, idx) => {
    const id = s.id ? row[s.id] : null;
    const t = id !== null && totals[id] ? totals[id] : null;
    const base = orderCardHTML(row, s, idx);
    if (!t) return base;
    const extra = `<span class="chip">품목 ${t.count}개</span>`;
    return base.replace('<span class="item-sub">', `<span class="item-sub">${extra}`);
  }).join('');

  view.innerHTML = `
    ${oRes.ok ? '' : errorHTML(oRes.error, 'orders 테이블을 읽지 못했습니다')}
    <div class="list">${cards || emptyHTML('아직 주문이 없습니다')}</div>
    <p class="note">${cRes.ok && cRes.value !== null ? `전체 ${nf.format(cRes.value)}건 · ` : ''}최근 ${orders.length}건 표시</p>
  `;
}

/* =========================================================================
   전표·거래처
   ========================================================================= */
function slipCardHTML(row, s, idx) {
  const partner = val(row, s.partner) || val(row, s.title) || `전표 #${idx + 1}`;
  const code = s.code ? val(row, s.code) : '';
  const kind = val(row, s.kind);
  const amount = s.amount ? num(row[s.amount]) : null;
  const status = val(row, s.status);
  const date = s.date ? val(row, s.date) : null;
  const kindTone = /매입|purchase|in/i.test(String(kind)) ? 'chip-warn' : /판매|sale|out/i.test(String(kind)) ? 'chip-accent' : '';

  return `<button type="button" class="item-card" data-detail="slips" data-idx="${idx}">
    <span class="thumb">${esc(String(kind || '전').slice(0, 1))}</span>
    <span class="item-body">
      <span class="item-title"><span>${esc(partner)}</span>${kind ? `<span class="chip ${kindTone}">${esc(kind)}</span>` : ''}${badge(status, toneFor(status))}</span>
      <span class="item-sub">${code ? `<span>${esc(code)}</span>` : ''}${date ? `<span>${esc(fmtDate(date))}</span>` : ''}</span>
    </span>
    <span class="item-meta">${amount !== null ? `<span class="item-amount">${fmtMoney(amount)}</span>` : chevron}</span>
  </button>`;
}

function partnerCardHTML(row, s, idx) {
  const name = val(row, s.title) || `거래처 #${idx + 1}`;
  const phone = s.phone ? val(row, s.phone) : '';
  const email = s.email ? val(row, s.email) : '';
  const address = s.address ? val(row, s.address) : '';
  const memo = s.memo ? val(row, s.memo) : '';

  return `<button type="button" class="item-card" data-detail="partners" data-idx="${idx}">
    <span class="thumb">${initials(name)}</span>
    <span class="item-body">
      <span class="item-title"><span>${esc(name)}</span></span>
      <span class="item-sub">
        ${phone ? `<span>${esc(phone)}</span>` : ''}
        ${email ? `<span>${esc(email)}</span>` : ''}
        ${!phone && !email && address ? `<span>${esc(String(address).slice(0, 30))}</span>` : ''}
        ${memo ? `<span>· ${esc(String(memo).slice(0, 24))}</span>` : ''}
      </span>
    </span>
    ${chevron}
  </button>`;
}

async function renderDocs(force) {
  const view = document.getElementById('view');
  if (!state.cache.slips) view.innerHTML = skeletonList(4);

  const [sRes, pRes, scRes, pcRes] = await Promise.all([
    settle(load('slips', { force })),
    settle(load('partners', { force })),
    settle(countRows('slips')),
    settle(countRows('partners')),
  ]);

  const slips = sRes.ok ? sRes.value : [];
  const partners = pRes.ok ? pRes.value : [];
  state.rows.slips = slips;
  state.rows.partners = partners;

  const body = state.docsSegment === 'slips'
    ? `<div class="list">${slips.length ? slips.map((r, i) => slipCardHTML(r, schemaOf('slips'), i)).join('') : emptyHTML('아직 전표가 없습니다')}</div>
       <p class="note">${scRes.ok && scRes.value !== null ? `전체 ${nf.format(scRes.value)}건 · ` : ''}최근 ${slips.length}건 표시</p>`
    : `<div class="list">${partners.length ? partners.map((r, i) => partnerCardHTML(r, schemaOf('partners'), i)).join('') : emptyHTML('등록된 거래처가 없습니다')}</div>
       <p class="note">${pcRes.ok && pcRes.value !== null ? `전체 ${nf.format(pcRes.value)}건 · ` : ''}최근 ${partners.length}건 표시</p>`;

  const failed = state.docsSegment === 'slips' ? sRes : pRes;
  const label = state.docsSegment === 'slips' ? 'slips 테이블을 읽지 못했습니다' : 'partners 테이블을 읽지 못했습니다';

  view.innerHTML = `${segHTML('docs')}${failed.ok ? '' : errorHTML(failed.error, label)}${body}`;
}

/* =========================================================================
   상세 시트
   ========================================================================= */
const DETAIL_ORDER = ['title', 'code', 'partner', 'kind', 'status', 'qty', 'price', 'amount', 'date', 'memo'];

function fieldValueHTML(key, v) {
  if (!nonEmpty(v)) return '<span class="muted">—</span>';
  if (typeof v === 'boolean') return v ? '예' : '아니요';
  if (typeof v === 'object') return `<code class="mono">${esc(JSON.stringify(v))}</code>`;
  if (HINTS.image.includes(norm(key)) && isUrlLike(v)) return `<img class="detail-img" src="${esc(v)}" alt="" loading="lazy" />`;
  if (HINTS.date.includes(norm(key)) || /_at$|date|일자|날짜/.test(norm(key))) {
    const d = toDate(v);
    if (d) return esc(`${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
  }
  if (HINTS.amount.includes(norm(key)) || HINTS.price.includes(norm(key))) {
    const n = num(v);
    if (n !== null) return esc(fmtMoney(n));
  }
  return esc(String(v));
}

function relatedConfig(table, schema) {
  if (table === 'orders') return { table: 'order_items', fkCandidates: ['order_id', 'order_no', 'order'], title: '주문 품목' };
  if (table === 'slips') return { table: 'slip_items', fkCandidates: ['slip_id', 'slip_no', 'slip'], title: '전표 품목' };
  if (table === 'products') return { table: 'stock_moves', fkCandidates: ['product_id', 'product_code', 'sku', 'product'], title: '최근 입출고' };
  return null;
}

async function fetchRelated(table, row) {
  const conf = relatedConfig(table, schemaOf(table));
  if (!conf) return { title: '', rows: [], schema: null };
  const s = schemaOf(table);
  const parentId = s.id ? row[s.id] : null;
  if (parentId === null || parentId === undefined) return { title: conf.title, rows: [], schema: null };

  // 연결 품목은 개수 상한 없이 전부 표시해야 하므로, 목록 캐시(기본 상한) 대신 넉넉한 상한으로 직접 조회한다.
  const rows = DEMO ? (DEMO_DATA[conf.table] || []) : await fetchRows(conf.table, { limit: CONFIG.rowLimit * 5 });
  const childSchema = rows.length ? buildSchema(rows) : schemaOf(conf.table);
  const fk = detectKey(childSchema.keys || Object.keys(rows[0] || {}), conf.fkCandidates, rows);
  if (!fk) return { title: conf.title, rows: [], schema: childSchema };
  const matched = rows.filter((r) => String(r[fk]) === String(parentId));
  return { title: conf.title, rows: matched, schema: childSchema };
}

function relatedRowsHTML(rel) {
  if (!rel.rows.length) return `<div class="sheet-section-title">${esc(rel.title)}</div><p class="muted" style="font-size:13px">연결된 항목이 없습니다.</p>`;
  const s = rel.schema || {};
  return `<div class="sheet-section-title">${esc(rel.title)} · ${rel.rows.length}건</div>
    ${rel.rows.map((r) => {
      const name = val(r, s.title) || val(r, s.code) || '항목';
      const qty = s.qty ? num(r[s.qty]) : null;
      const amount = s.amount ? num(r[s.amount]) : null;
      const date = s.date ? val(r, s.date) : null;
      return `<div class="mini-row">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(name)}${qty !== null ? ` <span class="muted">× ${nf.format(qty)}</span>` : ''}</span>
        <span style="flex:none;font-weight:650">${amount !== null ? fmtMoney(amount) : date ? esc(fmtDate(date)) : ''}</span>
      </div>`;
    }).join('')}`;
}

async function openDetail(table, idx) {
  const rows = state.rows[table] || [];
  const row = rows[idx];
  if (!row) return;
  const s = schemaOf(table);
  const sheet = document.getElementById('sheet');
  const body = document.getElementById('sheet-body');

  const title = val(row, s.title) || val(row, s.partner) || val(row, s.code) || '상세';
  const subtitleParts = [];
  if (s.code && val(row, s.code) && s.code !== s.title) subtitleParts.push(val(row, s.code));
  if (s.date && val(row, s.date)) subtitleParts.push(fmtDate(val(row, s.date)));
  const status = val(row, s.status);

  const used = new Set(DETAIL_ORDER.map((k) => s[k]).filter(Boolean));
  const rest = (s.keys || []).filter((k) => !used.has(k) && k !== s.id);
  const ordered = [];
  DETAIL_ORDER.forEach((role) => {
    const k = s[role];
    if (k && (s.keys || []).includes(k) && !ordered.includes(k)) ordered.push(k);
  });
  const allKeys = ordered.concat(rest.filter((k) => !ordered.includes(k)));
  if (s.id && (s.keys || []).includes(s.id)) allKeys.push(s.id);

  body.innerHTML = `
    <div class="sheet-head">
      <div>
        <h2>${esc(title)}</h2>
        <p>${esc(subtitleParts.join(' · '))}</p>
      </div>
      <button type="button" class="sheet-close" data-close="sheet" aria-label="닫기">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
      </button>
    </div>
    ${status ? `<div style="margin-bottom:10px">${badge(status, toneFor(status))}</div>` : ''}
    <dl class="kv">
      ${allKeys.map((k) => `<div class="kv-row"><dt>${esc(labelFor(k))}</dt><dd>${fieldValueHTML(k, row[k])}</dd></div>`).join('')}
    </dl>
    <div id="sheet-related"><div class="sheet-section-title">불러오는 중…</div></div>
  `;

  sheet.hidden = false;
  document.body.style.overflow = 'hidden';

  const relBox = document.getElementById('sheet-related');
  const conf = relatedConfig(table, s);
  if (relBox && conf) {
    try {
      const rel = await fetchRelated(table, row);
      relBox.innerHTML = relatedRowsHTML(rel);
    } catch (err) {
      relBox.innerHTML = `<div class="sheet-section-title">${esc(conf.title)}</div><p class="muted" style="font-size:13px">${esc(err.message || '관련 항목을 불러오지 못했습니다')}</p>`;
    }
  } else if (relBox) {
    relBox.innerHTML = '';
  }
}

function closeSheet() {
  const sheet = document.getElementById('sheet');
  if (!sheet) return;
  sheet.hidden = true;
  document.body.style.overflow = '';
}

/* =========================================================================
   탭 전환 / 새로고침
   ========================================================================= */
const RENDERERS = {
  home: renderHome,
  products: renderProducts,
  orders: renderOrders,
  docs: renderDocs,
};

function switchTab(tab, force) {
  if (!TAB_META[tab]) return;
  state.tab = tab;
  const meta = TAB_META[tab];
  document.getElementById('page-title').textContent = meta.title;
  document.getElementById('page-sub').textContent = state.demo ? '미리보기 모드' : meta.sub;

  document.querySelectorAll('.tab').forEach((btn) => {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  window.scrollTo(0, 0);
  const run = RENDERERS[tab];
  if (run) run(force).catch((err) => {
    const view = document.getElementById('view');
    view.innerHTML = errorHTML(err, '화면을 그리는 중 문제가 발생했습니다');
  });
}

async function refresh() {
  const btn = document.getElementById('refresh-btn');
  btn.classList.add('is-busy');
  state.cache = {};
  state.counts = {};
  state.countsAt = 0;
  try {
    await switchTab(state.tab, true);
    toast('새로고침 완료');
  } catch (err) {
    toast(err.message || '새로고침 실패', true);
  } finally {
    btn.classList.remove('is-busy');
  }
}

/* =========================================================================
   로그인
   ========================================================================= */
function authErrorMessage(err) {
  const m = String((err && err.message) || '').toLowerCase();
  if (m.includes('invalid login credentials')) return '이메일 또는 비밀번호가 올바르지 않습니다.';
  if (m.includes('email not confirmed')) return '이메일 인증이 아직 완료되지 않았습니다. 받은 메일의 인증 링크를 눌러주세요.';
  if (m.includes('rate limit') || m.includes('too many')) return '시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.';
  if (m.includes('failed to fetch') || m.includes('network')) return '네트워크 연결을 확인해 주세요.';
  return (err && err.message) || '로그인에 실패했습니다.';
}

function showLogin() {
  document.getElementById('boot').hidden = true;
  document.getElementById('app-view').hidden = true;
  document.getElementById('login-view').hidden = false;
}

function showApp(session) {
  state.session = session;
  document.getElementById('boot').hidden = true;
  document.getElementById('login-view').hidden = true;
  document.getElementById('app-view').hidden = false;
  switchTab('home');
}

function bindLogin() {
  const form = document.getElementById('login-form');
  const errEl = document.getElementById('login-error');
  const btn = document.getElementById('login-btn');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    const email = document.getElementById('email').value.trim();
    const password = document.getElementById('password').value;
    if (!email || !password) {
      errEl.textContent = '이메일과 비밀번호를 입력해 주세요.';
      errEl.hidden = false;
      return;
    }
    btn.disabled = true;
    btn.textContent = '로그인 중…';
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    btn.disabled = false;
    btn.textContent = '로그인';
    if (error) {
      errEl.textContent = authErrorMessage(error);
      errEl.hidden = false;
      return;
    }
    document.getElementById('password').value = '';
    showApp(data.session);
  });

  document.getElementById('reset-btn').addEventListener('click', async () => {
    const email = document.getElementById('email').value.trim();
    if (!email) {
      errEl.textContent = '먼저 가입한 이메일을 입력해 주세요.';
      errEl.hidden = false;
      return;
    }
    const { error } = await sb.auth.resetPasswordForEmail(email, {
      redirectTo: location.origin + location.pathname,
    });
    if (error) {
      errEl.textContent = authErrorMessage(error);
      errEl.hidden = false;
    } else {
      errEl.hidden = true;
      toast('비밀번호 재설정 메일을 보냈습니다.');
    }
  });
}

/* =========================================================================
   부트스트랩
   ========================================================================= */
function bindAppChrome() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.getElementById('refresh-btn').addEventListener('click', refresh);
  document.getElementById('logout-btn').addEventListener('click', async () => {
    if (!sb) return;
    await sb.auth.signOut();
    state.cache = {};
    state.counts = {};
    state.rows = {};
    showLogin();
    toast('로그아웃했습니다.');
  });

  document.getElementById('view').addEventListener('click', (e) => {
    const segBtn = e.target.closest('[data-seg-value]');
    if (segBtn) {
      const wrap = segBtn.closest('[data-seg]');
      const kind = wrap && wrap.dataset.seg;
      if (kind === 'products') state.productsSegment = segBtn.dataset.segValue;
      else state.docsSegment = segBtn.dataset.segValue;
      switchTab(state.tab);
      return;
    }
    const goto = e.target.closest('[data-goto]');
    if (goto) { switchTab(goto.dataset.goto); return; }

    const retry = e.target.closest('[data-retry]');
    if (retry) { refresh(); return; }

    const detail = e.target.closest('[data-detail]');
    if (detail) {
      openDetail(detail.dataset.detail, Number(detail.dataset.idx));
    }
  });

  document.getElementById('sheet').addEventListener('click', (e) => {
    if (e.target.closest('[data-close="sheet"]')) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
  });
}

async function boot() {
  bindAppChrome();

  if (DEMO) {
    document.getElementById('boot').hidden = true;
    showApp({ user: { email: 'preview@ynull.studio' } });
    return;
  }

  if (!window.supabase || !window.supabase.createClient) {
    document.getElementById('boot').hidden = true;
    document.getElementById('login-view').hidden = false;
    const el = document.getElementById('sdk-error');
    el.textContent = 'Supabase 라이브러리를 불러오지 못했습니다. 네트워크 연결을 확인한 뒤 새로고침해 주세요.';
    el.hidden = false;
    return;
  }

  sb = window.supabase.createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });

  bindLogin();

  const { data } = await sb.auth.getSession();
  if (data && data.session) {
    showApp(data.session);
  } else {
    showLogin();
  }

  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT') {
      state.session = null;
      showLogin();
    } else if (session && !state.session) {
      showApp(session);
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  boot().catch((err) => {
    document.getElementById('boot').hidden = true;
    document.getElementById('login-view').hidden = false;
    const el = document.getElementById('sdk-error');
    el.textContent = err.message || '앱을 시작하지 못했습니다.';
    el.hidden = false;
  });
});

/* 서비스 워커 (PWA 오프라인 셸) */
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
