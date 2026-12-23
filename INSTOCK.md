# 預購／Backorder 轉現貨（In-Stock Converter）

把 Shopify 的預購或 backorder 商品改成現貨商品：先預覽、確認後一次改好，每次都有備份，可以還原。

- 網址：`/instock`（Netlify，檔案 `instock.html`）
- 後端：Supabase Edge Function `instock`（`supabase/functions/instock/`）
- 資料：`sale.conversions`（`supabase/migrations/20261223000001_instock.sql`）
- 和 Sale Manager 共用 Shopify app、員工密碼和輸錯鎖定。介面是英文，本文件為中文說明。

## 會改什麼

| 項目 | 改成 |
|---|---|
| Sales channels | 全部勾選，**Shop 取消勾選** |
| Theme template | `pre-order` 或 `backorder` → default |
| 標題 | Backorder 商品刪除開頭的 `[Backorder]`（`[Pre-Order]` 由商店的自動化刪除；tag 已經不在時由這個工具刪除） |
| Tags | 移除 `Pre-Order` 和 `open`（不分大小寫） |
| 商品敘述 | 預購：刪除從 Expected Release Date 到 Shipping costs will be invoiced… 的預購資訊，和下面的分隔線。**Backorder：不改** |
| Payment Option | 刪除 deposit 款式和整個選項；保留 Pay in full 款式（SKU、條碼不變），不再顯示 Pay in full 文字 |
| 價格 | 預設為敘述裡的 Regular Price（沒有時用 compare-at price），預覽時可以手動改；compare-at 清空 |
| Vancouver (Marine Drive) 庫存 | 預覽時填的數字；留空＝不改 |
| Vancouver (Renfrew) 庫存 | 負數（記在 Renfrew 的預購）→ 0；0 或正數不改。沒有勾選這個 location 時自動勾選（庫存 0）；Renfrew (Pick-up) 不會動 |
| Sell when out of stock | 取消勾選 |
| Shipping | 勾選 |

**不會改**：其他地點的庫存、商品狀態（Draft／Active）。

## 操作

1. 貼上商品網址（Shopify 後台或 hobby-bee.com，可以多個），或用名稱／廠商／SKU／條碼搜尋；空白＝全部列出。
   可以切換 Both／Pre-order／Backorder。不列 Archived 的商品（貼網址可以）。
   - **Backorder**：標題有 `[Backorder]`，或 template 是 `backorder`。
   - **Pre-order**：符合任何一項就算：有 Payment Option、template 是 `pre-order`、有 `Pre-Order` tag、標題有 `[Pre-Order]`、敘述有 Pre-Order Deadline。
     所以 tag 已經被移除的預購商品也找得到。
   - 空白搜尋會檢查所有多款式或庫存 ≤ 0 的商品，商品多時要等一下（畫面會顯示已檢查的數量）；輸入名稱或 SKU 比較快。
2. 勾選商品（一次最多 30 個）→ **Review changes**。
3. 檢查預覽。**Pre-ordered units** 是總預購數量（Pay in full ＋ deposit 的庫存）。
   有黃色提醒的商品預設不勾選，確認沒問題再自己勾。
4. 填 **Stock at Vancouver (Marine Drive)**：這是 **Available（可販售）** 的數量，已經扣掉預購（兩個地點合計）。例如到貨 10 個、預購 7 個，填 3。
   **Total after** 是轉換後兩間店合計的可售數量。
   預覽後如果庫存有變動（例如剛好有新訂單），會要求重新預覽。
5. **Convert to in stock…** → 確認。庫存留空的商品要自己到 Shopify 修改，改之前通常會顯示售完。預購數量在 **History** 也查得到。

瀏覽器按鈕：Settings 頁把「📦 To in stock」拖到書籤列，在商品頁按一下就會用這個工具打開該商品。

### 需要人工檢查的情況

- **敘述認不出來**（找不到開頭或結尾、預購資訊中間夾了黑字或圖片）：不會動敘述，其他項目照改，敘述請到 Shopify 手動刪。
- **價格**：敘述裡的 Regular Price 和 compare-at 不一樣時用 Regular Price 並提醒；兩個都沒有時提醒你自己填。
  Backorder 維持目前的價格；有 compare-at 時改用 compare-at 並提醒。
- **不能轉換**：Payment Option 有不認識的值、deposit 款式沒有對應的 Pay in full 款式、款式超過 100 個。
- 預覽後如果有人在 Shopify 改過商品，會要求重新預覽（庫存變動不算）。

## History：重試與還原

- **Retry**：中途失敗（例如 Shopify 斷線）時接著做完，已完成的步驟不會重做。
- **Undo**：用備份改回預購。注意：deposit 款式是**重新建立**的，舊訂單不會連到新款式，它的庫存要自己填（畫面會顯示原本的數字）。
  轉換後手動改過的敘述不會被覆蓋。轉換時改的 Marine Drive、Renfrew 庫存也不會改回，畫面會顯示原本的數字。

## 和訂單同步（order-sync）的關係

order-sync 從商品敘述讀 Pre-Order Deadline。請在該商品的預購訂單都同步之後再轉現貨，否則「訂貨」表的截止日可能空白。

## 部署

先完成 Sale Manager 的部署（`SALE-MANAGER.md`）。

1. **Shopify app**：在 Sale Manager 用的 app 增加三個 Access scopes：`read_publications`、`write_publications`、`write_inventory`，
   發布新版本並在商店重新核准／安裝。舊式 custom app 改完 scope 後如果 token 換了，要更新 `SALE_SHOPIFY_ADMIN_TOKEN`。
2. **資料庫**：Supabase SQL Editor 執行 `supabase/migrations/20261223000001_instock.sql`。
3. **Edge Function**：`npx supabase functions deploy instock --project-ref <ref>`（保持 JWT 驗證開啟）。不需要新的 Secret
   （Marine Drive、Renfrew 用 Receiving Tracker 的 `SHOPIFY_FROM_LOCATION_ID`、`SHOPIFY_TO_LOCATION_ID`）。
4. **員工密碼**：這個工具**一定要有**員工密碼（Sale Manager → Settings 的 Staff password），沒設定不能使用。
5. Netlify 部署後開啟 `/instock` → Settings → **Test connection**，確認銷售管道清單有 Shop。
6. 先用 1 個商品測試，到 Shopify 逐項確認，再用 Undo 看還原，之後才批次使用。

## 測試

```bash
cd tests/sale-manager
npm install
npm test
```
