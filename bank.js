'use strict';

/* =========================================================================
   입출금 자동 기록 (국민은행 사업자 통장)
   ① 알림 붙여넣기: 스타뱅킹 푸시·문자 알림 문구를 붙이면 금액·입금자·잔액을 읽는다.
   ② 거래내역 엑셀: 인터넷뱅킹에서 내려받은 거래내역(.xls/.xlsx/.csv)을 한 번에 읽는다.
   읽은 거래는 입금자 이름으로 거래처를 찾아 "상품 없는 입금/지급 전표"로 저장한다
   (데스크탑 [입금/지급 등록]·모바일 savePaymentSlip 과 같은 전표).
   같은 거래가 두 번 들어가지 않게 slips.src 에 'bank:' 표시를 남기고 비교한다.
     src = bank:일자|시각|입금/출금|금액|잔액|이름
   ========================================================================= */

const BANK_SRC = 'bank:';
const BANK_SKIP_LS = 'ypos.bank.skip';      // 개인·기타로 숨긴 거래(이 기기)
const BANK_ALIAS_LS = 'ypos.bank.alias';    // 입금자 이름 → 거래처 (설정 표에 못 쓰면 이 기기에)
const BANK_ALIAS_KEY = 'bank_alias';        // settings 표의 키 (데스크탑과 같은 DB)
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

/* ── 같은 거래인지 / src 표시 ──────────────────────────────── */
function bankSrcOf(tx) {
  const clean = (v) => String(v === null || v === undefined ? '' : v).replace(/\|/g, ' ');
  return BANK_SRC + [tx.date, (tx.time || '').slice(0, 5), tx.kind, tx.amount, tx.balance === null ? '' : tx.balance, clean(tx.name)].join('|');
}

function bankTxFromSrc(src) {
  if (!src || !String(src).startsWith(BANK_SRC)) return null;
  const [date, time, kind, amount, balance, name] = String(src).slice(BANK_SRC.length).split('|');
  return { date, time: time || '', kind, amount: Number(amount) || 0, balance: balance === '' || balance === undefined ? null : Number(balance), name: name || '' };
}

function bankSameTx(a, b) {
  if (!a || !b) return false;
  if (a.date !== b.date || a.kind !== b.kind || Number(a.amount) !== Number(b.amount)) return false;
  if (a.balance !== null && a.balance !== undefined && b.balance !== null && b.balance !== undefined) return Number(a.balance) === Number(b.balance);
  if (a.time && b.time) return a.time.slice(0, 5) === b.time.slice(0, 5);
  return bankNorm(a.name) === bankNorm(b.name);
}

const bankTxKey = (tx) => bankSrcOf(tx);

/* ── 기기 저장(숨김·이름 연결) ─────────────────────────────── */
function lsGet(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 저장 불가 기기 */ }
}

function bankSkipped() { return new Set(lsGet(BANK_SKIP_LS, [])); }
function bankAddSkipped(keys) {
  const s = bankSkipped();
  keys.forEach((k) => s.add(k));
  lsSet(BANK_SKIP_LS, Array.from(s).slice(-2000));
}

/* 입금자 이름 → 거래처 id. settings 표(데스크탑과 같은 DB)에 두고, 못 쓰면 이 기기에 */
async function bankAliases() {
  const local = lsGet(BANK_ALIAS_LS, {});
  try {
    const { data: rows, error } = await sb.from('settings').select('key,value').eq('key', BANK_ALIAS_KEY).limit(1);
    if (error || !rows || !rows.length) return local;
    return Object.assign({}, local, JSON.parse(rows[0].value || '{}'));
  } catch (e) {
    return local;
  }
}

async function bankSaveAliases(map) {
  lsSet(BANK_ALIAS_LS, map);
  try {
    await sb.from('settings').upsert({ key: BANK_ALIAS_KEY, value: JSON.stringify(map) }, { onConflict: 'key' });
  } catch (e) { /* 이 기기에는 남아 있음 */ }
}

/* ── 대표자(내 돈 넣기·빼기) ──────────────────────────────────
   대표가 잔고를 채우거나 빼 간 거래는 거래처 미수와 섞이지 않게 kind='대표자' 거래처 하나에 모은다.
   입금(대표가 넣음) = payment +, 출금(대표가 뺌) = payment −  → Σpayment = 대표가 넣어 둔 돈(가수금) */
const OWNER_KIND = '대표자';
const isOwnerPartner = (p) => Boolean(p && p.kind === OWNER_KIND);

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

async function bankEnsureOwner(partners, ownerName) {
  const have = partners.find(isOwnerPartner);
  if (have) return have;
  const name = `대표자${ownerName ? ` ${ownerName}` : ''}`;
  const same = partners.find((p) => p.name === name);
  if (same) return same;
  const { data: row, error } = await sb.from('partners').insert({
    name, kind: OWNER_KIND, vat: 0, opening: 0,
    memo: '은행 입출금 — 입금: 대표가 넣은 돈, 출금: 대표가 뺀 돈 (잔액 = 대표가 넣어 둔 돈)',
  }).select('id,name,kind,vat,opening').single();
  if (error) throw error;
  partners.push(row);
  forget('partners');
  return row;
}

/* ── 경비(리스·카드값·세금 등) ────────────────────────────────
   거래처가 아닌 고정 지출은 kind='경비' 거래처(경비-리스, 경비-카드대금 …)에 모은다. 출금 = payment − */
const EXPENSE_KIND = '경비';
const isExpensePartner = (p) => Boolean(p && p.kind === EXPENSE_KIND);
const isSpecialPartner = (p) => isOwnerPartner(p) || isExpensePartner(p);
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

async function bankEnsureExpense(partners, cat) {
  const name = `경비-${cat}`;
  const have = partners.find((p) => p.name === name);
  if (have) return have;
  const { data: row, error } = await sb.from('partners').insert({
    name, kind: EXPENSE_KIND, vat: 0, opening: 0, memo: `은행 출금 중 ${cat} (거래처 미수와 따로 모음)`,
  }).select('id,name,kind,vat,opening').single();
  if (error) throw error;
  partners.push(row);
  forget('partners');
  return row;
}

/* ── 거래처 찾기 ───────────────────────────────────────────── */
function bankFits(tx, p) {
  return tx.kind === '입금' ? !isBuyer(p) : isBuyer(p);
}

function bankMatchPartner(tx, partnersAll, aliases) {
  const n = bankNorm(tx.name);
  if (!n) return null;
  const partners = partnersAll.filter((p) => !isSpecialPartner(p));
  if (aliases[n]) {
    const p = partners.find((x) => String(x.id) === String(aliases[n]));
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

/* 저장할 입금/지급 전표 금액 부호: 판매처 입금·매입처 지급은 +, 반대(환불)는 − */
function bankSlipPayment(tx, partner) {
  const normal = (tx.kind === '입금') !== isBuyer(partner);
  return normal ? tx.amount : -tx.amount;
}

async function bankSaveTx(tx, partner) {
  const word = tx.kind === '입금' ? '입금' : '출금';
  const head = isOwnerPartner(partner) ? (tx.kind === '입금' ? '대표자 입금(내 돈 넣음)' : '대표자 출금(내 돈 뺌)')
    : isExpensePartner(partner) ? partner.name
    : tx.cash && bankNorm(partner.name) !== bankNorm(tx.name) ? '현금지급(통장에서 찾아서)' : `은행${word}`;
  const memo = [head, tx.name, tx.memo].filter(nonEmpty).join(' · ');
  const { data: slip, error } = await sb.from('slips').insert({
    date: tx.date,
    time: tx.time || timeNow(),
    partner_id: Number(partner.id),
    kind: isBuyer(partner) ? '매입' : '판매',
    memo: memo.slice(0, 120),
    total: 0,
    payment: bankSlipPayment(tx, partner),
    discount: 0,
    vat: 0,
    created_by: currentUserName(),
    src: bankSrcOf(tx),
  }).select('id').single();
  if (error) throw error;
  return slip.id;
}

/* 이미 있는 전표: 은행에서 넣은 것(src) + 손으로 넣은 입금 전표(같은 날·같은 금액) */
async function bankExisting(minDate) {
  const { data: rows, error } = await sb.from('slips')
    .select('id,date,time,partner_id,kind,payment,src,memo')
    .gte('date', minDate)
    .neq('payment', 0)
    .order('date', { ascending: false })
    .limit(3000);
  if (error) throw error;
  return rows || [];
}

/* ── 화면: 전표·거래처 탭의 [입출금] ───────────────────────── */
async function renderBank(view, force) {
  const [ptRes, recentRes] = await Promise.all([
    settle(data('partners', force)),
    settle((async () => {
      const { data: rows, error } = await sb.from('slips')
        .select('id,date,time,partner_id,kind,payment,src,memo')
        .like('src', `${BANK_SRC}%`)
        .order('date', { ascending: false })
        .order('time', { ascending: false })
        .limit(60);
      if (error) throw error;
      return rows || [];
    })()),
  ]);
  const partners = byId(ptRes.ok ? ptRes.value : []);
  const recent = recentRes.ok ? recentRes.value : [];
  const owner = (ptRes.ok ? ptRes.value : []).find(isOwnerPartner);
  const exps = (ptRes.ok ? ptRes.value : []).filter(isExpensePartner);
  let expHTML = '';
  if (exps.length) {
    try {
      const [from] = monthRange(0);
      const { data: es } = await sb.from('slips').select('partner_id,payment').in('partner_id', exps.map((p) => p.id)).gte('date', from);
      const sum = new Map();
      (es || []).forEach((x) => sum.set(x.partner_id, (sum.get(x.partner_id) || 0) - (num(x.payment) || 0)));
      const total = Array.from(sum.values()).reduce((a, b) => a + b, 0);
      expHTML = `<div class="card bank-owner">
        <span class="bank-owner-label">이번 달 경비 (통장 출금)</span>
        <span class="bank-owner-amt">${won(total)}</span>
        <span class="bank-owner-sub">${exps.map((p) => `${esc(p.name.replace(/^경비-/, ''))} ${won(sum.get(p.id) || 0)}`).join(' · ')}</span>
      </div>`;
    } catch (e) { /* 생략 */ }
  }
  let ownerHTML = '';
  if (owner) {
    try {
      const { data: os } = await sb.from('slips').select('id,payment').eq('partner_id', owner.id);
      let put = 0; let took = 0;
      (os || []).forEach((s) => { const v = num(s.payment) || 0; if (v > 0) put += v; else took -= v; });
      const bal = (num(owner.opening) || 0) * -1 + put - took;
      ownerHTML = `<button type="button" class="card bank-owner" data-open-ledger="${owner.id}">
        <span class="bank-owner-label">${bal >= 0 ? '대표자가 빼 가야 할 돈' : '대표자가 더 빼 간 돈 (다시 넣어야 할 돈)'}</span>
        <span class="bank-owner-amt${bal < 0 ? ' neg' : ''}">${won(Math.abs(bal))}</span>
        <span class="bank-owner-sub">넣은 돈 ${won(put)} − 뺀 돈 ${won(took)} · 누르면 내역</span>
      </button>`;
    } catch (e) { /* 요약만 생략 */ }
  }
  view.innerHTML = `
    ${segHTML('docs')}
    ${recentRes.ok ? '' : errorHTML(recentRes.error, '은행 기록을 읽지 못했습니다')}
    <div class="bank-actions">
      <button type="button" class="btn-primary" data-bank-paste>알림 붙여넣기</button>
      <label class="btn-ghost bank-file">거래내역 엑셀 올리기
        <input type="file" accept=".xls,.xlsx,.csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" data-bank-file hidden />
      </label>
    </div>
    <p class="note" style="text-align:left">국민 스타뱅킹 입금 알림을 길게 눌러 복사한 뒤 [알림 붙여넣기]를 누르면 입금자 이름으로 거래처를 찾아 입금 전표로 기록해요.
      일주일에 한 번 거래내역 엑셀을 올리면 빠진 건만 채워요(이미 기록한 건 자동으로 건너뜀).
      '대표자입금'이나 대표 이름으로 오간 돈은 '대표자'에, 리스·카드값·세금 같은 출금은 '경비'에 따로 모아요(거래처 미수와 안 섞임).</p>
    ${ownerHTML}
    ${expHTML}
    <h3 class="sheet-section-title">은행에서 기록한 입출금</h3>
    <div class="list">${recent.length ? recent.map((s) => bankSlipCard(s, partners)).join('') : emptyHTML('아직 기록한 입출금이 없습니다', '알림을 붙여넣거나 거래내역 엑셀을 올려 보세요')}</div>`;
  const input = view.querySelector('[data-bank-file]');
  if (input) input.addEventListener('change', () => { const f = input.files && input.files[0]; input.value = ''; if (f) bankOpenFile(f); });
}

function bankSlipCard(s, partners) {
  const tx = bankTxFromSrc(s.src) || {};
  const p = partners.get(s.partner_id);
  const pay = num(s.payment) || 0;
  const word = isOwnerPartner(p) ? (pay < 0 ? '대표 뺌' : '대표 넣음') : isExpensePartner(p) ? '경비'
    : s.kind === '매입' ? (pay < 0 ? '환불받음' : '지급') : (pay < 0 ? '환불' : '입금');
  return `<button type="button" class="item-card" data-open-slip="${s.id}">
    <span class="thumb">${initials(p ? p.name : '?')}</span>
    <span class="item-body">
      <span class="item-title"><span class="t">${esc(p ? p.name : `거래처 #${s.partner_id}`)}</span>${chip(word, word === '입금' ? 'chip-ok' : 'chip-accent')}</span>
      <span class="item-sub"><span>${esc(fmtDateLabel(s.date, s.time))}</span>${tx.name ? `<span class="dot">·</span><span>${esc(tx.name)}</span>` : ''}</span>
    </span>
    <span class="item-meta"><span class="item-amount">${won(Math.abs(pay))}</span></span>
  </button>`;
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

/* ── 확인 시트: 거래마다 거래처를 확인하고 한 번에 기록 ───── */
async function bankOpenReview(txsIn, source) {
  const [ptRes, aliases, ownerName] = await Promise.all([settle(data('partners')), bankAliases(), bankOwnerName()]);
  if (!ptRes.ok) { toast('거래처를 읽지 못했습니다', true); return; }
  const partners = ptRes.value.slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'ko'));
  const normalPartners = partners.filter((p) => !isSpecialPartner(p));
  const minDate = txsIn.reduce((m, t) => (t.date < m ? t.date : m), txsIn[0].date);
  let existing = [];
  try { existing = await bankExisting(minDate); } catch (e) { toast('기존 전표를 읽지 못했어요. 중복 확인 없이 진행합니다', true); }
  const recorded = existing.map((s) => ({ s, tx: bankTxFromSrc(s.src) })).filter((x) => x.tx);
  const manual = existing.filter((s) => !nonEmpty(s.src) || !String(s.src).startsWith(BANK_SRC));
  const skipped = bankSkipped();

  // 같은 목록 안의 중복 제거
  const txs = [];
  txsIn.forEach((t) => { if (!txs.some((x) => bankSameTx(x, t))) txs.push(t); });

  const rows = txs.map((tx, i) => {
    const done = recorded.find((r) => bankSameTx(r.tx, tx));
    let isOwner = aliases[bankNorm(tx.name)] === 'owner' || (!aliases[bankNorm(tx.name)] && bankIsOwnerName(tx.name, ownerName));
    let partner = isOwner ? null : bankMatchPartner(tx, partners, aliases);
    let viaOwner = false;
    // 대표 이름으로 뺐어도 메모에 생산처가 적혀 있으면 그 생산처에 현금으로 준 돈
    if (isOwner && tx.kind === '출금' && nonEmpty(tx.memo)) {
      const byMemo = bankMatchPartner({ kind: tx.kind, name: tx.memo }, partners.filter(isBuyer), {});
      if (byMemo) { partner = byMemo; isOwner = false; viaOwner = true; tx.cash = true; }
    }
    const maybe = !done && !isOwner && manual.find((s) => s.date === tx.date && Math.abs(num(s.payment) || 0) === tx.amount
      && (!partner || String(s.partner_id) === String(partner.id)));
    const hidden = !done && skipped.has(bankTxKey(tx));
    const al = aliases[bankNorm(tx.name)];
    const cat = !isOwner && !partner ? (al && String(al).startsWith('exp:') ? String(al).slice(4) : bankExpenseCat(tx)) : '';
    const choice = isOwner ? 'owner' : partner ? String(partner.id) : cat ? `exp:${cat}` : '';
    return { i, tx, done, partner, viaOwner, auto: choice, maybe, hidden, choice, on: Boolean(choice) && !maybe && !hidden };
  });
  const todo = rows.filter((r) => !r.done && !r.hidden);
  const doneN = rows.filter((r) => r.done).length;
  const hiddenN = rows.filter((r) => r.hidden).length;
  const formId = `bank-review-${Date.now()}`;

  const options = (r) => {
    const fit = normalPartners.filter((p) => bankFits(r.tx, p));
    const other = normalPartners.filter((p) => !bankFits(r.tx, p));
    const opt = (p) => `<option value="${p.id}"${String(p.id) === r.choice ? ' selected' : ''}>${esc(p.name)}</option>`;
    return `<option value=""${r.choice === '' ? ' selected' : ''}>— 거래처 선택 —</option>
      <option value="owner"${r.choice === 'owner' ? ' selected' : ''}>대표자 (${r.tx.kind === '입금' ? '내 돈 넣음' : '내 돈 뺌'})</option>
      <option value="skip"${r.choice === 'skip' ? ' selected' : ''}>개인·기타 (기록 안 함, 다음부터 숨김)</option>
      ${r.tx.kind === '출금' ? `<optgroup label="경비">${EXPENSE_CATS.map((c) => `<option value="exp:${c}"${r.choice === `exp:${c}` ? ' selected' : ''}>경비 · ${c}</option>`).join('')}</optgroup>` : ''}
      ${fit.length ? `<optgroup label="${r.tx.kind === '입금' ? '판매처' : '매입처'}">${fit.map(opt).join('')}</optgroup>` : ''}
      ${other.length ? `<optgroup label="${r.tx.kind === '입금' ? '매입처' : '판매처'}">${other.map(opt).join('')}</optgroup>` : ''}`;
  };

  const rowHTML = (r) => `<div class="bank-row${r.tx.kind === '출금' ? ' is-out' : ''}" data-bank-row="${r.i}">
      <label class="bank-check"><input type="checkbox" data-bank-on ${r.on ? 'checked' : ''} aria-label="기록" /></label>
      <div class="bank-main">
        <div class="bank-top">
          <span class="bank-name">${esc(r.tx.name || '(이름 없음)')}</span>
          <span class="bank-amt">${r.tx.kind === '입금' ? '+' : '−'}${won(r.tx.amount)}</span>
        </div>
        <div class="bank-sub">${esc(fmtDateLabel(r.tx.date, r.tx.time))}${r.tx.balance !== null ? ` · 잔액 ${won(r.tx.balance)}` : ''}${r.tx.memo ? ` · ${esc(r.tx.memo)}` : ''}</div>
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
        <p class="note" style="text-align:left;padding:2px">체크한 건만 입금(판매처)·지급(매입처) 전표로 저장돼요. '대표자'는 거래처 미수와 따로, 대표가 넣고 뺀 돈으로 쌓여요. 거래처를 직접 고르면 그 이름을 기억해 다음부터 자동으로 찾아요.</p>
        <p class="form-error" data-form-error hidden></p>
        ${todo.length ? '<button class="btn-primary" type="submit" data-bank-save>기록하기</button>' : ''}
      </form>`,
    after: (body) => {
      const form = body.querySelector(`#${formId}`);
      const btn = form.querySelector('[data-bank-save]');
      const paintBtn = () => {
        if (!btn) return;
        const n = todo.filter((r) => r.on && r.choice && r.choice !== 'skip').length;
        const s = todo.filter((r) => r.choice === 'skip').length;
        btn.textContent = n || s ? `${n ? `${n0(n)}건 기록` : ''}${n && s ? ' · ' : ''}${s ? `${n0(s)}건 숨김` : ''}` : '기록할 건을 골라 주세요';
        btn.disabled = !n && !s;
      };
      form.addEventListener('change', (e) => {
        const rowEl = e.target.closest('[data-bank-row]');
        if (!rowEl) return;
        const r = rows[Number(rowEl.dataset.bankRow)];
        if (e.target.matches('[data-bank-partner]')) {
          r.choice = e.target.value;
          const box = rowEl.querySelector('[data-bank-on]');
          r.on = Boolean(r.choice) && r.choice !== 'skip';
          box.checked = r.on;
        } else if (e.target.matches('[data-bank-on]')) {
          r.on = e.target.checked;
          if (r.on && (!r.choice || r.choice === 'skip')) {
            formErrorShow(form, '체크한 건은 거래처를 골라 주세요.');
          }
        }
        paintBtn();
      });
      paintBtn();
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        formErrorShow(form, '');
        const pick = todo.filter((r) => r.on && r.choice && r.choice !== 'skip');
        const skip = todo.filter((r) => r.choice === 'skip');
        if (todo.some((r) => r.on && (!r.choice || r.choice === 'skip'))) return formErrorShow(form, '체크한 건은 거래처를 골라 주세요.');
        if (!pick.length && !skip.length) return;
        btn.disabled = true;
        btn.textContent = '저장 중…';
        const newAlias = Object.assign({}, aliases);
        let changedAlias = false;
        let ok = 0;
        const failed = [];
        let ownerP = null;
        if (pick.some((r) => r.choice === 'owner')) {
          try { ownerP = await bankEnsureOwner(partners, ownerName); } catch (err) {
            btn.disabled = false; paintBtn();
            return formErrorShow(form, `대표자 칸을 만들지 못했어요: ${err.message || err}`);
          }
        }
        const expP = {};
        try {
          for (const r of pick) {
            if (r.choice.startsWith('exp:') && !expP[r.choice]) expP[r.choice] = await bankEnsureExpense(partners, r.choice.slice(4));
          }
        } catch (err) {
          btn.disabled = false; paintBtn();
          return formErrorShow(form, `경비 칸을 만들지 못했어요: ${err.message || err}`);
        }
        for (const r of pick) {
          const partner = r.choice === 'owner' ? ownerP : r.choice.startsWith('exp:') ? expP[r.choice] : partners.find((p) => String(p.id) === r.choice);
          try {
            // 저장 직전에 한 번 더: 다른 기기에서 방금 넣었으면 건너뜀
            const { data: dup } = await sb.from('slips').select('id,src').eq('date', r.tx.date).like('src', `${BANK_SRC}%`);
            if ((dup || []).some((s) => bankSameTx(bankTxFromSrc(s.src), r.tx))) { ok += 1; continue; }
            await bankSaveTx(r.tx, partner);
            ok += 1;
            const n = bankNorm(r.tx.name);
            // 대표 이름은 기억하지 않음(메모에 따라 생산처 현금 지급일 수 있어서)
            if (n && r.choice !== r.auto && newAlias[n] !== r.choice && !bankIsOwnerName(r.tx.name, ownerName)) {
              newAlias[n] = r.choice;
              changedAlias = true;
            }
          } catch (err) {
            failed.push(`${r.tx.name || ''} ${won(r.tx.amount)}: ${err.message || err}`);
          }
        }
        if (skip.length) bankAddSkipped(skip.map((r) => bankTxKey(r.tx)));
        if (changedAlias) await bankSaveAliases(newAlias);
        forget('slips', 'slipIndex', 'ledger');
        if (failed.length) {
          btn.disabled = false;
          paintBtn();
          formErrorShow(form, `${n0(failed.length)}건 저장 실패 — ${failed.join(' / ')}`);
          return;
        }
        toast(`${n0(ok)}건 기록${skip.length ? ` · ${n0(skip.length)}건 숨김` : ''}`);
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
  module.exports = { bankExpenseCat, bankIsOwnerName, bankParseText, bankParseAlert, bankParseRows, bankParseWhen, bankSameTx, bankSrcOf, bankTxFromSrc, bankMatchPartner, bankNorm, bankSlipPayment };
}
