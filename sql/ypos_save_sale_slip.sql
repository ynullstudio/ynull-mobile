-- 와이포스 모바일: 판매 전표를 한 번에(트랜잭션) 저장하는 함수.
-- Supabase → SQL Editor 에 1회 붙여넣고 실행하세요. 다시 실행해도 안전합니다(같은 함수로 덮어씀).
--
-- 하는 일 (데스크탑 재고매출관리.py 의 DB.save_slip 과 같음):
--   1) slips 에 판매 전표 1장 (kind='판매', 공급가 = Σ 수량×단가, 부가세는 앱이 계산해서 넘김)
--   2) slip_items 에 품목 줄
--   3) products.stock 을 판매 수량만큼 빼기 (반품 줄은 수량이 음수라 더해짐)
--   4) 주문에서 불러온 줄(order_item_id)은 order_items.shipped 를 수량만큼 올리기 (미송 감소)
-- 전부 한 트랜잭션이라 중간에 끊기거나 오류가 나면 아무것도 저장되지 않습니다.
-- 표·칸은 새로 만들거나 바꾸지 않습니다. 로그인한 사용자(authenticated)만 실행할 수 있고,
-- security invoker 라서 기존 RLS 권한 그대로 동작합니다.

create or replace function public.ypos_save_sale_slip(
  p_date        text,
  p_partner_id  integer,
  p_memo        text,
  p_vat         bigint,
  p_items       jsonb,
  p_time        text default null,
  p_created_by  text default null
) returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id    integer;
  v_total bigint;
begin
  if auth.uid() is null then
    raise exception '로그인이 필요합니다';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception '품목이 없습니다';
  end if;
  if not exists (select 1 from partners where id = p_partner_id) then
    raise exception '거래처 #%를 찾지 못했습니다', p_partner_id;
  end if;

  select coalesce(sum((i->>'qty')::integer * (i->>'price')::bigint), 0)
    into v_total
    from jsonb_array_elements(p_items) i;

  insert into slips(date, time, partner_id, kind, memo, total, payment, discount, created_by, vat, src)
  values (p_date,
          coalesce(p_time, to_char(now() at time zone 'Asia/Seoul', 'HH24:MI:SS')),
          p_partner_id, '판매', coalesce(p_memo, ''), v_total, 0, 0,
          coalesce(p_created_by, ''), coalesce(p_vat, 0), '')
  returning id into v_id;

  insert into slip_items(slip_id, product_id, code, name, color, size, qty, price, amount, order_item_id)
  select v_id,
         nullif(i->>'product_id', '')::integer,
         coalesce(i->>'code', ''), coalesce(i->>'name', ''),
         coalesce(i->>'color', ''), coalesce(i->>'size', ''),
         (i->>'qty')::integer, (i->>'price')::bigint,
         (i->>'qty')::integer * (i->>'price')::bigint,
         nullif(i->>'order_item_id', '')::integer
    from jsonb_array_elements(p_items) with ordinality as t(i, n)
   order by n;

  update products p
     set stock = coalesce(p.stock, 0) + d.delta
    from (select nullif(i->>'product_id', '')::integer as pid, -sum((i->>'qty')::integer) as delta
            from jsonb_array_elements(p_items) i
           where nullif(i->>'product_id', '') is not null
           group by 1) d
   where p.id = d.pid and d.delta <> 0;

  update order_items oi
     set shipped = coalesce(oi.shipped, 0) + d.delta
    from (select nullif(i->>'order_item_id', '')::integer as oid, sum((i->>'qty')::integer) as delta
            from jsonb_array_elements(p_items) i
           where nullif(i->>'order_item_id', '') is not null
           group by 1) d
   where oi.id = d.oid and d.delta <> 0;

  return v_id;
end;
$$;

revoke all on function public.ypos_save_sale_slip(text, integer, text, bigint, jsonb, text, text) from public, anon;
grant execute on function public.ypos_save_sale_slip(text, integer, text, bigint, jsonb, text, text) to authenticated;

notify pgrst, 'reload schema';
