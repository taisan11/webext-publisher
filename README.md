# webext-publisher

Chrome拡張 / Firefoxアドオンの更新版を、コマンドラインからアップロードして公開申請・状態確認するためのシンプルなCLIです。

- コマンド名: `webextpub`
- Chrome Web Store API v2 と AMO API v5 に対応
- 既存アイテムの更新が対象（初回のアイテム作成・ストア掲載情報の編集は各ストアの管理画面で行ってください）
- 詳細な仕様は [SPEC.md](./SPEC.md) を参照

## セットアップ

```bash
tnpm install
tnpm run build
node dist/cli.js --help
```

npmレジストリへ公開後は `tnpm exec --package=webext-publisher -- webextpub` や `npm i -g webext-publisher` で `webextpub` コマンドとして利用できます。

## 使い方

```bash
webextpub setup                      # APIキーなどを対話的に設定
webextpub setup firefox              # Firefoxのみ設定
webextpub publish                    # 設定済みの全ターゲット（chrome → firefox）
webextpub publish chrome             # Chromeのみ
webextpub publish firefox chrome     # 両方（指定順）
webextpub publish --dry-run          # 通信せず事前チェックと実行予定だけ表示
webextpub status                     # 公開中・申請中の状態を表示
webextpub status firefox             # Firefoxのみ
```

| オプション | 説明 |
|---|---|
| `-c, --config <path>` | 設定ファイル（デフォルト: `./.webext-publisher.json`） |
| `-z, --zip <file>` | `publish`: 使用するzip/xpiを全ターゲット共通で指定 |
| `--dry-run` | `publish`: 認証情報の有無・zip・manifestを検証し、実行予定のみ表示（ネットワークアクセスなし） |
| `--verbose` | ポーリング経過・検出候補・APIエラー詳細を表示 |
| `-h, --help` / `-V, --version` | ヘルプ / バージョン |

終了コードは `0` 成功、`1` ターゲットの失敗（APIエラー・検証エラー・タイムアウト）、`2` 使い方・設定・事前チェックのエラー、`130` `setup` のキャンセルです。失敗しても残りのターゲットは続行し、最後にサマリーを表示します。

## 設定ファイル `.webext-publisher.json`

```json
{
  "targets": {
    "chrome": {
      "publisherId": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
      "extensionId": "abcdefghijklmnopabcdefghijklmnop"
    },
    "firefox": {
      "addonId": "my-addon",
      "channel": "listed"
    }
  }
}
```

- `zip` をトップレベルまたは `targets.<target>.zip` に書くと、使用するzip/xpiを明示できます（設定ファイルからの相対パス、globは1件一致時のみ有効）
- `firefox.channel` は `listed`（AMOで公開・レビュー対象）または `unlisted`（自己配布用に署名）を明示指定します
- 未知のキーはエラーになります

### ZIPの自動検出

`zip` の指定がない場合、プロジェクトルート（設定ファイルのディレクトリ）から各フレームワークのデフォルト出力を探します。カスタム出力名・カスタム出力先の場合は `zip` で指定してください。

| フレームワーク | Chrome | Firefox |
|---|---|---|
| [Extension.js](https://extension.js.org/) | `dist/*-chrome.zip` | `dist/*-firefox.zip` |
| [vite-plugin-webext](https://github.com/taisan11/vite-plugin-webext) | `dist/chrome.zip` | `dist/firefox.zip` |
| [Plasmo](https://docs.plasmo.com/) | `build/chrome-mv3-*.zip` | `build/firefox-mv*-*.zip` |

同じフレームワークで複数バージョンのzipが残っている場合は更新日時が最も新しいものを採用します。複数フレームワークのzipが混在している場合は、`zip` で使用ファイルを明示指定してください。

## 認証情報の設定（`setup`）

`webextpub setup` を実行すると、矢印キー・Space・Enter で操作する簡易TUIで認証情報を対話的に入力できます（Ctrl+C でキャンセル）。`webextpub setup chrome` や `webextpub setup firefox` のようにターゲットを指定すると、そのターゲットだけを設定できます。設定済みの項目は空のまま Enter で維持されます。

入力した認証情報はJSONとして `~/.config/webext-publisher/config.json` に保存されます（`XDG_CONFIG_HOME` が設定されている場合は `$XDG_CONFIG_HOME/webext-publisher/config.json`）。ディレクトリは `0700`、ファイルは `0600` で作成されます。

```json
{
  "chrome": {
    "auth": "oauth",
    "clientId": "xxxxxxxx.apps.googleusercontent.com",
    "clientSecret": "xxxxxxxx",
    "refreshToken": "xxxxxxxx"
  },
  "firefox": {
    "apiKey": "user:12345678:123",
    "apiSecret": "xxxxxxxx"
  }
}
```

Chrome でサービスアカウントを使う場合は `chrome` を次のようにします。

```json
{
  "chrome": {
    "auth": "serviceAccount",
    "serviceAccountKey": "/absolute/path/to/service-account-key.json"
  }
}
```

## 認証情報（環境変数・`.env`）

認証情報はプロジェクトの設定ファイルには書かず、環境変数、カレントディレクトリの `.env`、または上記のユーザー設定JSONに設定します。優先順位は「環境変数 > `.env` > ユーザー設定JSON」です。

| ターゲット | 変数 |
|---|---|
| Chrome（OAuth） | `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN` |
| Chrome（サービスアカウント） | `CWS_SERVICE_ACCOUNT_KEY`（JSONキーファイルのパス。設定時はOAuthより優先） |
| Firefox (AMO) | `AMO_API_KEY`, `AMO_API_SECRET` |

**Chrome（OAuth）**: Google Cloud で Chrome Web Store API を有効にし、OAuthクライアントとリフレッシュトークンを取得します。スコープは `https://www.googleapis.com/auth/chromewebstore` です。詳しい手順は [Chrome Web Store API の使い方](https://developer.chrome.com/docs/webstore/using-api) を参照してください。

**Chrome（サービスアカウント）**: サービスアカウントを作成してJSONキーをダウンロードし、Developer Dashboard の Account セクションでサービスアカウントのメールアドレスを追加します。詳しくは [Use a service account](https://developer.chrome.com/docs/webstore/service-accounts) を参照してください。

**Firefox (AMO)**: [AMO API Credentials](https://addons.mozilla.org/developers/addon/api/key/) でAPIキー（JWT issuer、`user:...` 形式）とシークレットを発行します。

## 動作の概要

### Chrome (`publish`)

1. アクセストークンを取得（OAuthリフレッシュトークンまたはサービスアカウント）
2. `POST /upload/v2/publishers/{publisherId}/items/{extensionId}:upload` でzipをアップロード
3. `uploadState` が `IN_PROGRESS` の場合は `:fetchStatus` をポーリング（3秒間隔・最大5分）
4. `POST /v2/publishers/{publisherId}/items/{extensionId}:publish` で公開を申請し、`state`（例: `PENDING_REVIEW`）を表示

### Firefox (`publish`)

1. `POST /api/v5/addons/upload/` でアップロード（multipart: `upload`, `channel`）
2. `GET /api/v5/addons/upload/{uuid}/?full_check=true&addon={addonId}` で検証結果をポーリング（5秒間隔・最大10分）。検証NGならバージョンを作成せず失敗
3. `POST /api/v5/addons/addon/{addonId}/versions/` でバージョンを作成（＝申請）
4. `listed` はバージョンURLを表示して終了。`unlisted` は署名済みXPIが取得できるまで待ち（3秒間隔・最大15分）、URLを表示。タイムアウト時は「申請は成功・署名待ち」として警告を出して exit 0

### `status`

- Chrome: `:fetchStatus` から公開中・申請中のリビジョン状態、配信割合、警告を表示
- Firefox: `GET /api/v5/addons/addon/{addonId}/versions/?filter=all_with_unlisted&page_size=5` から `listed` / `unlisted` 各チャネルの最新バージョンと状態（承認済み・レビュー待ち・却下/無効）・URLを表示

## 開発

```bash
tnpm install
tnpm run typecheck
tnpm run test
tnpm run build
```

テストは `fetch` をスタブ化しており、実際のストアAPIへは通信しません。
