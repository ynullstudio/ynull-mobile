-- 와이포스 v20 (2026-12-17): 불량 공장 칸 · 차감 내역서 설정 · 공장별 공임
-- Supabase → SQL Editor 에 1회 붙여넣고 실행하세요. 다시 실행해도 안전합니다.
-- 데스크탑 Y포스(v1.41~)는 켤 때 같은 칸·표를 스스로 만들기 때문에, 데스크탑을 먼저 켰다면 이미 있을 수 있습니다.
--
-- 바꾸는 것
--   1) defect_holds.factory   : 불량 낸 공장 (없으면 '미확인')
--   2) partners.deduct_mode   : 차감 내역서를 '장끼'(출고 장끼에 붙이기, 기본) / '따로'(차감 내역서 따로) 중 어떻게 낼지
--   3) product_costs (새 표)   : 품번별 원가 구성 — 원단(야드 단가×요척×(1+로스율)) · 봉제 · 워싱 · 완성 · 부자재를 공장·금액별로
--      대표 계정(ypos_bank_owner)만 읽고 씁니다. 대표 함수가 아직 없으면 로그인 사용자 전체.
--   4) ypos_product_factories(품번) 함수 : 불량 등록할 때 그 품번을 맡았던 공장 이름만 돌려줌 (금액은 안 보임)
-- 기존 자료는 지우거나 바꾸지 않습니다.

alter table public.defect_holds add column if not exists factory text default '';
alter table public.partners add column if not exists deduct_mode text default '';

create table if not exists public.product_costs (
  id          bigserial primary key,
  code        text not null default '',      -- 품번 (같은 품번의 색상·사이즈 전부에 적용)
  part        text not null default '봉제',   -- 원단 · 봉제 · 워싱 · 완성 · 부자재
  factory     text not null default '',      -- 공장·거래처 이름
  amount      numeric not null default 0,    -- 장당 금액 (원단은 자동 계산값)
  vat_mode    text not null default '포함',   -- 포함 / 별도 (별도면 원가에 10% 더해 넣음)
  yard_price  numeric,                       -- 원단: 야드 단가
  yardage     numeric,                       -- 원단: 요척 (장당 야드)
  loss_rate   numeric,                       -- 원단: 로스율 %
  memo        text default '',
  created_at  timestamptz not null default now()
);
create index if not exists product_costs_code_idx on public.product_costs (code);

alter table public.product_costs enable row level security;
drop policy if exists "product_costs owner" on public.product_costs;
do $$
begin
  if exists (select 1 from pg_proc where proname = 'ypos_bank_owner') then
    execute 'create policy "product_costs owner" on public.product_costs for all to authenticated
             using (public.ypos_bank_owner()) with check (public.ypos_bank_owner())';
  else
    execute 'create policy "product_costs owner" on public.product_costs for all to authenticated
             using (true) with check (true)';
  end if;
end $$;
grant select, insert, update, delete on public.product_costs to authenticated;
grant usage, select on sequence public.product_costs_id_seq to authenticated;

create or replace function public.ypos_product_factories(p_code text)
returns setof text
language sql stable security definer set search_path = public as $$
  select distinct factory from product_costs
   where code = coalesce(p_code, '') and coalesce(factory, '') <> ''
   order by 1;
$$;
grant execute on function public.ypos_product_factories(text) to authenticated;

notify pgrst, 'reload schema';
