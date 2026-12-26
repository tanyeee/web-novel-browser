# Web Novel Browser（Phase 1：案 A メイン / 案 B フォールバック対応）

`reference-ui.html`（`ebook-reader`）の見た目・操作感を引き継ぎつつ、**GitHub Pages（PWA UI）＋プロキシ**でカクヨム・小説家になろう・ノクターンを直接閲覧できる小説リーダーブラウザです。

フロントエンド（`docs/`）と API 仕様が共通のため、**アプリ左下の歯車メニューからプロキシ URL とトークンを差し替えるだけで、案 A（Cloudflare Workers）と案 B（自宅 Mac + Tailscale）をいつでも切り替え可能**です。

## 構成
- `docs/` — GitHub Pages にそのまま公開できる PWA フロントエンド
- `worker/` — **案 A（メイン）**：Cloudflare Workers 用プロキシ（単一 JS ファイル・外部依存ゼロ）
- `proxy/` — **案 B（フォールバック）**：自宅 Mac 用の軽量 Python プロキシ（Tailscale Serve 経由）

---

## 1. 案 A：Cloudflare Workers をデプロイする（外出先でも Tailscale 不要）

### 方法 1：ブラウザだけでデプロイ（一番かんたん・5分）
1. Cloudflare に無料アカウントでログインし、左メニューの **Workers & Pages → Create → Create Worker** を開きます。
2. 名前（例：`web-novel-proxy`）を決めて **Deploy** を押します。
3. **Edit code** を開き、`worker/src/index.js` の中身をすべて貼り付けて **Deploy** します。
4. Worker の **Settings → Variables and Secrets** で以下を追加します：
   - **Secret（暗号化）**：`PROXY_TOKEN` ＝ 任意の長いランダム文字列（自分専用の認証トークン）
   - **Variable（任意・推奨）**：`ALLOWED_ORIGIN` ＝ GitHub Pages 公開後に自分のオリジン URL を指定するとさらに安全（初回は未設定または `*` で OK）
5. Worker の URL（`*.workers.dev`）を控えておきます。

### 方法 2：CLI（wrangler）でデプロイ
```bash
cd ~/Documents/ebook/web-novel-browser/worker
npx wrangler login
npx wrangler secret put PROXY_TOKEN
npx wrangler deploy
```

---

## 2. GitHub Pages に公開して iPhone で PWA 化する

1. このフォルダを GitHub リポジトリにプッシュします（`proxy/.proxy_token` は `.gitignore` で除外済み）。
2. リポジトリの **Settings → Pages → Build and deployment** で、Source を **Deploy from a branch**、Branch を `main` / `/docs` に設定します。
3. 公開されたページを iPhone の Safari で開き、共有メニューから **「ホーム画面に追加」** を選びます。
4. アプリ左下の歯車ボタンから **プロキシ URL**（Cloudflare Worker の URL）と **認証トークン**（`PROXY_TOKEN`）を入力し、**「保存して接続テスト」** で `接続OK` になれば完了です。

---

## 3. 案 B へ切り替える場合（不具合時のフォールバック）
小説サイト側のボット対策などで Cloudflare IP が弾かれた場合は、自宅 Mac のプロキシに即切り替えできます。

```bash
cd ~/Documents/ebook/web-novel-browser/proxy
./start_proxy.sh
# 別ターミナルで Tailnet 内限定 HTTPS 化（funnel ではなく serve を使用）
tailscale serve --bg 8765
```

アプリ左下の歯車設定で、プロキシ URL を Tailscale Serve の HTTPS URL、トークンを `start_proxy.sh` 表示のものに書き換えて「保存して接続テスト」を押すだけで切り替わります。
