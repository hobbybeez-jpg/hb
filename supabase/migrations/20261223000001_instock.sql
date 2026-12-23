-- 預購轉現貨（In-Stock Converter）：每次轉換一筆，含修改前的完整備份。
-- 放在 Sale Manager 的 `sale` schema，共用員工密碼（sale.settings 的 pw_access）和輸錯鎖定；
-- 由 Edge Function `instock` 存取。先執行 20261023000001_sale_manager.sql。

create table if not exists sale.conversions (
  id bigserial primary key,
  product_id text not null,             -- gid://shopify/Product/...
  title text not null,                  -- 轉換前的標題
  status text not null,                 -- RUNNING, DONE, ERROR, UNDOING, UNDONE, UNDO_ERROR
  before jsonb not null,                -- 轉換前的商品（標題、敘述、tag、選項、款式、庫存、銷售管道）
  plan jsonb not null,                  -- 要改的內容（含預購數量 inventory）
  after_html text,                      -- 轉換後的敘述（還原時檢查有沒有被手動改過）
  notes jsonb,                          -- 沒有照計畫完成、需要人工檢查的地方
  error text,
  by_name text,
  attempt_at timestamptz,               -- 修改 Shopify 時佔住這筆（3 分鐘）
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  undone_by text,
  undone_at timestamptz
);
-- 同一個商品同時只能有一個未完成的轉換
create unique index if not exists sale_conversions_open_idx on sale.conversions (product_id)
  where status in ('RUNNING', 'ERROR', 'UNDOING', 'UNDO_ERROR');

alter table sale.conversions enable row level security;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on sale.conversions from %I', r);
      execute format('revoke all on sequence sale.conversions_id_seq from %I', r);
    end if;
  end loop;
end $$;
