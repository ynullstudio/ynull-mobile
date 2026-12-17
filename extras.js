'use strict';

/* =========================================================================
   Y.POS · v20 추가 기능 (2026-12-17 대표님 요청 11건 중 모바일 몫)
   데스크탑 재고매출관리.py v1.41 과 같은 규칙입니다.

   · 불량 여러 개 고르기 → 한 번에 확정/복귀 (Ctrl+Space 로도 고르기)
   · 출고 장끼 합치기 묻기 — 그 거래처에 불량 보류가 있으면 「합칠까요?」 일부만 / 전부 / 다음에
   · 차감 내역서 (대표만) — 품번·색상·사이즈가 같으면 사유가 달라도 수량을 합침, 사유는 내역서에 안 나옴
     거래처마다 '장끼'(출고 장끼에 붙이기, 기본) / '따로'(차감 내역서 따로) 설정 = partners.deduct_mode
   · 와이널 발주서 (대표만) — 금액 없이 날짜·품번·품명·색상·사이즈·수량. 입금 계좌·대표 이름·안내 문구·CEO 빼고 사업자 번호는 남김
   · 공장별 공임 (대표만) — 원단(야드 단가×요척×(1+로스율)) · 봉제 · 워싱 · 완성 · 부자재 를 공장·금액별로, 합계가 원가
   · 월 매출 목표판 (대표만) — 이번 달 매출, 5억까지 남은 금액, 거래처별 기여, 많이 나간 상품
   필요한 칸·표는 sql/ypos_v20_holds_costs.sql (Supabase SQL Editor 1회).
   ========================================================================= */

const V20_SQL_FILE = 'sql/ypos_v20_holds_costs.sql';
const DEDUCT_MODES = [['장끼', '출고 장끼에 붙이기'], ['따로', '차감 내역서 따로']];
const COST_PARTS = ['원단', '봉제', '워싱', '완성', '부자재'];
const SALES_GOAL = 500000000; // 월 매출 목표 5억 (공급가 기준)

const v20MissingColumn = (err) => {
  const code = String((err && err.code) || '');
  return code === 'PGRST204' || code === '42703' || /column .* does not exist|could not find the .* column/i.test(String((err && err.message) || ''));
};

/* ── 차감 내역서 방식 (거래처별) ─────────────────────────────── */
const deductModeCache = { at: 0, map: null };

async function deductModes(force) {
  if (!force && deductModeCache.map && Date.now() - deductModeCache.at < 60 * 1000) return deductModeCache.map;
  const map = new Map();
  try {
    const { data: rows, error } = await sb.from('partners').select('id,deduct_mode');
    if (!error) (rows || []).forEach((r) => map.set(String(r.id), r.deduct_mode || ''));
  } catch (e) { /* SQL 전: 전부 기본(장끼) */ }
  deductModeCache.map = map;
  deductModeCache.at = Date.now();
  return map;
}

function deductModeOf(map, pid) {
  return (map && map.get(String(pid))) === '따로' ? '따로' : '장끼';
}

function deductModeHTML(p) {
  return `<div class="card" style="margin:0 0 10px" data-deduct-mode-card="${p.id}">
    <div style="font-size:12px;color:var(--muted);margin-bottom:6px">불량 차감 내역 내는 방법</div>
    <div class="seg pnl-seg" data-deduct-seg>${DEDUCT_MODES.map(([k, label]) =>
      `<button type="button" data-deduct-mode="${k}" data-partner="${p.id}">${esc(label)}</button>`).join('')}</div>
    <p class="note" style="text-align:left;padding:6px 2px 0">출고 장끼에 붙이기: 출고할 때 「합칠까요?」를 묻고 같은 장끼에 차감 줄을 넣어요. 따로: 묻지 않고 [차감 내역서]로 따로 보내요.</p>
  </div>`;
}

async function paintDeductMode(pid) {
  const card = document.querySelector(`[data-deduct-mode-card="${pid}"]`);
  if (!card) return;
  const mode = deductModeOf(await deductModes(), pid);
  card.querySelectorAll('[data-deduct-mode]').forEach((b) => b.classList.toggle('is-active', b.dataset.deductMode === mode));
}

async function saveDeductMode(pid, mode) {
  const { error } = await sb.from('partners').update({ deduct_mode: mode }).eq('id', Number(pid));
  if (error) {
    toast(v20MissingColumn(error) ? `먼저 ${V20_SQL_FILE} 을 Supabase SQL Editor 에서 1회 실행해 주세요` : (error.message || '저장하지 못했습니다'), true);
    return;
  }
  if (deductModeCache.map) deductModeCache.map.set(String(pid), mode);
  toast(mode === '따로' ? '이 거래처는 차감 내역서를 따로 냅니다' : '이 거래처는 출고 장끼에 차감을 붙입니다');
  paintDeductMode(pid);
}

/* ── 출고 장끼 합치기 ─────────────────────────────────────── */
function holdTitle(h, products) {
  const p = products.get(h.product_id) || {};
  return itemTitle({ code: p.code || '', name: p.name || `상품 #${h.product_id}`, color: p.color, size: p.size });
}

/* 합칠 보류를 묻는 칸을 폼 안에 띄움. 띄웠으면 true (고르면 resubmit 으로 다시 제출) */
async function holdMergeAsk(form, partner, resubmit) {
  if (!partner) return false;
  let holds;
  try { holds = await data('holds', true); } catch (e) { return false; }
  const pend = (holds || []).filter((h) => h.status === 'pending' && String(h.partner_id) === String(partner.id));
  if (!pend.length) return false;
  if (deductModeOf(await deductModes(true), partner.id) === '따로') return false;
  const products = byId((state.data.products && state.data.products.rows) || []);
  const box = form.querySelector('[data-hold-merge]');
  if (!box) return false;
  const finish = (chosen) => {
    form.dataset.holdMergePartner = String(partner.id);
    form._mergeHolds = chosen;
    box.hidden = true;
    box.innerHTML = '';
    resubmit();
  };
  box.innerHTML = `<div class="banner" style="margin:4px 0 10px">
    <div class="banner-title">${esc(partner.name)} 불량 보류 ${n0(pend.length)}건 — 이 출고 장끼에 합칠까요?</div>
    <div class="list" style="gap:4px">${pend.map((h) => `<label class="filter-chip" style="justify-content:flex-start;width:100%;white-space:normal;height:auto;text-align:left">
      <input type="checkbox" data-merge-pick="${h.id}" />
      <span style="margin-left:6px">${esc(holdTitle(h, products))} · ${n0(h.qty)}장 × ${won(h.unit_price)} = ${won(-(num(h.qty) || 0) * (num(h.unit_price) || 0))}</span>
    </label>`).join('')}</div>
    <div class="banner-actions">
      <button type="button" class="btn-ghost" data-merge-some disabled>일부만 (고른 것)</button>
      <button type="button" class="btn-primary btn-inline" data-merge-all>전부 합치기</button>
      <button type="button" class="btn-ghost" data-merge-later>다음에</button>
    </div>
    <div class="muted" style="font-size:11.5px">합친 줄은 마이너스 금액으로 같은 장끼에 들어가고(재고는 그대로), 그 보류는 '확정 차감'으로 닫힙니다.</div>
  </div>`;
  box.hidden = false;
  const someBtn = box.querySelector('[data-merge-some]');
  box.addEventListener('change', () => {
    const n = box.querySelectorAll('[data-merge-pick]:checked').length;
    someBtn.disabled = !n;
    someBtn.textContent = n ? `일부만 (${n}건)` : '일부만 (고른 것)';
  });
  box.querySelector('[data-merge-all]').addEventListener('click', () => finish(pend));
  box.querySelector('[data-merge-later]').addEventListener('click', () => finish([]));
  someBtn.addEventListener('click', () => {
    const ids = new Set(Array.from(box.querySelectorAll('[data-merge-pick]:checked')).map((el) => el.dataset.mergePick));
    finish(pend.filter((h) => ids.has(String(h.id))));
  });
  box.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return true;
}

/* 보류 → 전표 줄 (데스크탑 불량 확정과 같게: 상품·주문 연결 없이 → 재고·미송 안 건드림) */
function holdMergeLine(h) {
  const products = byId((state.data.products && state.data.products.rows) || []);
  const p = products.get(h.product_id) || {};
  return {
    product_id: null,
    code: p.code === undefined || p.code === null ? '' : String(p.code),
    name: p.name || '상품',
    color: p.color || '',
    size: p.size || '',
    qty: -(Math.round(num(h.qty) || 0)),
    price: Math.round(num(h.unit_price) || 0),
    order_item_id: null,
  };
}

async function holdMergeDone(holds, slipId) {
  const failed = [];
  for (const h of holds) {
    const { data: rows, error } = await sb.from('defect_holds').update({
      status: 'confirmed',
      confirmed_slip_id: slipId,
      resolved_at: new Date().toISOString(),
    }).eq('id', h.id).eq('status', 'pending').select('id');
    if (error || !rows || !rows.length) failed.push(`#${h.id}`);
  }
  forget('holds');
  if (failed.length) toast(`전표 #${slipId}는 저장됐지만 보류 ${failed.join(', ')}를 닫지 못했습니다. 보류 탭에서 확인해 주세요.`, true);
}

/* ── 보류 여러 개 고르기 ───────────────────────────────────── */
function pickedHoldIds() {
  return Array.from(document.querySelectorAll('#view [data-hold-pick]:checked')).map((el) => el.dataset.holdPick);
}

function paintHoldBulk() {
  const n = pickedHoldIds().length;
  const c = document.querySelector('#view [data-holds-confirm-picked]');
  const r = document.querySelector('#view [data-holds-release-picked]');
  if (c) { c.disabled = !n; c.textContent = n ? `선택 불량 확정 (${n}건)` : '선택 불량 확정'; }
  if (r) { r.disabled = !n; r.textContent = n ? `선택 정상 복귀 (${n}건)` : '선택 정상 복귀'; }
  document.querySelectorAll('#view [data-hold-card]').forEach((card) => {
    const box = card.querySelector('[data-hold-pick]');
    card.classList.toggle('is-picked', Boolean(box && box.checked));
  });
}

function pickAllHolds() {
  const boxes = Array.from(document.querySelectorAll('#view [data-hold-pick]'));
  const all = boxes.length && boxes.every((b) => b.checked);
  boxes.forEach((b) => { b.checked = !all; });
  paintHoldBulk();
}

async function confirmPickedHolds() {
  const ids = new Set(pickedHoldIds());
  if (!ids.size) return;
  const holds = ((state.data.holds && state.data.holds.rows) || []).filter((h) => ids.has(String(h.id)) && h.status === 'pending');
  const partners = byId((state.data.partners && state.data.partners.rows) || []);
  const byPartner = groupBy(holds, 'partner_id');
  const summary = Array.from(byPartner.entries()).map(([pid, list]) => {
    const amt = list.reduce((a, h) => a + (num(h.qty) || 0) * (num(h.unit_price) || 0), 0);
    return `· ${partnerLabel(partners, pid)} ${list.length}건 ${won(-amt)}`;
  }).join('\n');
  if (!window.confirm(`고른 ${holds.length}건을 불량 확정할까요?\n거래처마다 마이너스 판매 전표 1장씩 만들어요 (재고는 그대로).\n\n${summary}`)) return;
  const done = [];
  try {
    for (const [pid, list] of byPartner) {
      const lines = list.map(holdMergeLine);
      const supply = lines.reduce((a, l) => a + l.qty * l.price, 0);
      const partner = partners.get(pid) || partners.get(Number(pid));
      const vat = partnerVatOn(partner) ? calcVat(supply) : 0;
      const saved = await saveSaleSlip({ date: todayISO(), partnerId: pid, memo: `불량확정 차감 ${list.length}건`, vat, items: lines });
      await holdMergeDone(list, saved.id);
      done.push(`#${saved.id}`);
    }
    forget('holds', 'slips', 'slipIndex', 'ledger');
    toast(`불량 확정 완료 · 전표 ${done.join(', ')}`);
  } catch (err) {
    toast(`${done.length ? `전표 ${done.join(', ')}까지 처리하고 ` : ''}멈췄습니다: ${err.message || err}`, true);
  }
  renderHolds(true);
}

async function releasePickedHolds() {
  const ids = pickedHoldIds();
  if (!ids.length) return;
  if (!window.confirm(`고른 ${ids.length}건을 차감 없이 정상 복귀할까요?`)) return;
  let ok = 0;
  for (const id of ids) {
    const { data: rows, error } = await sb.from('defect_holds').update({ status: 'released', resolved_at: new Date().toISOString() })
      .eq('id', id).eq('status', 'pending').select('id');
    if (!error && rows && rows.length) ok += 1;
  }
  forget('holds');
  toast(`정상 복귀 ${ok}건${ok < ids.length ? ` (${ids.length - ok}건은 이미 처리됨)` : ''}`);
  renderHolds(true);
}

/* ── 차감 내역서 (대표만) ──────────────────────────────────── */
/* 품번·색상·사이즈·단가가 같으면 사유가 달라도 한 줄로 합침 (단가가 다르면 금액이 틀어지므로 따로) */
function mergeDeductLines(holds, products) {
  const map = new Map();
  holds.forEach((h) => {
    const p = products.get(h.product_id) || {};
    const price = Math.round(num(h.unit_price) || 0);
    const key = [p.code || `#${h.product_id}`, p.color || '', p.size || '', price].join('|');
    const cur = map.get(key) || { code: p.code || '', name: p.name || `상품 #${h.product_id}`, color: p.color || '', size: p.size || '', price, qty: 0, reasons: new Set() };
    cur.qty += Math.round(num(h.qty) || 0);
    String(h.reason || '').split(',').map((s) => s.trim()).filter(Boolean).forEach((r) => cur.reasons.add(r));
    map.set(key, cur);
  });
  return Array.from(map.values()).sort((a, b) => cmp(String(a.code), String(b.code)) || cmp(a.color, b.color) || (sizeRank(a.size) - sizeRank(b.size)));
}

const DEDUCT_SCOPES = [['open', '보류 중'], ['this', '이번 달 (보류+확정)'], ['last', '지난 달 (보류+확정)']];

function deductHoldsOf(holds, pid, scope) {
  const mine = holds.filter((h) => String(h.partner_id) === String(pid));
  if (scope === 'open') return mine.filter((h) => h.status === 'pending');
  const [from, to] = monthRange(scope === 'last' ? -1 : 0);
  return mine.filter((h) => (h.status === 'pending' || h.status === 'confirmed') && h.hold_date >= from && h.hold_date <= to);
}

async function openDeductDoc(pid) {
  if (!isOwner()) return;
  const [holds, partners] = await Promise.all([data('holds', true), data('partners')]);
  const products = byId((await data('products')) || []);
  const partner = partners.find((p) => String(p.id) === String(pid));
  const view = {
    html: () => `${sheetHead('차감 내역서', esc(partner ? partner.name : ''))}
      <div class="list">${DEDUCT_SCOPES.map(([k, label]) => {
        const list = deductHoldsOf(holds, pid, k);
        const merged = mergeDeductLines(list, products);
        return `<div class="card">
          <div style="display:flex;align-items:center;gap:8px">
            <b style="flex:1">${esc(label)}</b>
            <span class="muted" style="font-size:12px">${n0(list.length)}건 → ${n0(merged.length)}줄</span>
            <button type="button" class="btn-ghost btn-inline" data-deduct-img="${k}"${list.length ? '' : ' disabled'}>이미지</button>
          </div>
          ${merged.length ? `<div class="muted" style="font-size:12px;margin-top:6px">${merged.map((m) => `${esc(itemTitle(m))} ${n0(m.qty)}장 <i>(${esc(Array.from(m.reasons).join(', ') || '사유 없음')})</i>`).join('<br>')}</div>` : ''}
        </div>`;
      }).join('')}</div>
      <p class="note">품번·색상·사이즈가 같으면 사유가 달라도 수량을 합쳐요. 괄호 속 사유는 대표님 화면에만 보이고 내역서 이미지에는 안 나가요.</p>`,
    after: (body) => {
      body.querySelectorAll('[data-deduct-img]').forEach((btn) => btn.addEventListener('click', () => {
        const scope = btn.dataset.deductImg;
        openImageSheet(() => deductDocData(partner, mergeDeductLines(deductHoldsOf(holds, pid, scope), products), scope), { title: '차감 내역서' });
      }));
    },
  };
  presentSheet(view);
}

async function deductDocData(partner, merged, scope) {
  if (!merged.length) return null;
  const company = await companyBlock();
  const items = merged.map((m) => [itemTitle(m), m.price, -m.qty, -m.qty * m.price]);
  const amount = items.reduce((t, i) => t + i[3], 0);
  const vat = partnerVatOn(partner) ? calcVat(amount) : 0;
  const totals = [['차감 수량', items.reduce((t, i) => t + i[2], 0), false], ['차감 금액', amount, false]];
  if (vat) totals.push(['부가세', vat, false]);
  totals.push(['합계', amount + vat, true]);
  const label = (DEDUCT_SCOPES.find((s) => s[0] === scope) || ['', ''])[1];
  return {
    ...company,
    sid: null,
    title: '차 감 내 역 서',
    sub: '(불량 반품)',
    partner: partner ? partner.name : '',
    stamp: `${dateLabel(todayISO())} · ${label}`,
    user: currentUserName(),
    memo: '',
    items,
    totals,
    balance: [],
    file_stem: `${todayISO()}_차감내역서_${safeName(partner ? partner.name : '')}`,
  };
}

/* 보류 탭의 [차감 내역서] → 보류·이번 달 차감이 있는 거래처 고르기 */
async function pickDeductPartner() {
  if (!isOwner()) return;
  const [holds, partners] = await Promise.all([data('holds', true), data('partners')]);
  const [from] = monthRange(-1);
  const pids = Array.from(new Set(holds.filter((h) => h.status === 'pending' || (h.status === 'confirmed' && h.hold_date >= from)).map((h) => String(h.partner_id))));
  const map = byId(partners);
  openSheet({
    html: () => `${sheetHead('차감 내역서', '거래처를 고르세요')}
      <div class="list">${pids.length ? pids.map((pid) => {
        const n = holds.filter((h) => String(h.partner_id) === pid && h.status === 'pending').length;
        return `<button type="button" class="picker-item" data-deduct-doc="${pid}"><span class="pi-title">${esc(partnerLabel(map, Number(pid)))}</span><span class="pi-sub">보류 중 ${n0(n)}건</span></button>`;
      }).join('') : emptyHTML('지난 달부터 차감 내역이 있는 거래처가 없습니다')}</div>`,
    after: () => {},
  });
}

/* ── 와이널 발주서 (대표만) ────────────────────────────────── */
async function openPurchaseOrderDoc(orderId) {
  if (!isOwner()) return;
  return openImageSheet(async () => {
    const [orders, items] = await Promise.all([data('orders'), data('orderItems')]);
    const order = orders.find((x) => String(x.id) === String(orderId));
    if (!order) return null;
    const rows = items.filter((it) => it.order_id === order.id).sort((a, b) => a.id - b.id);
    if (!rows.length) return null;
    const open = rows.filter((r) => remainOf(r) > 0);
    const use = open.length ? open : rows; // 미송이 남았으면 남은 수량, 다 나갔으면 주문 수량
    const company = await companyBlock();
    return {
      company: company.company,
      head: poHeadLines(company),
      title: '발 주 서',
      stamp: `발주일 ${dateLabel(todayISO())}`,
      rows: use.map((r) => [String(order.date || '').slice(5), String(r.code || ''), String(r.name || ''), String(r.color || ''), String(r.size || ''), open.length ? remainOf(r) : (num(r.qty) || 0)]),
      file_stem: `${todayISO()}_와이널발주서_주문${order.id}`,
      partner: '',
    };
  }, { title: '와이널 발주서', render: renderPurchaseOrderImage });
}

/* 회사 머리글에서 입금 계좌·대표 이름·CEO 는 빼고 사업자 번호는 남김 (안내 문구 = footer 는 아예 안 씀) */
function poHeadLines(company) {
  return (company.head || []).filter((ln) => !/^입금계좌|^대표\s*:|CEO/i.test(ln));
}

async function renderPurchaseOrderImage(d) {
  const S = 2;
  const W = 740;
  const pad = 30;
  const F = (size, bold) => `${bold ? 700 : 400} ${size}px ${RECEIPT_FONT}`;
  const cols = [['날짜', 70, 'l'], ['품번', 90, 'l'], ['품명', 290, 'l'], ['색상', 90, 'l'], ['사이즈', 70, 'l'], ['수량', 70, 'r']];
  const allText = [d.title, d.company, d.stamp, ...(d.head || []), ...d.rows.flat().map(String), '날짜품번품명색상사이즈수량합계장'].join('');
  if (document.fonts && document.fonts.load) {
    try { await Promise.all([document.fonts.load(F(18), allText), document.fonts.load(F(18, true), allText)]); } catch (e) { /* 기본 글꼴 */ }
  }
  function paint(ctx) {
    let y = pad;
    ctx.textBaseline = 'top';
    const put = (t, x, f, align) => { ctx.font = f; ctx.fillStyle = '#000'; const w = ctx.measureText(t).width; ctx.fillText(t, align === 'r' ? x - w : align === 'c' ? x - w / 2 : x, y); return w; };
    const fit = (t, f, width) => { ctx.font = f; let s = String(t); while (s && ctx.measureText(s).width > width) s = s.slice(0, -1); return s; };
    const line = (wdt) => { ctx.strokeStyle = '#000'; ctx.lineWidth = wdt || 1; ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W - pad, y); ctx.stroke(); };
    put(d.title, W / 2, F(34, true), 'c'); y += 46;
    if (d.company) { put(d.company, W / 2, F(24, true), 'c'); y += 32; }
    (d.head || []).forEach((ln) => { put(ln, W / 2, F(16), 'c'); y += 22; });
    put(d.stamp, W / 2, F(16), 'c'); y += 30;
    line(2); y += 8;
    let x = pad;
    cols.forEach(([t, w, a]) => { put(t, a === 'r' ? x + w : x, F(16, true), a); x += w; });
    y += 26; line(1); y += 8;
    d.rows.forEach((r) => {
      x = pad;
      cols.forEach(([, w, a], i) => {
        const t = i === 5 ? fmtInt(r[i]) : fit(r[i], F(17), w - 8);
        put(t, a === 'r' ? x + w : x, F(17, i === 2), a);
        x += w;
      });
      y += 26;
      ctx.strokeStyle = '#999'; ctx.lineWidth = 1; ctx.setLineDash([5, 5]); ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W - pad, y); ctx.stroke(); ctx.setLineDash([]);
      y += 8;
    });
    line(2); y += 10;
    put('합계', pad, F(20, true), 'l');
    put(`${fmtInt(d.rows.reduce((a, r) => a + (Number(r[5]) || 0), 0))}장`, W - pad, F(20, true), 'r');
    y += 30;
    return y + pad;
  }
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

/* ── 공장별 공임 (대표만) — 상품 상세의 원가 아래 ─────────────── */
/* 원단 장당 = 야드 단가 × 요척 × (1 + 로스율%) · 부가세 별도면 원가에 넣을 때 ×1.1 (매입은 부가세 포함 금액으로 넣는 규칙) */
function costPartAmount(r) {
  if (r.part === '원단' && num(r.yard_price) && num(r.yardage)) {
    return Math.round(num(r.yard_price) * num(r.yardage) * (1 + (num(r.loss_rate) || 0) / 100));
  }
  return Math.round(num(r.amount) || 0);
}
const costPartWithVat = (r) => (r.vat_mode === '별도' ? Math.round(costPartAmount(r) * 1.1) : costPartAmount(r));

async function costPartsMount(body, p) {
  const box = body.querySelector(`[data-cost-parts="${p.id}"]`);
  if (!box) return;
  const code = String(p.code === null || p.code === undefined ? '' : p.code);
  let rows = [];
  let missing = false;
  const load = async () => {
    const { data: r, error } = await sb.from('product_costs').select('*').eq('code', code).order('id', { ascending: true });
    if (error) { missing = isMissingTable(error) || v20MissingColumn(error); rows = []; if (!missing) throw error; return; }
    rows = r || [];
  };
  const paint = () => {
    const total = rows.reduce((a, r) => a + costPartWithVat(r), 0);
    box.innerHTML = `<div class="sheet-section-title"><span>원가 구성 · 공장별 공임</span><span class="count">품번 ${esc(code || '—')} 전체</span></div>
      ${missing ? `<div class="banner"><div class="banner-title">공임 기록 표가 아직 없습니다</div><div><b>${V20_SQL_FILE}</b> 을 Supabase → SQL Editor 에서 1회 실행해 주세요.</div></div>` : `
      <div class="card" style="display:grid;gap:6px">
        ${rows.length ? rows.map((r) => `<div style="display:flex;gap:8px;align-items:center;font-size:13px">
          <b style="min-width:44px">${esc(r.part)}</b>
          <span style="flex:1">${esc(r.factory || '공장 미입력')}${r.part === '원단' && num(r.yardage) ? ` <span class="muted">(${n0(r.yard_price)}원 × ${num(r.yardage)}yd${num(r.loss_rate) ? ` + 로스 ${num(r.loss_rate)}%` : ''})</span>` : ''}</span>
          <span>${won(costPartAmount(r))}${r.vat_mode === '별도' ? ' <span class="muted">+부가세</span>' : ''}</span>
          <button type="button" class="x" data-cost-del="${r.id}" aria-label="삭제">✕</button>
        </div>`).join('') : '<div class="muted" style="font-size:12.5px">아직 기록이 없어요. [추가]로 원단·봉제·워싱·완성·부자재를 공장별로 넣으세요.</div>'}
        <div class="stat-row total"><span class="k">장당 원가 (부가세 포함)</span><span class="v">${won(total)}</span></div>
      </div>
      <form class="card" data-cost-add style="display:grid;gap:8px;margin-top:8px">
        <div class="form-grid">
          <label class="field"><span>항목</span><select name="part">${COST_PARTS.map((c) => `<option>${c}</option>`).join('')}</select></label>
          <label class="field"><span>공장</span><input name="factory" autocomplete="off" placeholder="예: 미르" /></label>
        </div>
        <div class="form-grid" data-cost-plain>
          <label class="field"><span>장당 금액 (원)</span><input name="amount" type="number" inputmode="numeric" min="0" /></label>
          <label class="field"><span>부가세</span><select name="vat_mode"><option>포함</option><option>별도</option></select></label>
        </div>
        <div class="form-grid" data-cost-fabric hidden>
          <label class="field"><span>야드 단가 (원)</span><input name="yard_price" type="number" inputmode="decimal" min="0" /></label>
          <label class="field"><span>요척 (장당 yd)</span><input name="yardage" type="number" inputmode="decimal" min="0" step="0.01" /></label>
          <label class="field"><span>로스율 (%)</span><input name="loss_rate" type="number" inputmode="decimal" min="0" step="0.1" value="0" /></label>
          <label class="field"><span>장당 원단</span><input data-cost-fabric-out readonly value="0원" /></label>
        </div>
        <button type="submit" class="btn-primary" style="padding:10px">추가</button>
      </form>`}
      <p class="note" style="text-align:left">추가·삭제하면 장당 원가(부가세 포함 합계)가 같은 품번의 모든 색상·사이즈 원가에 바로 들어가요.</p>`;
    const form = box.querySelector('[data-cost-add]');
    if (!form) return;
    const fabric = form.querySelector('[data-cost-fabric]');
    const calcOut = () => {
      const fd = new FormData(form);
      form.querySelector('[data-cost-fabric-out]').value = won(costPartAmount({ part: '원단', yard_price: fd.get('yard_price'), yardage: fd.get('yardage'), loss_rate: fd.get('loss_rate') }));
    };
    form.addEventListener('change', (e) => {
      if (e.target.name === 'part') {
        fabric.hidden = e.target.value !== '원단';
        form.querySelector('input[name="amount"]').closest('.field').hidden = e.target.value === '원단';
      }
      calcOut();
    });
    form.addEventListener('input', calcOut);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const part = String(fd.get('part'));
      const row = {
        code, part, factory: String(fd.get('factory') || '').trim(), vat_mode: String(fd.get('vat_mode') || '포함'),
        yard_price: part === '원단' ? num(fd.get('yard_price')) : null,
        yardage: part === '원단' ? num(fd.get('yardage')) : null,
        loss_rate: part === '원단' ? (num(fd.get('loss_rate')) || 0) : null,
      };
      row.amount = part === '원단' ? costPartAmount(row) : Math.round(num(fd.get('amount')) || 0);
      if (!row.amount) { toast(part === '원단' ? '야드 단가와 요척을 넣어 주세요' : '금액을 넣어 주세요', true); return; }
      const { error } = await sb.from('product_costs').insert(row);
      if (error) { toast(error.message || '저장하지 못했습니다', true); return; }
      holdFactoryCache.delete(code);
      await afterChange();
    });
  };
  const afterChange = async () => {
    await load();
    const total = rows.reduce((a, r) => a + costPartWithVat(r), 0);
    const { error } = await sb.from('products').update({ cost: total }).eq('code', code);
    if (error) toast(`원가를 상품에 넣지 못했습니다: ${error.message}`, true);
    else {
      ((state.data.products && state.data.products.rows) || []).forEach((x) => { if (String(x.code) === code) x.cost = total; });
      const costInput = body.querySelector('[data-edit-cost]');
      if (costInput) costInput.value = total ? nf.format(total) : '';
      toast(`원가 ${won(total)} — 품번 ${code} 전체에 넣었습니다`);
    }
    paint();
  };
  box.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-cost-del]');
    if (!del) return;
    if (!window.confirm('이 공임 기록을 지울까요?')) return;
    const { error } = await sb.from('product_costs').delete().eq('id', del.dataset.costDel);
    if (error) { toast(error.message || '지우지 못했습니다', true); return; }
    holdFactoryCache.delete(code);
    await afterChange();
  });
  try { await load(); } catch (err) { box.innerHTML = errorHTML(err, '공임 기록을 읽지 못했습니다'); return; }
  paint();
}

/* ── 월 매출 목표판 (대표만) ────────────────────────────────── */
async function goalData() {
  const [from, to] = monthRange(0);
  const { data: slips, error } = await sb.from('slips').select('id,partner_id,kind,total').eq('kind', '판매').gte('date', from).lte('date', to);
  if (error) throw error;
  const sales = (slips || []).reduce((a, s) => a + (num(s.total) || 0), 0);
  const byPartner = new Map();
  (slips || []).forEach((s) => byPartner.set(s.partner_id, (byPartner.get(s.partner_id) || 0) + (num(s.total) || 0)));
  const ids = (slips || []).filter((s) => num(s.total)).map((s) => s.id);
  const items = [];
  for (const part of chunk(ids, 200)) {
    const { data: rows, error: e2 } = await sb.from('slip_items').select('code,name,qty,amount').in('slip_id', part);
    if (e2) throw e2;
    items.push(...(rows || []));
  }
  const byProduct = new Map();
  items.forEach((it) => {
    const key = String(it.code || it.name || '');
    const cur = byProduct.get(key) || { code: it.code || '', name: it.name || '', qty: 0, amount: 0 };
    cur.qty += num(it.qty) || 0;
    cur.amount += num(it.amount) || 0;
    byProduct.set(key, cur);
  });
  const now = new Date();
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysLeft = lastDay - now.getDate() + 1;
  return {
    month: from.slice(0, 7), sales, left: Math.max(0, SALES_GOAL - sales), daysLeft,
    partners: Array.from(byPartner.entries()).map(([pid, amt]) => ({ pid, amt })).filter((x) => x.amt).sort((a, b) => b.amt - a.amt),
    products: Array.from(byProduct.values()).filter((x) => x.qty > 0).sort((a, b) => b.qty - a.qty).slice(0, 10),
  };
}

async function goalHomeCard() {
  if (!isOwner()) return;
  const view = document.getElementById('view');
  if (!view || state.tab !== 'home' || view.querySelector('[data-goal-card]')) return;
  let g;
  try { g = await goalData(); } catch (e) { return; }
  if (state.tab !== 'home' || view.querySelector('[data-goal-card]')) return;
  const pct = Math.min(100, (g.sales / SALES_GOAL) * 100);
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'card goal-card';
  el.dataset.goalCard = '1';
  el.dataset.goalOpen = '1';
  el.innerHTML = `<span class="goal-top"><span class="muted">${esc(g.month)} 매출 목표 ${wonShort(SALES_GOAL)}</span><b>${pct.toFixed(1)}%</b></span>
    <span class="goal-big">${won(g.sales)}</span>
    <span class="goal-bar"><i style="width:${pct}%"></i></span>
    <span class="muted goal-sub">목표까지 ${won(g.left)} · 남은 ${n0(g.daysLeft)}일 하루 ${won(Math.ceil(g.left / Math.max(1, g.daysLeft)))}</span>`;
  view.prepend(el);
}

async function openGoalBoard() {
  if (!isOwner()) return;
  let g;
  try { g = await goalData(); } catch (err) { toast(err.message || '매출을 읽지 못했습니다', true); return; }
  const partners = byId(await data('partners'));
  const pct = Math.min(100, (g.sales / SALES_GOAL) * 100);
  openSheet({
    html: () => `${sheetHead('월 매출 목표판', `${esc(g.month)} · 목표 ${won(SALES_GOAL)} (공급가 기준)`)}
      <div class="card goal-card" style="margin-bottom:10px">
        <span class="goal-top"><span class="muted">이번 달 매출</span><b>${pct.toFixed(1)}%</b></span>
        <span class="goal-big">${won(g.sales)}</span>
        <span class="goal-bar"><i style="width:${pct}%"></i></span>
        <span class="muted goal-sub">5억까지 ${won(g.left)} · 남은 ${n0(g.daysLeft)}일 · 하루 ${won(Math.ceil(g.left / Math.max(1, g.daysLeft)))}씩</span>
      </div>
      <div class="sheet-section-title"><span>거래처별 기여</span><span class="count">${n0(g.partners.length)}곳</span></div>
      <div class="card" style="display:grid;gap:6px">${g.partners.map((x) => {
        const share = g.sales ? (x.amt / g.sales) * 100 : 0;
        return `<div class="goal-row"><span>${esc(partnerLabel(partners, x.pid))}</span><span class="goal-bar sm"><i style="width:${Math.max(0, Math.min(100, share))}%"></i></span><b>${won(x.amt)}</b><span class="muted">${share.toFixed(1)}%</span></div>`;
      }).join('') || emptyHTML('이번 달 판매가 없습니다')}</div>
      <div class="sheet-section-title"><span>많이 나간 상품</span><span class="count">상위 ${n0(g.products.length)}</span></div>
      <div class="card" style="display:grid;gap:6px">${g.products.map((x, i) => `<div class="goal-row"><span>${i + 1}. ${esc(x.code ? `${x.code} ` : '')}${esc(x.name)}</span><b>${n0(x.qty)}장</b><span class="muted">${wonShort(x.amount)}</span></div>`).join('') || emptyHTML('판매 품목이 없습니다')}</div>`,
    after: () => {},
  });
}

/* ── 연결 ─────────────────────────────────────────────────── */
(function v20Wire() {
  const prevHome = RENDERERS.home;
  RENDERERS.home = function v20HomeWrap(force) {
    return Promise.resolve(prevHome(force)).then(() => {
      // 대표 확인(profit.js)이 끝난 뒤에 목표판 카드를 붙임
      Promise.resolve(typeof profitOwnerCheck === 'function' ? profitOwnerCheck() : false)
        .then((owner) => { if (owner) goalHomeCard(); })
        .catch(() => {});
    });
  };

  const view = document.getElementById('view');
  if (view) {
    view.addEventListener('change', (e) => { if (e.target.closest('[data-hold-pick]')) paintHoldBulk(); });
    /* Ctrl 을 누른 채 스페이스바 = 지금 줄 고르기/풀기 (데스크탑 목록과 같음) */
    view.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || (e.code !== 'Space' && e.key !== ' ')) return;
      const card = e.target.closest && e.target.closest('[data-hold-card]');
      if (!card) return;
      const box = card.querySelector('[data-hold-pick]');
      if (!box) return;
      e.preventDefault();
      box.checked = !box.checked;
      paintHoldBulk();
    });
  }

  /* 거래처 상세가 그려지면 차감 방법 버튼 상태를 칠함 */
  const sheetBody = document.getElementById('sheet-body');
  if (sheetBody && window.MutationObserver) {
    new MutationObserver(() => {
      const card = sheetBody.querySelector('[data-deduct-mode-card]');
      if (card && !card.dataset.painted) { card.dataset.painted = '1'; paintDeductMode(card.dataset.deductModeCard); }
    }).observe(sheetBody, { childList: true });
  }
}());
