# 新規プロジェクト引き継ぎ資料：Web 小説リーダーブラウザ（PWA）

## 1. やりたいこと（ゴール）
- 現在の `bookapp/ebook-reader`（`ebook.html`）の**見た目・操作感**をベースに、**GitHub Pages から PWA（アプリ化）して、カクヨムや小説家になろう（ノクターン含む）の普段のサイトも直接見に行ける小説専用ブラウザアプリ**を作る。
- オフライン保存済みの作品だけでなく、新しい作品・最新話の閲覧・本棚登録までをスマホ 1 台で完結させたい。

## 2. 引き継ぐ UI・UX のベース（お気に入り仕様）
同フォルダの `reference-ui.html`（元ファイル：`~/Documents/ebook/bookapp/ebook-reader/ebook.html.template`）をベースにする。
- 自動で隠れるスティッキーヘッダー（本棚 / 1話ずつ / 通し読み / 目次 / 進捗表示）
- 左下フローティングの半透明フラット歯車ボタン＋表示設定パネル
  - 文字サイズ（14〜26px）、フォント（ゴシック / 明朝 / しっぽり明朝 / 丸ゴシック / 等幅）
  - 文字色・背景色スウォッチ（生成り / 白 / ダーク / 緑 / ピンク、輝度に応じたダークモード自動切替）
  - 縦書き／横書き切替、iPhone セーフエリア対応
- 作品ごとのしおり保存（`localStorage` / `IndexedDB`）と表示設定の全作品共通化

## 3. 技術的な前提とアーキテクチャ案（最重要：CORS 対策）
GitHub Pages（静的サイト）上の JavaScript から `kakuyomu.jp` や `syosetu.com` を直接 `fetch()` すると、**ブラウザの CORS（同一オリジン制限）と `X-Frame-Options` でブロックされる**（さらに `novel18.syosetu.com` は `Cookie: over18=yes` が必要）。

そのため、次の 3 案から選んで実装する：

### 案 A：GitHub Pages（PWA UI）＋ Cloudflare Workers 1 本（最有力・おすすめ）
- **仕組み**：
  - フロント（UI・本棚・設定・`IndexedDB` 既読キャッシュ）は GitHub Pages にホストして iPhone でホーム画面追加（PWA 化）。
  - サイト取得だけ、自分専用の **Cloudflare Worker（無料枠：1 日 10 万リクエスト、JS 約 60 行）** を経由する。
  - Worker 側で対象ドメインをホワイトリスト制限（`kakuyomu.jp`, `ncode.syosetu.com`, `novel18.syosetu.com` 等）し、`novel18` には `Cookie: over18=yes` を付与、HTML から「タイトル・著者・目次／本文・前話/次話 URL」だけ JSON 抽出して CORS ヘッダー付きで返す。
- **メリット**：
  - 自宅 Mac の電源や Tailscale に依存せず、外出先でも iPhone 単体で最新話・新作品を見に行ける。
  - 読んだ話はブラウザの `IndexedDB` に自動キャッシュできるので、圏外でも再読可能＆オフライン強い。
  - 簡易パスフレーズ（ヘッダー認証）を 1 行入れれば自分専用プロキシとして安全に運用できる。
- **注意点**：Cloudflare の無料アカウント作成が初回だけ必要（デプロイは 5 分程度）。

### 案 B：GitHub Pages（PWA UI）＋ 自宅 Mac の軽量プロキシ（Tailscale 経由）
- **仕組み**：Cloudflare Workers の代わりに、すでに常時稼働している自宅 Mac（M2 MBA）上で軽量 Python プロキシを動かし、Tailscale 経由でアクセスする。
- **メリット**：外部アカウント不要・自宅 Mac の `bookdata/` に保存済みの小説とも直接連携できる。
- **注意点**：外出先では Tailscale 接続が必要（GitHub Pages は HTTPS のため、Tailscale Serve で HTTPS 化すると混在コンテンツ警告を回避できる）。

### 案 C：プロキシなし・iOS ショートカット連携（最小構成）
- **仕組み**：普段のサイト回遊は Safari で行い、共有シートの iOS ショートカットから URL／本文を GitHub Pages のリーダーへ渡す。
- **メリット**：サーバー構築ゼロ。
- **注意点**：アプリ内だけで完結する「ブラウザ体験」にはならない。

## 4. 想定する機能（フェーズ分け）
- **Phase 1（MVP）**：
  - URL 入力またはブックマークからカクヨム／なろう／ノクターンの作品トップ・エピソードを開き、`ebook-reader` と同じ UI で閲覧。
  - 前話／次話ナビゲーション＋目次表示＋自動しおり。
- **Phase 2（本棚＆キャッシュ）**：
  - お気に入り作品を本棚に登録（`IndexedDB` に既読話キャッシュ＋「新着チェック」ボタン）。
  - 既存の `ebook.html` / `bookdata/` からのインポート対応。
- **Phase 3（閲覧・回遊機能）**：
  - サイト別のランキング・検索・ブックマーク（お気に入り URL リスト）をアプリ内からそのまま開ける簡易ブラウザタブ。

## 5. 既存資産（再利用できる知識・セレクタ）
- **カクヨム（`kakuyomu.jp`）**：
  - 話タイトル：`.widget-episodeTitle` / 本文：`.widget-episodeBody p` / 次話：`#contentMain-readNextEpisode a`
- **小説家になろう / ノクターン（`ncode.syosetu.com` / `novel18.syosetu.com`）**：
  - 年齢確認：`novel18.syosetu.com` は `Cookie: over18=yes` が必須
  - 話タイトル：`.p-novel__title` / `.novel_subtitle` / 本文：`.p-novel__body` / `#novel_honbun` / 次話：`a.c-pager__item--next`（URL も `/<ncode>/<N>/` の連番）
- **UI テンプレート**：同フォルダの `reference-ui.html`

## 6. 次のタスクで最初に決めること
1. バックエンド取得方式を **案 A（Cloudflare Workers）** / **案 B（自宅 Mac + Tailscale）** のどちらにするか。
2. 対応したいサイトの優先順（カクヨム、なろう、ノクターン、ほか希望があれば）。
3. GitHub リポジトリ名（公開 Pages で UI だけ置き、プロキシ URL と簡易トークンはアプリ内の設定画面で入力・`localStorage` 保存にするのが安全）。
