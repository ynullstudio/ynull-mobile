-- Y.POS · 이름 연결(별칭) 규칙 테이블 — 2026-12-05
-- 대표님이 원가 시트에서 「이 이름 연결」을 누르면 이 표에 저장됩니다.
-- Supabase SQL Editor 에서 1회 실행하세요. (기존 데이터는 건드리지 않습니다)

create table if not exists public.profit_aliases (
  alias_key  text primary key,                     -- 색·사이즈 제거한 정규화 품명
  kind       text not null check (kind in ('product', 'zero')),
  product_id bigint references public.products(id) on delete set null,
  label      text,
  updated_at timestamptz not null default now()
);

alter table public.profit_aliases enable row level security;

drop policy if exists profit_aliases_authenticated on public.profit_aliases;
create policy profit_aliases_authenticated on public.profit_aliases
  for all to authenticated using (true) with check (true);
