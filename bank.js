'use strict';

/* =========================================================================
   입출금 자동 기록 (국민은행 사업자 통장)
   ① 알림 붙여넣기: 스타뱅킹 푸시·문자 알림 문구를 붙이면 금액·입금자·잔액을 읽는다.
   ② 거래내역 엑셀: 인터넷뱅킹에서 내려받은 거래내역(.xls/.xlsx/.csv)을 한 번에 읽는다.
   · 은행 거래 전체(잔액·대표자·경비 포함)는 대표만 볼 수 있는 비공개 표 bank_tx 에 쌓는다.
     (RLS: DB 함수 ypos_bank_owner() 가 참인 로그인만 읽고 쓰기 — sql 은 화면에서 대표 이메일로 만들어 준다)
   · 거래처 입금·지급만 공용 slips 에 "상품 없는 입금/지급 전표"로 넣는다(미수 계산용).
     그 전표의 src = 'bank:<bank_tx id>' — 잔액·통장 정보는 공용 쪽에 남기지 않는다.
   ========================================================================= */

const BANK_SRC = 'bank:';
const XLSX_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';

/* ── 이름 비교 ─────────────────────────────────────────────── */
function bankNorm(s) {
  return String(s || '')
    .replace(/\(주\)|㈜|주식회사|\(유\)|유한회사|\(합\)/g, '')
    .replace(/[\s·.,\-_/()（）[\]{}'"]/g, '')
    .toLowerCase();
}

/* ── 날짜·숫자 ─────────────────────────────────────────────── */
const pad2 = (n) => String(n).padStart(2, '0');

function bankYearFor(month) {
  const now = new Date();
  const y = now.getFullYear();
  // 1월에 12월 알림을 붙이면 작년
  return month > now.getMonth() + 2 ? y - 1 : y;
}

function bankMoney(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return Math.round(v);
  const s = String(v).replace(/[,\s원₩]/g, '');
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return 0;
  return Math.round(Number(s));
}

/* 엑셀·문구의 날짜/시각 → { date:'YYYY-MM-DD', time:'HH:MM:SS' } */
function bankParseWhen(v) {
  if (v === null || v === undefined || v === '') return {};
  if (typeof v === 'number' && v > 20000 && v < 80000) { // 엑셀 날짜 숫자
    const ms = Math.round((v - 25569) * 86400 * 1000);
    const d = new Date(ms);
    return {
      date: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
      time: (v % 1) ? `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}` : '',
    };
  }
  const s = String(v);
  const out = {};
  let m = s.match(/(\d{4})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/);
  if (m) out.date = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  else if ((m = s.match(/(?:^|\D)(\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})(?!\d)/))) out.date = `20${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  else if ((m = s.match(/(?:^|[^\d])(\d{1,2})\s*[/.월]\s*(\d{1,2})\s*일?(?![\d:])/))) {
    const mo = Number(m[1]);
    const da = Number(m[2]);
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) out.date = `${bankYearFor(mo)}-${pad2(mo)}-${pad2(da)}`;
  }
  const t = s.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (t) out.time = `${pad2(t[1])}:${t[2]}:${t[3] ? t[3] : '00'}`;
  return out;
}

/* ── ① 알림 문구 읽기 ──────────────────────────────────────── */
const BANK_STOP = new Set(['kb', '국민', '국민은행', 'kb국민', 'kb국민은행', '스타뱅킹', 'kb스타뱅킹', 'web발신', '입금', '출금', '지급',
  '잔액', '원', '이체', '타행', '타행이체', '당행', '전자금융', '인터넷', '모바일', '체크', '체크카드', '카드', '알림', '입출금', '입출금알림',
  '계좌', '통장', '거래', '승인', '자동이체', 'atm', 'cms', 'fbs', '펌뱅킹', '대체', '송금', '인터넷뱅킹', '스마트폰', '기업', '사업자', '님']);

function bankSplitAlerts(text) {
  const src = String(text || '').replace(/\r/g, '').replace(/ /g, ' ');
  // 빈 줄 또는 새 알림 머리([Web발신], [KB…])에서 나눈다
  const parts = src.split(/\n\s*\n|(?=\[Web발신\])|(?=\[KB)|(?=KB국민은행\s*\n)/i).map((p) => p.trim()).filter(Boolean);
  const out = [];
  parts.forEach((p) => {
    if (/입금|출금|지급/.test(p) && /\d/.test(p)) out.push(p);
    else if (out.length) out[out.length - 1] += `\n${p}`; // 이름만 다음 줄로 떨어진 경우
  });
  return out;
}

function bankParseAlert(text) {
  const raw = String(text || '').trim();
  const t = raw.replace(/\[Web발신\]/gi, ' ');
  const iIn = t.search(/입금/);
  const iOut = t.search(/출금|지급/);
  if (iIn < 0 && iOut < 0) return null;
  const kind = iOut >= 0 && (iIn < 0 || iOut < iIn) ? '출금' : '입금';

  const when = bankParseWhen(t);
  let balance = null;
  const bm = t.match(/잔액\s*[:：]?\s*(-?[\d,]+)/);
  if (bm) balance = bankMoney(bm[1]);

  // 금액: 입금/출금 바로 옆 숫자 → 없으면 '원'이 붙은 숫자 → 없으면 쉼표 숫자
  let body = t
    .replace(/잔액\s*[:：]?\s*-?[\d,]+\s*원?/g, ' ')
    .replace(/\d{4}\s*[.\-/년]\s*\d{1,2}\s*[.\-/월]\s*\d{1,2}일?/g, ' ')
    .replace(/(?:^|\s)\d{1,2}\s*[/.]\s*\d{1,2}(?=[\s\]]|$)/gm, ' ')
    .replace(/\d{1,2}\s*월\s*\d{1,2}\s*일/g, ' ')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, ' ')
    .replace(/[\d-]*\*+[\d*-]*/g, ' '); // 가린 계좌번호 123456**789
  let amount = 0;
  let m = body.match(/(?:입금|출금|지급)\s*[:：]?\s*([\d,]+)\s*원?/);
  if (m) amount = bankMoney(m[1]);
  if (!amount && (m = body.match(/([\d,]+)\s*원\s*(?:입금|출금|지급)?/))) amount = bankMoney(m[1]);
  if (!amount && (m = body.match(/(\d{1,3}(?:,\d{3})+)/))) amount = bankMoney(m[1]);
  if (!amount && (m = body.match(/(?:^|\s)(\d{3,})(?=\s|$)/m))) amount = bankMoney(m[1]);
  if (!amount) return null;

  // 이름: 숫자·괄호·알림 단어를 뺀 남은 말 중 첫 번째
  let name = '';
  const lines = body.split(/\n/);
  for (const line of lines) {
    const words = line
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/[\d,]+\s*원?/g, ' ')
      .replace(/(님이?|씨)(?=\s|$)/g, ' ')
      .split(/[\s:：|]+/)
      .map((w) => w.replace(/^(입금|출금|지급)|(입금|출금|지급)$/g, '').trim())
      .map((w) => w.replace(/[.,!?。]+$/, ''))
      .filter((w) => w && !BANK_STOP.has(w.toLowerCase()) && /[가-힣A-Za-z]/.test(w) && !/(했|어요|습니다|되었|됐|하세요|확인)/.test(w));
    if (words.length) { name = words.join(' '); break; }
  }
  return {
    date: when.date || todayISO(),
    time: when.time || '',
    kind,
    amount,
    balance,
    name: name.slice(0, 40),
    from: '알림',
  };
}

function bankParseText(text) {
  return bankSplitAlerts(text).map(bankParseAlert).filter(Boolean);
}

/* ── ② 거래내역 엑셀 읽기 ──────────────────────────────────── */
let xlsxPromise = null;
function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (!xlsxPromise) {
    xlsxPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = XLSX_URL;
      s.onload = () => (window.XLSX ? resolve(window.XLSX) : reject(new Error('엑셀 도구를 불러오지 못했습니다')));
      s.onerror = () => { xlsxPromise = null; reject(new Error('엑셀 도구를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.')); };
      document.head.appendChild(s);
    });
  }
  return xlsxPromise;
}

/* rows: 2차원 배열(첫 시트). 제목 줄(잔액 + 입금이 있는 줄)을 찾아 칸을 맞춘다 */
function bankParseRows(rows) {
  const cell = (v) => String(v === null || v === undefined ? '' : v).replace(/\s/g, '');
  let h = -1;
  for (let i = 0; i < Math.min(rows.length, 40); i += 1) {
    const line = (rows[i] || []).map(cell).join('|');
    if (line.includes('잔액') && /입금|맡기신/.test(line)) { h = i; break; }
  }
  if (h < 0) throw new Error('거래내역 제목 줄(입금·출금·잔액)을 찾지 못했습니다. 국민은행 거래내역 엑셀이 맞는지 확인해 주세요.');
  const head = (rows[h] || []).map(cell);
  const find = (...keys) => {
    for (const k of keys) {
      const i = head.findIndex((c) => c.includes(k));
      if (i >= 0) return i;
    }
    return -1;
  };
  const col = {
    date: find('거래일시', '거래일자', '거래일', '일시', '일자', '날짜'),
    time: find('거래시간', '시간', '시각'),
    in: find('입금액', '입금', '맡기신'),
    out: find('출금액', '출금', '찾으신', '지급액'),
    bal: find('거래후잔액', '잔액'),
    memo: find('송금메모', '메모'),
  };
  const nameCols = ['보낸분/받는분', '보낸분', '받는분', '의뢰인', '입금자', '기재내용', '내용', '적요']
    .map((k) => head.findIndex((c) => c.includes(k))).filter((i) => i >= 0);
  if (col.date < 0 || (col.in < 0 && col.out < 0)) throw new Error('거래일시·입금·출금 칸을 찾지 못했습니다.');

  const out = [];
  for (let r = h + 1; r < rows.length; r += 1) {
    const row = rows[r] || [];
    const when = bankParseWhen(row[col.date]);
    if (!when.date) continue;
    if (col.time >= 0 && !when.time) Object.assign(when, { time: bankParseWhen(row[col.time]).time || '' });
    const inAmt = col.in >= 0 ? bankMoney(row[col.in]) : 0;
    const outAmt = col.out >= 0 ? bankMoney(row[col.out]) : 0;
    if (!inAmt && !outAmt) continue;
    let name = '';
    for (const c of nameCols) {
      const v = String(row[c] === null || row[c] === undefined ? '' : row[c]).trim();
      if (v) { name = v; break; }
    }
    out.push({
      date: when.date,
      time: when.time || '',
      kind: inAmt ? '입금' : '출금',
      amount: Math.abs(inAmt || outAmt),
      balance: col.bal >= 0 && String(row[col.bal] || '').trim() !== '' ? bankMoney(row[col.bal]) : null,
      name: name.slice(0, 40),
      memo: col.memo >= 0 ? String(row[col.memo] || '').trim() : '',
      from: '엑셀',
    });
  }
  return out;
}

async function bankParseFile(file) {
  const XLSX = await loadXlsx();
  const buf = await file.arrayBuffer();
  let wb;
  if (/\.csv$/i.test(file.name)) {
    // 국민은행 CSV 는 EUC-KR 인 경우가 많다
    let text = new TextDecoder('utf-8').decode(buf);
    if (text.includes('\ufffd')) { try { text = new TextDecoder('euc-kr').decode(buf); } catch (e) { /* 그대로 */ } }
    wb = XLSX.read(text, { type: 'string' });
  } else {
    wb = XLSX.read(buf, { type: 'array', cellDates: false });
  }
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' });
  return bankParseRows(rows);
}

/* ── 비공개 표 (대표만) ─────────────────────────────────────── */
function bankSetupSql(email) {
  const e = String(email || '').replace(/'/g, "''");
  return `-- 와이포스 입출금(비공개): 대표 계정으로 로그인한 상태에서 복사한 SQL 입니다.
-- Supabase → SQL Editor 에 붙여넣고 1회 실행하세요. 다시 실행해도 안전합니다. 공용 표는 바꾸지 않습니다.
create table if not exists public.bank_tx (
  id          bigserial primary key,
  date        date not null,
  time        text default '',
  kind        text not null,              -- 입금 / 출금
  amount      bigint not null,
  balance     bigint,                     -- 거래 후 잔액
  name        text default '',            -- 보낸분/받는분
  memo        text default '',
  cat         text not null default '',   -- 거래처 / 대표자 / 경비-리스 … / 제외
  partner_id  bigint,
  slip_id     bigint,
  created_at  timestamptz not null default now()
);
create index if not exists bank_tx_date_idx on public.bank_tx (date desc, time desc);
create table if not exists public.bank_alias (key text primary key, value text not null);

-- 이 이메일로 로그인한 사람만 볼 수 있음
create or replace function public.ypos_bank_owner() returns boolean
language sql stable security definer set search_path = public, auth as $$
  select exists (select 1 from auth.users where id = auth.uid() and lower(email) = lower('${e}'));
$$;
grant execute on function public.ypos_bank_owner() to authenticated;

alter table public.bank_tx enable row level security;
alter table public.bank_alias enable row level security;
drop policy if exists "bank_tx owner" on public.bank_tx;
create policy "bank_tx owner" on public.bank_tx for all to authenticated
  using (public.ypos_bank_owner()) with check (public.ypos_bank_owner());
drop policy if exists "bank_alias owner" on public.bank_alias;
create policy "bank_alias owner" on public.bank_alias for all to authenticated
  using (public.ypos_bank_owner()) with check (public.ypos_bank_owner());
grant select, insert, update, delete on public.bank_tx, public.bank_alias to authenticated;
grant usage, select on sequence public.bank_tx_id_seq to authenticated;
revoke all on public.bank_tx, public.bank_alias from anon;

notify pgrst, 'reload schema';`;
}

/* 이 로그인이 입출금을 볼 수 있는지: true / false / 'missing'(아직 SQL 실행 전) */
async function bankCheckAccess(force) {
  if (!force && state.bankAccess !== undefined) return state.bankAccess;
  let v;
  try {
    const { data: ok, error } = await sb.rpc('ypos_bank_owner');
    if (error) v = isMissingFunction(error) || /does not exist|not find|PGRST202/i.test(String(error.message || error.code || '')) ? 'missing' : false;
    else v = ok === true;
  } catch (e) { v = false; }
  state.bankAccess = v;
  return v;
}

/* ── 같은 거래인지 ─────────────────────────────────────────── */
function bankSameTx(a, b) {
  if (!a || !b) return false;
  if (String(a.date) !== String(b.date) || a.kind !== b.kind || Number(a.amount) !== Number(b.amount)) return false;
  const has = (x) => x.balance !== null && x.balance !== undefined && x.balance !== '';
  if (has(a) && has(b)) return Number(a.balance) === Number(b.balance);
  if (a.time && b.time) return String(a.time).slice(0, 5) === String(b.time).slice(0, 5);
  return bankNorm(a.name) === bankNorm(b.name);
}

/* ── 이름 연결(입금자 이름 → 거래처 id / owner / exp:분류) — 비공개 표 ─ */
async function bankAliases() {
  try {
    const { data: rows, error } = await sb.from('bank_alias').select('key,value');
    if (error) return {};
    const m = {};
    (rows || []).forEach((r) => { m[r.key] = r.value; });
    return m;
  } catch (e) { return {}; }
}

async function bankSaveAlias(key, value) {
  try { await sb.from('bank_alias').upsert({ key, value: String(value) }, { onConflict: 'key' }); } catch (e) { /* 다음에 다시 */ }
}

/* ── 대표자(내 돈 넣기·빼기) ──────────────────────────────────
   대표가 잔고를 채우거나 빼 간 돈. 공용 전표에는 넣지 않고 bank_tx(cat='대표자')에만.
   빼 가야 할 돈 = 넣은 돈 − 뺀 돈 */
async function bankOwnerName() {
  try {
    const { data: rows } = await sb.from('settings').select('key,value').eq('key', 'owner').limit(1);
    return rows && rows.length ? String(rows[0].value || '').trim() : '';
  } catch (e) { return ''; }
}

function bankIsOwnerName(name, ownerName) {
  const n = bankNorm(name);
  if (!n) return false;
  if (n.includes('대표자') || n === '대표') return true;
  const o = bankNorm(ownerName);
  return Boolean(o) && (n === o || n.startsWith(o));
}

/* ── 경비(리스·카드값·세금 등) — 공용 전표에는 넣지 않고 bank_tx(cat='경비-…')에만 ─ */
const EXPENSE_RULES = [
  ['리스', /캐피탈|리스|우리캐|현대캐|롯데캐|하나캐|kb캐|bnk캐/i],
  ['카드대금', /카드출금|카드대금|카드결제|국민카드|kb카드|신한카드|삼성카드|현대카드|롯데카드|하나카드|비씨카드|bc카드|우리카드|농협카드/i],
  ['세금', /국세|지방세|지방소득세|소득세|부가세|부가가치세|원천세|세무서|재산세|자동차세|[가-힣]+(시|군|구)\(/],
  ['4대보험', /건강보험|국민건강|국민연금|연금공단|고용보험|산재보험|근로복지/],
  ['공과금·통신', /한전|한국전력|전기요금|도시가스|가스요금|수도요금|통신|kt\b|skt|sk텔레콤|lg유플|lgu\+/i],
];
const EXPENSE_CATS = EXPENSE_RULES.map((r) => r[0]).concat(['기타경비']);

function bankExpenseCat(tx) {
  if (tx.kind !== '출금') return '';
  const hay = `${tx.name || ''} ${tx.memo || ''}`;
  const hit = EXPENSE_RULES.find(([, re]) => re.test(hay));
  return hit ? hit[0] : '';
}

/* ── 거래처 찾기 ───────────────────────────────────────────── */
function bankFits(tx, p) {
  return tx.kind === '입금' ? !isBuyer(p) : isBuyer(p);
}

function bankMatchPartner(tx, partners, aliases) {
  const n = bankNorm(tx.name);
  if (!n) return null;
  if (aliases[n]) {
    const id = String(aliases[n]).replace(/^buy:/, '');
    const p = partners.find((x) => String(x.id) === id);
    if (p) return p;
  }
  const pick = (list) => {
    if (list.length === 1) return list[0];
    const fit = list.filter((p) => bankFits(tx, p));
    return fit.length === 1 ? fit[0] : null;
  };
  const exact = partners.filter((p) => bankNorm(p.name) === n);
  if (exact.length) return pick(exact);
  const part = partners.filter((p) => {
    const pn = bankNorm(p.name);
    return pn.length >= 2 && n.length >= 2 && (n.includes(pn) || pn.includes(n));
  });
  return part.length ? pick(part) : null;
}

/* 와이포스에 없는 매입처를 새로 만든다 (부가세 미적용 — 필요하면 와이포스 거래처 설정에서 바꿈) */
async function bankNewBuyer(name) {
  const clean = String(name || '').trim().slice(0, 40);
  if (!clean) throw new Error('거래처 이름이 비어 있어요');
  const { data: got, error } = await sb.from('partners').select('id,name,kind').eq('name', clean).maybeSingle();
  if (error) throw error;
  if (got) return got;
  const { data: made, error: e2 } = await sb.from('partners').insert({ name: clean, kind: '매입처', vat: 0 }).select('id,name,kind').single();
  if (e2) throw new Error(`새 매입처를 만들지 못했어요 (${e2.message}). 와이포스에서 먼저 추가해 주세요.`);
  forget('partners');
  return made;
}

/* 공용 입금/지급 전표 금액 부호: 판매처 입금·매입처 지급은 +, 반대(환불)는 − */
function bankSlipPayment(tx, partner) {
  const normal = (tx.kind === '입금') !== isBuyer(partner);
  return normal ? tx.amount : -tx.amount;
}

/* 한 건 저장: 비공개 bank_tx 에 먼저 넣고, 거래처 건이면 공용 입금/지급 전표를 만든다 */
/* choice: 'owner' | 'skip' | 'exp:<분류>' | '<거래처 id>' (입금·지급만) | 'buy:<id>' (명세표 없는 매입처 — 매입+지급을 한 장에) */
async function bankSaveTx(tx, choice, partner) {
  const direct = choice.startsWith('buy:') && tx.kind === '출금' && isBuyer(partner);
  const cat = choice === 'owner' ? '대표자' : choice === 'skip' ? '제외' : choice.startsWith('exp:') ? `경비-${choice.slice(4)}` : '거래처';
  const { data: row, error } = await sb.from('bank_tx').insert({
    date: tx.date, time: tx.time || '', kind: tx.kind, amount: tx.amount,
    balance: tx.balance === null || tx.balance === undefined ? null : tx.balance,
    name: tx.name || '', memo: tx.memo || '', cat,
    partner_id: partner ? Number(partner.id) : null,
  }).select('id').single();
  if (error) throw error;
  if (cat !== '거래처') return row.id;
  const head = tx.cash && bankNorm(partner.name) !== bankNorm(tx.name) ? '현금지급(통장에서 찾아서)' : `은행${tx.kind}`;
  const memo = [direct ? '바로결제(명세표 없음)' : '', head, tx.cash ? '' : tx.name, tx.memo].filter(nonEmpty).join(' · ');
  const { data: slip, error: e2 } = await sb.from('slips').insert({
    date: tx.date,
    time: tx.time || timeNow(),
    partner_id: Number(partner.id),
    kind: isBuyer(partner) ? '매입' : '판매',
    memo: memo.slice(0, 120),
    total: direct ? tx.amount : 0, // 바로결제: 산 금액 = 준 금액 → 미지급은 그대로, 매입액만 잡힘
    payment: bankSlipPayment(tx, partner),
    discount: 0,
    vat: 0,
    created_by: currentUserName(),
    src: `${BANK_SRC}${row.id}`,
  }).select('id').single();
  if (e2) {
    await sb.from('bank_tx').delete().eq('id', row.id); // 전표를 못 넣었으면 비공개 기록도 되돌림
    throw e2;
  }
  await sb.from('bank_tx').update({ slip_id: slip.id }).eq('id', row.id);
  return row.id;
}

async function bankRows(minDate) {
  let q = sb.from('bank_tx').select('id,date,time,kind,amount,balance,name,memo,cat,partner_id,slip_id');
  if (minDate) q = q.gte('date', minDate);
  const { data: rows, error } = await q.order('date', { ascending: false }).order('time', { ascending: false }).limit(5000);
  if (error) throw error;
  return rows || [];
}

/* 손으로 넣은 입금 전표(같은 날·같은 금액) — 경고용 */
async function bankManualSlips(minDate) {
  const { data: rows, error } = await sb.from('slips')
    .select('id,date,partner_id,payment,src')
    .gte('date', minDate)
    .neq('payment', 0)
    .limit(3000);
  if (error) throw error;
  return (rows || []).filter((s) => !nonEmpty(s.src) || !String(s.src).startsWith(BANK_SRC));
}

/* ── 수익 카드 · 2단계 드릴다운 (profit.js 계산을 그대로 씀) ──
   저번달/이번달 수익 카드를 입출금 맨 위에 두고,
   카드를 누르면 ① 수익 상세 → ② 남은 금액에서 리스·카드를 빼 유동현금까지 내려갑니다. */
const BANK_PROFIT_VIEW = { month: '', step: 1 };

function bankProfitMonths() {
  const now = profitMonthNow();
  return { now, prev: profitShiftMonth(now, -1) };
}

async function bankProfitCalc(month, force) {
  const ctx = await profitLoad(force);
  if (ctx.error) throw ctx.error;
  const card = await bankProfitCard(month);
  return profitCalc(month, { ...ctx, settings: profitSettings(), shared: profitSharedOf(month), card });
}

/* 그 달 통장 카드대금(입출금 자동 연동) — 읽지 못하면 null(= 0원) */
async function bankProfitCard(month) {
  try {
    return profitCardSum(await bankRows(`${month}-01`), month);
  } catch (err) {
    return null;
  }
}

/* 이번 달·저번 달 두 벌을 한 번에 (전표·상품은 profit.js 캐시를 그대로 씀)
   rows 를 넘기면 이미 읽은 통장 기록으로 카드값을 계산합니다(중복 조회 없음) */
async function bankProfitMonthCalcs(force, rows) {
  const ctx = await profitLoad(force);
  if (ctx.error) throw ctx.error;
  const settings = profitSettings();
  const m = bankProfitMonths();
  const of = (month) => profitCalc(month, { ...ctx, settings, shared: profitSharedOf(month), card: profitCardSum(rows || [], month) });
  return { prev: of(m.prev), now: of(m.now) };
}

/* ── 화면: 전표·거래처 탭의 [입출금] (대표만) ──────────────── */
async function renderBank(view, force) {
  const access = await bankCheckAccess(force);
  if (access === 'missing') {
    const email = (state.session && state.session.user && state.session.user.email) || '';
    view.innerHTML = `
      ${segHTML('docs')}
      <div class="card" style="display:grid;gap:10px;padding:16px">
        <b>입출금을 처음 쓰기 전에 한 번만 설정이 필요해요</b>
        <p class="note" style="text-align:left;margin:0">통장 잔액·대표자·경비는 대표 계정만 보도록 비공개 표에 저장해요.
          지금 로그인한 계정(<b>${esc(email)}</b>)만 볼 수 있게 만드는 SQL 이에요. 대표 계정이 맞으면
          [SQL 복사] → Supabase → SQL Editor 에 붙여넣고 [Run] 한 뒤 새로고침하세요.</p>
        <button type="button" class="btn-primary" data-bank-sql>SQL 복사</button>
        <pre class="sql-box" style="white-space:pre-wrap;font-size:11.5px;max-height:220px;overflow:auto;margin:0">${esc(bankSetupSql(email))}</pre>
      </div>`;
    return;
  }
  if (!access) {
    view.innerHTML = `${segHTML('docs')}${emptyHTML('입출금은 대표 계정만 볼 수 있어요')}`;
    return;
  }

  /* 카드를 눌러 들어온 수익 상세 (2단계 드릴다운) */
  if (BANK_PROFIT_VIEW.month) {
    await renderBankProfit(view, force);
    return;
  }

  const [ptRes, rowsRes] = await Promise.all([
    settle(data('partners', force)),
    settle(bankRows()),
  ]);
  const partners = byId(ptRes.ok ? ptRes.value : []);
  const rows = rowsRes.ok ? rowsRes.value : [];
  const pnlRes = rowsRes.ok ? await settle(bankProfitMonthCalcs(force, rows)) : { ok: false, error: rowsRes.error };
  const pnl = pnlRes.ok ? pnlRes.value : null;

  const withBal = rows.find((r) => r.balance !== null && r.balance !== undefined);
  let put = 0; let took = 0;
  rows.filter((r) => r.cat === '대표자').forEach((r) => { if (r.kind === '입금') put += num(r.amount) || 0; else took += num(r.amount) || 0; });
  const ownerBal = put - took;
  const [from] = monthRange(0);
  const exp = new Map();
  rows.filter((r) => String(r.cat).startsWith('경비-') && String(r.date) >= from)
    .forEach((r) => { const c = r.cat.slice(3); exp.set(c, (exp.get(c) || 0) + (r.kind === '출금' ? 1 : -1) * (num(r.amount) || 0)); });
  const expTotal = Array.from(exp.values()).reduce((a, b) => a + b, 0);

  view.innerHTML = `
    ${segHTML('docs')}
    ${rowsRes.ok ? '' : errorHTML(rowsRes.error, '은행 기록을 읽지 못했습니다')}
    <div class="bank-actions">
      <button type="button" class="btn-primary" data-bank-paste>알림 붙여넣기</button>
      <label class="btn-ghost bank-file">거래내역 엑셀 올리기
        <input type="file" accept=".xls,.xlsx,.csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" data-bank-file hidden />
      </label>
    </div>
    <div class="bank-sums">
      <div class="card bank-owner">
        <span class="bank-owner-label">통장 잔액</span>
        <span class="bank-owner-amt">${withBal ? won(withBal.balance) : '-'}</span>
        <span class="bank-owner-sub">${withBal ? `${esc(fmtDateLabel(withBal.date, withBal.time))} 기준` : '거래내역을 올리면 보여요'}</span>
      </div>
      <div class="card bank-owner">
        <span class="bank-owner-label">${ownerBal >= 0 ? '대표자가 빼 가야 할 돈' : '대표자가 더 빼 간 돈'}</span>
        <span class="bank-owner-amt${ownerBal < 0 ? ' neg' : ''}">${won(Math.abs(ownerBal))}</span>
        <span class="bank-owner-sub">넣은 돈 ${won(put)} − 뺀 돈 ${won(took)}</span>
      </div>
      <div class="bank-profit-pair">
        ${pnl ? bankProfitCardHtml(pnl.prev, 'prev') + bankProfitCardHtml(pnl.now, 'now') : `<div class="card bank-owner bank-profit-empty">수익 계산을 불러오지 못했어요</div>`}
      </div>
      <div class="card bank-owner bank-expense">
        <span class="bank-owner-label">이번 달 경비</span>
        <span class="bank-owner-amt">${won(expTotal)}</span>
        <span class="bank-owner-sub">${exp.size ? Array.from(exp).map(([c, v]) => `${esc(c)} ${won(v)}`).join(' · ') : '아직 없어요'}</span>
      </div>
    </div>
    <p class="note" style="text-align:left">🔒 이 화면(잔액·대표자·경비)은 대표 계정만 보여요. 다른 사람에게는 거래처 입금·지급 전표만 보여요.</p>
    <h3 class="sheet-section-title">최근 은행 기록</h3>
    <div class="list">${rows.length ? rows.slice(0, 80).map((r) => bankRowCard(r, partners)).join('') : emptyHTML('아직 기록한 입출금이 없습니다', '알림을 붙여넣거나 거래내역 엑셀을 올려 보세요')}</div>`;
  const input = view.querySelector('[data-bank-file]');
  if (input) input.addEventListener('change', () => { const f = input.files && input.files[0]; input.value = ''; if (f) bankOpenFile(f); });
}

function bankRowCard(r, partners) {
  const p = r.partner_id ? partners.get(r.partner_id) : null;
  const title = r.cat === '거래처' ? (p ? p.name : `거래처 #${r.partner_id}`) : r.cat === '제외' ? '개인·기타' : r.cat;
  const tone = r.cat === '거래처' ? (r.kind === '입금' ? 'chip-ok' : 'chip-accent') : r.cat === '대표자' ? 'chip-warn' : '';
  const word = r.cat === '거래처' ? (r.kind === '입금' ? '입금' : '지급') : r.kind;
  const tag = r.slip_id ? `data-open-slip="${r.slip_id}"` : '';
  /* 메모는 목록에서 한 줄로 접어 두고, 길면 눌러서 펼칩니다 */
  const memo = String(r.memo || '').replace(/\s+/g, ' ').trim();
  const longMemo = memo.length > 22;
  const memoLine = memo
    ? `<span class="item-memo${longMemo ? ' is-long' : ''}"${longMemo ? ' data-bank-memo' : ''}>${esc(memo)}</span>${longMemo ? '<span class="item-memo-more" data-bank-memo>메모 더보기</span>' : ''}`
    : '';
  const memoCard = longMemo && !tag ? ' data-bank-memo-card' : '';
  return `<${tag ? 'button type="button"' : 'div'} class="item-card${tag ? '' : (longMemo ? '' : ' is-flat')}${memoCard ? ' is-memo-tappable' : ''}" ${tag}${memoCard}>
    <span class="thumb">${initials(title)}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(title)}</span>${chip(word, tone)}</span>
      <span class="item-sub"><span>${esc(fmtDateLabel(r.date, r.time))}</span>${r.name ? `<span class="dot">·</span><span>${esc(r.name)}</span>` : ''}</span>
      ${memoLine}
    </span>
    <span class="item-meta"><span class="item-amount${r.kind === '입금' ? '' : ' neg'}">${r.kind === '입금' ? '+' : '−'}${won(r.amount)}</span></span>
  </${tag ? 'button' : 'div'}>`;
}

/* ── 수익 카드 (입출금 맨 위 · 저번달 / 이번달) ─────────────── */
function bankProfitCardHtml(calc, kind) {
  const rate = profitPctText(100 - calc.settings.designerRate, 0);
  const neg = calc.net < 0 || calc.owner < 0;
  const ownerCats = profitCatNames(calc.settings, false);
  return `<button type="button" class="card bank-owner bank-profit${neg ? ' is-neg' : ''}" data-bank-profit-open="${calc.month}">
    <span class="bank-owner-label">${kind === 'prev' ? '저번달 수익' : '이번달 수익'} <i class="bank-profit-month">${esc(profitMonthLabel(calc.month))}</i>${neg ? '<em class="bank-profit-tag">적자</em>' : ''}</span>
    <span class="bank-profit-cap">남은 금액 · 내 ${rate} + ${esc(ownerCats)} 100%</span>
    <span class="bank-owner-amt">${profitAmount(calc.owner)}</span>
    <span class="bank-owner-sub">매출 ${profitShort(calc.supply)} · 유동현금 <b class="${calc.net < 0 ? 'neg' : ''}">${profitAmount(calc.net)}</b></span>
    <span class="bank-profit-hint">눌러서 상세 보기 <i>›</i></span>
  </button>`;
}

/* ── 2단계 드릴다운 화면 ──────────────────────────────────── */
function bankProfitLine(label, value, opts) {
  const o = opts || {};
  const amount = o.minus ? -Math.abs(Number(value) || 0) : (Number(value) || 0);
  return `<div class="bpd-row${o.minus ? ' is-minus' : ''}${o.key ? ' is-key' : ''}${o.compact ? ' is-compact' : ''}${amount < 0 && !o.minus ? ' is-neg' : ''}">
    <div class="bpd-line">
      <span class="bpd-label">${esc(label)}</span>
      <span class="bpd-value"><b class="bpd-amt">${profitAmount(amount)}</b>${o.action || ''}</span>
    </div>
    ${o.sub && !o.compact ? `<p class="bpd-sub">${o.sub}</p>` : ''}
  </div>`;
}

function bankProfitDrillHtml(calc, step) {
  const oRate = profitPctText(100 - calc.settings.designerRate, 0);
  const dRate = profitPctText(calc.settings.designerRate, calc.settings.designerRate % 1 ? 1 : 0);
  const tRate = profitPctText(calc.settings.taxRate, calc.settings.taxRate % 1 ? 1 : 0);
  const ownerCats = profitCatNames(calc.settings, false);
  const splitCats = profitCatNames(calc.settings, true);
  const sharedNote = calc.sharedItems.map((it) => `${esc(it.label)} ${won(it.supply)}`).join(' · ')
    + (calc.sharedVat ? ` · 매입세액 +${won(calc.sharedVat)}` : '');
  const cashOpen = step === 2;
  const cp = cashOpen; // 2단계에서는 위 단계를 한 줄로 줄여 현금 흐름에 집중
  return `
  <div class="bpd-head">
    <button type="button" class="bpd-back" data-bank-profit-back aria-label="입출금으로 돌아가기">${profitIcon.left}</button>
    <div class="bpd-head-text">
      <span class="bpd-eyebrow">수익 상세</span>
      <h2>${esc(profitMonthLabel(calc.month))} 수익</h2>
      <p>${esc(profitPeriodText(calc.month, calc.bounds))} · 판매 ${n0(calc.sales.length)}건 · ${n0(calc.saleQty)}장</p>
    </div>
    <button type="button" class="bpd-gear" data-bank-profit-settings aria-label="수익 설정">${profitIcon.gear}</button>
  </div>
  <div class="bpd-flow">
    ${bankProfitLine('매출', calc.supply, { key: true, compact: cp })}
    ${bankProfitLine('원가', calc.cost, {
      minus: true,
      compact: cp,
      sub: calc.settings.costPath === 'b' ? '매입 전표 역산' : '상품 원가 × 판매 수량',
      action: calc.costTargets.length ? `<button type="button" class="bpd-link is-warn" data-bank-fix-cost>원가 미입력 ${n0(calc.costTargets.length)}건 · 입력하기</button>` : '',
    })}
    ${bankProfitLine('공동지출', calc.shared, { minus: true, compact: cp, sub: sharedNote, action: '<button type="button" class="bpd-link" data-bank-profit-shared>수정</button>' })}
    ${bankProfitLine('세금', calc.tax, { minus: true, compact: cp, sub: `전체 이익의 ${tRate}` })}
    ${bankProfitLine('직원월급', calc.designer, { minus: true, compact: cp, sub: `${esc(splitCats)} 세후 풀 ${won(calc.wovenPool)}의 ${dRate} (${esc(ownerCats)} 100% 대표님)` })}
    <div class="bpd-vat">
      <div class="bpd-vat-line"><span>부가세 <i>참고</i></span><b>${won(calc.vat)}</b></div>
      <p>손익에서 빼지 않습니다 · 현금 유출 예상액</p>
    </div>
    <button type="button" class="bpd-remain${cashOpen ? ' is-open' : ''}${calc.owner < 0 ? ' is-neg' : ''}" data-bank-profit-step="${cashOpen ? 1 : 2}">
      <span class="bpd-remain-label">남은 금액 <i>내 ${oRate} + ${esc(ownerCats)} 100%</i></span>
      <strong>${profitAmount(calc.owner)}</strong>
      <span class="bpd-remain-hint">${cashOpen ? '접기 ▴' : '눌러서 유동현금 보기 ▾'}</span>
    </button>
    ${cashOpen ? `<div class="bpd-cash">
      ${bankProfitLine('남은 금액', calc.owner, {})}
      ${bankProfitLine('리스료', calc.lease, { minus: true, sub: `현금 실출금 · 세금계산서 ${won(PROFIT_LEASE_INVOICE)} − 전기차 보조금 분할 ${won(PROFIT_LEASE_INVOICE - calc.lease)}` })}
      ${bankProfitLine('카드값', calc.card, { minus: true, sub: profitCardText(calc) })}
      <div class="bpd-net${calc.net < 0 ? ' is-neg' : ''}">
        <span>= 유동현금${calc.deficit ? ' <i>적자</i>' : ''}</span>
        <strong>${profitAmount(calc.net)}</strong>
      </div>
    </div>` : ''}
  </div>
  <p class="bpd-note">부가세는 손익이 아니라 현금 유출입니다. 리스료·카드값은 디자이너와 나누지 않고 대표님 몫에서만 뺍니다. 카드값은 통장에서 카드대금이 빠져나간 날부터 차감됩니다.</p>`;
}

async function renderBankProfit(view, force) {
  const month = BANK_PROFIT_VIEW.month;
  if (!view.innerHTML) view.innerHTML = skeletonList(3);
  let calc;
  try {
    calc = await bankProfitCalc(month, force);
  } catch (err) {
    view.innerHTML = errorHTML(err, '수익 계산을 불러오지 못했습니다');
    return;
  }
  view.innerHTML = bankProfitDrillHtml(calc, BANK_PROFIT_VIEW.step);
}

/* 메모 접기/펼치기 */
function bankToggleMemo(node) {
  const card = node.closest('.item-card');
  const block = (card && card.querySelector('.item-memo')) || (node.classList.contains('item-memo') ? node : null);
  if (!block) return;
  const open = block.classList.toggle('is-open');
  if (card) {
    card.classList.toggle('is-memo-open', open);
    const more = card.querySelector('.item-memo-more');
    if (more) more.textContent = open ? '접기' : '메모 더보기';
  }
}

/* 입출금 화면 클릭 — 메모 펼치기·수익 드릴다운 (app.js 위임보다 먼저 잡는다) */
async function bankHandleViewClick(e) {
  /* 탭·세그를 옮기면 수익 상세에서 빠져나온다 */
  if (e.target.closest('[data-seg-value], [data-tab]') && BANK_PROFIT_VIEW.month) {
    BANK_PROFIT_VIEW.month = '';
    BANK_PROFIT_VIEW.step = 1;
  }

  const memoNode = e.target.closest('[data-bank-memo], [data-bank-memo-card]');
  if (memoNode) {
    e.preventDefault();
    e.stopPropagation();
    bankToggleMemo(memoNode);
    return;
  }

  const open = e.target.closest('[data-bank-profit-open]');
  if (open) {
    e.stopPropagation();
    BANK_PROFIT_VIEW.month = open.dataset.bankProfitOpen || '';
    BANK_PROFIT_VIEW.step = 1;
    await renderBank(document.getElementById('view'), false);
    window.scrollTo(0, 0);
    return;
  }

  if (e.target.closest('[data-bank-profit-back]')) {
    e.stopPropagation();
    BANK_PROFIT_VIEW.month = '';
    BANK_PROFIT_VIEW.step = 1;
    await renderBank(document.getElementById('view'), false);
    window.scrollTo(0, 0);
    return;
  }

  const stepBtn = e.target.closest('[data-bank-profit-step]');
  if (stepBtn) {
    e.stopPropagation();
    BANK_PROFIT_VIEW.step = Number(stepBtn.dataset.bankProfitStep) === 2 ? 2 : 1;
    await renderBank(document.getElementById('view'), false);
    if (BANK_PROFIT_VIEW.step === 2) {
      const remain = document.querySelector('.bpd-remain');
      if (remain && remain.scrollIntoView) remain.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
    return;
  }

  if (e.target.closest('[data-bank-profit-settings]')) {
    e.stopPropagation();
    openProfitSettings(() => { renderBank(document.getElementById('view'), false); });
    return;
  }

  if (e.target.closest('[data-bank-profit-shared]')) {
    e.stopPropagation();
    openProfitShared(BANK_PROFIT_VIEW.month, () => { renderBank(document.getElementById('view'), false); });
  }

  /* 원가 미입력 → 원가 입력 시트 (2026-12-04) */
  if (e.target.closest('[data-bank-fix-cost]')) {
    e.stopPropagation();
    try {
      const calc = await bankProfitCalc(BANK_PROFIT_VIEW.month, false);
      openProfitCostFix(calc, () => { renderBank(document.getElementById('view'), true); });
    } catch (err) {
      toast((err && err.message) || '수익 계산을 불러오지 못했습니다', true);
    }
  }
}

document.addEventListener('click', (e) => { bankHandleViewClick(e).catch(() => {}); }, true);

function bankCopySql() {
  const email = (state.session && state.session.user && state.session.user.email) || '';
  const text = bankSetupSql(email);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast('SQL을 복사했습니다'), () => toast('아래 SQL을 길게 눌러 복사해 주세요', true));
  } else toast('아래 SQL을 길게 눌러 복사해 주세요');
}

/* ── 붙여넣기 시트 ─────────────────────────────────────────── */
function openBankPaste(prefill) {
  const formId = `bank-paste-${Date.now()}`;
  presentSheet({
    html: () => `${sheetHead('알림 붙여넣기', '국민 스타뱅킹 입출금 알림 문구')}
      <form class="form-card" id="${formId}" novalidate>
        <button type="button" class="btn-ghost" data-bank-clip>클립보드에서 붙여넣기</button>
        <label class="field"><span>알림 문구 (여러 개 한꺼번에 붙여도 돼요)</span>
          <textarea name="text" rows="7" placeholder="[KB]12/04 13:22&#10;123456**789&#10;홍길동&#10;입금&#10;1,000,000&#10;잔액5,000,000">${esc(prefill || '')}</textarea></label>
        <p class="form-error" data-form-error hidden></p>
        <button class="btn-primary" type="submit">읽기</button>
      </form>`,
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      const area = form.querySelector('textarea');
      form.querySelector('[data-bank-clip]').addEventListener('click', async () => {
        try {
          const t = await navigator.clipboard.readText();
          if (t) area.value = t;
          else toast('클립보드가 비어 있어요', true);
        } catch (e) {
          toast('칸을 길게 눌러 [붙여넣기] 해 주세요', true);
          area.focus();
        }
      });
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        formErrorShow(form, '');
        const txs = bankParseText(area.value);
        if (!txs.length) return formErrorShow(form, '입금·출금 금액을 읽지 못했어요. 알림 문구 전체를 붙여 주세요.');
        bankOpenReview(txs, '알림');
      });
    },
  });
}

async function bankOpenFile(file) {
  toast('거래내역을 읽는 중…');
  try {
    const txs = await bankParseFile(file);
    if (!txs.length) { toast('읽을 입출금이 없습니다', true); return; }
    bankOpenReview(txs, '엑셀');
  } catch (err) {
    toast(err.message || '엑셀을 읽지 못했습니다', true);
  }
}

/* ── 확인 시트: 거래마다 분류를 확인하고 한 번에 기록 ───────── */
async function bankOpenReview(txsIn, source) {
  if ((await bankCheckAccess()) !== true) { toast('입출금은 대표 계정만 기록할 수 있어요', true); return; }
  const [ptRes, aliases, ownerName] = await Promise.all([settle(data('partners')), bankAliases(), bankOwnerName()]);
  if (!ptRes.ok) { toast('거래처를 읽지 못했습니다', true); return; }
  const partners = ptRes.value.slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'ko'));
  const minDate = txsIn.reduce((m, t) => (t.date < m ? t.date : m), txsIn[0].date);
  let recorded = [];
  let manual = [];
  try { [recorded, manual] = await Promise.all([bankRows(minDate), bankManualSlips(minDate)]); } catch (e) { toast('기존 기록을 읽지 못했어요. 중복 확인 없이 진행합니다', true); }

  const txs = [];
  txsIn.forEach((t) => { if (!txs.some((x) => bankSameTx(x, t))) txs.push(t); });

  const rows = txs.map((tx, i) => {
    const prev = recorded.find((r) => bankSameTx(r, tx));
    const done = prev && prev.cat !== '제외';
    const hidden = prev && prev.cat === '제외';
    const al = aliases[bankNorm(tx.name)];
    let isOwner = al === 'owner' || (!al && bankIsOwnerName(tx.name, ownerName));
    let partner = isOwner ? null : bankMatchPartner(tx, partners, aliases);
    let viaOwner = false;
    // 대표 이름으로 뺐어도 메모에 생산처가 적혀 있으면 그 생산처에 현금으로 준 돈
    if (isOwner && tx.kind === '출금' && nonEmpty(tx.memo)) {
      const byMemo = bankMatchPartner({ kind: tx.kind, name: tx.memo }, partners.filter(isBuyer), {});
      if (byMemo) { partner = byMemo; isOwner = false; viaOwner = true; tx.cash = true; }
    }
    const maybe = !prev && partner && manual.find((s) => s.date === tx.date && Math.abs(num(s.payment) || 0) === tx.amount
      && String(s.partner_id) === String(partner.id));
    const cat = !isOwner && !partner ? (al && String(al).startsWith('exp:') ? String(al).slice(4) : bankExpenseCat(tx)) : '';
    const direct = partner && tx.kind === '출금' && String(al || '').startsWith('buy:');
    const choice = isOwner ? 'owner' : partner ? `${direct ? 'buy:' : ''}${partner.id}` : cat ? `exp:${cat}` : '';
    return { i, tx, done, hidden, partner, viaOwner, auto: choice, maybe, choice, on: Boolean(choice) && !maybe };
  });
  const todo = rows.filter((r) => !r.done && !r.hidden);
  const doneN = rows.filter((r) => r.done).length;
  const hiddenN = rows.filter((r) => r.hidden).length;
  const formId = `bank-review-${Date.now()}`;

  // 새 매입처 이름: 받는 분 이름(대표 이름으로 뺀 건 메모) — 이미 같은 이름 거래처가 있으면 안 보임
  const newName = (r) => {
    const nm = String((bankIsOwnerName(r.tx.name, ownerName) ? r.tx.memo : r.tx.name) || '').trim();
    return nm && !partners.some((p) => bankNorm(p.name) === bankNorm(nm)) ? nm : '';
  };
  const options = (r) => {
    const fit = partners.filter((p) => bankFits(r.tx, p));
    const other = partners.filter((p) => !bankFits(r.tx, p));
    const opt = (p) => `<option value="${p.id}"${String(p.id) === r.choice ? ' selected' : ''}>${esc(p.name)}</option>`;
    return `<option value=""${r.choice === '' ? ' selected' : ''}>— 분류 선택 —</option>
      <option value="owner"${r.choice === 'owner' ? ' selected' : ''}>🔒 대표자 (${r.tx.kind === '입금' ? '내 돈 넣음' : '내 돈 뺌'})</option>
      <option value="skip"${r.choice === 'skip' ? ' selected' : ''}>🔒 개인·기타 (다음부터 숨김)</option>
      ${r.tx.kind === '출금' ? `<optgroup label="🔒 경비">${EXPENSE_CATS.map((c) => `<option value="exp:${c}"${r.choice === `exp:${c}` ? ' selected' : ''}>경비 · ${c}</option>`).join('')}</optgroup>` : ''}
      ${fit.length ? `<optgroup label="${r.tx.kind === '입금' ? '판매처 입금 (공용)' : '매입처 지급 — 명세표 있음 (공용)'}">${fit.map(opt).join('')}</optgroup>` : ''}
      ${r.tx.kind === '출금' && fit.length ? `<optgroup label="매입처 바로결제 — 명세표 없음 (공용)">${fit.map((p) => `<option value="buy:${p.id}"${`buy:${p.id}` === r.choice ? ' selected' : ''}>${esc(p.name)} · 바로결제</option>`).join('')}</optgroup>` : ''}
      ${r.tx.kind === '출금' && newName(r) ? `<option value="new:"${r.choice === 'new:' ? ' selected' : ''}>＋ 새 매입처 '${esc(newName(r))}' 만들고 바로결제</option>` : ''}
      ${other.length ? `<optgroup label="${r.tx.kind === '입금' ? '매입처 (환불받음)' : '판매처 (환불해 줌)'}">${other.map(opt).join('')}</optgroup>` : ''}`;
  };

  const rowHTML = (r) => `<div class="bank-row${r.tx.kind === '출금' ? ' is-out' : ''}" data-bank-row="${r.i}">
      <label class="bank-check"><input type="checkbox" data-bank-on ${r.on ? 'checked' : ''} aria-label="기록" /></label>
      <div class="bank-main">
        <div class="bank-top">
          <span class="bank-name">${esc(r.tx.name || '(이름 없음)')}</span>
          <span class="bank-amt">${r.tx.kind === '입금' ? '+' : '−'}${won(r.tx.amount)}</span>
        </div>
        <div class="bank-sub">${esc(fmtDateLabel(r.tx.date, r.tx.time))}${r.tx.balance !== null && r.tx.balance !== undefined ? ` · 잔액 ${won(r.tx.balance)}` : ''}${r.tx.memo ? ` · ${esc(r.tx.memo)}` : ''}</div>
        ${r.viaOwner ? '<div class="bank-sub">대표 이름으로 뺐지만 메모에 생산처가 있어서 그 생산처 현금 지급으로 넣어요.</div>' : ''}
        ${r.maybe ? `<div class="bank-warn">같은 날 같은 금액의 ${num(r.maybe.payment) > 0 ? '입금' : '지급'} 전표(#${r.maybe.id})가 이미 있어요. 손으로 넣은 거면 체크하지 마세요.</div>` : ''}
        <label class="field bank-pick"><select data-bank-partner>${options(r)}</select></label>
      </div>
    </div>`;

  presentSheet({
    html: () => `${sheetHead('입출금 확인', `${source} · ${n0(rows.length)}건`)}
      <form class="form-card" id="${formId}" novalidate>
        ${doneN || hiddenN ? `<p class="note" style="text-align:left;padding:2px">${doneN ? `이미 기록한 ${n0(doneN)}건` : ''}${doneN && hiddenN ? ', ' : ''}${hiddenN ? `숨긴 ${n0(hiddenN)}건` : ''}은 건너뛰었어요.</p>` : ''}
        ${todo.length ? `<div class="bank-list">${todo.map(rowHTML).join('')}</div>` : emptyHTML('새로 기록할 입출금이 없어요', '모두 이미 기록되어 있습니다')}
        <p class="note" style="text-align:left;padding:2px">거래처 입금·지급만 공용 전표로 저장돼요(미수 계산). 🔒 대표자·경비·개인과 통장 잔액은 대표 계정만 봐요. 직접 고른 분류는 다음부터 자동으로 골라요.</p>
        <p class="form-error" data-form-error hidden></p>
        ${todo.length ? '<button class="btn-primary" type="submit" data-bank-save>기록하기</button>' : ''}
      </form>`,
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      const btn = form.querySelector('[data-bank-save]');
      const live = (r) => r.on && r.choice;
      const paintBtn = () => {
        if (!btn) return;
        const n = todo.filter((r) => live(r) && r.choice !== 'skip').length;
        const s = todo.filter((r) => live(r) && r.choice === 'skip').length;
        btn.textContent = n || s ? `${n ? `${n0(n)}건 기록` : ''}${n && s ? ' · ' : ''}${s ? `${n0(s)}건 숨김` : ''}` : '기록할 건을 골라 주세요';
        btn.disabled = !n && !s;
      };
      form.addEventListener('change', (e) => {
        const rowEl = e.target.closest('[data-bank-row]');
        if (!rowEl) return;
        const r = rows[Number(rowEl.dataset.bankRow)];
        if (e.target.matches('[data-bank-partner]')) {
          r.choice = e.target.value;
          r.on = Boolean(r.choice);
          rowEl.querySelector('[data-bank-on]').checked = r.on;
        } else if (e.target.matches('[data-bank-on]')) {
          r.on = e.target.checked;
          if (r.on && !r.choice) formErrorShow(form, '체크한 건은 분류를 골라 주세요.');
        }
        paintBtn();
      });
      paintBtn();
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        formErrorShow(form, '');
        if (todo.some((r) => r.on && !r.choice)) return formErrorShow(form, '체크한 건은 분류를 골라 주세요.');
        const pick = todo.filter(live);
        if (!pick.length) return;
        btn.disabled = true;
        btn.textContent = '저장 중…';
        let ok = 0;
        const failed = [];
        for (const r of pick) {
          const pid = (r.choice.match(/^(?:buy:)?(\d+)$/) || [])[1];
          let partner = pid ? partners.find((p) => String(p.id) === pid) : null;
          try {
            if (r.choice === 'new:') {
              partner = await bankNewBuyer(newName(r));
              if (!partners.some((p) => String(p.id) === String(partner.id))) partners.push(partner);
              r.choice = `buy:${partner.id}`;
              if (bankIsOwnerName(r.tx.name, ownerName)) r.tx.cash = true;
            }
            // 저장 직전에 한 번 더: 다른 기기에서 방금 넣었으면 건너뜀
            const { data: dup } = await sb.from('bank_tx').select('id,date,time,kind,amount,balance,name').eq('date', r.tx.date);
            if ((dup || []).some((x) => bankSameTx(x, r.tx))) { ok += 1; continue; }
            await bankSaveTx(r.tx, r.choice, partner);
            ok += 1;
            const n = bankNorm(r.tx.name);
            // 대표 이름은 기억하지 않음(메모에 따라 생산처 현금 지급일 수 있어서), 개인·기타도 거래마다 다름
            if (n && r.choice !== r.auto && r.choice !== 'skip' && aliases[n] !== r.choice && !bankIsOwnerName(r.tx.name, ownerName)) {
              aliases[n] = r.choice;
              await bankSaveAlias(n, r.choice);
            }
          } catch (err) {
            failed.push(`${r.tx.name || ''} ${won(r.tx.amount)}: ${err.message || err}`);
          }
        }
        forget('slips', 'slipIndex', 'ledger');
        if (failed.length) {
          btn.disabled = false;
          paintBtn();
          formErrorShow(form, `${n0(failed.length)}건 저장 실패 — ${failed.join(' / ')}`);
          return;
        }
        toast(`${n0(ok)}건 기록`);
        closeSheet();
        if (RENDERERS[state.tab]) RENDERERS[state.tab](true);
      });
    },
  });
}

/* 주소로 열기: …/#bank  또는  …/#bank=알림문구(URL 인코딩) → 입출금 화면 + 붙여넣기 */
function bankHandleHash() {
  const h = String(location.hash || '');
  if (!h.startsWith('#bank')) return false;
  const text = h.startsWith('#bank=') ? decodeURIComponent(h.slice(6)) : '';
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* 무시 */ }
  state.docsSegment = 'bank';
  switchTab('docs');
  openBankPaste(text);
  return true;
}

/* node 테스트용 */
if (typeof module !== 'undefined') {
  module.exports = { bankExpenseCat, bankIsOwnerName, bankParseText, bankParseAlert, bankParseRows, bankParseWhen, bankSameTx, bankMatchPartner, bankNorm, bankSlipPayment, bankSetupSql };
}
