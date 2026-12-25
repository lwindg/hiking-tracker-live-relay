# 架設自己的 Hiking Tracker 中繼站

[English](README.md)

連結分享、配對與位置回報需要中繼站。**一群人只要一個人架設**，把網址和邀請碼交給要建立計畫的人即可；隊員與留守人不必設定。

中繼站只保存加密後的資料，沒有金鑰，讀不到計畫、姓名、電話或位置。

## 需要準備

- 免費的 [Cloudflare](https://dash.cloudflare.com/sign-up) 帳號，不用信用卡。免費額度用完時會暫停到隔天，不會收費
- GitHub 或 GitLab 帳號
- 一台裝有 [Node.js](https://nodejs.org/) 的電腦（macOS 或 Linux），用來產生邀請碼

## 1. 部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lwindg/hiking-tracker-live-relay/tree/main/worker)

按上面的按鈕並登入，依畫面完成部署。完成後打開這個 Worker，複製它的網址，例如 `https://ht-live-relay.<你的名稱>.workers.dev`。

在瀏覽器打開「網址＋`/v1/health`」，看到 `"protocol":"ht-live"` 就表示部署成功。

## 2. 產生邀請碼

部署時，Cloudflare 會在你的 GitHub 或 GitLab 建立一份程式碼。把它下載到電腦，在有 `wrangler.jsonc` 的資料夾執行：

```sh
npm install
npx wrangler login

code=$(openssl rand -base64 18 | tr '+/' '-_' | tr -d '=')
hash=$(printf %s "$code" | shasum -a 256 | cut -d' ' -f1)
npx wrangler d1 execute DB --remote --command \
  "INSERT INTO invites (code_hash, label, created_at) VALUES ('$hash', '小明', unixepoch())"
echo "$code"
```

最後一行印出的就是邀請碼。中繼站只保存它的雜湊值，**之後查不回來**，請先記下。`小明` 換成使用者的名稱；每個人各用一組，日後才能分別停用。

## 3. 填進 App

開啟「設定 → 中繼站 → 中繼站與邀請碼」，填入網址與邀請碼，按「測試並儲存」。

## 停用一組邀請碼

```sh
npx wrangler d1 execute DB --remote --command \
  "UPDATE invites SET revoked_at = unixepoch() WHERE label = '小明'"
```

停用後不能再建立新的連結或回報信箱；已建立的會用到到期為止。

## 選用：台灣的氣象署預報

沒有設定時，App 會使用全球預報。要提供中央氣象署的山區預報：

1. 在[氣象資料開放平臺](https://opendata.cwa.gov.tw/)註冊並複製授權碼。
2. 在同一個資料夾執行 `npx wrangler secret put CWA_KEY`，貼上授權碼。

## 更新

取得新版檔案後執行 `npm run deploy`，會先更新資料表再部署。

用量上限與技術細節見[英文說明](README.md)。
