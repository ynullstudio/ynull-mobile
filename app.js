'use strict';

/* =========================================================================
   Y.POS · 와이널 모바일 ERP — app.js
   순수 HTML/CSS/JS + Supabase JS v2 (CDN). 빌드 도구 없음.

   · 실제 DB 스키마(2026-11 확인)에 맞춰 컬럼을 명시적으로 씁니다.
     partners(id,name,kind,phone,memo) · products(id,code,name,color,size,price,cost,stock)
     orders(id,date,time,partner_id,memo) · order_items(id,order_id,product_id,code,name,color,size,qty,price,shipped,closed)
     slips(id,date,time,partner_id,kind,memo,total,payment,discount,vat,created_by,src)
     slip_items(id,slip_id,product_id,code,name,color,size,qty,price,amount,order_item_id)
     stock_moves(id,date,time,product_id,code,name,color,size,qty,memo)
     defect_holds(보류함 — 사용자가 1회 생성)
   · 숫자 ID 대신 거래처명·품번·색상·사이즈를 보여 주는 것이 목적입니다.
   ========================================================================= */

const CONFIG = {
  supabaseUrl: 'https://hledgxnadxsgthuomokr.supabase.co',
  supabaseKey: 'sb_publishable_KB--zL1UGWmhct3WM5dgfA_9d-qMGVW',
  pageSize: 1000,
  ttl: 60 * 1000,
  slipLimit: 300,
};

const TAB_META = {
  home: { title: '요약', sub: '오늘의 현황' },
  products: { title: '상품·재고', sub: '품번 · 색상 · 사이즈 · 재고' },
  orders: { title: '주문·미송', sub: '미송 수량 수정 · 보류 전환' },
  docs: { title: '전표·거래처', sub: '전표와 거래처' },
  holds: { title: '보류', sub: '불량 반품 보류함' },
};

const REASONS = ['원단 불량', '봉제 불량', '오염', '기타', '미송 보류'];

const HOLDS_SQL = `-- 와이포스 보류함: Supabase SQL Editor에 1회 붙여넣고 실행하세요.
create table if not exists public.defect_holds (
  id              bigserial primary key,
  partner_id      bigint,
  product_id      bigint,
  order_item_id   bigint,
  qty             integer not null default 1,
  unit_price      numeric not null default 0,
  reason          text not null default '기타',
  memo            text default '',
  status          text not null default 'pending',
  hold_date       date not null default current_date,
  confirmed_slip_id bigint,
  created_at      timestamptz not null default now(),
  resolved_at     timestamptz
);

create index if not exists defect_holds_status_idx
  on public.defect_holds (status, hold_date desc);

alter table public.defect_holds enable row level security;

drop policy if exists "defect_holds authenticated" on public.defect_holds;
create policy "defect_holds authenticated"
  on public.defect_holds for all to authenticated
  using (true) with check (true);

grant select, insert, update, delete on public.defect_holds to authenticated;
grant usage, select on sequence public.defect_holds_id_seq to authenticated;

notify pgrst, 'reload schema';`;

const state = {
  session: null,
  tab: 'home',
  productsSegment: 'list',
  docsSegment: 'slips',
  query: { products: '', slips: '', partners: '', orders: '' },
  data: {},
  holdsMissing: false,
  pendingHolds: 0,
  filter: { slipsPartner: 'all', ordersPartner: 'all', stock: 'all' },
};

let sb = null;

/* =========================================================================
   포매터
   ========================================================================= */
const nf = new Intl.NumberFormat('ko-KR');

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[,\s₩원]/g, ''));
  return Number.isFinite(n) ? n : null;
}

const n0 = (v) => nf.format(Math.round(num(v) || 0));

function won(v) {
  const n = num(v);
  if (n === null) return '—';
  const sign = n < 0 ? '-' : '';
  return sign + nf.format(Math.abs(Math.round(n))) + '원';
}

function wonShort(v) {
  const n = num(v);
  if (n === null) return '—';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 100000000) return sign + (abs / 100000000).toFixed(abs >= 1000000000 ? 0 : 1).replace(/\.0$/, '') + '억원';
  if (abs >= 10000) return sign + nf.format(Math.round(abs / 10000)) + '만원';
  return sign + nf.format(Math.round(abs)) + '원';
}

function parseDate(date, time) {
  if (!date) return null;
  const t = time && /^\d{2}:\d{2}/.test(time) ? time : '00:00:00';
  const d = new Date(`${date}T${t}`);
  return isNaN(d.getTime()) ? null : d;
}

function fmtDay(date) {
  const d = parseDate(date);
  if (!d) return esc(String(date || ''));
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`;
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

function fmtDateLabel(date, time) {
  const d = parseDate(date, time);
  if (!d) return esc(String(date || ''));
  const hh = d.getHours();
  const mm = d.getMinutes();
  const withTime = hh || mm;
  return fmtDay(date) + (withTime ? ` ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` : '');
}

function timeAgo(date, time) {
  const d = parseDate(date, time);
  if (!d) return '';
  const diff = Date.now() - d.getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}시간 전`;
  const day = Math.floor(hour / 24);
  if (day < 7) return `${day}일 전`;
  return fmtDay(date);
}

function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const nonEmpty = (v) => v !== null && v !== undefined && v !== '';
const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const timeNow = () => {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
};
const initials = (text) => {
  const s = String(text || '').trim();
  return esc(s ? s.slice(0, 1) : '·');
};
const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};
const byId = (rows) => {
  const m = new Map();
  (rows || []).forEach((r) => m.set(r.id, r));
  return m;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* =========================================================================
   데스크탑(재고매출관리.py)과 같은 규칙
   ========================================================================= */
/* 부가세 10%, 원 단위 반올림(반품이면 음수) — 데스크탑 calc_vat 와 같은 계산 */
function calcVat(amount) {
  const a = Math.round(Number(amount) || 0);
  const sign = a < 0 ? -1 : 1;
  return sign * Math.floor((Math.abs(a) * 10 + 50) / 100);
}

/* 거래처 부가세 적용 여부 (partners.vat, 비어 있으면 적용) */
function partnerVatOn(partner) {
  if (!partner || partner.vat === null || partner.vat === undefined || partner.vat === '') return true;
  if (typeof partner.vat === 'boolean') return partner.vat;
  return Number(partner.vat) !== 0;
}

/* 주문 줄의 남은 미송: 마감했거나 다 출고했으면 0 (데스크탑 order_lines 의 remain) */
function remainOf(it) {
  if (Number(it.closed) === 1 || it.closed === true) return 0;
  return Math.max(0, (num(it.qty) || 0) - (num(it.shipped) || 0));
}

/* 전표 '입력:' 이름 = 로그인한 사용자 */
function currentUserName() {
  const u = state.session && state.session.user;
  if (!u) return '모바일';
  const m = u.user_metadata || {};
  const name = m.name || m.full_name || m.display_name;
  if (nonEmpty(name)) return String(name).trim();
  return String(u.email || '모바일').split('@')[0];
}

/* 숫자 칸을 delta 만큼 올리기/내리기. 읽은 값이 그대로일 때만 쓰므로(compare-and-swap)
   데스크탑이나 다른 폰이 같은 상품을 동시에 고쳐도 숫자가 덮어써지지 않는다. */
async function bumpColumn(table, col, id, delta) {
  for (let i = 0; i < 6; i += 1) {
    const { data: rows, error } = await sb.from(table).select(`id,${col}`).eq('id', id).limit(1);
    if (error) throw error;
    if (!rows || !rows.length) throw new Error(`${table} #${id}를 찾지 못했습니다`);
    const cur = rows[0][col];
    const next = (num(cur) || 0) + delta;
    let q = sb.from(table).update({ [col]: next }).eq('id', id);
    q = cur === null || cur === undefined ? q.is(col, null) : q.eq(col, cur);
    const { data: upd, error: updErr } = await q.select('id');
    if (updErr) throw updErr;
    if (upd && upd.length) return next;
    await sleep(120 * (i + 1));
  }
  throw new Error('다른 기기에서 같은 항목을 고치는 중입니다. 잠시 후 다시 시도해 주세요.');
}

/* 판매 전표 저장 — 데스크탑 DB.save_slip 과 같은 동작:
   전표·품목을 넣고, 상품 재고를 (판매 −수량, 반품은 수량이 음수라 +) 맞추고,
   주문에서 출고한 줄(order_item_id)은 그 주문의 출고 수량(shipped)을 올린다.
   중간에 실패하면 이미 바꾼 재고·출고 수량과 전표를 되돌린다.
   items: { product_id, code, name, color, size, qty(부호 포함), price, order_item_id } */
/* DB 함수 ypos_save_sale_slip 이 아직 없을 때 (sql/ypos_save_sale_slip.sql 을 SQL Editor에서 1회 실행하면 생김) */
function isMissingFunction(err) {
  const code = String((err && err.code) || '');
  const m = String((err && err.message) || '').toLowerCase();
  return code === 'PGRST202' || code === '42883' || m.includes('could not find the function');
}

async function saveSaleSlip({ date, partnerId, memo, items, vat }) {
  const rows = items.map((it) => ({
    product_id: it.product_id || null,
    code: it.code === null || it.code === undefined ? '' : String(it.code),
    name: it.name || '',
    color: it.color || '',
    size: it.size || '',
    qty: Math.round(Number(it.qty) || 0),
    price: Math.round(Number(it.price) || 0),
    order_item_id: it.order_item_id || null,
  }));
  rows.forEach((r) => { r.amount = r.qty * r.price; });
  const total = rows.reduce((a, r) => a + r.amount, 0);

  const stock = new Map();
  const shipped = new Map();
  rows.forEach((r) => {
    if (r.product_id) stock.set(r.product_id, (stock.get(r.product_id) || 0) - r.qty);
    if (r.order_item_id) shipped.set(r.order_item_id, (shipped.get(r.order_item_id) || 0) + r.qty);
  });

  // 1순위: DB 함수 하나로 저장 (한 트랜잭션이라 중간에 끊겨도 일부만 저장되지 않음)
  if (state.rpcSlip !== false) {
    const { data: rpcId, error: rpcErr } = await sb.rpc('ypos_save_sale_slip', {
      p_date: date,
      p_partner_id: Number(partnerId),
      p_memo: memo || '',
      p_vat: vat,
      p_items: rows,
      p_time: timeNow(),
      p_created_by: currentUserName(),
    });
    if (!rpcErr) { state.rpcSlip = true; return { id: rpcId, total, vat }; }
    if (!isMissingFunction(rpcErr)) throw rpcErr;
    state.rpcSlip = false; // 아직 함수를 안 만든 DB → 아래 방식으로
  }

  // 2순위(함수가 없을 때): 단계별 저장 + 실패 시 되돌리기
  const { data: slip, error: slipErr } = await sb.from('slips').insert({
    date,
    time: timeNow(),
    partner_id: Number(partnerId),
    kind: '판매',
    memo: memo || '',
    total,
    payment: 0,
    discount: 0,
    vat,
    created_by: currentUserName(),
    src: '',
  }).select('id').single();
  if (slipErr) throw slipErr;

  const applied = [];
  try {
    const { error: itemErr } = await sb.from('slip_items').insert(rows.map((r) => ({ slip_id: slip.id, ...r })));
    if (itemErr) throw itemErr;
    for (const [pid, d] of stock) {
      if (!d) continue;
      await bumpColumn('products', 'stock', pid, d);
      applied.push(['products', 'stock', pid, d]);
    }
    for (const [oid, d] of shipped) {
      if (!d) continue;
      await bumpColumn('order_items', 'shipped', oid, d);
      applied.push(['order_items', 'shipped', oid, d]);
    }
  } catch (err) {
    const undoErrors = [];
    for (const [t, c, id, d] of applied.reverse()) {
      try { await bumpColumn(t, c, id, -d); } catch (e) { undoErrors.push(`${t} #${id}`); }
    }
    await sb.from('slip_items').delete().eq('slip_id', slip.id);
    await sb.from('slips').delete().eq('id', slip.id);
    const extra = undoErrors.length ? ` (되돌리지 못한 항목: ${undoErrors.join(', ')} — 데스크탑에서 확인해 주세요)` : '';
    throw new Error(`${err.message || '저장 실패'}${extra}`);
  }
  return { id: slip.id, total, vat };
}

/* =========================================================================
   Supabase 조회
   ========================================================================= */
async function fetchAll(table, build, opts) {
  const o = opts || {};
  const out = [];
  let from = 0;
  for (let guard = 0; guard < 30; guard += 1) {
    let query = build(sb.from(table));
    query = query.range(from, from + CONFIG.pageSize - 1);
    const { data, error } = await query;
    if (error) throw error;
    const rows = data || [];
    out.push(...rows);
    if (rows.length < CONFIG.pageSize) break;
    from += CONFIG.pageSize;
    if (o.max && out.length >= o.max) break;
  }
  return out;
}

const loaders = {
  partners: () => fetchAll('partners', (q) => q
    .select('id,name,kind,phone,phone2,bizno,address,memo,vat,opening')
    .order('id', { ascending: true })),

  products: () => fetchAll('products', (q) => q
    .select('id,code,name,color,size,price,cost,stock,category,dormant')
    .order('id', { ascending: true })),

  slips: () => fetchAll('slips', (q) => q
    .select('id,date,time,partner_id,kind,memo,total,payment,discount,vat,created_by,src')
    .order('date', { ascending: false })
    .order('time', { ascending: false })
    .order('id', { ascending: false }), { max: CONFIG.slipLimit }),

  slipIndex: () => fetchAll('slip_items', (q) => q
    .select('slip_id,qty,amount')
    .order('slip_id', { ascending: true })),

  orders: () => fetchAll('orders', (q) => q
    .select('id,date,time,partner_id,memo,created_by')
    .order('date', { ascending: false })
    .order('time', { ascending: false })
    .order('id', { ascending: false })),

  orderItems: () => fetchAll('order_items', (q) => q
    .select('id,order_id,product_id,code,name,color,size,qty,price,shipped,closed')
    .order('id', { ascending: true })),

  stockMoves: () => fetchAll('stock_moves', (q) => q
    .select('id,date,time,product_id,code,name,color,size,qty,memo,created_by')
    .order('date', { ascending: false })
    .order('time', { ascending: false })
    .order('id', { ascending: false }), { max: 200 }),

  holds: () => fetchAll('defect_holds', (q) => q
    .select('*')
    .order('created_at', { ascending: false }), { max: 500 }),
};

function data(key, force) {
  const entry = state.data[key];
  if (!force) {
    if (entry && entry.rows && Date.now() - entry.at < CONFIG.ttl) return Promise.resolve(entry.rows);
    if (entry && entry.promise) return entry.promise;
  }
  const p = loaders[key]().then(
    (rows) => {
      state.data[key] = { rows, at: Date.now() };
      return rows;
    },
    (err) => {
      if (state.data[key] && state.data[key].promise === p) state.data[key] = { rows: entry ? entry.rows : undefined, at: 0 };
      throw err;
    },
  );
  state.data[key] = { rows: entry ? entry.rows : undefined, at: entry ? entry.at : 0, promise: p };
  return p;
}

function forget(...keys) {
  keys.forEach((k) => { delete state.data[k]; });
}

async function countRows(table) {
  const { count, error } = await sb.from(table).select('*', { count: 'exact', head: true });
  if (error) throw error;
  return count || 0;
}

const settle = (p) => p.then((value) => ({ ok: true, value })).catch((error) => ({ ok: false, error }));

function isMissingTable(err) {
  const msg = String((err && (err.message || err.details)) || '');
  const code = String((err && err.code) || '');
  return code === 'PGRST205' || code === '42P01' || /could not find the table|does not exist|schema cache/i.test(msg);
}

/* =========================================================================
   공통 UI
   ========================================================================= */
function skeletonList(rows) {
  let html = '<div class="skel-tiles">';
  for (let i = 0; i < 4; i += 1) html += '<div class="skel skel-tile"></div>';
  html += '</div>';
  for (let i = 0; i < (rows || 3); i += 1) html += '<div class="skel skel-row"></div>';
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
  const msg = (err && (err.message || err.error_description || err.details)) || String(err || '알 수 없는 오류');
  let hint = '';
  if (/permission denied|row-level security|rls|not authorized|jwt|42501/i.test(msg)) hint = '로그인 세션 또는 테이블 접근 권한(RLS)을 확인해 주세요.';
  else if (/does not exist|schema cache|relation|column|PGRST/i.test(msg)) hint = 'Supabase 테이블 구성이 예상과 다릅니다.';
  else if (/failed to fetch|network|Load failed/i.test(msg)) hint = '네트워크 연결을 확인해 주세요.';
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
  toast._t = setTimeout(() => { el.hidden = true; }, 3200);
}

const chip = (text, tone) => (nonEmpty(text) ? `<span class="chip${tone ? ' ' + tone : ''}">${esc(text)}</span>` : '');
const badge = (text, tone) => (nonEmpty(text) ? `<span class="badge badge-${tone || 'neutral'}">${esc(text)}</span>` : '');

function stockTone(stock) {
  const s = num(stock);
  if (s === null) return '';
  if (s < 0) return 'chip-danger';
  if (s === 0) return '';
  if (s <= 5) return 'chip-warn';
  return 'chip-ok';
}

function productSort(a, b) {
  const ca = String(a.code || '');
  const cb = String(b.code || '');
  if (ca !== cb) {
    const na = parseFloat(ca);
    const nb = parseFloat(cb);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return ca.localeCompare(cb, 'ko', { numeric: true });
  }
  return String(a.color || '').localeCompare(String(b.color || ''), 'ko')
    || String(a.size || '').localeCompare(String(b.size || ''), 'ko');
}

const chevron = '<span class="chev"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg></span>';

const searchBox = (id, placeholder, value, key) => `<div class="search">
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/></svg>
  <input id="${id}" type="search" data-search="${key}" placeholder="${esc(placeholder)}" value="${esc(value || '')}" enterkeyhint="search" autocomplete="off" />
</div>`;

/* =========================================================================
   요약
   ========================================================================= */
function partnerLabel(partners, id) {
  const p = partners.get(id);
  return p ? p.name : (nonEmpty(id) ? `거래처 #${id}` : '거래처 미지정');
}

function slipSummaryMap(rows) {
  const m = new Map();
  (rows || []).forEach((r) => {
    const s = m.get(r.slip_id) || { count: 0, qty: 0, amount: 0 };
    s.count += 1;
    s.qty += num(r.qty) || 0;
    s.amount += num(r.amount) || 0;
    m.set(r.slip_id, s);
  });
  return m;
}

function orderTotals(items) {
  const t = { count: 0, qty: 0, shipped: 0, open: 0, amount: 0, openAmount: 0 };
  items.forEach((it) => {
    const q = num(it.qty) || 0;
    const sh = num(it.shipped) || 0;
    const open = remainOf(it);
    t.count += 1;
    t.qty += q;
    t.shipped += sh;
    t.open += open;
    t.amount += q * (num(it.price) || 0);
    t.openAmount += open * (num(it.price) || 0);
  });
  return t;
}

function groupBy(rows, key) {
  const m = new Map();
  (rows || []).forEach((r) => {
    const k = r[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  });
  return m;
}

async function renderHome(force) {
  const view = document.getElementById('view');
  if (!state.data.slips) view.innerHTML = skeletonList(3);

  const [ptRes, pRes, sRes, oRes, oiRes, hRes, mRes, cntRes] = await Promise.all([
    settle(data('partners', force)),
    settle(data('products', force)),
    settle(data('slips', force)),
    settle(data('orders', force)),
    settle(data('orderItems', force)),
    settle(data('holds', force)),
    settle(data('stockMoves', force)),
    settle(Promise.all([
      countRows('products'), countRows('orders'), countRows('slips'), countRows('partners'),
    ])),
  ]);

  const partners = byId(ptRes.ok ? ptRes.value : []);
  const products = pRes.ok ? pRes.value : [];
  const slips = sRes.ok ? sRes.value : [];
  const orders = oRes.ok ? oRes.value : [];
  const items = oiRes.ok ? oiRes.value : [];
  const moves = mRes.ok ? mRes.value : [];
  const holds = hRes.ok ? hRes.value : [];
  const counts = cntRes.ok ? { products: cntRes.value[0], orders: cntRes.value[1], slips: cntRes.value[2], partners: cntRes.value[3] } : {};

  const pending = holds.filter((h) => h.status === 'pending');
  const confirmed = holds.filter((h) => h.status === 'confirmed');
  state.pendingHolds = pending.length;
  updateTabDots();

  const totalStock = products.reduce((a, r) => a + (num(r.stock) || 0), 0);
  const stockValue = products.reduce((a, r) => a + (num(r.stock) || 0) * (num(r.price) || 0), 0);
  const soldOut = products.filter((r) => (num(r.stock) || 0) <= 0).length;
  const lowStock = products.filter((r) => { const s = num(r.stock) || 0; return s > 0 && s <= 5; }).length;

  const orderItemsByOrder = groupBy(items, 'order_id');
  const openQty = orders.reduce((a, o) => a + orderTotals(orderItemsByOrder.get(o.id) || []).open, 0);

  const tiles = [
    {
      tab: 'products', label: '상품', value: counts.products, unit: '종',
      sub: `재고 0 · ${n0(soldOut)}종`,
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.25 7.5l-.625 10.632a2.25 2.25 0 0 1-2.247 2.118H6.622a2.25 2.25 0 0 1-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z"/></svg>',
    },
    {
      tab: 'orders', label: '미송', value: counts.orders, unit: '건',
      sub: `${n0(openQty)}장 미송`,
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15.75 10.5V6a3.75 3.75 0 1 0-7.5 0v4.5m11.356-1.993 1.263 12c.07.665-.45 1.243-1.119 1.243H4.25a1.125 1.125 0 0 1-1.12-1.243l1.264-12A1.125 1.125 0 0 1 5.513 7.5h12.974c.576 0 1.059.435 1.119 1.007z"/></svg>',
    },
    {
      tab: 'docs', label: '전표', value: counts.slips, unit: '건',
      sub: `거래처 ${n0(counts.partners)}곳`,
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9z"/></svg>',
    },
    {
      tab: 'holds', label: '보류', value: hRes.ok ? pending.length : null, unit: '건',
      sub: hRes.ok ? `확정 차감 ${n0(confirmed.length)}건` : '테이블 생성 필요',
      alert: hRes.ok && pending.length > 0,
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v6h4.5m4.5 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0z"/></svg>',
    },
  ];

  const tilesHTML = tiles.map((t) => `
    <button type="button" class="tile${t.alert ? ' is-alert' : ''}" data-goto="${t.tab}">
      <span class="tile-label">${t.icon}${esc(t.label)}</span>
      <span class="tile-value">${t.value === null ? '—' : nf.format(t.value)}<span class="unit">${t.unit}</span></span>
      <span class="tile-sub">${esc(t.sub)}</span>
    </button>`).join('');

  const stockCard = `
    <div class="card">
      <div class="section-head" style="margin:0 0 6px"><h2>재고 현황</h2><span class="count">${n0(products.length)}종 기준</span></div>
      <div class="stat-row"><span class="k">총 재고 수량</span><span class="v">${n0(totalStock)}장</span></div>
      <div class="stat-row"><span class="k">재고 평가액 (판매가 기준)</span><span class="v">${wonShort(stockValue)}</span></div>
      <div class="stat-row"><span class="k">재고 0 / 5장 이하</span><span class="v"><span style="color:var(--danger)">${n0(soldOut)}</span> / <span style="color:var(--warn)">${n0(lowStock)}</span> 종</span></div>
    </div>`;

  const pendingQty = pending.reduce((a, h) => a + (num(h.qty) || 0), 0);
  const pendingAmount = pending.reduce((a, h) => a + (num(h.qty) || 0) * (num(h.unit_price) || 0), 0);
  const holdAlert = hRes.ok && pending.length
    ? `<button type="button" class="item-card" data-goto="holds">
         <span class="thumb" style="color:var(--warn)">!</span>
         <span class="item-body">
           <span class="item-title"><span class="t">보류 중 ${n0(pending.length)}건 · ${n0(pendingQty)}장</span></span>
           <span class="item-sub"><span>더블체크 후 불량 확정하면 매출 차감 전표가 만들어집니다</span></span>
         </span>
         <span class="item-meta"><span class="item-amount">${won(pendingAmount)}</span><span class="item-date">예상 차감</span></span>
       </button>`
    : '';

  const recentSlips = slips.slice(0, 6);
  const recentOrders = orders.slice(0, 5);
  const firstErr = [pRes, sRes, oRes].find((r) => !r.ok);
  const errBlock = firstErr ? errorHTML(firstErr.error, '요약 데이터를 불러오는 중 문제가 발생했습니다.') : '';

  view.innerHTML = `
    ${errBlock}
    <div class="tiles">${tilesHTML}</div>
    <div class="dash-grid">
      <div class="dash-block">
        ${holdAlert}
        ${stockCard}
        <div class="section-head"><h2>최근 입출고</h2><span class="count">${n0(moves.length)}건</span></div>
        <div class="list is-single">${moves.length
          ? moves.slice(0, 5).map(moveCard).join('')
          : emptyHTML('아직 입출고 기록이 없습니다')}</div>
      </div>
      <div class="dash-block">
        <div class="section-head"><h2>최근 전표</h2><span class="count">${recentSlips.length ? timeAgo(recentSlips[0].date, recentSlips[0].time) : ''}</span></div>
        <div class="list is-single">${recentSlips.length
          ? recentSlips.map((s) => slipCard(s, partners, null)).join('')
          : emptyHTML('아직 전표가 없습니다')}</div>
      </div>
      <div class="dash-block wide">
        <div class="section-head"><h2>최근 미송 주문</h2><span class="count">${n0(orders.length)}건</span></div>
        <div class="list">${recentOrders.length
          ? recentOrders.map((o) => orderCard(o, partners, orderItemsByOrder.get(o.id) || [])).join('')
          : emptyHTML('아직 주문이 없습니다')}</div>
      </div>
    </div>
    <p class="note">마지막 업데이트 ${new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} · 전표 최근 ${CONFIG.slipLimit}건 기준</p>
  `;
}

/* =========================================================================
   상품·재고
   ========================================================================= */
function productCard(p) {
  const code = nonEmpty(p.code) ? String(p.code) : '—';
  const opts = [p.color, p.size].filter(nonEmpty).join(' · ');
  const stock = num(p.stock);
  const stockText = stock === null ? '—' : `${nf.format(stock)}장`;
  return `<button type="button" class="item-card" data-open-product="${p.id}">
    <span class="thumb code">${esc(code)}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(p.name || '이름 없음')}</span>${p.dormant ? chip('휴면', 'chip-warn') : ''}</span>
      <span class="item-sub">${opts ? `<span>${esc(opts)}</span>` : '<span>옵션 없음</span>'}${nonEmpty(p.category) ? `<span class="dot">·</span><span>${esc(p.category)}</span>` : ''}</span>
    </span>
    <span class="item-meta">
      <span class="item-amount">${won(p.price)}</span>
      <span class="chip ${stockTone(stock)}">재고 ${stockText}</span>
    </span>
  </button>`;
}

function moveCard(mv) {
  const q = num(mv.qty) || 0;
  const isIn = q > 0;
  const opts = [mv.color, mv.size].filter(nonEmpty).join(' · ');
  return `<div class="item-card is-flat">
    <span class="thumb" style="color:${isIn ? 'var(--ok)' : 'var(--text-2)'}">${isIn ? '↓' : '↑'}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(mv.name || '품목')}</span>${nonEmpty(mv.code) ? `<span class="line-code">${esc(mv.code)}</span>` : ''}</span>
      <span class="item-sub">${opts ? `<span>${esc(opts)}</span><span class="dot">·</span>` : ''}<span>${esc(fmtDateLabel(mv.date, mv.time))}</span>${nonEmpty(mv.memo) ? `<span class="dot">·</span><span>${esc(mv.memo)}</span>` : ''}</span>
    </span>
    <span class="item-meta"><span class="item-amount" style="color:${isIn ? 'var(--ok)' : 'var(--text)'}">${isIn ? '+' : '−'}${nf.format(Math.abs(q))}</span></span>
  </div>`;
}

function segHTML(kind) {
  const active = kind === 'products' ? state.productsSegment : state.docsSegment;
  const opts = kind === 'products' ? [['list', '상품'], ['moves', '입출고']] : [['slips', '전표'], ['partners', '거래처']];
  return `<div class="seg" data-seg="${kind}">${opts.map(([v, l]) =>
    `<button type="button" data-seg-value="${v}" class="${active === v ? 'is-active' : ''}">${l}</button>`).join('')}</div>`;
}

function filterChips(current, filterKey, items) {
  return `<div class="filter-row">${items.map(([value, label]) =>
    `<button type="button" class="filter-chip${String(current) === String(value) ? ' is-active' : ''}"
      data-filter="${filterKey}" data-value="${esc(value)}">${esc(label)}</button>`).join('')}</div>`;
}

function partnerFilterChips(current, filterKey, partners) {
  const items = [['all', '전체 거래처']].concat((partners || []).map((p) => [p.id, p.name || `거래처 #${p.id}`]));
  return filterChips(current, filterKey, items);
}

function actionRow(buttons) {
  return `<div class="action-row">${buttons}</div>`;
}

function matches(row, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  return Object.values(row).some((v) => {
    if (v === null || v === undefined || typeof v === 'object') return false;
    return String(v).toLowerCase().includes(q);
  });
}

async function renderProducts(force) {
  const view = document.getElementById('view');
  if (!state.data.products) view.innerHTML = skeletonList(4);

  const [pRes, mRes] = await Promise.all([
    settle(data('products', force)),
    settle(data('stockMoves', force)),
  ]);
  const products = (pRes.ok ? pRes.value : []).slice().sort(productSort);
  const moves = mRes.ok ? mRes.value : [];

  if (state.productsSegment === 'moves') {
    view.innerHTML = `
      ${segHTML('products')}
      ${mRes.ok ? '' : errorHTML(mRes.error, 'stock_moves 테이블을 읽지 못했습니다')}
      <div class="list">${moves.length ? moves.map(moveCard).join('') : emptyHTML('아직 입출고 기록이 없습니다')}</div>
      <p class="note">최근 ${n0(moves.length)}건 표시</p>`;
    return;
  }

  const stockValue = products.reduce((a, r) => a + (num(r.stock) || 0) * (num(r.price) || 0), 0);
  view.innerHTML = `
    ${segHTML('products')}
    ${pRes.ok ? '' : errorHTML(pRes.error, 'products 테이블을 읽지 못했습니다')}
    ${searchBox('product-search', '품번 · 품명 · 색상 · 사이즈 검색', state.query.products, 'products')}
    ${filterChips(state.filter.stock, 'stock', [['all', '전체'], ['in', '재고 있음'], ['low', '부족 ≤5'], ['out', '품절']])}
    <div class="card" style="display:flex;justify-content:space-between;align-items:baseline;gap:10px">
      <span class="muted" style="font-size:12.5px" id="product-count">전체 ${n0(products.length)}종</span>
      <span class="num" style="font-size:13px;font-weight:700">재고 평가액 ${wonShort(stockValue)}</span>
    </div>
    <div id="product-list" class="list">${productListHTML(products)}</div>
    <p class="note">상품을 누르면 재고·단가를 바로 수정할 수 있습니다</p>
  `;

  const input = document.getElementById('product-search');
  if (input) {
    input.addEventListener('input', () => {
      state.query.products = input.value;
      const list = document.getElementById('product-list');
      if (list) list.innerHTML = productListHTML(products);
      updateProductCount(products);
    });
  }
}

function stockFilterMatch(p) {
  const s = num(p.stock) || 0;
  const f = state.filter.stock;
  if (f === 'in') return s > 0;
  if (f === 'low') return s > 0 && s <= 5;
  if (f === 'out') return s <= 0;
  return true;
}

function updateProductCount(products) {
  const el = document.getElementById('product-count');
  if (!el) return;
  const rows = products.filter((p) => matches(p, state.query.products) && stockFilterMatch(p));
  el.textContent = `표시 ${n0(rows.length)}종 / 전체 ${n0(products.length)}종`;
}

function productListHTML(products) {
  const rows = products.filter((p) => matches(p, state.query.products) && stockFilterMatch(p));
  if (!rows.length) return emptyHTML('조건에 맞는 상품이 없습니다');
  return rows.map(productCard).join('');
}

/* =========================================================================
   주문(미송)
   ========================================================================= */
function orderCard(order, partners, items) {
  const partner = partnerLabel(partners, order.partner_id);
  const t = orderTotals(items);
  return `<button type="button" class="item-card" data-open-order="${order.id}">
    <span class="thumb">${initials(partner)}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(partner)}</span>${t.open > 0 ? chip('미송', 'chip-warn') : chip('출고완료', 'chip-ok')}</span>
      <span class="item-sub">
        <span>${esc(fmtDateLabel(order.date, order.time))}</span>
        <span class="dot">·</span><span>품목 ${n0(t.count)}건</span>
        <span class="dot">·</span><span>${t.open > 0 ? `미송 ${n0(t.open)}/${n0(t.qty)}장` : `${n0(t.qty)}장 전량 출고`}</span>
        ${nonEmpty(order.memo) ? `<span class="dot">·</span><span>${esc(String(order.memo).slice(0, 22))}</span>` : ''}
      </span>
    </span>
    <span class="item-meta">
      <span class="item-amount">${won(t.amount)}</span>
      <span class="item-date">출고 ${n0(t.shipped)}장</span>
    </span>
  </button>`;
}

async function renderOrders(force) {
  const view = document.getElementById('view');
  if (!state.data.orders) view.innerHTML = skeletonList(4);

  const [oRes, iRes, ptRes] = await Promise.all([
    settle(data('orders', force)),
    settle(data('orderItems', force)),
    settle(data('partners', force)),
  ]);
  const orders = oRes.ok ? oRes.value : [];
  const items = iRes.ok ? iRes.value : [];
  const partnerList = ptRes.ok ? ptRes.value : [];
  const partners = byId(partnerList);
  const byOrder = groupBy(items, 'order_id');

  const openTotal = orders.reduce((a, o) => {
    const t = orderTotals(byOrder.get(o.id) || []);
    return a + (t.open > 0 ? 1 : 0);
  }, 0);

  view.innerHTML = `
    ${oRes.ok ? '' : errorHTML(oRes.error, 'orders 테이블을 읽지 못했습니다')}
    ${actionRow(`<button type="button" class="btn-primary btn-inline" data-new-order>+ 새 주문(미송)</button>
      <button type="button" class="btn-ghost btn-inline" data-ship-partner="${state.filter.ordersPartner === 'all' ? '' : esc(state.filter.ordersPartner)}">미송 출고</button>`)}
    <div class="card" style="display:flex;justify-content:space-between;align-items:baseline;gap:10px">
      <span class="muted" style="font-size:12.5px">미송 ${n0(openTotal)}건 / 전체 ${n0(orders.length)}건</span>
      <span class="muted" style="font-size:12px">수량은 상세에서 수정</span>
    </div>
    ${searchBox('order-search', '거래처 · 메모 · 주문번호 검색', state.query.orders, 'orders')}
    ${partnerFilterChips(state.filter.ordersPartner, 'ordersPartner', partnerList)}
    <div id="order-list" class="list">${orderListHTML(orders, partners, byOrder)}</div>
    <p class="note">주문 상세에서 수량을 고치면 order_items에 바로 저장됩니다</p>
  `;

  const input = document.getElementById('order-search');
  if (input) {
    input.addEventListener('input', () => {
      state.query.orders = input.value;
      const list = document.getElementById('order-list');
      if (list) list.innerHTML = orderListHTML(orders, partners, byOrder);
    });
  }
}

function orderListHTML(orders, partners, byOrder) {
  const q = String(state.query.orders || '').trim().toLowerCase();
  const fp = state.filter.ordersPartner;
  const rows = orders.filter((o) => {
    if (fp !== 'all' && String(o.partner_id) !== String(fp)) return false;
    if (!q) return true;
    const hay = [partnerLabel(partners, o.partner_id), o.memo, o.date, `주문 ${o.id}`, o.id].join(' ').toLowerCase();
    return hay.includes(q);
  });
  if (!rows.length) return emptyHTML('조건에 맞는 주문이 없습니다');
  return rows.map((o) => orderCard(o, partners, byOrder.get(o.id) || [])).join('');
}

/* =========================================================================
   전표·거래처
   ========================================================================= */
function slipCard(slip, partners, summary) {
  const partner = partnerLabel(partners, slip.partner_id);
  const total = num(slip.total) || 0;
  const qty = summary ? summary.qty : null;
  const count = summary ? summary.count : null;
  return `<button type="button" class="item-card" data-open-slip="${slip.id}">
    <span class="thumb" style="color:${total < 0 ? 'var(--danger)' : 'var(--text-2)'}">${esc(String(slip.kind || '전').slice(0, 1))}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(partner)}</span>${nonEmpty(slip.kind) ? chip(slip.kind, total < 0 ? 'chip-danger' : 'chip-accent') : ''}</span>
      <span class="item-sub">
        ${nonEmpty(slip.memo) ? `<span style="color:var(--text-2);font-weight:600">${esc(slip.memo)}</span><span class="dot">·</span>` : ''}
        <span>${esc(fmtDateLabel(slip.date, slip.time))}</span>
        ${count !== null ? `<span class="dot">·</span><span>${n0(count)}건 ${n0(qty)}장</span>` : ''}
      </span>
    </span>
    <span class="item-meta">
      <span class="item-amount${total < 0 ? ' neg' : ''}">${won(total)}</span>
      <span class="item-date">부가세 ${won(slip.vat)}</span>
    </span>
  </button>`;
}

function partnerCard(p, slips) {
  const own = slips.filter((s) => s.partner_id === p.id);
  const sum = own.reduce((a, s) => a + (num(s.total) || 0), 0);
  return `<button type="button" class="item-card" data-open-partner="${p.id}">
    <span class="thumb">${initials(p.name)}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(p.name || '거래처')}</span>${nonEmpty(p.kind) ? chip(p.kind) : ''}</span>
      <span class="item-sub">
        <span>전표 ${n0(own.length)}건</span>
        ${nonEmpty(p.phone) ? `<span class="dot">·</span><span>${esc(p.phone)}</span>` : ''}
        ${nonEmpty(p.memo) ? `<span class="dot">·</span><span>${esc(String(p.memo).slice(0, 18))}</span>` : ''}
      </span>
    </span>
    <span class="item-meta"><span class="item-amount${sum < 0 ? ' neg' : ''}">${wonShort(sum)}</span><span class="item-date">누적</span></span>
  </button>`;
}

async function renderDocs(force) {
  const view = document.getElementById('view');
  if (!state.data.slips) view.innerHTML = skeletonList(4);

  const [sRes, ptRes, idxRes] = await Promise.all([
    settle(data('slips', force)),
    settle(data('partners', force)),
    settle(data('slipIndex', force)),
  ]);
  const slips = sRes.ok ? sRes.value : [];
  const partners = byId(ptRes.ok ? ptRes.value : []);
  const summary = slipSummaryMap(idxRes.ok ? idxRes.value : []);

  const failed = state.docsSegment === 'slips' ? sRes : ptRes;

  if (state.docsSegment === 'partners') {
    const list = ptRes.ok ? ptRes.value : [];
    view.innerHTML = `
      ${segHTML('docs')}
      ${failed.ok ? '' : errorHTML(failed.error, 'partners 테이블을 읽지 못했습니다')}
      <div class="list">${list.length ? list.map((p) => partnerCard(p, slips)).join('') : emptyHTML('등록된 거래처가 없습니다')}</div>
      <p class="note">거래처를 누르면 연락처와 전표 내역이 열립니다</p>`;
    return;
  }

  view.innerHTML = `
    ${segHTML('docs')}
    ${failed.ok ? '' : errorHTML(failed.error, 'slips 테이블을 읽지 못했습니다')}
    ${actionRow('<button type="button" class="btn-primary btn-inline" data-new-slip>+ 새 전표 등록</button>')}
    ${searchBox('slip-search', '거래처 · 메모 · 금액 검색', state.query.slips, 'slips')}
    ${partnerFilterChips(state.filter.slipsPartner, 'slipsPartner', ptRes.ok ? ptRes.value : [])}
    <div id="slip-list" class="list">${slipListHTML(slips, partners, summary)}</div>
    <p class="note">최근 ${n0(slips.length)}건 표시 · 음수 전표는 불량·반품 차감입니다</p>
  `;

  const input = document.getElementById('slip-search');
  if (input) {
    input.addEventListener('input', () => {
      state.query.slips = input.value;
      const list = document.getElementById('slip-list');
      if (list) list.innerHTML = slipListHTML(slips, partners, summary);
    });
  }
}

function slipListHTML(slips, partners, summary) {
  const q = String(state.query.slips || '').trim().toLowerCase();
  const fp = state.filter.slipsPartner;
  const rows = slips.filter((s) => {
    if (fp !== 'all' && String(s.partner_id) !== String(fp)) return false;
    if (!q) return true;
    const hay = [partnerLabel(partners, s.partner_id), s.memo, s.kind, s.total, s.date, s.id].join(' ').toLowerCase();
    return hay.includes(q);
  });
  if (!rows.length) return emptyHTML('조건에 맞는 전표가 없습니다');
  return rows.map((s) => slipCard(s, partners, summary.get(s.id))).join('');
}

/* =========================================================================
   상세 시트 (스택)
   ========================================================================= */
const sheetState = { stack: [] };

function sheetHead(title, sub, opts) {
  const o = opts || {};
  const back = sheetState.stack.length > 1
    ? `<button type="button" class="sheet-close" data-back aria-label="뒤로">
         <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
       </button>`
    : '';
  return `<div class="sheet-head">
    <div class="sheet-head-text">
      <h2>${esc(title)}</h2>
      ${sub ? `<p>${sub}</p>` : ''}
    </div>
    <div class="sheet-head-actions">
      ${o.actions || ''}
      ${back}
      <button type="button" class="sheet-close" data-close="sheet" aria-label="닫기">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
      </button>
    </div>
  </div>`;
}

function openSheet(view) {
  sheetState.stack = [view];
  paintSheet();
}

function pushSheet(view) {
  sheetState.stack.push(view);
  paintSheet();
}

function popSheet() {
  sheetState.stack.pop();
  if (!sheetState.stack.length) {
    closeSheet();
    return;
  }
  paintSheet();
}

function paintSheet() {
  const top = sheetState.stack[sheetState.stack.length - 1];
  if (!top) return;
  const sheet = document.getElementById('sheet');
  const body = document.getElementById('sheet-body');
  body.innerHTML = top.html();
  sheet.hidden = false;
  document.body.style.overflow = 'hidden';
  body.scrollTop = 0;
  if (top.after) top.after(body);
}

function closeSheet() {
  const sheet = document.getElementById('sheet');
  if (!sheet) return;
  sheet.hidden = true;
  document.body.style.overflow = '';
  sheetState.stack = [];
}

/* ── 전표 상세 ─────────────────────────────────────────────── */
async function openSlip(id) {
  const [ptRes, idxRes] = await Promise.all([settle(data('partners')), settle(data('slipIndex'))]);
  const partners = byId(ptRes.ok ? ptRes.value : []);
  const summary = slipSummaryMap(idxRes.ok ? idxRes.value : []);
  const cached = (state.data.slips && state.data.slips.rows) || [];
  let slip = cached.find((s) => String(s.id) === String(id));

  if (!slip) {
    const { data: rows, error } = await sb.from('slips').select('*').eq('id', id).limit(1);
    if (error || !rows || !rows.length) {
      toast('전표를 불러오지 못했습니다', true);
      return;
    }
    slip = rows[0];
  }

  const sheet = {
    html: () => {
      const sum = summary.get(slip.id) || { count: 0, qty: 0 };
      const total = num(slip.total) || 0;
      const vat = num(slip.vat) || 0;
      return `${sheetHead(partnerLabel(partners, slip.partner_id), `전표 #${slip.id} · ${esc(fmtDateLabel(slip.date, slip.time))}`, {
        actions: nonEmpty(slip.kind) ? badge(slip.kind, total < 0 ? 'danger' : 'accent') : '',
      })}
      <div class="summary-strip cols-2">
        <div><span class="k">품목 · 수량</span><span class="v">${n0(sum.count)}건 · ${n0(sum.qty)}장</span></div>
        <div><span class="k">합계금액</span><span class="v${total < 0 ? ' neg' : ''}">${won(total + vat)}</span></div>
        <div><span class="k">공급가액</span><span class="v${total < 0 ? ' neg' : ''}">${won(total)}</span></div>
        <div><span class="k">부가세</span><span class="v${vat < 0 ? ' neg' : ''}">${won(vat)}</span></div>
      </div>
      <div id="slip-items"><div class="skel skel-line" style="margin:6px 0"></div><div class="skel skel-row"></div></div>
      ${nonEmpty(slip.memo) ? `<div class="card" style="margin-top:14px"><div class="muted" style="font-size:11.5px;margin-bottom:4px">전표 메모</div><div style="font-size:13.5px">${esc(slip.memo)}</div></div>` : ''}
      <details class="more">
        <summary>전표 정보</summary>
        <dl class="kv">
          <div class="kv-row"><dt>구분</dt><dd>${esc(slip.kind || '—')}</dd></div>
          <div class="kv-row"><dt>결제</dt><dd>${won(slip.payment)}</dd></div>
          <div class="kv-row"><dt>할인</dt><dd>${won(slip.discount)}</dd></div>
          <div class="kv-row"><dt>작성자</dt><dd>${esc(slip.created_by || '—')}</dd></div>
          ${nonEmpty(slip.src) ? `<div class="kv-row"><dt>출처</dt><dd>${esc(slip.src)}</dd></div>` : ''}
        </dl>
      </details>`;
    },
    after: async (body) => {
      const box = body.querySelector('#slip-items');
      try {
        const { data: rows, error } = await sb.from('slip_items')
          .select('id,slip_id,product_id,code,name,color,size,qty,price,amount')
          .eq('slip_id', slip.id)
          .order('id', { ascending: true });
        if (error) throw error;
        const items = rows || [];
        if (!items.length) {
          box.innerHTML = emptyHTML('연결된 품목이 없습니다');
          return;
        }
        const qty = items.reduce((a, r) => a + (num(r.qty) || 0), 0);
        const amount = items.reduce((a, r) => a + (num(r.amount) || 0), 0);
        box.innerHTML = `
          <div class="sheet-section-title"><span>품목 내역</span><span class="count">${n0(items.length)}건 · ${n0(qty)}장</span></div>
          <div class="line-list">${items.map(itemLine).join('')}</div>
          <div class="total-row"><span>합계</span><b class="${amount < 0 ? 'neg' : ''}">${won(amount)}</b></div>`;
      } catch (err) {
        box.innerHTML = `<p class="muted" style="font-size:13px">품목을 불러오지 못했습니다: ${esc(err.message || err)}</p>`;
      }
    },
  };
  openSheet(sheet);
}

function itemLine(it) {
  const opts = [it.color, it.size].filter(nonEmpty).join(' · ');
  const q = num(it.qty) || 0;
  const price = num(it.price) || 0;
  const amount = num(it.amount);
  const amountValue = amount === null ? q * price : amount;
  return `<div class="line">
    <div class="line-main">
      ${nonEmpty(it.code) ? `<span class="line-code">${esc(it.code)}</span>` : ''}
      <span class="line-name">${esc(it.name || '품목')}</span>
    </div>
    <div class="line-sub">
      ${opts ? `<span class="opt">${esc(opts)}</span><span class="dot">·</span>` : ''}
      <span>${n0(q)}장 × ${won(price)}</span>
      <span class="line-amount${amountValue < 0 ? ' neg' : ''}">${won(amountValue)}</span>
    </div>
  </div>`;
}

/* ── 거래처 상세 ───────────────────────────────────────────── */
async function openPartner(id) {
  const [ptRes, sRes] = await Promise.all([settle(data('partners')), settle(data('slips'))]);
  const partners = ptRes.ok ? ptRes.value : [];
  const p = partners.find((x) => String(x.id) === String(id));
  if (!p) return;
  const own = (sRes.ok ? sRes.value : []).filter((s) => s.partner_id === p.id);
  const sum = own.reduce((a, s) => a + (num(s.total) || 0), 0);
  const map = byId(partners);

  openSheet({
    html: () => `${sheetHead(p.name || '거래처', esc(p.kind || '거래처'), { actions: chip(`전표 ${n0(own.length)}건`) })}
      <div class="summary-strip cols-2">
        <div><span class="k">누적 공급가액</span><span class="v${sum < 0 ? ' neg' : ''}">${won(sum)}</span></div>
        <div><span class="k">최근 전표</span><span class="v">${own.length ? esc(fmtDay(own[0].date)) : '—'}</span></div>
      </div>
      <dl class="kv">
        <div class="kv-row"><dt>거래처명</dt><dd>${esc(p.name || '—')}</dd></div>
        <div class="kv-row"><dt>구분</dt><dd>${esc(p.kind || '—')}</dd></div>
        <div class="kv-row"><dt>전화</dt><dd>${esc(p.phone || '—')}${nonEmpty(p.phone2) ? ` / ${esc(p.phone2)}` : ''}</dd></div>
        <div class="kv-row"><dt>사업자번호</dt><dd>${esc(p.bizno || '—')}</dd></div>
        <div class="kv-row"><dt>주소</dt><dd>${esc(p.address || '—')}</dd></div>
        <div class="kv-row"><dt>메모</dt><dd>${esc(p.memo || '—')}</dd></div>
      </dl>
      <div class="sheet-section-title"><span>최근 전표</span><span class="count">${n0(own.length)}건</span></div>
      <div class="list">${own.slice(0, 12).map((s) => slipCard(s, map)).join('') || emptyHTML('전표가 없습니다')}</div>`,
    after: () => {},
  });
}

/* ── 상품 상세 ─────────────────────────────────────────────── */
async function openProduct(id) {
  const [pRes, mRes] = await Promise.all([settle(data('products')), settle(data('stockMoves'))]);
  const products = pRes.ok ? pRes.value : [];
  const p = products.find((x) => String(x.id) === String(id));
  if (!p) return;
  const moves = (mRes.ok ? mRes.value : []).filter((m) => m.product_id === p.id);

  openSheet({
    html: () => `${sheetHead(p.name || '상품', [p.code, p.color, p.size].filter(nonEmpty).map(esc).join(' · '), {
      actions: `<span class="chip ${stockTone(p.stock)}">재고 ${p.stock === null ? '—' : n0(p.stock)}장</span>`,
    })}
      <div class="summary-strip cols-2">
        <div><span class="k">판매 단가</span><span class="v">${won(p.price)}</span></div>
        <div><span class="k">원가</span><span class="v">${won(p.cost)}</span></div>
        <div><span class="k">현재고</span><span class="v">${n0(p.stock)}장</span></div>
        <div><span class="k">재고 금액</span><span class="v">${wonShort((num(p.stock) || 0) * (num(p.price) || 0))}</span></div>
      </div>
      <dl class="kv">
        <div class="kv-row"><dt>품번</dt><dd><span class="mono">${esc(p.code || '—')}</span></dd></div>
        <div class="kv-row"><dt>색상</dt><dd>${esc(p.color || '—')}</dd></div>
        <div class="kv-row"><dt>사이즈</dt><dd>${esc(p.size || '—')}</dd></div>
        <div class="kv-row"><dt>분류</dt><dd>${esc(p.category || '—')}</dd></div>
        <div class="kv-row"><dt>상태</dt><dd>${p.dormant ? '휴면' : '판매중'}</dd></div>
      </dl>
      <div class="sheet-section-title"><span>재고·단가 수정</span><span class="count">즉시 저장</span></div>
      <div class="card" style="display:grid;gap:10px">
        <div class="form-grid">
          <label class="field"><span>현재고 (장)</span><input type="number" inputmode="numeric" step="1" value="${num(p.stock) || 0}" data-edit-stock /></label>
          <label class="field"><span>단가 (원)</span><input type="number" inputmode="numeric" step="1" value="${num(p.price) || 0}" data-edit-price /></label>
        </div>
        <button type="button" class="btn-primary" style="padding:11px" data-save-product="${p.id}">저장</button>
      </div>
      <div class="sheet-section-title"><span>최근 입출고</span><span class="count">${n0(moves.length)}건</span></div>
      <div class="list">${moves.slice(0, 10).map(moveCard).join('') || emptyHTML('입출고 기록이 없습니다')}</div>`,
    after: () => {},
  });
}

/* ── 주문 상세 (미송 수량 수정 · 보류) ─────────────────────── */
function orderItemLine(it, order) {
  const code = nonEmpty(it.code) ? String(it.code) : '';
  const opts = [it.color, it.size].filter(nonEmpty).join(' · ');
  const q = num(it.qty) || 0;
  const shipped = num(it.shipped) || 0;
  const price = num(it.price) || 0;
  const open = remainOf(it);
  const amount = q * price;
  return `<div class="line" data-order-line="${it.id}" data-price="${price}" data-order-id="${it.order_id}">
    <div class="line-main">
      ${code ? `<span class="line-code">${esc(code)}</span>` : ''}
      <span class="line-name">${esc(it.name || '품목')}</span>
    </div>
    <div class="line-sub">
      ${opts ? `<span class="opt">${esc(opts)}</span><span class="dot">·</span>` : ''}
      <span>${won(price)}</span>
      ${shipped > 0 ? `<span class="dot">·</span><span>출고 ${n0(shipped)}장</span>` : ''}
    </div>
    <div class="line-sub line-sum">
      <span class="opt" data-open-label>${open > 0 ? `미송 ${n0(open)}장` : (Number(it.closed) === 1 && shipped < q ? '마감' : '출고완료')}</span>
      <span class="line-amount" data-line-amount>${won(amount)}</span>
    </div>
    <div class="line-actions">
      <div class="step" data-stock-stepper>
        <button type="button" data-step="-1" aria-label="수량 줄이기">−</button>
        <input type="number" inputmode="numeric" min="0" step="1" value="${q}" data-base="${q}" data-qty-input aria-label="주문 수량" />
        <button type="button" data-step="1" aria-label="수량 늘리기">+</button>
      </div>
      <button type="button" class="btn-ghost" data-save-order-qty="${it.id}" hidden>수량 저장</button>
      <span class="save-hint" data-save-hint hidden>변경됨</span>
      <span style="flex:1"></span>
      <button type="button" class="btn-accent" data-hold-from-order="${it.id}">+ 보류</button>
    </div>
  </div>`;
}

async function openOrder(id) {
  const [oRes, iRes, ptRes] = await Promise.all([settle(data('orders')), settle(data('orderItems')), settle(data('partners'))]);
  const orders = oRes.ok ? oRes.value : [];
  const allItems = iRes.ok ? iRes.value : [];
  const partners = byId(ptRes.ok ? ptRes.value : []);
  const order = orders.find((o) => String(o.id) === String(id));
  if (!order) return;
  const items = allItems.filter((it) => it.order_id === order.id);
  const partner = partnerLabel(partners, order.partner_id);

  const view = {
    html: () => {
      const t = orderTotals(items);
      return `${sheetHead(partner, `주문 #${order.id} · ${esc(fmtDateLabel(order.date, order.time))}`, {
        actions: t.open > 0 ? badge('미송', 'warn') : badge('출고완료', 'ok'),
      })}
      <div class="summary-strip">
        <div><span class="k">주문</span><span class="v" data-sum-qty>${n0(t.qty)}장</span></div>
        <div><span class="k">출고</span><span class="v" data-sum-shipped>${n0(t.shipped)}장</span></div>
        <div><span class="k">미송</span><span class="v" style="color:var(--warn)" data-sum-open>${n0(t.open)}장</span></div>
      </div>
      <div class="summary-strip cols-2" style="margin-top:-6px">
        <div><span class="k">주문 금액</span><span class="v" data-sum-amount>${won(t.amount)}</span></div>
        <div><span class="k">미송 금액</span><span class="v" style="color:var(--warn)" data-sum-openamount>${won(t.openAmount)}</span></div>
      </div>
      ${t.open > 0 ? `<div class="action-row" style="margin:4px 0 8px"><button type="button" class="btn-primary btn-inline" data-ship-order="${order.id}" data-partner="${order.partner_id}">출고 → 판매 전표 (미송 ${n0(t.open)}장)</button></div>` : ''}
      <div class="sheet-section-title"><span>품목 · 수량 수정</span><span class="count">${n0(items.length)}건</span></div>
      <div class="line-list">${items.length ? items.map((it) => orderItemLine(it, order)).join('') : emptyHTML('품목이 없습니다')}</div>
      <p class="note" style="text-align:left;padding:10px 2px 0">수량을 고친 뒤 <b>수량 저장</b>을 누르면 주문 품목(order_items.qty)에 바로 반영됩니다. <b>+ 보류</b>는 이 품목을 보류함으로 보냅니다.</p>
      ${nonEmpty(order.memo) ? `<div class="card" style="margin-top:12px"><div class="muted" style="font-size:11.5px;margin-bottom:4px">주문 메모</div><div style="font-size:13.5px">${esc(order.memo)}</div></div>` : ''}
      <p class="note">작성 ${esc(order.created_by || '—')}</p>`;
    },
    after: () => {},
  };
  openSheet(view);
}

/* =========================================================================
   보류함
   ========================================================================= */
function holdProduct(hold, products) {
  return products.get(hold.product_id) || null;
}

function holdLineDetails(hold, products) {
  const p = holdProduct(hold, products);
  return {
    code: p && nonEmpty(p.code) ? String(p.code) : '',
    name: p ? (p.name || '') : `상품 #${hold.product_id || '—'}`,
    color: p ? p.color : '',
    size: p ? p.size : '',
  };
}

function holdCard(hold, partners, products) {
  const d = holdLineDetails(hold, products);
  const qty = num(hold.qty) || 0;
  const price = num(hold.unit_price) || 0;
  const opts = [d.color, d.size].filter(nonEmpty).join(' · ');
  const partner = partnerLabel(partners, hold.partner_id);
  return `<div class="hold-card" data-hold-card="${hold.id}" data-price="${price}">
    <div class="hold-head">
      <span class="partner">${esc(partner)}</span>
      <span class="spacer"></span>
      ${chip(hold.reason || '기타', hold.reason === '미송 보류' ? 'chip-warn' : 'chip-danger')}
    </div>
    <div class="hold-lines">
      <div class="line-main">
        ${d.code ? `<span class="line-code">${esc(d.code)}</span>` : ''}
        <span class="line-name">${esc(d.name)}</span>
      </div>
      <div class="line-sub">
        ${opts ? `<span class="opt">${esc(opts)}</span><span class="dot">·</span>` : ''}
        <span>${n0(qty)}장 × ${won(price)}</span>
      </div>
    </div>
    <div class="hold-meta">
      <span>${esc(fmtDay(hold.hold_date))}</span>
      ${nonEmpty(hold.memo) ? `<span class="dot">·</span><span>${esc(hold.memo)}</span>` : ''}
      <span class="dot">·</span><span>#${hold.id}</span>
    </div>
    <div class="hold-amount">
      <span class="k">예상 차감액</span>
      <span class="v" data-hold-amount>${won(-(qty * price))}</span>
    </div>
    <div class="line-actions">
      <div class="step">
        <button type="button" data-step="-1" aria-label="수량 줄이기">−</button>
        <input type="number" inputmode="numeric" min="1" step="1" value="${qty}" data-qty-input aria-label="보류 수량" />
        <button type="button" data-step="1" aria-label="수량 늘리기">+</button>
      </div>
      <button type="button" class="btn-ghost" data-save-hold-qty="${hold.id}" hidden>수량 저장</button>
      <span class="save-hint" data-save-hint hidden>변경됨</span>
      <span style="flex:1"></span>
      <button type="button" class="btn-danger" data-confirm-hold="${hold.id}">불량 확정(차감)</button>
      <button type="button" class="btn-ghost" data-release-hold="${hold.id}">정상 복귀</button>
    </div>
  </div>`;
}

function doneHoldCard(hold, partners, products) {
  const d = holdLineDetails(hold, products);
  const qty = num(hold.qty) || 0;
  const price = num(hold.unit_price) || 0;
  const confirmed = hold.status === 'confirmed';
  return `<div class="item-card is-flat">
    <span class="thumb" style="color:${confirmed ? 'var(--danger)' : 'var(--ok)'}">${confirmed ? '−' : '↺'}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(d.name)}</span>${chip(confirmed ? '확정 차감' : '정상 복귀', confirmed ? 'chip-danger' : 'chip-ok')}</span>
      <span class="item-sub">
        <span>${esc(partnerLabel(partners, hold.partner_id))}</span>
        <span class="dot">·</span><span>${n0(qty)}장 × ${won(price)}</span>
        ${nonEmpty(hold.reason) ? `<span class="dot">·</span><span>${esc(hold.reason)}</span>` : ''}
      </span>
    </span>
    <span class="item-meta">
      <span class="item-amount${confirmed ? ' neg' : ''}">${confirmed ? won(-(qty * price)) : '차감 없음'}</span>
      <span class="item-date">${hold.resolved_at ? esc(fmtDay(String(hold.resolved_at).slice(0, 10))) : ''}</span>
    </span>
  </div>`;
}

function holdsBanner() {
  return `<div class="banner">
    <div class="banner-title">보류 테이블(defect_holds)이 아직 없습니다</div>
    <div>Supabase에서 보류 테이블(defect_holds)을 1회 생성하면 바로 사용할 수 있습니다. 아래 SQL을 복사해 <b>Supabase → SQL Editor</b>에 붙여넣고 실행해 주세요.</div>
    <pre id="holds-sql">${esc(HOLDS_SQL)}</pre>
    <div class="banner-actions">
      <button type="button" class="btn-ghost" data-copy-sql>SQL 복사</button>
      <button type="button" class="btn-ghost" data-retry>생성했으면 새로고침</button>
    </div>
  </div>`;
}

async function renderHolds(force) {
  const view = document.getElementById('view');
  if (!state.data.holds && !state.holdsMissing) view.innerHTML = skeletonList(3);

  const [hRes, ptRes, pRes] = await Promise.all([
    settle(data('holds', force)),
    settle(data('partners', force)),
    settle(data('products', force)),
  ]);

  const partners = byId(ptRes.ok ? ptRes.value : []);
  const products = byId(pRes.ok ? pRes.value : []);

  if (!hRes.ok) {
    state.holdsMissing = isMissingTable(hRes.error);
    const body = state.holdsMissing
      ? holdsBanner()
      : errorHTML(hRes.error, 'defect_holds 테이블을 읽지 못했습니다');
    view.innerHTML = body;
    return;
  }

  state.holdsMissing = false;
  const holds = hRes.value;
  const pending = holds.filter((h) => h.status === 'pending');
  const confirmed = holds.filter((h) => h.status === 'confirmed');
  const released = holds.filter((h) => h.status === 'released');
  const done = confirmed.concat(released);
  state.pendingHolds = pending.length;
  updateTabDots();

  const pendingQty = pending.reduce((a, h) => a + (num(h.qty) || 0), 0);
  const pendingAmount = pending.reduce((a, h) => a + (num(h.qty) || 0) * (num(h.unit_price) || 0), 0);
  const confirmedAmount = confirmed.reduce((a, h) => a + (num(h.qty) || 0) * (num(h.unit_price) || 0), 0);

  view.innerHTML = `
    <div class="summary-strip">
      <div><span class="k">보류 중</span><span class="v">${n0(pending.length)}건 · ${n0(pendingQty)}장</span></div>
      <div><span class="k">확정 차감</span><span class="v">${n0(confirmed.length)}건</span></div>
    </div>
    <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:10px">
      <div>
        <div style="font-size:13px;font-weight:700">예상 차감액 ${won(pendingAmount)}</div>
        <div class="muted" style="font-size:11.5px;margin-top:2px">확정 완료 ${won(confirmedAmount)} · 더블체크 후 확정하세요</div>
      </div>
      <button type="button" class="btn-primary" style="width:auto;padding:10px 14px;font-size:14px" data-hold-new>+ 보류 등록</button>
    </div>

    <div class="section-head"><h2>보류 중</h2><span class="count">${n0(pending.length)}건</span></div>
    <div class="list">${pending.length ? pending.map((h) => holdCard(h, partners, products)).join('') : emptyHTML('보류 중인 항목이 없습니다', '불량 반품은 먼저 여기에 담아 두고, 확인 후 확정하세요')}</div>

    ${done.length ? `<details class="more">
      <summary>처리 완료 내역 (${n0(done.length)}건)</summary>
      <div class="list" style="margin-top:8px">${done.map((h) => doneHoldCard(h, partners, products)).join('')}</div>
    </details>` : ''}
    <p class="note">불량 확정 시 거래처 매출에서 음수 전표가 생성됩니다 (재고는 별도 조정)</p>
  `;
}

/* ── 보류 등록 폼 ──────────────────────────────────────────── */
async function openHoldForm(prefill) {
  const pre = prefill || {};
  await Promise.all([settle(data('partners')), settle(data('products'))]);
  const formId = `hold-form-${Date.now()}`;
  const view = {
    html: () => `${sheetHead('보류 등록', '불량 반품을 일단 보류함에 담아 둡니다')}
      <form class="form-card" id="${formId}" data-hold-form novalidate>
        <label class="field">
          <span>거래처</span>
          <select name="partner_id" data-partner-select required>
            <option value="">거래처 선택</option>
            ${(state.data.partners && state.data.partners.rows || []).map((p) => `<option value="${p.id}"${String(pre.partner_id) === String(p.id) ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </label>

        <div class="field">
          <span>품목 (품번 · 품명 · 색상 · 사이즈)</span>
          <div data-product-pick>
            <div data-picked style="display:${pre.product_id ? 'flex' : 'none'}">
              <div class="picked">
                <span class="grow" data-picked-text></span>
                <button type="button" class="x" data-clear-product aria-label="품목 다시 선택">✕</button>
              </div>
            </div>
            <div data-product-search>
              <input type="search" data-product-query placeholder="품번·품명·색상 검색" autocomplete="off" enterkeyhint="search" />
              <div class="picker-list" data-product-results style="margin-top:8px"></div>
            </div>
          </div>
          <input type="hidden" name="product_id" value="${pre.product_id || ''}" />
        </div>

        <div class="form-grid">
          <label class="field"><span>수량</span><input name="qty" type="number" inputmode="numeric" min="1" step="1" value="${pre.qty || 1}" required /></label>
          <label class="field"><span>단가 (원)</span><input name="unit_price" type="number" inputmode="numeric" min="0" step="1" value="${pre.unit_price || ''}" placeholder="0" required /></label>
        </div>

        <label class="field">
          <span>사유</span>
          <select name="reason">
            ${REASONS.map((r) => `<option value="${esc(r)}"${(pre.reason || '원단 불량') === r ? ' selected' : ''}>${esc(r)}</option>`).join('')}
          </select>
        </label>

        <label class="field"><span>날짜</span><input name="hold_date" type="date" value="${pre.hold_date || todayISO()}" /></label>
        <label class="field"><span>메모</span><textarea name="memo" placeholder="예: 11/25 트렌디 납품분, 밑단 봉제 터짐">${esc(pre.memo || '')}</textarea></label>

        <p class="form-error" data-form-error hidden></p>
        <button class="btn-primary" type="submit">보류로 등록</button>
      </form>`,
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      let picked = null;
      const products = (state.data.products && state.data.products.rows) || [];
      const pickedWrap = form.querySelector('[data-picked]');
      const pickedText = form.querySelector('[data-picked-text]');
      const results = form.querySelector('[data-product-results]');
      const queryInput = form.querySelector('[data-product-query]');
      const hidden = form.querySelector('input[name="product_id"]');
      const priceInput = form.querySelector('input[name="unit_price"]');

      const setPicked = (p) => {
        picked = p;
        hidden.value = p ? p.id : '';
        if (p) {
          pickedWrap.style.display = 'flex';
          pickedText.textContent = `${p.code || ''} · ${p.name}${[p.color, p.size].filter(nonEmpty).length ? ` (${[p.color, p.size].filter(nonEmpty).join(' ')})` : ''}`;
          form.querySelector('[data-product-search]').style.display = 'none';
          if (p.price !== null && p.price !== undefined && !priceInput.value) priceInput.value = p.price;
        } else {
          pickedWrap.style.display = 'none';
          pickedText.textContent = '';
          form.querySelector('[data-product-search]').style.display = '';
        }
      };

      const renderResults = () => {
        const q = (queryInput.value || '').trim().toLowerCase();
        const list = products
          .filter((p) => !q || [p.code, p.name, p.color, p.size].join(' ').toLowerCase().includes(q))
          .slice(0, 30);
        results.innerHTML = list.length
          ? list.map((p) => `<button type="button" class="picker-item" data-pick-product="${p.id}">
              <span class="pi-title">${esc(p.name || '')}</span>
              <span class="pi-sub">${esc(String(p.code || ''))}${[p.color, p.size].filter(nonEmpty).length ? ` · ${esc([p.color, p.size].filter(nonEmpty).join(' · '))}` : ''} · 재고 ${n0(p.stock)}장</span>
            </button>`).join('')
          : '<div class="picker-item" style="cursor:default"><span class="pi-sub">검색 결과가 없습니다</span></div>';
      };

      if (pre.product_id) {
        const p = products.find((x) => String(x.id) === String(pre.product_id));
        if (p) setPicked(p);
      }
      renderResults();

      queryInput.addEventListener('input', renderResults);
      form.addEventListener('click', (e) => {
        const pick = e.target.closest('[data-pick-product]');
        if (pick) {
          const p = products.find((x) => String(x.id) === pick.dataset.pickProduct);
          if (p) setPicked(p);
          return;
        }
        if (e.target.closest('[data-clear-product]')) {
          setPicked(null);
          queryInput.value = '';
          renderResults();
          queryInput.focus();
        }
      });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = form.querySelector('[data-form-error]');
        const fail = (msg) => { errEl.textContent = msg; errEl.hidden = false; };
        errEl.hidden = true;

        const fd = new FormData(form);
        const partnerId = fd.get('partner_id');
        const productId = fd.get('product_id');
        const qty = num(fd.get('qty'));
        const price = num(fd.get('unit_price'));
        const reason = fd.get('reason') || '기타';
        const memo = String(fd.get('memo') || '').trim();
        const holdDate = fd.get('hold_date') || todayISO();

        if (!partnerId) return fail('거래처를 선택해 주세요.');
        if (!productId) return fail('품목을 선택해 주세요.');
        if (!qty || qty <= 0) return fail('수량을 1장 이상 입력해 주세요.');
        if (price === null || price < 0) return fail('단가를 입력해 주세요.');

        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        btn.textContent = '등록 중…';

        const row = {
          partner_id: Number(partnerId),
          product_id: Number(productId),
          qty: Math.round(qty),
          unit_price: Math.round(price),
          reason,
          memo,
          status: 'pending',
          hold_date: holdDate,
        };
        if (pre.order_item_id) row.order_item_id = pre.order_item_id;

        const { error } = await sb.from('defect_holds').insert(row);
        btn.disabled = false;
        btn.textContent = '보류로 등록';

        if (error) {
          if (isMissingTable(error) || String(error.code) === 'PGRST204') {
            state.holdsMissing = true;
            fail('보류 테이블이 없거나 컬럼이 다릅니다. 보류 탭의 안내 SQL을 1회 실행해 주세요.');
          } else {
            fail(error.message || '등록에 실패했습니다.');
          }
          return;
        }

        forget('holds');
        closeSheet();
        toast('보류로 등록했습니다');
        if (state.tab === 'holds') renderHolds(true);
        else if (state.tab === 'home') renderHome(true);
        const o = (state.data.orders && state.data.orders.rows || []).find((x) => x.id === pre.order_id);
        if (o) openOrder(o.id);
      });
    },
  };
  pushSheet(view);
}

/* ── 보류 액션 ─────────────────────────────────────────────── */
function holdById(id) {
  const rows = (state.data.holds && state.data.holds.rows) || [];
  return rows.find((h) => String(h.id) === String(id));
}

function cardQty(card) {
  const input = card && card.querySelector('[data-qty-input]');
  return input ? Math.round(Number(input.value) || 0) : 0;
}

async function saveHoldQty(id, qty) {
  const { data: rows, error } = await sb.from('defect_holds').update({ qty }).eq('id', id).select('id,qty');
  if (error) throw error;
  if (!rows || !rows.length) throw new Error('수량이 저장되지 않았습니다');
  const hold = holdById(id);
  if (hold) hold.qty = qty;
  return qty;
}

async function confirmHold(id, card) {
  const hold = holdById(id);
  if (!hold) return;
  const products = byId((state.data.products && state.data.products.rows) || []);
  const partners = byId((state.data.partners && state.data.partners.rows) || []);
  const p = products.get(hold.product_id) || {};
  let qty = cardQty(card) || num(hold.qty) || 0;
  if (!qty) { toast('수량을 확인해 주세요', true); return; }
  const price = num(hold.unit_price) || 0;
  const partner = partnerLabel(partners, hold.partner_id);
  const label = `${p.code ? p.code + ' ' : ''}${p.name || '상품'}${p.color || p.size ? ` (${[p.color, p.size].filter(nonEmpty).join(' ')})` : ''}`;
  const total = -(qty * price);
  const vat = partnerVatOn(partners.get(hold.partner_id)) ? calcVat(total) : 0;

  const ok = window.confirm(
    `${partner}\n${label}\n${qty}장 불량 확정 → ${won(total)} 전표를 만들까요?\n\n`
    + `· 공급가액 ${won(total)} / 부가세 ${won(vat)} / 합계 ${won(total + vat)}\n`
    + `· 거래처 매출에서 차감됩니다 (재고 수량은 건드리지 않습니다)`,
  );
  if (!ok) return;

  const btn = card ? card.querySelector('[data-confirm-hold]') : null;
  if (btn) { btn.disabled = true; btn.textContent = '처리 중…'; }

  try {
    if (qty !== (num(hold.qty) || 0)) await saveHoldQty(id, qty);

    const { data: slip, error: slipErr } = await sb.from('slips').insert({
      date: todayISO(),
      time: timeNow(),
      partner_id: hold.partner_id,
      kind: '판매',
      memo: `불량확정 차감 · ${hold.reason || '기타'}`,
      total,
      payment: 0,
      discount: 0,
      vat,
      created_by: currentUserName(),
      src: '',
    }).select('id,date,time,partner_id,kind,memo,total,vat').single();
    if (slipErr) throw slipErr;

    // 데스크탑 v1.34 와 같게: 불량 확정은 재고·출고 수량을 건드리지 않으므로 전표 줄에 상품·주문 연결을 남기지 않는다
    // (연결을 남기면 나중에 데스크탑에서 그 전표를 지우거나 고칠 때 재고·미송이 거꾸로 움직인다)
    const { data: line, error: lineErr } = await sb.from('slip_items').insert({
      slip_id: slip.id,
      product_id: null,
      code: p.code === undefined ? '' : String(p.code || ''),
      name: p.name || '상품',
      color: p.color || '',
      size: p.size || '',
      qty: -qty,
      price,
      amount: total,
      order_item_id: null,
    }).select('id').single();

    if (lineErr) {
      await sb.from('slips').delete().eq('id', slip.id);
      throw lineErr;
    }

    const { error: holdErr } = await sb.from('defect_holds').update({
      qty,
      status: 'confirmed',
      confirmed_slip_id: slip.id,
      resolved_at: new Date().toISOString(),
    }).eq('id', id);

    if (holdErr) {
      await sb.from('slip_items').delete().eq('id', line.id);
      await sb.from('slips').delete().eq('id', slip.id);
      throw holdErr;
    }

    forget('holds', 'slips', 'slipIndex');
    toast(`불량 확정 완료 · 전표 #${slip.id} (${won(total)})`);
    renderHolds(true);
  } catch (err) {
    toast(err.message || '확정 처리에 실패했습니다', true);
    if (btn) { btn.disabled = false; btn.textContent = '불량 확정(차감)'; }
  }
}

async function releaseHold(id, card) {
  const hold = holdById(id);
  if (!hold) return;
  const partners = byId((state.data.partners && state.data.partners.rows) || []);
  const qty = cardQty(card) || num(hold.qty) || 0;
  const ok = window.confirm(`${partnerLabel(partners, hold.partner_id)} · ${qty}장을 차감 없이 정상 복귀 처리할까요?`);
  if (!ok) return;

  const btn = card ? card.querySelector('[data-release-hold]') : null;
  if (btn) { btn.disabled = true; btn.textContent = '처리 중…'; }
  try {
    if (qty !== (num(hold.qty) || 0)) await saveHoldQty(id, qty);
    const { error } = await sb.from('defect_holds').update({
      qty,
      status: 'released',
      resolved_at: new Date().toISOString(),
    }).eq('id', id);
    if (error) throw error;
    forget('holds');
    toast('정상 복귀로 처리했습니다');
    renderHolds(true);
  } catch (err) {
    toast(err.message || '처리에 실패했습니다', true);
    if (btn) { btn.disabled = false; btn.textContent = '정상 복귀'; }
  }
}

async function saveOrderQty(itemId, card) {
  const qty = cardQty(card);
  const input = card.querySelector('[data-qty-input]');
  if (qty === null || qty < 0) { toast('수량을 확인해 주세요', true); return; }
  const btn = card.querySelector('[data-save-order-qty]');
  if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }
  try {
    const { data: rows, error } = await sb.from('order_items').update({ qty }).eq('id', itemId).select('id,qty,price,shipped');
    if (error) throw error;
    if (!rows || !rows.length) throw new Error('수량이 저장되지 않았습니다');

    const items = (state.data.orderItems && state.data.orderItems.rows) || [];
    const row = items.find((it) => String(it.id) === String(itemId));
    if (row) {
      row.qty = qty;
      row.price = rows[0].price;
      row.shipped = rows[0].shipped;
    }
    if (btn) { btn.hidden = true; btn.disabled = false; btn.textContent = '수량 저장'; }
    const hint = card.querySelector('[data-save-hint]');
    if (hint) hint.hidden = true;
    if (input) input.dataset.base = String(qty);

    const price = num(rows[0].price) || 0;
    const shipped = num(rows[0].shipped) || 0;
    const open = remainOf({ qty, shipped, closed: row ? row.closed : 0 });
    const amountEl = card.querySelector('[data-line-amount]');
    if (amountEl) amountEl.textContent = won(qty * price);
    const openEl = card.querySelector('[data-open-label]');
    if (openEl) openEl.textContent = open > 0 ? `미송 ${n0(open)}장` : '출고완료';

    const orderId = card.dataset.orderId;
    const allItems = (state.data.orderItems && state.data.orderItems.rows) || [];
    const t = orderTotals(allItems.filter((it) => String(it.order_id) === String(orderId)));
    const body = document.getElementById('sheet-body');
    const setText = (sel, text) => { const el = body.querySelector(sel); if (el) el.textContent = text; };
    setText('[data-sum-qty]', `${n0(t.qty)}장`);
    setText('[data-sum-shipped]', `${n0(t.shipped)}장`);
    setText('[data-sum-open]', `${n0(t.open)}장`);
    setText('[data-sum-amount]', won(t.amount));
    setText('[data-sum-openamount]', won(t.openAmount));

    if (state.tab === 'orders') RENDERERS.orders(false);

    toast(`수량 ${n0(qty)}장으로 저장했습니다`);
  } catch (err) {
    toast(err.message || '저장에 실패했습니다', true);
    if (btn) { btn.disabled = false; btn.textContent = '수량 저장'; }
  }
}

function holdFromOrder(itemId) {
  const items = (state.data.orderItems && state.data.orderItems.rows) || [];
  const orders = (state.data.orders && state.data.orders.rows) || [];
  const it = items.find((x) => String(x.id) === String(itemId));
  if (!it) return;
  const order = orders.find((o) => o.id === it.order_id) || {};
  const open = Math.max(0, (num(it.qty) || 0) - (num(it.shipped) || 0));
  const qty = open > 0 ? open : (num(it.qty) || 1);
  openHoldForm({
    partner_id: order.partner_id,
    product_id: it.product_id,
    qty,
    unit_price: num(it.price) || 0,
    reason: '미송 보류',
    memo: `주문 #${order.id || it.order_id} · ${it.code || ''} ${it.color || ''} ${it.size || ''}`.replace(/\s+/g, ' ').trim(),
    order_item_id: it.id,
    order_id: order.id || it.order_id,
  });
}

/* =========================================================================
   새 전표 / 새 주문 등록 (공통 품목 편집기)
   ========================================================================= */
function bindLineEditor(form, lines, opts) {
  const o = opts || {};
  const linesBox = form.querySelector('[data-lines]');
  const searchInput = form.querySelector('[data-line-query]');
  const results = form.querySelector('[data-line-results]');
  const products = ((state.data.products && state.data.products.rows) || []).slice();
  const sign = () => (o.sign ? o.sign() : 1);

  function totals() {
    const qty = lines.reduce((a, l) => a + (Number(l.qty) || 0), 0);
    const supply = Math.round(lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.price) || 0), 0) * sign());
    const vatOn = o.vatOn ? o.vatOn() : true;
    const vat = vatOn ? calcVat(supply) : 0;
    return { qty, supply, vat, vatOn, total: supply + vat };
  }

  function paintTotals() {
    const t = totals();
    const set = (sel, v) => { const el = form.querySelector(sel); if (el) el.textContent = v; };
    set('[data-total-qty]', `${n0(t.qty)}장`);
    set('[data-total-supply]', won(t.supply));
    set('[data-total-vat]', won(t.vat));
    set('[data-total-vat-label]', t.vatOn ? '부가세 (10%)' : '부가세 (미적용 거래처)');
    set('[data-total-sum]', won(t.total));
  }

  function rowHTML(l, i) {
    const opt = [l.color, l.size].filter(nonEmpty).join(' · ');
    const amount = (Number(l.qty) || 0) * (Number(l.price) || 0) * sign();
    return `<div class="line" data-src-line="${i}">
      <div class="line-main">
        ${nonEmpty(l.code) ? `<span class="line-code">${esc(l.code)}</span>` : ''}
        <span class="line-name">${esc(l.name || '')}</span>
      </div>
      ${l.order_item_id ? `<div class="line-sub"><span class="opt" style="color:var(--warn)">주문 #${esc(l.order_id || '')} 출고 · 미송 ${n0(l.remain)}장</span></div>` : ''}
      <div class="line-sub">
        ${opt ? `<span class="opt">${esc(opt)}</span><span class="dot">·</span>` : ''}
        <span>${l.order_item_id ? '' : `${n0(l.qty)}장 × `}${won(l.price)}</span>
        <span class="line-amount" data-src-amount>${won(amount)}</span>
      </div>
      <div class="line-actions">
        <div class="step">
          <button type="button" data-src-step="-1" aria-label="수량 줄이기">−</button>
          <input type="number" inputmode="numeric" min="1" step="1" value="${Number(l.qty) || 1}" data-src-field="qty" aria-label="수량" />
          <button type="button" data-src-step="1" aria-label="수량 늘리기">+</button>
        </div>
        <label class="mini-field"><span>단가</span><input type="number" inputmode="numeric" min="0" step="1" value="${Number(l.price) || 0}" data-src-field="price" /></label>
        <span style="flex:1"></span>
        <button type="button" class="btn-link danger" data-src-remove>삭제</button>
      </div>
    </div>`;
  }

  function paintLines() {
    linesBox.innerHTML = lines.length
      ? lines.map(rowHTML).join('')
      : '<p class="muted" style="font-size:12.5px;padding:4px 2px">아직 품목이 없습니다. 위에서 검색해 추가하세요.</p>';
    paintTotals();
  }

  function paintResults() {
    const q = (searchInput.value || '').trim().toLowerCase();
    const list = products
      .filter((p) => !q || [p.code, p.name, p.color, p.size].join(' ').toLowerCase().includes(q))
      .slice(0, 20);
    results.innerHTML = list.length
      ? list.map((p) => `<button type="button" class="picker-item" data-src-add="${p.id}">
          <span class="pi-title">${esc(p.name || '')}</span>
          <span class="pi-sub">${esc(String(p.code || ''))}${[p.color, p.size].filter(nonEmpty).length ? ` · ${esc([p.color, p.size].filter(nonEmpty).join(' · '))}` : ''} · 재고 ${n0(p.stock)}장 · ${won(p.price)}</span>
        </button>`).join('')
      : '<div class="picker-item" style="cursor:default"><span class="pi-sub">검색 결과가 없습니다</span></div>';
  }

  function addProduct(id) {
    const p = products.find((x) => String(x.id) === String(id));
    if (!p) return;
    const found = lines.find((l) => !l.order_item_id && String(l.product_id) === String(p.id));
    if (found) found.qty = (Number(found.qty) || 0) + 1;
    else lines.push({
      product_id: p.id,
      code: p.code || '',
      name: p.name || '',
      color: p.color || '',
      size: p.size || '',
      qty: 1,
      price: num(p.price) || 0,
    });
    searchInput.value = '';
    paintLines();
    paintResults();
  }

  searchInput.addEventListener('input', paintResults);
  form.addEventListener('click', (e) => {
    const add = e.target.closest('[data-src-add]');
    if (add) { addProduct(add.dataset.srcAdd); return; }

    const step = e.target.closest('[data-src-step]');
    if (step) {
      const row = step.closest('[data-src-line]');
      const i = Number(row.dataset.srcLine);
      const v = Math.max(1, (Number(lines[i].qty) || 0) + Number(step.dataset.srcStep));
      lines[i].qty = v;
      row.querySelector('[data-src-field="qty"]').value = String(v);
      row.querySelector('[data-src-amount]').textContent = won(v * (Number(lines[i].price) || 0) * sign());
      paintTotals();
      return;
    }

    const rm = e.target.closest('[data-src-remove]');
    if (rm) {
      const row = rm.closest('[data-src-line]');
      lines.splice(Number(row.dataset.srcLine), 1);
      paintLines();
    }
  });

  form.addEventListener('input', (e) => {
    const f = e.target.closest('[data-src-field]');
    if (!f) return;
    const row = f.closest('[data-src-line]');
    const i = Number(row.dataset.srcLine);
    const isQty = f.dataset.srcField === 'qty';
    const v = Math.max(isQty ? 1 : 0, Math.round(Number(f.value) || 0));
    lines[i][f.dataset.srcField] = v;
    row.querySelector('[data-src-amount]').textContent = won((Number(lines[i].qty) || 0) * (Number(lines[i].price) || 0) * sign());
    paintTotals();
  });

  paintLines();
  paintResults();
  return { totals, paintLines, paintTotals };
}

function formErrorShow(form, msg) {
  const errEl = form.querySelector('[data-form-error]');
  if (!errEl) return;
  if (!msg) { errEl.hidden = true; errEl.textContent = ''; return; }
  errEl.textContent = msg;
  errEl.hidden = false;
}

function partnerOptions(partners) {
  return partners.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
}

/* 주문 줄 → 출고 전표 줄 (데스크탑 load_order_lines 와 같게 수량 = 남은 미송) */
function shipLineFromOrderItem(it, order) {
  const remain = remainOf(it);
  return {
    product_id: it.product_id || null,
    code: it.code || '',
    name: it.name || '',
    color: it.color || '',
    size: it.size || '',
    qty: remain,
    price: num(it.price) || 0,
    order_item_id: it.id,
    order_id: order ? order.id : it.order_id,
    remain,
  };
}

/* 거래처의 남은 미송 줄 (주문일·주문번호 순) */
function openOrderLinesOf(partnerId, orderId) {
  const orders = (state.data.orders && state.data.orders.rows) || [];
  const items = (state.data.orderItems && state.data.orderItems.rows) || [];
  const ordersById = byId(orders);
  return items
    .filter((it) => remainOf(it) > 0)
    .map((it) => ({ it, order: ordersById.get(it.order_id) }))
    .filter(({ order }) => order && String(order.partner_id) === String(partnerId)
      && (orderId === undefined || orderId === null || String(order.id) === String(orderId)))
    .sort((a, b) => String(a.order.date || '').localeCompare(String(b.order.date || ''))
      || (a.order.id - b.order.id) || (a.it.id - b.it.id));
}

/* 새 전표 / 주문 출고.
   opts.partnerId + opts.orderId → 그 주문의 미송 줄을 불러와 시작
   opts.partnerId + opts.ship    → 그 거래처의 미송 전체를 불러와 시작 */
async function openNewSlip(opts) {
  const o = opts || {};
  const shipMode = Boolean(o.orderId || o.ship);
  await Promise.all([
    settle(data('partners')), settle(data('products')),
    settle(data('orders', shipMode)), settle(data('orderItems', shipMode)),
  ]);
  const partners = (state.data.partners && state.data.partners.rows) || [];
  const partnerMap = byId(partners);
  const lines = [];
  let kind = '판매';
  let partnerId = o.partnerId ? String(o.partnerId) : '';
  const formId = `new-slip-${Date.now()}`;

  if (partnerId && shipMode) {
    openOrderLinesOf(partnerId, o.orderId).forEach(({ it, order }) => lines.push(shipLineFromOrderItem(it, order)));
  }

  const title = o.orderId ? `주문 #${o.orderId} 출고` : (shipMode ? '미송 출고' : '새 전표');
  const sub = shipMode ? '보내는 수량으로 고친 뒤 등록하면 재고가 빠지고 미송이 줄어듭니다' : '판매·반품 전표 · 재고와 미송에 바로 반영됩니다';

  pushSheet({
    html: () => `${sheetHead(title, sub)}
      <form class="form-card" id="${formId}" novalidate>
        <div class="form-grid">
          <label class="field"><span>거래처</span><select name="partner_id" required data-partner-select>
            <option value="">거래처 선택</option>${partnerOptions(partners)}
          </select></label>
          <label class="field"><span>구분</span><select name="kind" data-kind-select>
            <option value="판매">판매 (출고)</option>
            <option value="반품">반품 (음수 차감)</option>
          </select></label>
        </div>
        <div class="form-grid">
          <label class="field"><span>날짜</span><input type="date" name="date" value="${todayISO()}" /></label>
          <label class="field"><span>메모</span><input name="memo" placeholder="예: 수선분" autocomplete="off" /></label>
        </div>
        <div class="field" data-ship-box hidden>
          <span>주문·미송</span>
          <button type="button" class="btn-ghost" data-load-open-orders style="width:100%"></button>
        </div>
        <div class="field">
          <span>품목 추가 (검색 후 누르면 담깁니다)</span>
          <input type="search" data-line-query placeholder="품번 · 품명 · 색상 검색" autocomplete="off" />
          <div class="picker-list" data-line-results style="margin-top:8px"></div>
        </div>
        <div class="field"><span>담은 품목</span><div class="line-list" data-lines></div></div>
        <div class="totals-card">
          <div class="stat-row"><span class="k">수량</span><span class="v" data-total-qty>0장</span></div>
          <div class="stat-row"><span class="k">공급가액</span><span class="v" data-total-supply>0원</span></div>
          <div class="stat-row"><span class="k" data-total-vat-label>부가세 (10%)</span><span class="v" data-total-vat>0원</span></div>
          <div class="stat-row total"><span class="k">합계금액</span><span class="v" data-total-sum>0원</span></div>
        </div>
        <p class="note" style="text-align:left;padding:2px">등록하면 상품 재고가 판매 수량만큼 줄고(반품은 늘고), 주문에서 불러온 줄은 그 주문의 출고 수량이 올라 미송이 줄어듭니다.</p>
        <p class="form-error" data-form-error hidden></p>
        <button class="btn-primary" type="submit">${shipMode ? '출고 등록' : '전표 등록'}</button>
      </form>`,
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      const partnerSel = form.querySelector('[data-partner-select]');
      const kindSel = form.querySelector('[data-kind-select]');
      const shipBox = form.querySelector('[data-ship-box]');
      const loadBtn = form.querySelector('[data-load-open-orders]');
      if (partnerId) partnerSel.value = partnerId;

      const ed = bindLineEditor(form, lines, {
        sign: () => (kind === '반품' ? -1 : 1),
        vatOn: () => partnerVatOn(partnerMap.get(Number(partnerId)) || partnerMap.get(partnerId)),
      });

      function paintShipBox() {
        if (!partnerId || kind !== '판매') { shipBox.hidden = true; return; }
        const loaded = new Set(lines.filter((l) => l.order_item_id).map((l) => String(l.order_item_id)));
        const rest = openOrderLinesOf(partnerId).filter(({ it }) => !loaded.has(String(it.id)));
        if (!rest.length) {
          shipBox.hidden = !loaded.size;
          loadBtn.disabled = true;
          loadBtn.textContent = '남은 미송을 모두 담았습니다';
          return;
        }
        shipBox.hidden = false;
        loadBtn.disabled = false;
        const n = rest.reduce((a, { it }) => a + remainOf(it), 0);
        loadBtn.textContent = `이 거래처 미송 ${n0(rest.length)}줄 (${n0(n)}장) 불러오기`;
      }

      loadBtn.addEventListener('click', () => {
        const loaded = new Set(lines.filter((l) => l.order_item_id).map((l) => String(l.order_item_id)));
        openOrderLinesOf(partnerId).forEach(({ it, order }) => {
          if (!loaded.has(String(it.id))) lines.push(shipLineFromOrderItem(it, order));
        });
        ed.paintLines();
        paintShipBox();
      });

      partnerSel.addEventListener('change', (e) => {
        partnerId = e.target.value;
        // 다른 거래처의 주문 줄은 빼 둔다 (출고는 한 번에 한 거래처)
        const before = lines.length;
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          if (lines[i].order_item_id) lines.splice(i, 1);
        }
        if (before !== lines.length) toast('거래처를 바꿔서 불러온 주문 줄을 뺐습니다');
        ed.paintLines();
        paintShipBox();
      });

      kindSel.addEventListener('change', (e) => {
        kind = e.target.value;
        ed.paintLines();
        paintShipBox();
      });

      form.addEventListener('click', (e) => {
        if (e.target.closest('[data-src-remove]')) setTimeout(paintShipBox, 0);
      });
      paintShipBox();

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        formErrorShow(form, '');
        const fd = new FormData(form);
        const date = fd.get('date') || todayISO();
        const memo = String(fd.get('memo') || '').trim();
        if (!partnerId) return formErrorShow(form, '거래처를 선택해 주세요.');
        if (!lines.length) return formErrorShow(form, '품목을 1개 이상 추가해 주세요.');
        if (kind === '반품' && lines.some((l) => l.order_item_id)) {
          return formErrorShow(form, '주문에서 불러온 줄은 판매(출고)로만 등록할 수 있어요. 반품은 상품을 검색해 담아 주세요.');
        }
        const over = lines.filter((l) => l.order_item_id && (Number(l.qty) || 0) > (Number(l.remain) || 0));
        if (over.length && !window.confirm(`미송보다 많이 보내는 줄이 ${over.length}줄 있습니다. 그대로 등록할까요?`)) return;

        const sign = kind === '반품' ? -1 : 1;
        const t = ed.totals();
        const btn = form.querySelector('button[type="submit"]');
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = '등록 중…';

        let saved;
        try {
          saved = await saveSaleSlip({
            date,
            partnerId,
            memo,
            vat: t.vat,
            items: lines.map((l) => ({ ...l, qty: sign * (Number(l.qty) || 0) })),
          });
        } catch (err) {
          btn.disabled = false;
          btn.textContent = label;
          return formErrorShow(form, err.message || '전표를 저장하지 못했습니다.');
        }

        forget('slips', 'slipIndex', 'products', 'orderItems', 'orders');
        closeSheet();
        const shippedN = lines.filter((l) => l.order_item_id).length;
        toast(shippedN ? `출고 완료 · 전표 #${saved.id} (주문 ${shippedN}줄)` : `전표 #${saved.id}를 등록했습니다`);
        if (RENDERERS[state.tab]) RENDERERS[state.tab](true);
        openSlip(saved.id);
      });
    },
  });
}

async function openNewOrder() {
  await Promise.all([settle(data('partners')), settle(data('products'))]);
  const partners = (state.data.partners && state.data.partners.rows) || [];
  const lines = [];
  const formId = `new-order-${Date.now()}`;

  pushSheet({
    html: () => `${sheetHead('새 주문 (미송)', '주문을 등록하면 미송으로 잡힙니다')}
      <form class="form-card" id="${formId}" novalidate>
        <div class="form-grid">
          <label class="field"><span>거래처</span><select name="partner_id" required>
            <option value="">거래처 선택</option>${partnerOptions(partners)}
          </select></label>
          <label class="field"><span>날짜</span><input type="date" name="date" value="${todayISO()}" /></label>
        </div>
        <label class="field"><span>메모</span><input name="memo" placeholder="예: 12월 납품분" autocomplete="off" /></label>
        <div class="field">
          <span>품목 추가 (검색 후 누르면 담깁니다)</span>
          <input type="search" data-line-query placeholder="품번 · 품명 · 색상 검색" autocomplete="off" />
          <div class="picker-list" data-line-results style="margin-top:8px"></div>
        </div>
        <div class="field"><span>담은 품목</span><div class="line-list" data-lines></div></div>
        <div class="totals-card">
          <div class="stat-row"><span class="k">주문 수량</span><span class="v" data-total-qty>0장</span></div>
          <div class="stat-row total"><span class="k">주문 금액</span><span class="v" data-total-sum>0원</span></div>
        </div>
        <p class="form-error" data-form-error hidden></p>
        <button class="btn-primary" type="submit">주문 등록</button>
      </form>`,
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      const ed = bindLineEditor(form, lines);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        formErrorShow(form, '');
        const fd = new FormData(form);
        const partnerId = fd.get('partner_id');
        const date = fd.get('date') || todayISO();
        const memo = String(fd.get('memo') || '').trim();
        if (!partnerId) return formErrorShow(form, '거래처를 선택해 주세요.');
        if (!lines.length) return formErrorShow(form, '품목을 1개 이상 추가해 주세요.');

        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        btn.textContent = '등록 중…';

        const { data: order, error: orderErr } = await sb.from('orders').insert({
          date,
          time: timeNow(),
          partner_id: Number(partnerId),
          memo,
          created_by: currentUserName(),
        }).select('id').single();

        if (orderErr) {
          btn.disabled = false;
          btn.textContent = '주문 등록';
          return formErrorShow(form, orderErr.message || '주문을 저장하지 못했습니다.');
        }

        const rows = lines.map((l) => ({
          order_id: order.id,
          product_id: l.product_id,
          code: l.code || '',
          name: l.name || '',
          color: l.color || '',
          size: l.size || '',
          qty: Number(l.qty) || 0,
          price: Number(l.price) || 0,
          shipped: 0,
          closed: 0,
        }));

        const { error: itemErr } = await sb.from('order_items').insert(rows);
        if (itemErr) {
          await sb.from('orders').delete().eq('id', order.id);
          btn.disabled = false;
          btn.textContent = '주문 등록';
          return formErrorShow(form, `품목 저장 실패: ${itemErr.message || ''}`);
        }

        forget('orders', 'orderItems');
        closeSheet();
        toast(`주문 #${order.id}를 등록했습니다`);
        if (state.tab === 'orders') renderOrders(true);
        else if (state.tab === 'home') renderHome(true);
        openOrder(order.id);
      });
    },
  });
}

async function saveProductEdits(id) {
  const body = document.getElementById('sheet-body');
  const stockInput = body.querySelector('[data-edit-stock]');
  const priceInput = body.querySelector('[data-edit-price]');
  if (!stockInput || !priceInput) return;
  const rawStock = String(stockInput.value).trim();
  const rawPrice = String(priceInput.value).trim();
  if (rawStock === '' || rawPrice === '') {
    toast('재고와 단가를 입력해 주세요', true);
    return;
  }
  const stock = Math.round(Number(rawStock));
  const price = Math.round(Number(rawPrice));
  if (!Number.isFinite(stock) || !Number.isFinite(price) || stock < 0 || price < 0) {
    toast('재고와 단가를 0 이상의 숫자로 입력해 주세요', true);
    return;
  }
  const btn = body.querySelector('[data-save-product]');
  if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }
  try {
    const { data: rows, error } = await sb.from('products').update({ stock, price }).eq('id', id).select('id,stock,price');
    if (error) throw error;
    if (!rows || !rows.length) throw new Error('저장된 행이 없습니다. 권한을 확인해 주세요.');
    const cached = (state.data.products && state.data.products.rows) || [];
    const p = cached.find((x) => String(x.id) === String(id));
    if (p) { p.stock = stock; p.price = price; }
    toast('재고·단가를 저장했습니다');
    paintSheet();
    if (state.tab === 'products') renderProducts(false);
  } catch (err) {
    toast(err.message || '저장에 실패했습니다', true);
    if (btn) { btn.disabled = false; btn.textContent = '저장'; }
  }
}

/* =========================================================================
   탭 전환 / 새로고침
   ========================================================================= */
const RENDERERS = {
  home: renderHome,
  products: renderProducts,
  orders: renderOrders,
  docs: renderDocs,
  holds: renderHolds,
};

function switchTab(tab, force) {
  if (!TAB_META[tab]) return;
  state.tab = tab;
  const meta = TAB_META[tab];
  document.getElementById('page-title').textContent = meta.title;
  document.getElementById('page-sub').textContent = meta.sub;

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  window.scrollTo(0, 0);
  const run = RENDERERS[tab];
  if (run) {
    Promise.resolve(run(force)).catch((err) => {
      document.getElementById('view').innerHTML = errorHTML(err, '화면을 그리는 중 문제가 발생했습니다');
    });
  }
}

function updateTabDots() {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    const existing = btn.querySelector('.tab-dot');
    const show = btn.dataset.tab === 'holds' && state.pendingHolds > 0;
    if (show && !existing) {
      const dot = document.createElement('span');
      dot.className = 'tab-dot';
      btn.appendChild(dot);
    } else if (!show && existing) {
      existing.remove();
    }
  });
}

async function refresh() {
  const btn = document.getElementById('refresh-btn');
  btn.classList.add('is-busy');
  forget('partners', 'products', 'slips', 'slipIndex', 'orders', 'orderItems', 'stockMoves', 'holds');
  try {
    await RENDERERS[state.tab](true);
    toast('새로고침 완료');
  } catch (err) {
    toast(err.message || '새로고침 실패', true);
  } finally {
    btn.classList.remove('is-busy');
  }
}

/* =========================================================================
   이벤트 위임
   ========================================================================= */
function handleViewClick(e) {
  if (handleSharedAction(e)) return;

  const segBtn = e.target.closest('[data-seg-value]');
  if (segBtn) {
    const wrap = segBtn.closest('[data-seg]');
    const kind = wrap && wrap.dataset.seg;
    if (kind === 'products') state.productsSegment = segBtn.dataset.segValue;
    else state.docsSegment = segBtn.dataset.segValue;
    switchTab(state.tab);
    return;
  }
  if (e.target.closest('[data-retry]')) { refresh(); return; }
  if (e.target.closest('[data-copy-sql]')) { copySql(); return; }
  if (e.target.closest('[data-hold-new]')) { openHoldNew(); return; }
  if (e.target.closest('[data-new-slip]')) { openNewSlip(); return; }
  if (e.target.closest('[data-new-order]')) { openNewOrder(); return; }

  const filterBtn = e.target.closest('[data-filter]');
  if (filterBtn) {
    state.filter[filterBtn.dataset.filter] = filterBtn.dataset.value;
    RENDERERS[state.tab](false);
    return;
  }

  const goto = e.target.closest('[data-goto]');
  if (goto) { switchTab(goto.dataset.goto); return; }

  const slip = e.target.closest('[data-open-slip]');
  if (slip) { openSlip(slip.dataset.openSlip); return; }

  const order = e.target.closest('[data-open-order]');
  if (order) { openOrder(order.dataset.openOrder); return; }

  const product = e.target.closest('[data-open-product]');
  if (product) { openProduct(product.dataset.openProduct); return; }

  const partner = e.target.closest('[data-open-partner]');
  if (partner) { openPartner(partner.dataset.openPartner); return; }
}

/* 시트·목록 양쪽에서 쓰는 수량/보류 버튼 */
function handleSharedAction(e) {
  if (e.target.closest('[data-close="sheet"]')) { closeSheet(); return true; }
  if (e.target.closest('[data-back]')) { popSheet(); return true; }

  const step = e.target.closest('[data-step]');
  if (step) {
    const holder = step.closest('.step');
    const input = holder && holder.querySelector('[data-qty-input]');
    if (input) {
      const delta = Number(step.dataset.step) || 0;
      const min = Number(input.getAttribute('min')) || 0;
      const next = Math.max(min, (Number(input.value) || 0) + delta);
      input.value = String(next);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  }

  const saveOrder = e.target.closest('[data-save-order-qty]');
  if (saveOrder) {
    const card = saveOrder.closest('[data-order-line]');
    if (card) saveOrderQty(saveOrder.dataset.saveOrderQty, card);
    return true;
  }

  const holdFrom = e.target.closest('[data-hold-from-order]');
  if (holdFrom) { holdFromOrder(holdFrom.dataset.holdFromOrder); return true; }

  const shipOrder = e.target.closest('[data-ship-order]');
  if (shipOrder) { openNewSlip({ partnerId: shipOrder.dataset.partner, orderId: shipOrder.dataset.shipOrder }); return true; }

  const shipPartner = e.target.closest('[data-ship-partner]');
  if (shipPartner) { openNewSlip({ partnerId: shipPartner.dataset.shipPartner || '', ship: true }); return true; }

  const saveHold = e.target.closest('[data-save-hold-qty]');
  if (saveHold) {
    const card = saveHold.closest('[data-hold-card]');
    if (!card) return true;
    const qty = cardQty(card);
    if (qty <= 0) { toast('수량을 1장 이상 입력해 주세요', true); return true; }
    saveHold.disabled = true;
    (async () => {
      try {
        await saveHoldQty(saveHold.dataset.saveHoldQty, qty);
        forget('holds');
        toast(`보류 수량 ${n0(qty)}장으로 저장했습니다`);
        closeSheet();
        renderHolds(true);
      } catch (err) {
        saveHold.disabled = false;
        toast(err.message || '저장에 실패했습니다', true);
      }
    })();
    return true;
  }

  const confirmBtn = e.target.closest('[data-confirm-hold]');
  if (confirmBtn) {
    const card = confirmBtn.closest('[data-hold-card]');
    confirmHold(confirmBtn.dataset.confirmHold, card);
    return true;
  }

  const releaseBtn = e.target.closest('[data-release-hold]');
  if (releaseBtn) {
    const card = releaseBtn.closest('[data-hold-card]');
    releaseHold(releaseBtn.dataset.releaseHold, card);
    return true;
  }

  return false;
}

function handleSheetClick(e) {
  if (handleSharedAction(e)) return;

  if (e.target.closest('[data-copy-sql]')) { copySql(); return; }
  if (e.target.closest('[data-hold-new]')) { openHoldNew(); return; }

  const saveProductBtn = e.target.closest('[data-save-product]');
  if (saveProductBtn) { saveProductEdits(saveProductBtn.dataset.saveProduct); return; }

  const slip = e.target.closest('[data-open-slip]');
  if (slip) { openSlip(slip.dataset.openSlip); return; }
}

function handleSheetInput(e) {
  const input = e.target.closest('[data-qty-input]');
  if (!input) return;
  const line = input.closest('[data-order-line]');
  if (line) {
    const price = Number(line.dataset.price) || 0;
    const qty = Number(input.value) || 0;
    const amountEl = line.querySelector('[data-line-amount]');
    if (amountEl) amountEl.textContent = won(qty * price);
    const saveBtn = line.querySelector('[data-save-order-qty]');
    const hint = line.querySelector('[data-save-hint]');
    const base = Number(input.dataset.base);
    const changed = Number.isFinite(base) ? qty !== base : true;
    if (saveBtn) saveBtn.hidden = !changed;
    if (hint) hint.hidden = !changed;
    return;
  }

  const holdCardEl = input.closest('[data-hold-card]');
  if (holdCardEl) {
    const price = Number(holdCardEl.dataset.price) || 0;
    const qty = Number(input.value) || 0;
    const amountEl = holdCardEl.querySelector('[data-hold-amount]');
    if (amountEl) amountEl.textContent = won(-(qty * price));
    const saveBtn = holdCardEl.querySelector('[data-save-hold-qty]');
    const hint = holdCardEl.querySelector('[data-save-hint]');
    if (saveBtn) saveBtn.hidden = false;
    if (hint) hint.hidden = false;
  }
}

function copySql() {
  const text = HOLDS_SQL;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast('SQL을 복사했습니다'),
      () => toast('복사에 실패했습니다. 아래 SQL을 길게 눌러 복사해 주세요', true),
    );
  } else {
    toast('아래 SQL을 길게 눌러 복사해 주세요');
  }
}

function openHoldNew() {
  if (state.holdsMissing) {
    toast('보류 테이블(defect_holds)을 먼저 생성해 주세요', true);
    return;
  }
  openHoldForm({});
}

/* =========================================================================
   로그인 / 부트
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
  document.getElementById('sheet').hidden = true;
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

function bindAppChrome() {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.getElementById('refresh-btn').addEventListener('click', refresh);
  document.getElementById('logout-btn').addEventListener('click', async () => {
    if (!sb) return;
    await sb.auth.signOut();
    state.data = {};
    state.tab = 'home';
    showLogin();
    toast('로그아웃했습니다.');
  });

  document.getElementById('view').addEventListener('click', handleViewClick);
  document.getElementById('view').addEventListener('input', handleSheetInput);
  document.getElementById('sheet').addEventListener('click', (e) => {
    if (e.target.closest('[data-close="sheet"]') || e.target.classList.contains('sheet-backdrop')) {
      closeSheet();
    }
  });
  document.getElementById('sheet-body').addEventListener('click', handleSheetClick);
  document.getElementById('sheet-body').addEventListener('input', handleSheetInput);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
  });
}

async function boot() {
  bindAppChrome();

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
