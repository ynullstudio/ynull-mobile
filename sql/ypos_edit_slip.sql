-- 와이포스 모바일: 전표 수정을 한 번에(트랜잭션) 저장하는 함수.
-- Supabase → SQL Editor 에 1회 붙여넣고 실행하세요. 다시 실행해도 안전합니다(같은 함수로 덮어씀).
--
-- 하는 일 (데스크탑 재고매출관리.py 의 SlipEditDialog → DB.apply_excel_edit 과 같음):
--   1) 원래 품목 줄의 재고·주문 출고 수량을 되돌린다
--   2) 새 품목 줄마다 원래 줄을 (품번·품명·칼라·사이즈) → (품번·칼라·사이즈) 순으로 찾아
--      상품·주문 연결(product_id·order_item_id)을 이어받는다. 못 찾으면 앱이 넘긴 product_id
--      (재고와 연결된 전표에서 새로 고른 상품)만 쓴다.
--   3) 새 줄 기준으로 재고(판매 −, 매입 +)와 주문 출고 수량을 다시 맞춘다
--   4) 전표의 일자·비고·입금·할인·공급가·부가세를 고치고 품목 줄을 바꿔 넣는다
--      부가세: 공급가가 그대로이고 차이가 줄 수 이하이면 원래 값을 유지 (데스크탑과 같음)
-- 전부 한 트랜잭션이라 중간에 끊기거나 오류가 나면 아무것도 바뀌지 않습니다.
-- 표·칸은 새로 만들거나 바꾸지 않습니다. 로그인한 사용자(authenticated)만 실행할 수 있고,
-- security invoker 라서 기존 RLS 권한 그대로 동작합니다.

create or replace function public.ypos_edit_slip(
  p_id        integer,
  p_date      text,
  p_memo      text,
  p_payment   bigint,
  p_discount  bigint,
  p_vat       bigint,
  p_items     jsonb
) returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_old    slips%rowtype;
  v_sign   integer;
  v_total  bigint;
  v_vat    bigint;
  v_n      integer;
  v_used   integer[] := '{}';
  v_rows   jsonb := '[]'::jsonb;
  v_src    record;
  v_pid    integer;
  v_oi     integer;
  r        record;
  i        record;
begin
  if auth.uid() is null then
    raise exception '로그인이 필요합니다';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception '품목 형식이 잘못됐습니다';
  end if;
  if p_date !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception '일자를 2026-10-29 형식으로 입력하세요';
  end if;

  select * into v_old from slips where id = p_id for update;
  if not found then
    raise exception '전표 #%를 찾지 못했습니다 (다른 곳에서 삭제됐을 수 있어요)', p_id;
  end if;
  v_sign := case when v_old.kind = '판매' then -1 else 1 end;

  -- 1) 원래 줄 되돌리기
  for r in select * from slip_items where slip_id = p_id order by id loop
    if r.product_id is not null then
      update products set stock = coalesce(stock, 0) - v_sign * r.qty where id = r.product_id;
    end if;
    if r.order_item_id is not null then
      update order_items set shipped = coalesce(shipped, 0) - r.qty where id = r.order_item_id;
    end if;
  end loop;

  -- 새 줄은 v_rows 에 모아 두었다가 맨 끝에 넣는다 (원래 줄을 지우기 전에 연결을 찾아야 함)
  v_n := 0;
  v_total := 0;
  for i in
    select t.n,
           coalesce(t.e->>'code', '') as code, coalesce(t.e->>'name', '') as name,
           coalesce(t.e->>'color', '') as color, coalesce(t.e->>'size', '') as size,
           coalesce(nullif(t.e->>'qty', ''), '0')::integer as qty,
           coalesce(nullif(t.e->>'price', ''), '0')::bigint as price,
           nullif(t.e->>'product_id', '')::integer as product_id
      from jsonb_array_elements(p_items) with ordinality as t(e, n)
     order by t.n
  loop
    v_n := v_n + 1;
    v_total := v_total + i.qty * i.price;

    -- 2) 원래 줄 찾기: 품번·품명·칼라·사이즈가 같은 줄 → 없으면 품번·칼라·사이즈만 같은 줄
    select * into v_src from slip_items s
     where s.slip_id = p_id and not (s.id = any(v_used))
       and coalesce(s.code, '') = i.code and coalesce(s.name, '') = i.name
       and coalesce(s.color, '') = i.color and coalesce(s.size, '') = i.size
     order by s.id limit 1;
    if not found then
      select * into v_src from slip_items s
       where s.slip_id = p_id and not (s.id = any(v_used))
         and coalesce(s.code, '') = i.code
         and coalesce(s.color, '') = i.color and coalesce(s.size, '') = i.size
       order by s.id limit 1;
    end if;

    if found then
      v_used := v_used || v_src.id;
      v_pid := v_src.product_id;
      v_oi := v_src.order_item_id;
    else
      v_pid := i.product_id;  -- 새로 고른 상품 (재고와 연결된 전표만 넘어옴)
      v_oi := null;
    end if;

    -- 3) 새 줄 기준으로 재고·출고 수량 맞추기
    if v_pid is not null then
      update products set stock = coalesce(stock, 0) + v_sign * i.qty where id = v_pid;
    end if;
    if v_oi is not null then
      update order_items set shipped = coalesce(shipped, 0) + i.qty where id = v_oi;
    end if;

    v_rows := v_rows || jsonb_build_array(jsonb_build_object(
      'product_id', v_pid, 'code', i.code, 'name', i.name, 'color', i.color, 'size', i.size,
      'qty', i.qty, 'price', i.price, 'order_item_id', v_oi));
  end loop;

  -- 부가세: 공급가가 그대로이고 줄마다 반올림한 몇 원 차이면 원래 값 유지
  if v_total = coalesce(v_old.total, 0) and abs(coalesce(p_vat, 0) - coalesce(v_old.vat, 0)) <= v_n then
    v_vat := coalesce(v_old.vat, 0);
  else
    v_vat := coalesce(p_vat, 0);
  end if;

  -- 4) 전표·품목 바꾸기
  update slips
     set date = p_date, total = v_total, vat = v_vat,
         payment = coalesce(p_payment, 0), discount = coalesce(p_discount, 0),
         memo = coalesce(p_memo, '')
   where id = p_id;

  delete from slip_items where slip_id = p_id;
  insert into slip_items(slip_id, product_id, code, name, color, size, qty, price, amount, order_item_id)
  select p_id,
         (e->>'product_id')::integer, e->>'code', e->>'name', e->>'color', e->>'size',
         (e->>'qty')::integer, (e->>'price')::bigint,
         (e->>'qty')::integer * (e->>'price')::bigint,
         (e->>'order_item_id')::integer
    from jsonb_array_elements(v_rows) with ordinality as t(e, n)
   order by t.n;

  return p_id;
end;
$$;

revoke all on function public.ypos_edit_slip(integer, text, text, bigint, bigint, bigint, jsonb) from public, anon;
grant execute on function public.ypos_edit_slip(integer, text, text, bigint, bigint, bigint, jsonb) to authenticated;

notify pgrst, 'reload schema';
