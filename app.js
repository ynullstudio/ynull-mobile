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

/* 불량 사유 (데스크탑 HOLD_REASONS 와 같은 목록 · 체크로 여러 개, 저장은 '잡사, 워싱 불량' 처럼 쉼표로)
   2026-12-17 추가: 잡사 · 원단 기스 · 봉제 불량(기름때) · 워싱 불량 · 사이즈 불량 */
const REASONS = ['잡사', '원단 기스', '원단 불량', '봉제 불량(기름때)', '봉제 불량', '워싱 불량', '사이즈 불량', '오염', '기타', '미송 보류'];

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
  filter: { slipsPartner: 'all', ordersPartner: 'all', stock: 'all', recvKind: '판매처', recvDue: 'due' },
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
/* 대표 계정인지 (profit.js 의 PROFIT_GATE — DB 함수 ypos_bank_owner() 가 참인 로그인).
   개인적인 화면(불량 사유·차감 내역서·와이널 발주서·공장별 공임·월 매출 목표판·수익)은 대표만 봅니다. */
function isOwner() {
  return typeof PROFIT_GATE !== 'undefined' && PROFIT_GATE.owner === true;
}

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

  /* 잔액 계산용 전표 전체(최근 300건 제한 없음) — 미수 현황 */
  ledger: () => fetchAll('slips', (q) => q
    .select('id,partner_id,date,kind,total,vat,payment,discount')
    .order('id', { ascending: true })),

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
function productCatOptions() {
  return (typeof PROFIT_CATS !== 'undefined' && PROFIT_CATS && PROFIT_CATS.length)
    ? PROFIT_CATS
    : ['다이마루', '데님', '직기', '기타'];
}

/* 저장된 카테고리 → 없으면 수익 화면과 같은 자동 판정 */
function categoryOfProduct(p) {
  const saved = String((p && p.category) || '').trim();
  if (productCatOptions().includes(saved)) return saved;
  return typeof profitCatAuto === 'function' ? profitCatAuto(p && p.code, p && p.name) : '기타';
}

function productCard(p) {
  const code = nonEmpty(p.code) ? String(p.code) : '—';
  const opts = [p.color, p.size].filter(nonEmpty).join(' · ');
  const stock = num(p.stock);
  const stockText = stock === null ? '—' : `${nf.format(stock)}장`;
  return `<button type="button" class="item-card" data-open-product="${p.id}">
    <span class="thumb code">${esc(code)}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(p.name || '이름 없음')}</span>${p.dormant ? chip('휴면', 'chip-warn') : ''}</span>
      <span class="item-sub">${opts ? `<span>${esc(opts)}</span>` : '<span>옵션 없음</span>'}<span class="dot">·</span><span>${esc(categoryOfProduct(p))}</span></span>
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
  const opts = kind === 'products' ? [['list', '상품'], ['moves', '입출고']] : [['slips', '전표'], ['partners', '거래처'], ['recv', '미수']].concat(state.bankAccess === true || state.bankAccess === 'missing' ? [['bank', '입출금']] : []);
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
  if (state.docsSegment === 'recv') {
    if (!state.data.ledger) view.innerHTML = skeletonList(4);
    await renderReceivables(view, force);
    return;
  }
  if (state.docsSegment === 'bank') {
    view.innerHTML = skeletonList(4);
    await renderBank(view, force); // bank.js
    return;
  }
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
  const top = sheetState.stack[sheetState.stack.length - 1];
  if (top.stale && top.reload) { top.stale = false; paintSheet(); top.reload(); return; }
  paintSheet();
}

/* 시트가 열려 있으면 위에 쌓고(뒤로 가기 가능), 아니면 새로 연다 */
function presentSheet(view) {
  const sheet = document.getElementById('sheet');
  if (sheetState.stack.length && sheet && !sheet.hidden) pushSheet(view);
  else openSheet(view);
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
  let partners = byId(ptRes.ok ? ptRes.value : []);
  let summary = slipSummaryMap(idxRes.ok ? idxRes.value : []);
  const cached = (state.data.slips && state.data.slips.rows) || [];
  let slip = cached.find((s) => String(s.id) === String(id));

  async function fetchSlip() {
    const { data: rows, error } = await sb.from('slips').select('*').eq('id', id).limit(1);
    if (error || !rows || !rows.length) return null;
    return rows[0];
  }
  if (!slip) {
    slip = await fetchSlip();
    if (!slip) {
      toast('전표를 불러오지 못했습니다', true);
      return;
    }
  }

  const sheet = {
    reload: async () => {
      const fresh = await fetchSlip();
      if (!fresh) { toast('전표가 삭제됐거나 불러오지 못했습니다', true); popSheet(); return; }
      slip = fresh;
      const [p2, i2] = await Promise.all([settle(data('partners')), settle(data('slipIndex'))]);
      if (p2.ok) partners = byId(p2.value);
      if (i2.ok) summary = slipSummaryMap(i2.value);
      if (sheetState.stack[sheetState.stack.length - 1] === sheet) paintSheet();
    },
    html: () => {
      const sum = summary.get(slip.id) || { count: 0, qty: 0 };
      const total = num(slip.total) || 0;
      const vat = num(slip.vat) || 0;
      const pay = num(slip.payment) || 0;
      const disc = num(slip.discount) || 0;
      const payWord = slip.kind === '매입' ? '지급' : '입금';
      return `${sheetHead(partnerLabel(partners, slip.partner_id), `전표 #${slip.id} · ${esc(fmtDateLabel(slip.date, slip.time))}`, {
        actions: nonEmpty(slip.kind) ? badge(slipKindLabel(slip, sum.qty), total < 0 ? 'danger' : 'accent') : '',
      })}
      <div class="action-row slip-actions">
        <button type="button" class="btn-primary btn-inline" data-receipt-img="${slip.id}">영수증 이미지</button>
        <button type="button" class="btn-ghost btn-inline" data-edit-slip="${slip.id}">전표 수정</button>
        <button type="button" class="btn-ghost btn-inline" data-open-ledger="${slip.partner_id}">업체내역</button>
      </div>
      <div class="summary-strip cols-2">
        <div><span class="k">품목 · 수량</span><span class="v">${n0(sum.count)}건 · ${n0(sum.qty)}장</span></div>
        <div><span class="k">합계금액</span><span class="v${total < 0 ? ' neg' : ''}">${won(total + vat)}</span></div>
        <div><span class="k">공급가액</span><span class="v${total < 0 ? ' neg' : ''}">${won(total)}</span></div>
        <div><span class="k">부가세</span><span class="v${vat < 0 ? ' neg' : ''}">${won(vat)}</span></div>
        ${pay || disc ? `<div><span class="k">${payWord}</span><span class="v" style="color:var(--ok)">${won(pay)}</span></div>
        <div><span class="k">할인</span><span class="v">${won(disc)}</span></div>` : ''}
      </div>
      <div id="slip-items"><div class="skel skel-line" style="margin:6px 0"></div><div class="skel skel-row"></div></div>
      ${nonEmpty(slip.memo) ? `<div class="card" style="margin-top:14px"><div class="muted" style="font-size:11.5px;margin-bottom:4px">전표 메모</div><div style="font-size:13.5px">${esc(slip.memo)}</div></div>` : ''}
      <details class="more">
        <summary>전표 정보</summary>
        <dl class="kv">
          <div class="kv-row"><dt>구분</dt><dd>${esc(slip.kind || '—')}</dd></div>
          <div class="kv-row"><dt>${payWord}</dt><dd>${won(slip.payment)}</dd></div>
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
        let html = '';
        if (items.length) {
          const qty = items.reduce((a, r) => a + (num(r.qty) || 0), 0);
          const amount = items.reduce((a, r) => a + (num(r.amount) || 0), 0);
          html = `
          <div class="sheet-section-title"><span>품목 내역</span><span class="count">${n0(items.length)}건 · ${n0(qty)}장</span></div>
          <div class="line-list">${items.map(itemLine).join('')}</div>
          <div class="total-row"><span>합계</span><b class="${amount < 0 ? 'neg' : ''}">${won(amount)}</b></div>`;
        }
        // 매입처 지급 전표: 이 지급으로 갚은 매입 전표와 그 세부 내역 (데스크탑 영수증 아래 '지급 내역'과 같음)
        if (slip.kind === '매입' && (num(slip.payment) || 0) > 0) {
          const [partner, pslips] = await Promise.all([partnerById(slip.partner_id), fetchPartnerSlips(slip.partner_id)]);
          const groups = await paidForLines(slip.id, partner, pslips);
          if (groups.length) {
            html += `<div class="sheet-section-title" style="margin-top:14px"><span>지급 내역</span><span class="count">이 지급으로 갚은 매입</span></div>
            ${groups.map(([head, lines, use, whole, gid]) => `<div class="card" style="margin-bottom:8px"${gid ? ` data-push-slip="${gid}"` : ''}>
              <div style="font-weight:700;font-size:13.5px;margin-bottom:4px">${esc(head)}</div>
              ${lines.map(([name, price, qty, amount]) => `<div class="line-sub" style="display:flex;gap:6px">
                <span style="flex:1">${esc(name)}${qty || price ? ` · ${n0(qty)} × ${won(price)}` : ''}</span>
                <span class="line-amount${amount < 0 ? ' neg' : ''}">${won(amount)}</span></div>`).join('')}
              <div class="total-row"><span>${use === whole ? '이번 지급' : `이번 지급 (전표 ${won(whole)} 중)`}</span><b>${won(use)}</b></div>
            </div>`).join('')}`;
          }
        }
        box.innerHTML = html || emptyHTML('연결된 품목이 없습니다');
      } catch (err) {
        box.innerHTML = `<p class="muted" style="font-size:13px">품목을 불러오지 못했습니다: ${esc(err.message || err)}</p>`;
      }
    },
  };
  presentSheet(sheet);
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

  const word = isBuyer(p) ? '미지급' : '미수';
  const view = {
    reload: () => paintSheet(),
    html: () => `${sheetHead(p.name || '거래처', esc(p.kind || '거래처'), { actions: chip(`전표 ${n0(own.length)}건`) })}
      <div class="action-row" style="margin:0 0 10px">
        <button type="button" class="btn-primary btn-inline" data-open-ledger="${p.id}">업체내역</button>
        <button type="button" class="btn-ghost btn-inline" data-pay-partner="${p.id}">+ ${isBuyer(p) ? '지급' : '입금'} 등록</button>
        ${isBuyer(p) ? '' : `<button type="button" class="btn-ghost btn-inline" data-pending-doc="${p.id}">미송내역 이미지</button>`}
        ${!isBuyer(p) && isOwner() ? `<button type="button" class="btn-ghost btn-inline" data-deduct-doc="${p.id}">차감 내역서</button>` : ''}
      </div>
      ${!isBuyer(p) && isOwner() ? deductModeHTML(p) : ''}
      <div class="summary-strip cols-2">
        <div><span class="k">현재 ${word}</span><span class="v" data-partner-balance>…</span></div>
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
    after: async (body) => {
      const el = body.querySelector('[data-partner-balance]');
      try {
        const all = await fetchPartnerSlips(p.id);
        const bal = shownBalance(p.kind, partnerBalance(p, all));
        el.textContent = won(bal);
        el.classList.toggle('neg', bal < 0);
      } catch (err) {
        el.textContent = '—';
      }
    },
  };
  presentSheet(view);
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
        <div class="kv-row"><dt>카테고리</dt><dd>${esc(p.category || '자동')}</dd></div>
        <div class="kv-row"><dt>상태</dt><dd>${p.dormant ? '휴면' : '판매중'}</dd></div>
      </dl>
      <div class="sheet-section-title"><span>재고·단가·카테고리 수정</span><span class="count">즉시 저장</span></div>
      <div class="card" style="display:grid;gap:10px">
        <div class="form-grid">
          <label class="field"><span>현재고 (장)</span><input type="text" inputmode="numeric" pattern="[0-9]*" value="${num(p.stock) || 0}" data-edit-stock /></label>
          <label class="field"><span>단가 (원)</span><input type="text" inputmode="numeric" pattern="[0-9]*" value="${num(p.price) || 0}" data-edit-price /></label>
          <label class="field"><span>원가 (1장 기준, 원)</span><input type="text" inputmode="numeric" pattern="[0-9]*" value="${num(p.cost) ? nf.format(Math.round(num(p.cost))) : ''}" placeholder="0" data-edit-cost /></label>
        </div>
        <div class="field"><span>카테고리 (수익 분배) <i class="pnl-field-hint">데님·직기만 디자이너와 나눔</i></span>
          <div class="seg pnl-seg" data-product-catseg data-current="${esc(categoryOfProduct(p))}">
            ${productCatOptions().map((c) => `<button type="button" data-product-catset="${esc(c)}" class="${categoryOfProduct(p) === c ? 'is-active' : ''}">${esc(c)}</button>`).join('')}
          </div>
        </div>
        <button type="button" class="btn-primary" style="padding:11px" data-save-product="${p.id}">저장</button>
      </div>
      ${isOwner() ? `<div data-cost-parts="${p.id}"></div>` : ''}
      <div class="sheet-section-title"><span>최근 입출고</span><span class="count">${n0(moves.length)}건</span></div>
      <div class="list">${moves.slice(0, 10).map(moveCard).join('') || emptyHTML('입출고 기록이 없습니다')}</div>`,
    after: (body) => { if (isOwner()) costPartsMount(body, p); },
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
      <div class="action-row" style="margin:4px 0 8px">
        <button type="button" class="btn-ghost btn-inline" data-order-doc="${order.id}">주문확인서 이미지</button>
        ${isOwner() ? `<button type="button" class="btn-ghost btn-inline" data-po-doc="${order.id}">와이널 발주서</button>` : ''}
        <button type="button" class="btn-ghost btn-inline" data-pending-doc="${order.partner_id}">미송내역 이미지</button>
      </div>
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
  return `<div class="hold-card" data-hold-card="${hold.id}" data-price="${price}" tabindex="0">
    <div class="hold-head">
      <label class="hold-pick" title="여러 개 고르기 (Ctrl+Space)"><input type="checkbox" data-hold-pick="${hold.id}" aria-label="이 보류 고르기" /></label>
      <span class="partner">${esc(partner)}</span>
      <span class="spacer"></span>
      ${isOwner() ? chip(hold.reason || '기타', hold.reason === '미송 보류' ? 'chip-warn' : 'chip-danger') : ''}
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
      ${nonEmpty(hold.factory) ? `<span class="dot">·</span><span>공장 ${esc(hold.factory)}</span>` : ''}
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
        ${isOwner() && nonEmpty(hold.reason) ? `<span class="dot">·</span><span>${esc(hold.reason)}</span>` : ''}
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
    ${pending.length ? `<div class="action-row hold-bulk" style="margin:0 0 8px;flex-wrap:wrap">
      <button type="button" class="btn-danger btn-inline" data-holds-confirm-picked disabled>선택 불량 확정</button>
      <button type="button" class="btn-ghost btn-inline" data-holds-release-picked disabled>선택 정상 복귀</button>
      <button type="button" class="btn-ghost btn-inline" data-holds-pick-all>전체 고르기</button>
      ${isOwner() ? '<button type="button" class="btn-ghost btn-inline" data-deduct-doc-pick>차감 내역서</button>' : ''}
    </div>` : (isOwner() ? '<div class="action-row" style="margin:0 0 8px"><button type="button" class="btn-ghost btn-inline" data-deduct-doc-pick>차감 내역서</button></div>' : '')}
    <div class="list">${pending.length ? pending.map((h) => holdCard(h, partners, products)).join('') : emptyHTML('보류 중인 항목이 없습니다', '불량 반품은 먼저 여기에 담아 두고, 확인 후 확정하세요')}</div>

    ${done.length ? `<details class="more">
      <summary>처리 완료 내역 (${n0(done.length)}건)</summary>
      <div class="list" style="margin-top:8px">${done.map((h) => doneHoldCard(h, partners, products)).join('')}</div>
    </details>` : ''}
    <p class="note">불량 확정 시 거래처 매출에서 음수 전표가 생성됩니다 (재고는 별도 조정)</p>
  `;
}

/* ── 보류 등록 폼 ──────────────────────────────────────────── */
/* v20 (2026-12-17 대표님 요청)
   · 불량 한 번에 고르기: 품목을 여러 개 담아 한 번에 등록 (줄마다 수량·단가·공장)
   · 사유는 체크(여러 개) — 잡사 · 원단 기스 · 봉제 불량(기름때) · 워싱 불량 · 사이즈 불량 추가, 나머지는 메모 칸
   · 공장 칸: 그 품번을 맡았던 공장만 목록에(원가 공임 기록 기준), 하나면 자동, 모르면 '미확인' */
const HOLD_FACTORY_UNKNOWN = '미확인';
const holdFactoryCache = new Map();

async function holdFactoriesOf(code) {
  const key = String(code || '');
  if (!key) return [];
  if (holdFactoryCache.has(key)) return holdFactoryCache.get(key);
  let list = [];
  try {
    const { data: rows, error } = await sb.rpc('ypos_product_factories', { p_code: key });
    if (!error) list = (rows || []).map((r) => (typeof r === 'string' ? r : Object.values(r || {})[0])).filter(nonEmpty);
  } catch (e) { /* 함수가 아직 없으면 미확인만 */ }
  holdFactoryCache.set(key, list);
  return list;
}

async function openHoldForm(prefill) {
  const pre = prefill || {};
  await Promise.all([settle(data('partners')), settle(data('products'))]);
  const formId = `hold-form-${Date.now()}`;
  const products = (state.data.products && state.data.products.rows) || [];
  const lines = []; // { product, qty, price, factory, factories }
  const preReasons = String(pre.reason || '').split(',').map((s) => s.trim()).filter(Boolean);

  const lineLabel = (p) => `${p.code ? `${p.code} · ` : ''}${p.name || ''}${[p.color, p.size].filter(nonEmpty).length ? ` (${[p.color, p.size].filter(nonEmpty).join(' ')})` : ''}`;

  const view = {
    html: () => `${sheetHead('보류 등록', '불량 반품을 일단 보류함에 담아 둡니다 · 여러 품목을 한 번에 담을 수 있어요')}
      <form class="form-card" id="${formId}" data-hold-form novalidate>
        <label class="field">
          <span>거래처</span>
          <select name="partner_id" data-partner-select required>
            <option value="">거래처 선택</option>
            ${(state.data.partners && state.data.partners.rows || []).map((p) => `<option value="${p.id}"${String(pre.partner_id) === String(p.id) ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </label>

        <div class="field">
          <span>품목 추가 (검색 후 누르면 담깁니다 · 여러 개 가능)</span>
          <input type="search" data-product-query placeholder="품번·품명·색상 검색" autocomplete="off" enterkeyhint="search" />
          <div class="picker-list" data-product-results style="margin-top:8px"></div>
        </div>
        <div class="field"><span>담은 품목</span><div class="line-list" data-hold-lines></div></div>

        <div class="field">
          <span>사유 (여러 개 체크 가능 · 그 밖의 사유는 메모에)</span>
          <div class="filter-row hold-reasons">${REASONS.map((r) => {
            const on = preReasons.length ? preReasons.includes(r) : false;
            return `<label class="filter-chip${on ? ' is-active' : ''}"><input type="checkbox" name="reason" value="${esc(r)}"${on ? ' checked' : ''} hidden />${esc(r)}</label>`;
          }).join('')}</div>
        </div>

        <label class="field"><span>날짜</span><input name="hold_date" type="date" value="${pre.hold_date || todayISO()}" /></label>
        <label class="field"><span>메모</span><textarea name="memo" placeholder="예: 11/25 트렌디 납품분, 밑단 봉제 터짐">${esc(pre.memo || '')}</textarea></label>

        <p class="form-error" data-form-error hidden></p>
        <button class="btn-primary" type="submit">보류로 등록</button>
      </form>`,
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      const results = form.querySelector('[data-product-results]');
      const queryInput = form.querySelector('[data-product-query]');
      const linesEl = form.querySelector('[data-hold-lines]');

      const paintLines = () => {
        linesEl.innerHTML = lines.length ? lines.map((l, i) => {
          const facs = l.factories || [];
          const opts = facs.concat(facs.includes(l.factory) || l.factory === HOLD_FACTORY_UNKNOWN || !l.factory ? [] : [l.factory]);
          return `<div class="line" data-hold-line="${i}">
            <div class="line-main"><span class="line-name">${esc(lineLabel(l.product))}</span>
              <span style="flex:1"></span><button type="button" class="x" data-hold-line-remove="${i}" aria-label="빼기">✕</button></div>
            <div class="form-grid" style="margin-top:6px">
              <label class="field"><span>수량</span><input type="number" inputmode="numeric" min="1" step="1" value="${l.qty}" data-hold-line-qty="${i}" /></label>
              <label class="field"><span>단가 (원)</span><input type="number" inputmode="numeric" min="0" step="1" value="${l.price}" data-hold-line-price="${i}" /></label>
            </div>
            <label class="field" style="margin-top:6px"><span>공장${facs.length === 1 ? ' (맡은 공장 1곳 · 자동)' : facs.length ? ` (맡은 공장 ${facs.length}곳)` : ' (공임 기록 없음)'}</span>
              <select data-hold-line-factory="${i}">
                ${opts.map((f) => `<option value="${esc(f)}"${l.factory === f ? ' selected' : ''}>${esc(f)}</option>`).join('')}
                <option value="${HOLD_FACTORY_UNKNOWN}"${l.factory === HOLD_FACTORY_UNKNOWN || !l.factory ? ' selected' : ''}>${HOLD_FACTORY_UNKNOWN}</option>
              </select></label>
          </div>`;
        }).join('') : '<p class="muted" style="font-size:12.5px;margin:4px 2px">위에서 품목을 검색해 눌러 담아 주세요.</p>';
      };

      const addLine = async (p, qty, price) => {
        if (lines.some((l) => String(l.product.id) === String(p.id))) { toast('이미 담은 품목입니다'); return; }
        const line = { product: p, qty: qty || 1, price: price !== undefined && price !== null ? price : (num(p.price) || 0), factory: HOLD_FACTORY_UNKNOWN, factories: [] };
        lines.push(line);
        paintLines();
        line.factories = await holdFactoriesOf(p.code);
        if (line.factories.length === 1) line.factory = line.factories[0];
        paintLines();
      };

      const renderResults = () => {
        const q = (queryInput.value || '').trim().toLowerCase();
        const list = products
          .filter((p) => !q || [p.code, p.name, p.color, p.size].join(' ').toLowerCase().includes(q))
          .slice(0, 30);
        results.innerHTML = list.length
          ? list.map((p) => `<button type="button" class="picker-item${lines.some((l) => l.product.id === p.id) ? ' is-active' : ''}" data-pick-product="${p.id}">
              <span class="pi-title">${esc(p.name || '')}</span>
              <span class="pi-sub">${esc(String(p.code || ''))}${[p.color, p.size].filter(nonEmpty).length ? ` · ${esc([p.color, p.size].filter(nonEmpty).join(' · '))}` : ''} · 재고 ${n0(p.stock)}장</span>
            </button>`).join('')
          : '<div class="picker-item" style="cursor:default"><span class="pi-sub">검색 결과가 없습니다</span></div>';
      };

      if (pre.product_id) {
        const p = products.find((x) => String(x.id) === String(pre.product_id));
        if (p) addLine(p, pre.qty || 1, pre.unit_price !== undefined && pre.unit_price !== '' ? num(pre.unit_price) : undefined);
      }
      paintLines();
      renderResults();

      queryInput.addEventListener('input', renderResults);
      form.addEventListener('change', (e) => {
        if (e.target.matches('input[name="reason"]')) {
          e.target.closest('.filter-chip').classList.toggle('is-active', e.target.checked);
          return;
        }
        const f = e.target.closest('[data-hold-line-factory]');
        if (f) { const l = lines[Number(f.dataset.holdLineFactory)]; if (l) l.factory = f.value; }
      });
      form.addEventListener('input', (e) => {
        const q = e.target.closest('[data-hold-line-qty]');
        if (q) { const l = lines[Number(q.dataset.holdLineQty)]; if (l) l.qty = Math.round(Number(q.value) || 0); return; }
        const pr = e.target.closest('[data-hold-line-price]');
        if (pr) { const l = lines[Number(pr.dataset.holdLinePrice)]; if (l) l.price = pr.value === '' ? null : Math.round(Number(pr.value)); }
      });
      form.addEventListener('click', (e) => {
        const pick = e.target.closest('[data-pick-product]');
        if (pick) {
          const p = products.find((x) => String(x.id) === pick.dataset.pickProduct);
          if (p) addLine(p).then(renderResults);
          return;
        }
        const rm = e.target.closest('[data-hold-line-remove]');
        if (rm) {
          lines.splice(Number(rm.dataset.holdLineRemove), 1);
          paintLines();
          renderResults();
        }
      });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = form.querySelector('[data-form-error]');
        const fail = (msg) => { errEl.textContent = msg; errEl.hidden = false; };
        errEl.hidden = true;

        const fd = new FormData(form);
        const partnerId = fd.get('partner_id');
        const reasons = fd.getAll('reason').map(String).filter(Boolean);
        const reason = reasons.length ? reasons.join(', ') : '기타';
        const memo = String(fd.get('memo') || '').trim();
        const holdDate = fd.get('hold_date') || todayISO();

        if (!partnerId) return fail('거래처를 선택해 주세요.');
        if (!lines.length) return fail('품목을 하나 이상 담아 주세요.');
        if (lines.some((l) => !l.qty || l.qty <= 0)) return fail('수량을 1장 이상 입력해 주세요.');
        if (lines.some((l) => l.price === null || l.price === undefined || !Number.isFinite(l.price) || l.price < 0)) return fail('단가를 입력해 주세요.');

        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        btn.textContent = '등록 중…';

        const rows = lines.map((l) => {
          const row = {
            partner_id: Number(partnerId),
            product_id: Number(l.product.id),
            qty: Math.round(l.qty),
            unit_price: Math.round(l.price),
            reason,
            memo,
            status: 'pending',
            hold_date: holdDate,
            factory: l.factory || HOLD_FACTORY_UNKNOWN,
          };
          if (pre.order_item_id && String(l.product.id) === String(pre.product_id)) row.order_item_id = pre.order_item_id;
          return row;
        });

        let { error } = await sb.from('defect_holds').insert(rows);
        if (error && String(error.code) === 'PGRST204' && /factory/.test(error.message || '')) {
          // v20 SQL 실행 전: 공장 칸 없이 저장하고 메모에 공장을 남긴다
          const plain = rows.map(({ factory, ...r }) => ({ ...r, memo: [r.memo, factory && factory !== HOLD_FACTORY_UNKNOWN ? `공장: ${factory}` : ''].filter(Boolean).join(' · ') }));
          ({ error } = await sb.from('defect_holds').insert(plain));
        }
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
        toast(rows.length > 1 ? `${rows.length}개 품목을 보류로 등록했습니다` : '보류로 등록했습니다');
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
        <div class="form-grid">
          <label class="field"><span>입금</span><input type="number" inputmode="numeric" name="payment" placeholder="0" /></label>
          <label class="field"><span>할인</span><input type="number" inputmode="numeric" name="discount" placeholder="0" /></label>
        </div>
        <p class="note" style="text-align:left;padding:2px">등록하면 상품 재고가 판매 수량만큼 줄고(반품은 늘고), 주문에서 불러온 줄은 그 주문의 출고 수량이 올라 미송이 줄어듭니다.</p>
        <div data-hold-merge hidden></div>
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
        const payment = Math.round(Number(fd.get('payment')) || 0);
        const discount = Math.round(Number(fd.get('discount')) || 0);
        if (!partnerId) return formErrorShow(form, '거래처를 선택해 주세요.');
        if (!lines.length && !payment && !discount) return formErrorShow(form, '품목이나 입금액을 입력해 주세요.');
        if (kind === '반품' && lines.some((l) => l.order_item_id)) {
          return formErrorShow(form, '주문에서 불러온 줄은 판매(출고)로만 등록할 수 있어요. 반품은 상품을 검색해 담아 주세요.');
        }
        const over = lines.filter((l) => l.order_item_id && (Number(l.qty) || 0) > (Number(l.remain) || 0));
        if (!form.dataset.overOk && over.length && !window.confirm(`미송보다 많이 보내는 줄이 ${over.length}줄 있습니다. 그대로 등록할까요?`)) return;
        form.dataset.overOk = '1';

        /* 출고 장끼 합치기 묻기 (2026-12-17): 그 거래처에 불량 보류가 있으면 「합칠까요?」 — 일부만 / 전부 / 다음에 (extras.js) */
        if (kind === '판매' && lines.length && form.dataset.holdMergePartner !== String(partnerId)) {
          const asked = await holdMergeAsk(form, partnerMap.get(Number(partnerId)) || partnerMap.get(partnerId), () => form.requestSubmit());
          if (asked) return; // 고른 뒤 다시 제출됩니다
        }
        const mergeHolds = form.dataset.holdMergePartner === String(partnerId) ? (form._mergeHolds || []) : [];

        const sign = kind === '반품' ? -1 : 1;
        const t = ed.totals();
        const mergeLines = mergeHolds.map(holdMergeLine);
        if (mergeLines.length) {
          const supply = lines.reduce((a, l) => a + sign * (Number(l.qty) || 0) * (Number(l.price) || 0), 0)
            + mergeLines.reduce((a, l) => a + l.qty * l.price, 0);
          t.vat = partnerVatOn(partnerMap.get(Number(partnerId)) || partnerMap.get(partnerId)) ? calcVat(supply) : 0;
        }
        const btn = form.querySelector('button[type="submit"]');
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = '등록 중…';

        let saved;
        try {
          if (!lines.length) {
            // 상품 없이 입금·할인만 (데스크탑 판매 화면에서 품목 없이 입금만 처리한 것과 같음)
            const partner = partnerMap.get(Number(partnerId)) || partnerMap.get(partnerId) || { id: partnerId };
            saved = { id: await savePaymentSlip({ date, partner, payment, discount, memo }) };
          } else {
            saved = await saveSaleSlip({
              date,
              partnerId,
              memo: mergeLines.length ? [memo, `불량 차감 ${mergeLines.length}건`].filter(Boolean).join(' · ') : memo,
              vat: t.vat,
              items: lines.map((l) => ({ ...l, qty: sign * (Number(l.qty) || 0) })).concat(mergeLines),
            });
            if (mergeHolds.length) await holdMergeDone(mergeHolds, saved.id);
            if (payment || discount) {
              // 데스크탑 save_slip 은 같은 전표에 입금·할인을 함께 적는다
              const { error: payErr } = await sb.from('slips').update({ payment, discount }).eq('id', saved.id);
              if (payErr) toast(`전표 #${saved.id}는 저장됐지만 입금·할인을 적지 못했습니다. 전표 수정에서 다시 넣어 주세요.`, true);
            }
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = label;
          return formErrorShow(form, err.message || '전표를 저장하지 못했습니다.');
        }

        forget('slips', 'slipIndex', 'products', 'orderItems', 'orders', 'ledger');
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
  const costInput = body.querySelector('[data-edit-cost]');
  if (!stockInput || !priceInput) return;
  const rawStock = String(stockInput.value).trim();
  const rawPrice = String(priceInput.value).trim();
  const rawCost = costInput ? String(costInput.value).trim().replace(/,/g, '') : '';
  if (rawStock === '' || rawPrice === '') {
    toast('재고와 단가를 입력해 주세요', true);
    return;
  }
  const catSeg = body.querySelector('[data-product-catseg]');
  const catOn = catSeg ? catSeg.querySelector('[data-product-catset].is-active') : null;
  const category = catOn ? catOn.dataset.productCatset : '';
  const stock = Math.round(Number(rawStock));
  const price = Math.round(Number(rawPrice));
  if (!Number.isFinite(stock) || !Number.isFinite(price) || stock < 0 || price < 0) {
    toast('재고와 단가를 0 이상의 숫자로 입력해 주세요', true);
    return;
  }
  /* 원가 — 비우면 0(미입력)으로 저장. 한 번 들어간 원가도 여기서 다시 고칩니다. */
  const cost = rawCost === '' ? 0 : Math.round(Number(rawCost));
  if (!Number.isFinite(cost) || cost < 0) {
    toast('원가를 0 이상의 숫자로 입력해 주세요', true);
    return;
  }
  const btn = body.querySelector('[data-save-product]');
  if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }
  try {
    const patch = { stock, price, cost };
    if (category) patch.category = category;
    const { data: rows, error } = await sb.from('products').update(patch).eq('id', id).select('id,stock,price,category,cost');
    if (error) throw error;
    if (!rows || !rows.length) throw new Error('저장된 행이 없습니다. 권한을 확인해 주세요.');
    const cached = (state.data.products && state.data.products.rows) || [];
    const p = cached.find((x) => String(x.id) === String(id));
    if (p) { p.stock = stock; p.price = price; p.cost = cost; if (category) p.category = category; }
    forget('products');
    toast(`저장했습니다 · 원가 ${won(cost)}${category ? ` · 카테고리 ${category}` : ''}`);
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
/* =========================================================================
   데스크탑(재고매출관리.py)과 같은 장부 규칙 — 잔액·업체내역·미수
   ========================================================================= */
const WEEK = '월화수목금토일';
const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', '2XL', 'XXL', '3XL', 'XXXL', '4XL', '5XL', 'FREE', 'F'];
const LENGTHS = ['롱', '미디', '숏', '크롭'];

/* 2026-11-30 → 2026-11-30(월) (데스크탑 date_label) */
function dateLabel(d) {
  const s = String(d || '');
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return s;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (isNaN(dt.getTime())) return s;
  return `${s}(${WEEK[(dt.getDay() + 6) % 7]})`;
}

/* 사이즈 정렬 순서 (데스크탑 size_rank) */
function sizeRank(s) {
  const u = String(s || '').toUpperCase();
  for (let i = 0; i < LENGTHS.length; i += 1) {
    const ln = LENGTHS[i];
    if (u.startsWith(ln)) {
      const rest = u.slice(ln.length);
      const base = SIZE_ORDER.includes(rest) ? SIZE_ORDER.indexOf(rest) : (rest ? 98 : -1);
      return (i + 1) * 100 + base;
    }
  }
  return SIZE_ORDER.includes(u) ? SIZE_ORDER.indexOf(u) : 100;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/* 영수증 품명: '품번 품명/칼라/사이즈' (데스크탑 item_title) */
function itemTitle(it) {
  const code = String(it.code === null || it.code === undefined ? '' : it.code);
  const name = String(it.name || '');
  const head = name.startsWith(code) ? name : `${code} ${name}`;
  const opt = [it.color, it.size].filter(nonEmpty).join('/');
  return opt ? `${head}/${opt}` : head;
}

const safeName = (text) => String(text || '').replace(/[^0-9A-Za-z가-힣()_-]/g, '_');

/* 매입처는 잔액 부호를 뒤집어 '미지급'으로 보여 준다 (데스크탑 shown_balance) */
const shownBalance = (partnerKind, raw) => (partnerKind === '매입처' ? -raw : raw);
const isBuyer = (p) => Boolean(p && p.kind === '매입처');

/* 전표 1장이 잔액에 더하는 값 (데스크탑 DELTA: 판매 +(합계+부가세−입금−할인), 매입은 반대) */
function slipDelta(s) {
  const v = (num(s.total) || 0) + (num(s.vat) || 0) - (num(s.payment) || 0) - (num(s.discount) || 0);
  return s.kind === '매입' ? -v : v;
}

/* 상품 없이 돈만 오간 전표는 '입금'/'지급'(할인만이면 '할인') — 데스크탑 slip_kind_label */
function slipKindLabel(s, qty) {
  if (!(num(s.total) || 0) && !(qty || 0)) {
    if (num(s.payment)) return s.kind === '매입' ? '지급' : '입금';
    if (num(s.discount)) return '할인';
  }
  return s.kind || '';
}

/* 거래처의 전표 전체 (잔액 계산용 — 날짜·번호 순) */
function fetchPartnerSlips(pid) {
  return fetchAll('slips', (q) => q
    .select('id,date,time,partner_id,kind,memo,total,payment,discount,vat,created_by')
    .eq('partner_id', pid)
    .order('date', { ascending: true })
    .order('id', { ascending: true }));
}

/* 기초잔액 + 전표들. before={date,id} 면 그 전표 이전까지 (데스크탑 DB.balance) */
function partnerBalance(partner, slips, before) {
  let b = num(partner && partner.opening) || 0;
  slips.forEach((s) => {
    if (!before || s.date < before.date || (s.date === before.date && s.id < before.id)) b += slipDelta(s);
  });
  return b;
}

/* 지급(입금) 전표가 어느 매입(판매) 전표를 갚았는지 — 데스크탑 DB.payment_allocation 과 같은 선입선출.
   slips: 그 거래처 전표 전체(날짜·번호 순). 돌려줌: { got: [[전표 또는 null=이월, 이번에 갚은 금액, 그 전표 금액]], extra } */
function paymentAllocation(sid, partner, slips) {
  const me = slips.find((r) => String(r.id) === String(sid));
  if (!me || !(num(me.payment) > 0)) return { got: [], extra: 0 };
  const opening = shownBalance(partner ? partner.kind : '', num(partner && partner.opening) || 0);
  const owed = [];
  const credit = [];
  const got = [];
  if (opening > 0) owed.push([null, opening, opening]);
  else if (opening < 0) credit.push([null, -opening]);
  const match = (row, whole, payId, amount) => { if (String(payId) === String(sid)) got.push([row, amount, whole]); };
  slips.filter((r) => r.kind === me.kind).forEach((r) => {
    const charge = (num(r.total) || 0) + (num(r.vat) || 0) - (num(r.discount) || 0);
    if (charge > 0) {
      let left = charge;
      while (left > 0 && credit.length) {
        const c = credit[0];
        const use = Math.min(left, c[1]);
        match(r, charge, c[0], use);
        c[1] -= use;
        left -= use;
        if (c[1] === 0) credit.shift();
      }
      if (left > 0) owed.push([r, left, charge]);
    } else if (charge < 0) {
      credit.push([null, -charge]);
    }
    let pay = num(r.payment) || 0;
    while (pay > 0 && owed.length) {
      const o = owed[0];
      const use = Math.min(pay, o[1]);
      match(o[0], o[2], r.id, use);
      o[1] -= use;
      pay -= use;
      if (o[1] === 0) owed.shift();
    }
    if (pay > 0) credit.push([r.id, pay]);
  });
  const extra = credit.filter((c) => String(c[0]) === String(sid)).reduce((t, c) => t + c[1], 0);
  return { got, extra };
}

/* 매입처 지급 전표: 이 지급으로 갚은 매입 전표와 그 세부 내역 — 데스크탑 App.paid_for_lines.
   [[제목, [[품명, 단가, 수량, 금액]...], 이번에 갚은 금액, 그 전표 금액, 전표 id]] */
async function paidForLines(sid, partner, slips) {
  const { got, extra } = paymentAllocation(sid, partner, slips);
  const ids = got.filter((g) => g[0]).map((g) => g[0].id);
  const items = new Map();
  for (const part of chunk(ids, 150)) {
    const rows = await fetchAll('slip_items', (q) => q.select('*').in('slip_id', part).order('id', { ascending: true }));
    rows.forEach((r) => { if (!items.has(r.slip_id)) items.set(r.slip_id, []); items.get(r.slip_id).push(r); });
  }
  const out = got.map(([r, use, whole]) => {
    if (!r) return ['이월 미지급', [], use, whole, null];
    const head = `No.${r.id}  ${dateLabel(r.date)}${nonEmpty(r.memo) ? `  ${r.memo}` : ''}`;
    const lines = (items.get(r.id) || []).map((i) => [itemTitle(i), num(i.price) || 0, num(i.qty) || 0, num(i.amount) || 0]);
    if (num(r.vat)) lines.push(['부가세', 0, 0, num(r.vat)]);
    if (num(r.discount)) lines.push(['할인', 0, 0, -num(r.discount)]);
    return [head, lines, use, whole, r.id];
  });
  if (extra > 0) out.push(['미리 지급 (아직 매입 없음)', [], extra, extra, null]);
  return out;
}

/* 전표 줄 요약 (판매 금액 / 반품 금액 / 수량) — 데스크탑 DB.slips 의 plus_amt·minus_amt·qty */
async function slipLineSums(ids) {
  const m = new Map();
  for (const part of chunk(ids, 150)) {
    const rows = await fetchAll('slip_items', (q) => q.select('slip_id,qty,amount').in('slip_id', part).order('id', { ascending: true }));
    rows.forEach((r) => {
      const s = m.get(r.slip_id) || { qty: 0, plus: 0, minus: 0 };
      const q = num(r.qty) || 0;
      const a = num(r.amount) || 0;
      s.qty += q;
      if (q > 0) s.plus += a;
      if (q < 0) s.minus -= a;
      m.set(r.slip_id, s);
    });
  }
  return m;
}

async function partnerById(id) {
  const rows = await data('partners');
  return rows.find((p) => String(p.id) === String(id)) || null;
}

/* =========================================================================
   영수증·주문확인서·미송내역 이미지 (데스크탑 receipt_data / order_doc / render_receipt_image)
   ========================================================================= */
const COMPANY_KEYS = ['company', 'address', 'phone', 'phone2', 'kakao', 'kakao2', 'owner', 'bizno', 'account', 'footer', 'paper'];

/* 우리 회사 정보 (데스크탑 [내 정보] = settings 표). 읽을 수 없으면 빈 칸으로 */
async function companyBlock() {
  if (state.company && Date.now() - state.company.at < 10 * 60 * 1000) return state.company.value;
  const conf = {};
  try {
    const { data: rows, error } = await sb.from('settings').select('key,value').in('key', COMPANY_KEYS);
    if (!error) (rows || []).forEach((r) => { conf[r.key] = String(r.value || '').trim(); });
  } catch (e) { /* 회사 정보 없이 그린다 */ }
  const c = (k) => conf[k] || '';
  const head = [
    c('address'), c('phone') && `H.P : ${c('phone')}`, c('phone2') && `H.P : ${c('phone2')}`,
    c('kakao') && `KakaoTalk : ${c('kakao')}`, c('kakao2') && `KakaoTalk : ${c('kakao2')}`,
    c('owner') && `대표 : ${c('owner')}`, c('bizno') && `사업자번호 : ${c('bizno')}`,
    c('account') && `입금계좌 : ${c('account')}`,
  ].filter(Boolean);
  const value = {
    company: c('company'), head, paper: c('paper') || '80mm',
    notes: c('footer').split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
  };
  state.company = { value, at: Date.now() };
  return value;
}

/* 영수증 한 장에 들어갈 내용 — 데스크탑 App.receipt_data 와 같은 순서·문구 */
async function receiptData(sid) {
  const { data: rows, error } = await sb.from('slips').select('*').eq('id', sid).limit(1);
  if (error) throw error;
  if (!rows || !rows.length) return null;
  const s = rows[0];
  const [itemRes, partner, pslips, company] = await Promise.all([
    sb.from('slip_items').select('*').eq('slip_id', sid).order('id', { ascending: true }),
    partnerById(s.partner_id),
    fetchPartnerSlips(s.partner_id),
    companyBlock(),
  ]);
  if (itemRes.error) throw itemRes.error;
  const items = itemRes.data || [];
  const pkind = partner ? partner.kind : '';
  const pname = partner ? partner.name : `거래처 #${s.partner_id}`;
  const prev = partnerBalance(partner, pslips, { date: s.date, id: s.id });
  const next = prev + slipDelta(s);
  const buy = s.kind === '매입';
  const payWord = buy ? '지급' : '입금';
  const q = (i) => num(i.qty) || 0;
  const a = (i) => num(i.amount) || 0;
  const saleA = items.filter((i) => q(i) > 0).reduce((t, i) => t + a(i), 0);
  const retA = -items.filter((i) => q(i) < 0).reduce((t, i) => t + a(i), 0);
  const total = num(s.total) || 0;
  const vat = num(s.vat) || 0;
  const totals = [['수량 합계', items.reduce((t, i) => t + q(i), 0), false], [`${buy ? '매입' : '판매'}금액`, saleA, false]];
  if (retA) totals.push(['반품금액', retA, false]);
  if (vat) totals.push(['부가세', vat, false]);
  totals.push(['합계', total + vat, true]);
  totals.push([payWord, num(s.payment) || 0, false]);
  if (num(s.discount)) totals.push(['할인', num(s.discount), false]);
  const payOnly = buy && !items.length && !total && !vat && (num(s.payment) || 0) > 0;
  const shownTotals = payOnly ? totals.filter((t) => t[0] === payWord || t[0] === '할인') : totals;
  const paidFor = buy && (num(s.payment) || 0) > 0 ? await paidForLines(sid, partner, pslips) : [];
  return {
    ...company,
    sid,
    title: payOnly ? '지 급 전 표' : buy ? '매 입 전 표' : '영 수 증',
    sub: buy ? '' : '(공급받는자)',
    partner: pname,
    stamp: `No.${sid}   ${dateLabel(s.date)} ${s.time || ''}`.trimEnd(),
    user: s.created_by || '',
    memo: s.memo || '',
    items: items.map((i) => [itemTitle(i), num(i.price) || 0, q(i), a(i)]),
    totals: shownTotals,
    balance: [['전  잔', shownBalance(pkind, prev), false], ['당  잔', shownBalance(pkind, next), true]],
    paid_for: paidFor,
    file_stem: `${s.date}_${sid}_${safeName(pname)}`,
  };
}

/* 주문확인서 / 미송내역 — 데스크탑 App.order_doc. lines: [이름, 단가, 수량] */
async function orderDocData(kind, partner, lines, stamp) {
  const company = await companyBlock();
  const items = lines.map(([name, price, qty]) => [name, price, qty, price * qty]);
  const amount = items.reduce((t, i) => t + i[3], 0);
  const vat = partner && Number(partner.vat) ? calcVat(amount) : 0;
  const word = kind === 'order' ? '주문' : '미송';
  const totals = [[`${word} 수량`, items.reduce((t, i) => t + i[2], 0), false], [`${word} 금액`, amount, false]];
  if (vat) totals.push(['부가세', vat, false]);
  totals.push(['합계', amount + vat, true]);
  const pname = partner ? partner.name : '';
  return {
    ...company,
    sid: null,
    title: kind === 'order' ? '주 문 확 인 서' : '미 송 내 역',
    sub: '',
    partner: pname,
    stamp,
    user: currentUserName(),
    memo: '',
    items,
    totals,
    balance: [],
    file_stem: `${todayISO()}_${kind === 'order' ? '주문확인서' : '미송내역'}_${safeName(pname)}`,
  };
}

const RECEIPT_FONT = '"Malgun Gothic", "맑은 고딕", "Pretendard Variable", Pretendard, "Apple SD Gothic Neo", sans-serif';
const fmtInt = (v) => nf.format(Math.trunc(num(v) || 0));

/* 데스크탑 render_receipt_image 를 그대로 옮긴 그림 (640px 기준, 선명하게 2배로 그림) */
async function renderReceiptImage(d, scale) {
  const S = scale || 2;
  const W = 640;
  const pad = 30;
  const font = (size, bold) => ({ size, css: `${bold ? 700 : 400} ${size}px ${RECEIPT_FONT}` });
  const fTitle = font(34, true);
  const fTo = font(28, true);
  const fComp = font(28, true);
  const fSmall = font(18);
  const fBody = font(20);
  const fBold = font(20, true);
  const fBig = font(24, true);

  // 웹 글꼴(프리텐다드)은 쓰는 글자만 내려받으므로 그리기 전에 미리 불러 둔다
  const allText = [d.title, d.sub, d.partner, d.stamp, d.user, d.memo, d.company, ...(d.head || []), ...(d.notes || []),
    ...d.items.map((i) => i[0]), ...d.totals.map((t) => t[0]), ...(d.balance || []).map((t) => t[0]),
    ...(d.paid_for || []).flatMap((g) => [g[0], ...g[1].map((l) => l[0])]), '지급내역이번갚은매입전표중×()',
    '품명단가수량금액귀하입력비고0123456789,-* ·'].join('');
  if (document.fonts && document.fonts.load) {
    try { await Promise.all([document.fonts.load(fBody.css, allText), document.fonts.load(fBold.css, allText)]); } catch (e) { /* 기본 글꼴 */ }
  }

  function paint(ctx) {
    let y = pad;
    ctx.textBaseline = 'top';
    const measure = (t, f) => { ctx.font = f.css; return ctx.measureText(t).width; };
    const text = (t, x, f, color) => { ctx.font = f.css; ctx.fillStyle = color || '#000'; ctx.fillText(t, x, y); };
    function wrap(t, f, width) {
      const lines = [];
      let cur = '';
      for (const ch of String(t)) {
        if (measure(cur + ch, f) > width && cur) { lines.push(cur); cur = ch; } else cur += ch;
      }
      if (cur) lines.push(cur);
      return lines.length ? lines : [''];
    }
    function center(t, f, gap) {
      const g = gap === undefined ? 8 : gap;
      wrap(t, f, W - 2 * pad).forEach((ln) => {
        text(ln, (W - measure(ln, f)) / 2, f);
        y += f.size + g;
      });
    }
    function rule(dash, gap) {
      const g = gap === undefined ? 12 : gap;
      y += Math.floor(g / 2);
      ctx.strokeStyle = '#000';
      if (dash) {
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = pad; x < W - pad; x += 12) { ctx.moveTo(x, y + 0.5); ctx.lineTo(x + 6, y + 0.5); }
        ctx.stroke();
      } else {
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(pad, y);
        ctx.lineTo(W - pad, y);
        ctx.stroke();
      }
      y += g;
    }
    function row(label, value, f, color) {
      text(label, pad, f, color);
      text(value, W - pad - measure(value, f), f, color);
      y += f.size + 10;
    }

    center(d.title, fTitle, 4);
    if (d.sub) center(d.sub, fSmall);
    y += 4;
    center(`${d.partner} 귀하`, fTo);
    center(d.stamp + (d.user ? `  ·  입력: ${d.user}` : ''), fSmall);
    if (d.memo) center(`비고: ${d.memo}`, fSmall);
    if (d.company || (d.head && d.head.length)) {
      rule();
      if (d.company) center(d.company, fComp);
      (d.head || []).forEach((ln) => center(ln, fSmall, 6));
    }
    rule();
    const colAmt = W - pad;
    const colQty = W - pad - 170;
    const colPrice = W - pad - 250;
    if (d.items.length) { // 입금·지급만 한 전표는 품명 머리줄을 안 그림
      text('품명', pad, fSmall);
      [[colPrice, '단가'], [colQty, '수량'], [colAmt, '금액']].forEach(([x, t]) => text(t, x - measure(t, fSmall), fSmall));
      y += fSmall.size + 4;
      rule(false, 8);
    }
    d.items.forEach(([name, price, qty, amount]) => {
      const color = qty < 0 ? '#C62828' : '#000';
      wrap(name, fBold, W - 2 * pad).forEach((ln) => { text(ln, pad, fBold, color); y += fBold.size + 6; });
      [[colPrice, fmtInt(price)], [colQty, fmtInt(qty)], [colAmt, fmtInt(amount)]].forEach(([x, t]) => text(t, x - measure(t, fBody), fBody, color));
      y += fBody.size + 6;
      rule(true, 8);
    });
    d.totals.forEach(([label, value, big]) => row(label, fmtInt(value), big ? fBig : fBody));
    if (d.balance && d.balance.length) {
      rule(false, 10);
      d.balance.forEach(([label, value, big]) => row(label, fmtInt(value), big ? fBig : fBody));
    }
    const paid = d.paid_for || [];
    if (paid.length) {
      rule(false, 12);
      center('지급 내역 (이 지급으로 갚은 매입)', fBold, 6);
      paid.forEach(([head, lines, use, whole]) => {
        rule(true, 8);
        wrap(head, fBold, W - 2 * pad).forEach((ln) => { text(ln, pad, fBold); y += fBold.size + 6; });
        lines.forEach(([name, price, qty, amount]) => {
          const color = amount < 0 ? '#C62828' : '#333333';
          const label = qty || price ? `${name}  ${fmtInt(qty)} × ${fmtInt(price)}` : name;
          wrap(label, fSmall, W - 2 * pad - 130).forEach((ln, i) => {
            text(ln, pad + 12, fSmall, color);
            if (i === 0) { const t = fmtInt(amount); text(t, W - pad - measure(t, fSmall), fSmall, color); }
            y += fSmall.size + 5;
          });
        });
        row(use === whole ? '이번 지급' : `이번 지급 (전표 ${fmtInt(whole)} 중)`, fmtInt(use), fBody);
      });
    }
    if (d.notes && d.notes.length) {
      rule(true, 12);
      d.notes.forEach((note) => {
        wrap(`* ${note}`, fSmall, W - 2 * pad).forEach((ln, i) => { text(ln, pad + (i ? 16 : 0), fSmall); y += fSmall.size + 6; });
      });
    }
    return y + pad;
  }

  // 1) 높이 재기 2) 그 높이로 그리기
  const probe = document.createElement('canvas').getContext('2d');
  const H = Math.ceil(paint(probe));
  const canvas = document.createElement('canvas');
  canvas.width = W * S;
  canvas.height = H * S;
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  paint(ctx);
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('이미지를 만들지 못했습니다'))), 'image/png');
  });
}

/* 이미지 보기 시트: 공유(카카오톡 등) · 복사 · 저장 */
async function openImageSheet(makeDoc, opts) {
  const o = opts || {};
  let d;
  let blob;
  try {
    toast('이미지 만드는 중…');
    d = await makeDoc();
    if (!d) { toast('내용을 찾지 못했습니다', true); return; }
    blob = await (o.render || renderReceiptImage)(d);
  } catch (err) {
    toast(`이미지를 만들지 못했습니다: ${err.message || err}`, true);
    return;
  }
  const fileName = `${d.file_stem}.png`;
  const url = URL.createObjectURL(blob);
  const file = typeof File === 'function' ? new File([blob], fileName, { type: 'image/png' }) : null;
  const canShare = Boolean(file && navigator.canShare && navigator.share && navigator.canShare({ files: [file] }));
  const canCopy = Boolean(window.ClipboardItem && navigator.clipboard && navigator.clipboard.write);
  const title = d.title.replace(/ /g, '');
  const view = {
    html: () => `${sheetHead(o.title || title, esc(d.partner || ''))}
      <div class="receipt-actions">
        ${canShare ? '<button type="button" class="btn-primary btn-inline" data-img-share>공유 (카카오톡 등)</button>' : ''}
        ${canCopy ? `<button type="button" class="${canShare ? 'btn-ghost' : 'btn-primary'} btn-inline" data-img-copy>이미지 복사</button>` : ''}
        <button type="button" class="btn-ghost btn-inline" data-img-save>이미지 저장</button>
      </div>
      <div class="receipt-preview"><img src="${url}" alt="${esc(title)} 이미지" /></div>
      <p class="note">데스크탑 [영수증 이미지 복사]와 같은 양식 · 이미지를 길게 눌러도 저장할 수 있어요</p>`,
    after: (body) => {
      const on = (sel, fn) => { const el = body.querySelector(sel); if (el) el.addEventListener('click', fn); };
      on('[data-img-share]', async () => {
        try { await navigator.share({ files: [file], title: fileName }); } catch (err) {
          if (err && err.name !== 'AbortError') toast(`공유하지 못했습니다: ${err.message || err}`, true);
        }
      });
      on('[data-img-copy]', async () => {
        try {
          await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
          toast('이미지를 복사했습니다 — 카카오톡 등에 붙여넣으세요');
        } catch (err) { toast(`복사하지 못했습니다: ${err.message || err}`, true); }
      });
      on('[data-img-save]', () => {
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => a.remove(), 1000);
      });
    },
  };
  presentSheet(view);
}

function openReceiptImage(sid) {
  return openImageSheet(() => receiptData(sid), { title: `영수증 · 전표 #${sid}` });
}

/* 주문확인서 (데스크탑 copy_order_confirmation: 주문 품목 전부, 주문일·줄 순) */
async function openOrderConfirmation(orderId) {
  return openImageSheet(async () => {
    const [orders, items, partners] = await Promise.all([data('orders'), data('orderItems'), data('partners')]);
    const order = orders.find((x) => String(x.id) === String(orderId));
    if (!order) return null;
    const rows = items.filter((it) => it.order_id === order.id).sort((a, b) => a.id - b.id);
    if (!rows.length) return null;
    const partner = partners.find((p) => p.id === order.partner_id);
    return orderDocData('order', partner, rows.map((r) => [itemTitle(r), num(r.price) || 0, num(r.qty) || 0]), `주문일 ${dateLabel(order.date)}`);
  }, { title: '주문확인서' });
}

/* 미송내역 (데스크탑 copy_pending_list: 그 거래처의 남은 미송 전부) */
async function openPendingList(partnerId) {
  return openImageSheet(async () => {
    const [orders, items, partners] = await Promise.all([data('orders', true), data('orderItems', true), data('partners')]);
    const partner = partners.find((p) => String(p.id) === String(partnerId));
    const ordersById = byId(orders);
    const rows = items
      .map((it) => ({ it, o: ordersById.get(it.order_id) }))
      .filter(({ it, o }) => o && String(o.partner_id) === String(partnerId) && remainOf(it) > 0)
      .sort((a, b) => cmp(String(a.o.date || ''), String(b.o.date || '')) || (a.it.order_id - b.it.order_id)
        || cmp(String(a.it.code || ''), String(b.it.code || '')) || cmp(String(a.it.color || ''), String(b.it.color || ''))
        || (sizeRank(a.it.size) - sizeRank(b.it.size)) || (a.it.id - b.it.id));
    if (!rows.length) { toast(`${partner ? partner.name : '거래처'}: 남은 미송이 없습니다`); return null; }
    const stamp = `${dateLabel(todayISO())} 기준 · 주문 ${new Set(rows.map((r) => r.it.order_id)).size}건`;
    return orderDocData('pending', partner, rows.map(({ it }) => [itemTitle(it), num(it.price) || 0, remainOf(it)]), stamp);
  }, { title: '미송내역' });
}

/* =========================================================================
   입금·할인 (데스크탑 업체내역 [입금/지급 등록] = 상품 없는 전표)
   ========================================================================= */
async function savePaymentSlip({ date, partner, payment, discount, memo }) {
  const { data: slip, error } = await sb.from('slips').insert({
    date,
    time: timeNow(),
    partner_id: Number(partner.id),
    kind: isBuyer(partner) ? '매입' : '판매',
    memo: memo || '',
    total: 0,
    payment: Math.round(payment) || 0,
    discount: Math.round(discount) || 0,
    vat: 0,
    created_by: currentUserName(),
    src: '',
  }).select('id').single();
  if (error) throw error;
  return slip.id;
}

async function openPaymentForm(partnerId) {
  const partner = await partnerById(partnerId);
  if (!partner) { toast('거래처를 찾지 못했습니다', true); return; }
  const word = isBuyer(partner) ? '지급' : '입금';
  const formId = `pay-${Date.now()}`;
  const view = {
    html: () => `${sheetHead(`${word} 등록`, esc(partner.name))}
      <form class="form-card" id="${formId}" novalidate>
        <div class="form-grid">
          <label class="field"><span>일자</span><input type="date" name="date" value="${todayISO()}" /></label>
          <label class="field"><span>${word}액</span><input type="number" inputmode="numeric" name="payment" value="" placeholder="0" /></label>
        </div>
        <div class="field"><span>방법</span>
          <div class="filter-row pay-method">${['계좌', '현금', '카드', '기타'].map((m, i) =>
            `<label class="filter-chip${i === 0 ? ' is-active' : ''}"><input type="radio" name="method" value="${m}"${i === 0 ? ' checked' : ''} hidden />${m}</label>`).join('')}</div>
        </div>
        <div class="form-grid">
          <label class="field"><span>할인</span><input type="number" inputmode="numeric" name="discount" value="" placeholder="0" /></label>
          <label class="field"><span>비고</span><input name="memo" autocomplete="off" /></label>
        </div>
        <p class="note" style="text-align:left;padding:2px">비고 앞에 방법(예: 현금)이 붙어서 저장돼요. 상품 없이 ${word}·할인만 있는 전표로 저장돼요(데스크탑 [${word} 등록]과 같음). ${isBuyer(partner) ? '미지급' : '미수'} 잔액이 그만큼 줄어요.</p>
        <p class="form-error" data-form-error hidden></p>
        <button class="btn-primary" type="submit">${word} 등록</button>
      </form>`,
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      form.addEventListener('change', (e) => {
        if (!e.target.matches('input[name="method"]')) return;
        form.querySelectorAll('.pay-method .filter-chip').forEach((c) => c.classList.toggle('is-active', c.querySelector('input').checked));
      });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        formErrorShow(form, '');
        const fd = new FormData(form);
        const method = String(fd.get('method') || '');
        const date = String(fd.get('date') || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return formErrorShow(form, '일자를 2026-10-29 형식으로 입력하세요.');
        const payment = Math.round(Number(fd.get('payment')) || 0);
        const discount = Math.round(Number(fd.get('discount')) || 0);
        if (!payment && !discount) return formErrorShow(form, `${word}액이나 할인을 입력하세요.`);
        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
          const memo = [method && payment ? `${method}${word}` : '', String(fd.get('memo') || '').trim()].filter(Boolean).join(' · ');
          const id = await savePaymentSlip({ date, partner, payment, discount, memo });
          forget('slips', 'slipIndex', 'ledger');
          toast(`${word} ${won(payment)} 등록 · 전표 #${id}`);
          popSheet();
          refreshTopSheet();
          if (RENDERERS[state.tab]) RENDERERS[state.tab](true);
        } catch (err) {
          btn.disabled = false;
          formErrorShow(form, err.message || '저장하지 못했습니다.');
        }
      });
    },
  };
  presentSheet(view);
}

/* 아래에 깔린 시트(업체내역·전표 상세)를 다시 불러와 그린다 */
function refreshTopSheet() {
  sheetState.stack.forEach((v) => { v.stale = true; });
  const top = sheetState.stack[sheetState.stack.length - 1];
  if (!top) return;
  top.stale = false;
  if (top.reload) top.reload();
  else paintSheet();
}

/* =========================================================================
   업체내역 (데스크탑 HistoryTab)
   ========================================================================= */
function monthRange(offset) {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() + (offset || 0), 1);
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (!offset) return [iso(first), todayISO()];
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  return [iso(first), iso(last)];
}

async function openLedger(partnerId) {
  const partner = await partnerById(partnerId);
  if (!partner) { toast('거래처를 찾지 못했습니다', true); return; }
  const buy = isBuyer(partner);
  const word = buy ? '미지급' : '미수';
  const payWord = buy ? '지급' : '입금';
  const st = { range: monthRange(0), preset: 'this', loading: true, error: null, slips: [], sums: new Map() };

  async function load() {
    st.loading = true;
    st.error = null;
    paint();
    try {
      st.slips = await fetchPartnerSlips(partner.id);
      const [f, t] = st.range;
      const ids = st.slips.filter((s) => s.date >= f && s.date <= t).map((s) => s.id);
      st.sums = await slipLineSums(ids);
    } catch (err) {
      st.error = err;
    }
    st.loading = false;
    paint();
  }

  function paint() {
    if (sheetState.stack[sheetState.stack.length - 1] === view) paintSheet();
  }

  function rowsHTML() {
    if (st.loading) return '<div class="skel skel-row"></div><div class="skel skel-row"></div><div class="skel skel-row"></div>';
    if (st.error) return errorHTML(st.error, '업체내역을 불러오지 못했습니다');
    const [f, t] = st.range;
    let bal = partnerBalance(partner, st.slips, { date: f, id: 0 });
    const carry = bal;
    const tot = { qty: 0, amt: 0, ret: 0, vat: 0, sum: 0, pay: 0, disc: 0 };
    const rows = st.slips.filter((s) => s.date >= f && s.date <= t).map((s) => {
      const sm = st.sums.get(s.id) || { qty: 0, plus: 0, minus: 0 };
      bal += slipDelta(s);
      const vat = num(s.vat) || 0;
      const lineSum = (num(s.total) || 0) + vat;
      const pay = num(s.payment) || 0;
      const disc = num(s.discount) || 0;
      tot.qty += sm.qty; tot.amt += sm.plus; tot.ret += sm.minus; tot.vat += vat; tot.sum += lineSum; tot.pay += pay; tot.disc += disc;
      const kindLabel = slipKindLabel(s, sm.qty);
      const parts = [];
      if (sm.qty) parts.push(`${n0(sm.qty)}장`);
      if (sm.plus) parts.push(`${buy ? '매입' : '판매'} ${n0(sm.plus)}`);
      if (sm.minus) parts.push(`반품 ${n0(sm.minus)}`);
      if (vat) parts.push(`부가세 ${n0(vat)}`);
      if (pay) parts.push(`${payWord} ${n0(pay)}`);
      if (disc) parts.push(`할인 ${n0(disc)}`);
      return `<button type="button" class="item-card ledger-row${pay ? ' is-pay' : ''}" data-push-slip="${s.id}">
        <span class="item-body">
          <span class="item-title"><span class="t">${esc(dateLabel(s.date))}</span>${chip(kindLabel, pay ? 'chip-ok' : (lineSum < 0 ? 'chip-danger' : 'chip-accent'))}<span class="muted" style="font-size:11.5px">${esc(String(s.time || '').slice(0, 5))}</span></span>
          <span class="item-sub">${parts.map((p) => `<span>${esc(p)}</span>`).join('<span class="dot">·</span>')}</span>
          ${nonEmpty(s.memo) ? `<span class="item-sub"><span style="color:var(--text-2);font-weight:600">${esc(s.memo)}</span></span>` : ''}
        </span>
        <span class="item-meta">
          <span class="item-amount${lineSum < 0 ? ' neg' : ''}">${lineSum ? won(lineSum) : '—'}</span>
          <span class="item-date">잔액 ${n0(shownBalance(partner.kind, bal))}</span>
        </span>
      </button>`;
    });
    const carryRow = `<div class="item-card is-flat ledger-row is-carry">
        <span class="item-body"><span class="item-title"><span class="t">이월</span></span><span class="item-sub"><span>${esc(dateLabel(f))} 이전까지</span></span></span>
        <span class="item-meta"><span class="item-amount">${won(shownBalance(partner.kind, carry))}</span></span>
      </div>`;
    const totals = `<div class="totals-card" style="margin-top:12px">
        <div class="stat-row"><span class="k">수량</span><span class="v">${n0(tot.qty)}장</span></div>
        <div class="stat-row"><span class="k">${buy ? '매입' : '판매'}</span><span class="v">${won(tot.amt)}</span></div>
        <div class="stat-row"><span class="k">반품</span><span class="v">${won(tot.ret)}</span></div>
        <div class="stat-row"><span class="k">부가세</span><span class="v">${won(tot.vat)}</span></div>
        <div class="stat-row"><span class="k">합계</span><span class="v">${won(tot.sum)}</span></div>
        <div class="stat-row"><span class="k">${payWord}</span><span class="v">${won(tot.pay)}</span></div>
        <div class="stat-row"><span class="k">할인</span><span class="v">${won(tot.disc)}</span></div>
        <div class="stat-row total"><span class="k">현재 ${word}</span><span class="v">${won(shownBalance(partner.kind, bal))}</span></div>
      </div>`;
    return `<div class="list is-single">${carryRow}${rows.join('') || emptyHTML('이 기간에 거래가 없습니다')}</div>${totals}`;
  }

  const view = {
    reload: load,
    html: () => {
      const [f, t] = st.range;
      return `${sheetHead(partner.name || '거래처', `업체내역 · ${esc(partner.kind || '')}`)}
      <div class="action-row" style="margin:0 0 10px">
        <button type="button" class="btn-primary btn-inline" data-pay-partner="${partner.id}">+ ${payWord} 등록</button>
        ${buy ? '' : `<button type="button" class="btn-ghost btn-inline" data-new-slip-for="${partner.id}">+ 거래 추가</button>`}
      </div>
      ${filterChips(st.preset, 'ledgerPreset', [['this', '이번달'], ['last', '지난달'], ['all', '전체']])}
      <div class="form-grid" style="margin:8px 0 12px">
        <label class="field"><span>시작</span><input type="date" value="${esc(f)}" data-ledger-from /></label>
        <label class="field"><span>끝</span><input type="date" value="${esc(t)}" data-ledger-to /></label>
      </div>
      ${rowsHTML()}
      <p class="note">전표를 누르면 영수증 이미지·수정 화면이 열려요 · 초록 줄 = ${payWord}</p>`;
    },
    after: (body) => {
      body.querySelectorAll('[data-filter="ledgerPreset"]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const v = btn.dataset.value;
          st.preset = v;
          if (v === 'this') st.range = monthRange(0);
          else if (v === 'last') st.range = monthRange(-1);
          else {
            // 전체 = 첫 거래일 ~ max(마지막 거래일, 오늘) (데스크탑 set_all)
            const ds = st.slips.map((s) => s.date).filter(Boolean).sort();
            st.range = [ds[0] || todayISO(), ds.length && ds[ds.length - 1] > todayISO() ? ds[ds.length - 1] : todayISO()];
          }
          load();
        });
      });
      const fromEl = body.querySelector('[data-ledger-from]');
      const toEl = body.querySelector('[data-ledger-to]');
      const onDate = () => {
        if (!fromEl.value || !toEl.value) return;
        st.range = [fromEl.value, toEl.value];
        st.preset = '';
        load();
      };
      fromEl.addEventListener('change', onDate);
      toEl.addEventListener('change', onDate);
    },
  };
  presentSheet(view);
  load();
}

/* =========================================================================
   미수 현황 (데스크탑 ReceivablesTab · DB.receivables)
   ========================================================================= */
function receivableRows(partners, slips, kind) {
  const agg = new Map();
  slips.forEach((s) => {
    const a = agg.get(s.partner_id) || { bal: 0, lastSale: null, lastPay: null, first: null };
    a.bal += slipDelta(s);
    if (num(s.total) && (!a.lastSale || s.date > a.lastSale)) a.lastSale = s.date;
    if (num(s.payment) && (!a.lastPay || s.date > a.lastPay)) a.lastPay = s.date;
    if (!a.first || s.date < a.first) a.first = s.date;
    agg.set(s.partner_id, a);
  });
  const today = new Date(`${todayISO()}T00:00:00`);
  return partners
    .filter((p) => p.kind === kind)
    .map((p) => {
      const a = agg.get(p.id) || { bal: 0 };
      const balance = shownBalance(kind, (num(p.opening) || 0) + a.bal);
      const ref = a.lastPay || a.first;
      const days = ref && balance > 0 ? Math.round((today - new Date(`${ref}T00:00:00`)) / 86400000) : null;
      return { partner: p, balance, lastSale: a.lastSale, lastPay: a.lastPay, days };
    });
}

async function renderReceivables(view, force) {
  const [ptRes, lRes] = await Promise.all([settle(data('partners', force)), settle(data('ledger', force))]);
  const partners = ptRes.ok ? ptRes.value : [];
  const kind = state.filter.recvKind === '매입처' ? '매입처' : '판매처';
  const word = kind === '매입처' ? '미지급' : '미수';
  let rows = receivableRows(partners, lRes.ok ? lRes.value : [], kind);
  if (state.filter.recvDue !== 'all') rows = rows.filter((r) => r.balance);
  rows.sort((a, b) => b.balance - a.balance);
  const total = rows.reduce((t, r) => t + r.balance, 0);
  const late = rows.filter((r) => r.days !== null && r.days >= 60).length;
  const card = (r) => {
    const tone = r.days !== null && r.days >= 60 ? 'is-late' : (r.days !== null && r.days >= 30 ? 'is-warn' : '');
    return `<button type="button" class="item-card recv-row ${tone}" data-open-ledger="${r.partner.id}">
      <span class="thumb">${initials(r.partner.name)}</span>
      <span class="item-body">
        <span class="item-title"><span class="t">${esc(r.partner.name)}</span>${r.days !== null ? chip(`${r.days}일`, r.days >= 60 ? 'chip-danger' : (r.days >= 30 ? 'chip-warn' : '')) : ''}</span>
        <span class="item-sub"><span>거래 ${esc(r.lastSale ? fmtDay(r.lastSale) : '-')}</span><span class="dot">·</span><span>${kind === '매입처' ? '지급' : '입금'} ${esc(r.lastPay ? fmtDay(r.lastPay) : '-')}</span>${nonEmpty(r.partner.phone) ? `<span class="dot">·</span><span>${esc(r.partner.phone)}</span>` : ''}</span>
      </span>
      <span class="item-meta"><span class="item-amount${r.balance < 0 ? ' neg' : ''}">${won(r.balance)}</span><span class="item-date">${word}</span></span>
    </button>`;
  };
  view.innerHTML = `
    ${segHTML('docs')}
    ${ptRes.ok ? '' : errorHTML(ptRes.error, 'partners 테이블을 읽지 못했습니다')}
    ${lRes.ok ? '' : errorHTML(lRes.error, 'slips 테이블을 읽지 못했습니다')}
    ${filterChips(kind, 'recvKind', [['판매처', '판매처 미수'], ['매입처', '매입처 미지급']])}
    ${filterChips(state.filter.recvDue, 'recvDue', [['due', '잔액 있는 곳만'], ['all', '전체 거래처']])}
    <div class="card" style="display:flex;justify-content:space-between;align-items:baseline;gap:10px">
      <span class="muted" style="font-size:12.5px">${kind} ${n0(rows.length)}곳 · 60일 이상 ${n0(late)}곳</span>
      <span class="num" style="font-size:14px;font-weight:800">${word} ${won(total)}</span>
    </div>
    <div class="list">${rows.length ? rows.map(card).join('') : emptyHTML(`${word} 잔액이 있는 거래처가 없습니다`)}</div>
    <p class="note">경과일 = 마지막 ${kind === '매입처' ? '지급' : '입금'}일(없으면 첫 거래일)부터 오늘까지 · 주황 30일, 빨강 60일 이상 · 누르면 업체내역</p>`;
}

/* =========================================================================
   전표 수정 (데스크탑 SlipEditDialog → DB.apply_excel_edit)
   ========================================================================= */
function editSqlMissingHTML() {
  return `<div class="banner" style="margin:0">
    <div><b>전표 수정용 DB 함수가 아직 없어요.</b><br />
    <span class="muted" style="font-size:12.5px">저장소의 <span class="mono">sql/ypos_edit_slip.sql</span> 을 Supabase → SQL Editor 에서 1회 실행하면 바로 쓸 수 있어요(표는 안 바꿈).</span></div>
    <button type="button" class="btn-ghost btn-inline" data-copy-edit-sql>SQL 복사</button>
  </div>`;
}

async function copyEditSql() {
  try {
    const res = await fetch('sql/ypos_edit_slip.sql', { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const text = await res.text();
    await navigator.clipboard.writeText(text);
    toast('SQL을 복사했습니다 — Supabase SQL Editor에 붙여넣고 실행하세요');
  } catch (err) {
    toast('복사하지 못했습니다. 저장소의 sql/ypos_edit_slip.sql 을 열어 주세요.', true);
  }
}

async function openSlipEdit(sid) {
  const [slipRes, itemRes] = await Promise.all([
    sb.from('slips').select('*').eq('id', sid).limit(1),
    sb.from('slip_items').select('*').eq('slip_id', sid).order('id', { ascending: true }),
  ]);
  if (slipRes.error || !slipRes.data || !slipRes.data.length) { toast('전표를 불러오지 못했습니다', true); return; }
  if (itemRes.error) { toast('품목을 불러오지 못했습니다', true); return; }
  await settle(data('products'));
  const s = slipRes.data[0];
  const partner = await partnerById(s.partner_id);
  const oldItems = itemRes.data || [];
  const linked = oldItems.some((i) => i.product_id); // 앱에서 입력한 전표(재고와 연결됨)
  const payWord = s.kind === '매입' ? '지급' : '입금';
  const lines = oldItems.map((i) => ({
    code: i.code || '', name: i.name || '', color: i.color || '', size: i.size || '',
    qty: num(i.qty) || 0, price: num(i.price) || 0, product_id: i.product_id || null,
  }));
  const ed = { date: s.date, memo: s.memo || '', pay: num(s.payment) || 0, disc: num(s.discount) || 0, vatOn: Boolean(num(s.vat)) };
  const pick = { mode: '', index: -1, query: '' }; // mode: add | bad | change
  const products = () => ((state.data.products && state.data.products.rows) || []).slice().sort(productSort);
  const formId = `slip-edit-${sid}`;

  function sums() {
    const total = lines.reduce((t, l) => t + (Number(l.qty) || 0) * (Number(l.price) || 0), 0);
    const vat = ed.vatOn ? calcVat(total) : 0;
    return { qty: lines.reduce((t, l) => t + (Number(l.qty) || 0), 0), total, vat };
  }

  function lineHTML(l, i) {
    const bad = (Number(l.qty) || 0) < 0;
    const opt = [l.color, l.size].filter(nonEmpty).join(' · ');
    return `<div class="line${bad ? ' is-bad' : ''}" data-edit-line="${i}">
      <div class="line-main">
        ${bad ? '<span class="chip chip-danger">불량</span>' : ''}
        ${nonEmpty(l.code) ? `<span class="line-code">${esc(l.code)}</span>` : ''}
        <span class="line-name">${esc(l.name || '품목')}</span>
      </div>
      <div class="line-sub">${opt ? `<span class="opt">${esc(opt)}</span><span class="dot">·</span>` : ''}<span class="line-amount${bad ? ' neg' : ''}" data-edit-amount>${won((Number(l.qty) || 0) * (Number(l.price) || 0))}</span></div>
      <div class="line-actions">
        <label class="mini-field"><span>수량</span><input type="number" inputmode="numeric" step="1" value="${Number(l.qty) || 0}" data-edit-field="qty" /></label>
        <label class="mini-field"><span>단가</span><input type="number" inputmode="numeric" step="1" value="${Number(l.price) || 0}" data-edit-field="price" /></label>
        <span style="flex:1"></span>
        <button type="button" class="btn-link" data-edit-change>상품 바꾸기</button>
        <button type="button" class="btn-link danger" data-edit-remove>삭제</button>
      </div>
    </div>`;
  }

  function pickerHTML() {
    if (!pick.mode) return '';
    const label = pick.mode === 'bad' ? '불량 상품 고르기 (수량은 마이너스로 들어가요)' : (pick.mode === 'change' ? '바꿀 상품 고르기' : '추가할 상품 고르기');
    return `<div class="card" style="display:grid;gap:8px">
      <div style="display:flex;justify-content:space-between;align-items:center"><b style="font-size:13px">${label}</b><button type="button" class="btn-link" data-edit-pick-cancel>닫기</button></div>
      <input type="search" data-edit-query placeholder="품번 · 품명 · 색상 검색" value="${esc(pick.query)}" autocomplete="off" />
      <div class="picker-list" data-edit-results></div>
    </div>`;
  }

  function resultsHTML() {
    const q = pick.query.trim().toLowerCase();
    const list = products().filter((p) => !p.dormant || q).filter((p) => !q || [p.code, p.name, p.color, p.size].join(' ').toLowerCase().includes(q)).slice(0, 30);
    return list.length
      ? list.map((p) => `<button type="button" class="picker-item" data-edit-pick="${p.id}">
          <span class="pi-title">${esc(p.name || '')}</span>
          <span class="pi-sub">${esc(String(p.code || ''))}${[p.color, p.size].filter(nonEmpty).length ? ` · ${esc([p.color, p.size].filter(nonEmpty).join(' · '))}` : ''} · ${won(p.price)}</span>
        </button>`).join('')
      : '<div class="picker-item" style="cursor:default"><span class="pi-sub">검색 결과가 없습니다</span></div>';
  }

  const view = {
    html: () => {
      const t = sums();
      return `${sheetHead('전표 수정', `${esc(partner ? partner.name : '')} · ${esc(s.kind || '')} · #${sid}`)}
      <form class="form-card" id="${formId}" novalidate>
        <div data-edit-sql-missing hidden>${editSqlMissingHTML()}</div>
        <div class="form-grid">
          <label class="field"><span>일자</span><input type="date" name="date" value="${esc(ed.date)}" /></label>
          <label class="field"><span>${payWord}</span><input type="number" inputmode="numeric" name="pay" value="${ed.pay || ''}" placeholder="0" /></label>
        </div>
        <div class="form-grid">
          <label class="field"><span>할인</span><input type="number" inputmode="numeric" name="disc" value="${ed.disc || ''}" placeholder="0" /></label>
          <label class="field check-field"><span>부가세</span><span class="check-row"><input type="checkbox" name="vat" ${ed.vatOn ? 'checked' : ''} /> 10% 적용</span></label>
        </div>
        <label class="field"><span>비고</span><input name="memo" value="${esc(ed.memo)}" autocomplete="off" /></label>
        <div class="field"><span>품목 ${n0(lines.length)}줄</span><div class="line-list" data-edit-lines>${lines.length ? lines.map(lineHTML).join('') : '<p class="muted" style="font-size:12.5px;padding:4px 2px">품목이 없습니다 (입금·할인만 있는 전표)</p>'}</div></div>
        <div class="action-row">
          <button type="button" class="btn-ghost btn-inline" data-edit-add="add">+ 상품 추가</button>
          <button type="button" class="btn-ghost btn-inline" data-edit-add="bad">+ 불량 추가</button>
        </div>
        <div data-edit-picker>${pickerHTML()}</div>
        <div class="totals-card">
          <div class="stat-row"><span class="k">수량</span><span class="v" data-edit-qty>${n0(t.qty)}장</span></div>
          <div class="stat-row"><span class="k">공급가</span><span class="v" data-edit-total>${won(t.total)}</span></div>
          <div class="stat-row"><span class="k">부가세</span><span class="v" data-edit-vat>${won(t.vat)}</span></div>
          <div class="stat-row total"><span class="k">합계</span><span class="v" data-edit-sum>${won(t.total + t.vat)}</span></div>
        </div>
        <p class="note" style="text-align:left;padding:2px">${linked ? '재고와 연결된 전표예요. 저장하면 재고·주문 출고 수량도 함께 맞춰져요.' : '장끼에서 가져온 과거 전표라 재고는 바뀌지 않아요.'}</p>
        <p class="form-error" data-form-error hidden></p>
        <button class="btn-primary" type="submit">저장</button>
      </form>`;
    },
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      const syncFields = () => {
        const fd = new FormData(form);
        ed.date = String(fd.get('date') || '');
        ed.memo = String(fd.get('memo') || '');
        ed.pay = Math.round(Number(fd.get('pay')) || 0);
        ed.disc = Math.round(Number(fd.get('disc')) || 0);
        ed.vatOn = Boolean(fd.get('vat'));
      };
      const repaint = () => { syncFields(); const y = body.scrollTop; paintSheet(); document.getElementById('sheet-body').scrollTop = y; };
      const paintTotals = () => {
        const t = sums();
        const set = (sel, v) => { const el = form.querySelector(sel); if (el) el.textContent = v; };
        set('[data-edit-qty]', `${n0(t.qty)}장`);
        set('[data-edit-total]', won(t.total));
        set('[data-edit-vat]', won(t.vat));
        set('[data-edit-sum]', won(t.total + t.vat));
      };
      const results = form.querySelector('[data-edit-results]');
      if (results) results.innerHTML = resultsHTML();
      const queryEl = form.querySelector('[data-edit-query]');
      if (queryEl) {
        queryEl.addEventListener('input', () => { pick.query = queryEl.value; results.innerHTML = resultsHTML(); });
        if (pick.mode) setTimeout(() => queryEl.focus({ preventScroll: false }), 30);
      }

      form.addEventListener('input', (e) => {
        const f = e.target.closest('[data-edit-field]');
        if (f) {
          const row = f.closest('[data-edit-line]');
          const i = Number(row.dataset.editLine);
          lines[i][f.dataset.editField] = Math.round(Number(f.value) || 0);
          const amt = (Number(lines[i].qty) || 0) * (Number(lines[i].price) || 0);
          const el = row.querySelector('[data-edit-amount]');
          el.textContent = won(amt);
          el.classList.toggle('neg', amt < 0);
        }
        if (e.target.name === 'vat') ed.vatOn = e.target.checked;
        paintTotals();
      });
      form.addEventListener('change', (e) => { if (e.target.name === 'vat') { ed.vatOn = e.target.checked; paintTotals(); } });

      form.addEventListener('click', async (e) => {
        if (e.target.closest('[data-copy-edit-sql]')) { copyEditSql(); return; }
        const add = e.target.closest('[data-edit-add]');
        if (add) { pick.mode = add.dataset.editAdd; pick.index = -1; pick.query = ''; repaint(); return; }
        if (e.target.closest('[data-edit-pick-cancel]')) { pick.mode = ''; repaint(); return; }
        const rm = e.target.closest('[data-edit-remove]');
        if (rm) {
          const i = Number(rm.closest('[data-edit-line]').dataset.editLine);
          if (window.confirm('이 줄을 지울까요?')) { lines.splice(i, 1); pick.mode = ''; repaint(); }
          return;
        }
        const ch = e.target.closest('[data-edit-change]');
        if (ch) { pick.mode = 'change'; pick.index = Number(ch.closest('[data-edit-line]').dataset.editLine); pick.query = ''; repaint(); return; }
        const pk = e.target.closest('[data-edit-pick]');
        if (pk) {
          const p = products().find((x) => String(x.id) === String(pk.dataset.editPick));
          if (!p) return;
          if (pick.mode === 'change' && lines[pick.index]) {
            const l = lines[pick.index];
            Object.assign(l, { code: p.code || '', name: p.name || '', color: p.color || '', size: p.size || '', product_id: p.id });
            if (window.confirm(`단가도 이 상품의 도매가(${won(p.price)})로 바꿀까요?\n(취소: 지금 단가 ${won(l.price)} 유지)`)) l.price = num(p.price) || 0;
          } else {
            const raw = window.prompt(pick.mode === 'bad' ? '불량 수량 (양수로 적으면 돼요)' : '수량', '1');
            if (raw === null) return;
            const qn = Math.round(Number(raw) || 0);
            if (!qn) return;
            lines.push({
              code: p.code || '', name: p.name || '', color: p.color || '', size: p.size || '',
              qty: pick.mode === 'bad' ? -Math.abs(qn) : qn, price: num(p.price) || 0, product_id: p.id,
            });
          }
          pick.mode = '';
          repaint();
        }
      });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        syncFields();
        formErrorShow(form, '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(ed.date)) return formErrorShow(form, '일자를 2026-10-29 형식으로 입력하세요.');
        const items = lines.map((l) => ({
          code: l.code || '', name: l.name || '', color: l.color || '', size: l.size || '',
          qty: Math.round(Number(l.qty) || 0), price: Math.round(Number(l.price) || 0),
          product_id: linked ? (l.product_id || null) : null,
        }));
        const total = items.reduce((t, i) => t + i.qty * i.price, 0);
        const btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        btn.textContent = '저장 중…';
        const { error } = await sb.rpc('ypos_edit_slip', {
          p_id: Number(sid),
          p_date: ed.date,
          p_memo: ed.memo.trim(),
          p_payment: ed.pay,
          p_discount: ed.disc,
          p_vat: ed.vatOn ? calcVat(total) : 0,
          p_items: items,
        });
        btn.disabled = false;
        btn.textContent = '저장';
        if (error) {
          if (isMissingFunction(error)) {
            form.querySelector('[data-edit-sql-missing]').hidden = false;
            return formErrorShow(form, '전표 수정용 DB 함수를 먼저 만들어야 해요(위 안내).');
          }
          return formErrorShow(form, error.message || '저장하지 못했습니다.');
        }
        forget('slips', 'slipIndex', 'products', 'orderItems', 'ledger');
        toast(`전표 #${sid} 수정`);
        popSheet();
        refreshTopSheet();
        if (RENDERERS[state.tab]) RENDERERS[state.tab](true);
      });
    },
  };
  pushSheet(view);
}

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
  forget('partners', 'products', 'slips', 'slipIndex', 'orders', 'orderItems', 'stockMoves', 'holds', 'ledger');
  state.company = null;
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

  // 데스크탑에만 있던 기능: 영수증·주문확인서·미송내역 이미지, 전표 수정, 업체내역, 입금 등록
  const act = (sel) => e.target.closest(sel);
  let el;
  if ((el = act('[data-receipt-img]'))) { openReceiptImage(el.dataset.receiptImg); return true; }
  if ((el = act('[data-edit-slip]'))) { openSlipEdit(el.dataset.editSlip); return true; }
  if ((el = act('[data-open-ledger]'))) { openLedger(el.dataset.openLedger); return true; }
  if ((el = act('[data-pay-partner]'))) { openPaymentForm(el.dataset.payPartner); return true; }
  if ((el = act('[data-order-doc]'))) { openOrderConfirmation(el.dataset.orderDoc); return true; }
  if ((el = act('[data-pending-doc]'))) { openPendingList(el.dataset.pendingDoc); return true; }
  if ((el = act('[data-po-doc]'))) { openPurchaseOrderDoc(el.dataset.poDoc); return true; } // extras.js
  if ((el = act('[data-deduct-doc]'))) { openDeductDoc(el.dataset.deductDoc); return true; } // extras.js
  if ((el = act('[data-deduct-doc-pick]'))) { pickDeductPartner(); return true; } // extras.js
  if ((el = act('[data-deduct-mode]'))) { saveDeductMode(el.dataset.partner, el.dataset.deductMode); return true; } // extras.js
  if ((el = act('[data-holds-confirm-picked]'))) { confirmPickedHolds(); return true; } // extras.js
  if ((el = act('[data-holds-release-picked]'))) { releasePickedHolds(); return true; } // extras.js
  if ((el = act('[data-holds-pick-all]'))) { pickAllHolds(); return true; } // extras.js
  if ((el = act('[data-goal-open]'))) { openGoalBoard(); return true; } // extras.js
  if ((el = act('[data-push-slip]'))) { openSlip(el.dataset.pushSlip); return true; }
  if ((el = act('[data-new-slip-for]'))) { openNewSlip({ partnerId: el.dataset.newSlipFor }); return true; }
  if ((el = act('[data-bank-paste]'))) { openBankPaste(); return true; } // bank.js
  if ((el = act('[data-bank-sql]'))) { bankCopySql(); return true; } // bank.js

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

  const catSet = e.target.closest('[data-product-catset]');
  if (catSet) {
    const seg = catSet.closest('[data-product-catseg]');
    if (seg) seg.querySelectorAll('[data-product-catset]').forEach((b) => b.classList.toggle('is-active', b === catSet));
    return;
  }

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
  // bank.js: 입출금(대표만) 볼 수 있는지 확인한 뒤, …/#bank 로 열면 입출금 붙여넣기 (그 외에는 요약)
  const wantBank = String(location.hash || '').startsWith('#bank');
  if (!wantBank) switchTab('home');
  if (typeof bankCheckAccess === 'function') {
    bankCheckAccess(true).then((v) => {
      if (wantBank && v === true) bankHandleHash();
      else if (wantBank) switchTab('home');
      else if (state.tab === 'docs') switchTab('docs');
    });
  }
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
