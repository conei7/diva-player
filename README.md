# DIVA Player

**Dynamic Index for Virtual Artists**

VocaDB API を活用したボカロ特化ミュージックプレイヤー SPA。YouTube・ニコニコ動画・SoundCloud・Bilibiliのボカロ楽曲を検索・再生できます。

## 技術スタック

- **React 19** + **TypeScript** (strict mode)
- **Vite** — 開発サーバー / ビルドツール
- **Tailwind CSS v4** — スタイリング
- **Zustand** — 状態管理
- **React Router v8** — クライアントサイドルーティング
- **ASP.NET Core 10** — 検索・推薦・プレイリスト同期 API
- **PostgreSQL 16 + pgvector** — 同期済みメタデータ、検索、履歴集計
- **Qdrant** — 音響／メタデータベクトル検索
- **HAProxy** — A/B 2系統の API gateway とreadinessによる切り替え
- **Cloudflare Pages + Pages Functions** — SPA配信と公開API proxy
- **VocaDB API** — 楽曲データソース

## 機能

- ボカロ楽曲の検索（曲／P／歌手、タグ・参加者役割、再生数、BPM、楽器、歌詞フレーズ等の詳細フィルター）
- 原曲とProducer／Circle／Bandが共通するカバーの「Self Cover」表示・検索
- YouTube・ニコニコ動画・SoundCloud・Bilibiliの埋め込み再生
- 15秒サビ候補のシークバー表示と、保存・星評価・スキップできる「サビ発掘」連続再生
- IndexedDBによる大容量プレイリスト・フォルダー保存、スマートプレイリストの全曲保存、長い一覧の仮想表示
- 星評価、表示しない曲と完全バックアップv8（テーマ・アクセントカラー・言語を含む）
- 再生キューのローカル永続化、キャッシュからの復元と未取得曲の段階取得
- YouTube公開プレイリスト、ニコニコ公開マイリスト／シリーズの取り込み・リンク同期
- フォロー中のボカロPの新曲を公開日順に表示し、未確認の曲に印を付ける。確認状態はブラウザ内に保存し、完全バックアップにも含める。
- IndexedDBによる軽量な長期視聴履歴
- Qdrant/PostgreSQLとローカル嗜好を組み合わせた推薦、自動キュー、関連曲
- 通常の自動再生で、14日以上聴いていない評価済み曲と時々再会（★5／4／3／2の抽選重み12／8／2／1）。評価だけ残っている曲も対象にし、明示的な除外設定を維持する
- 端末内の好みを少数のseedへ圧縮し、音響近傍から未聴曲を編成する「発掘ミックス」
- 再生履歴と星評価から、YouTube／ニコニコ別に既知曲の広がりを見る「知ってる度マップ」
- 人気急上昇、同じP、音響類似、メタデータ類似
- ライト／ダークテーマと端末の明暗設定への自動追従（設定→全般、既定はダーク）
- アクセントカラーのプリセット・任意色・リセット（設定→全般、ブラウザ内に保存）

2026年11月21日・22日（日本時間）は、DIVA Playerの通常ホームにソフトメディア研究会のゲーム起動画面用ロゴと公開版へのQRコードが表示されます。ホームを開くと1回を自動記録してその日の番号を表示します。同じタブでの再読み込みは同じ1回として扱います。QRのリンクは曲を探せる通常表示で開きます。複数端末の日別・合計は `?exhibition=stats` で展示終了後も確認できます。

Web・API・gateway・PostgreSQL・migrateにはAlpineのpackageを足します。Qdrantでは監査用の段だけに足します。版とSHA-256はrepo直下の`alpine-packages.lock.json`だけに書きます。各imageの一覧（`apk-packages.list`）とDockerfileの導入手順は、lockから自動で作ります。作るcommandは`python scripts/alpine-packages.py write`です。

署名済みのAPKは、次の6つのvendorに置きます。Web・API・gatewayはAlpine v3.24のpackageで、残りの3つはv3.23のpackageです。

- Web: `vendor/alpine/v3.24/`
- API: `backend/api/vendor/alpine/v3.24/`
- gateway: `backend/api-gateway/vendor/`
- PostgreSQL: `backend/database/vendor/alpine/v3.23/postgres/`
- migrate: `backend/database/vendor/alpine/v3.23/migrate/`
- Qdrantの監査用の段: `backend/qdrant/vendor/`

配布元から古い版が消えてもbuildは止まりません。buildの途中でpackageを取りに行くこともありません。導入の前にSHA-256を確かめ、Alpineの署名はapkが確かめます。

Web・API・gatewayはBuildKitでbuildし、APKをbind mountで渡します。PostgreSQL・migrate・QdrantはSBCの古いbuilderでbuildします。そのためAPKをCOPYで渡し、同じ手順の中で消します。COPYの層にはAPKが残ります。

pgvectorのsourceは`backend/database/vendor/pgvector/`に置きます。GitHubが固定したcommitから作ったarchiveです。Dockerfile.pgvectorがSHA-256を確かめてから展開します。pgvectorをbuildする段の道具はvendorに置きません。build-baseとpostgresql16-devは依存も含めて59個のAPKです。1つのarchitectureにつき約220〜230 MBあります。実行用のimageには残りません。この2つは版を固定し、buildのときに配布元から入れます。

vendorに置くAPKのlicenseは次のとおりです。brotli-libs・libexpat・libxml2・muslはMITです。curlとlibcurlはcurlです。libcrypto3とlibssl3はApache-2.0、libx11とlibxsltはX11です。libuuidとpcre2はBSD-3-Clause、tiffはlibtiff、zlibはZlibです。busybox・busybox-binsh・ssl_clientはGPL-2.0-onlyです。socatはGPL-2.0-only WITH OpenSSL-Exceptionです。musl-utilsはMIT・BSD-2-Clause・GPL-2.0-or-laterです。

PostgreSQLとmigrateだけが使うpackageのlicenseは次のとおりです。krb5-libs・postgresql-common・su-execはMITです。libpqとpostgresql16-clientはPostgreSQLです。libncurswとncurses-terminfo-baseはX11です。readlineはGPL-3.0-or-laterです。lz4-libsはBSD-2-Clause・GPL-2.0-or-laterです。zstd-libsはBSD-3-ClauseとGPL-2.0-or-laterから選べます。

GPLのpackageは、対応するsourceを`vendor/alpine/source/`に置きます。目録が示すcommitのaportsのdirectoryと、そのAPKBUILDが挙げる元のfileです。元のfileはAPKBUILDのSHA-512で確かめてから置きます。

全packageのlicense文面は`vendor/alpine/licenses/`に置きます。元のfileの上の方にあるLICENSE・COPYING・COPYRIGHT・NOTICEなどです。postgresql-commonには元のarchiveが無いので、aportsのdirectoryをそのまま置きます。足りない文面やsourceは`alpine-packages.py fill`で取り直します。

版を上げるときは`python scripts/alpine-packages.py bump`を実行します。配布元の目録にある版へ上げ、APKを目録のsizeとchecksumで確かめます。そのうえでlock・一覧・vendorを書き換えます。古いAPKは消さず、lockの`retained`に残します。旧OpenSSL 3.5.9-r1と旧Expat 2.9.0-r0もここにある保全物です。新しい版のlicense文面とGPLのsourceを足し、古い版の分も残します。版を変えずに作り直されたpackageは取り込みません。APKの中の`.PKGINFO`にある版・license・commitがlockと合うかもcheckで確かめます。lockと各fileが食い違うときは、CIで`alpine-packages.py check`が失敗します。

packageを足すときは`alpine-packages.py add`を使います。引数はimageの名前と`名前=版`です。配布元の目録にある版と同じときだけ取り込みます。

## ブラウザの保存データ

プレイリストとフォルダーはIndexedDBへ保存します。旧localStorage形式は初回読込時にコピー・読み戻し照合し、移行時の元データをIndexedDBへ保全してから旧キーの容量を解放します。保存完了後に画面へ反映し、同じoriginの別タブにも変更を通知します。配備前から開いているタブは一度再読み込みしてください。

スマートプレイリストの保存件数は50／100／200／全曲から選択でき、新規・未設定の既定は200曲です。全曲取得は100曲ずつ行い、不完全な一覧で保存済みの曲を置き換えません。

完全バックアップはv8で、v1〜v7も読み込めます。必須データが欠けているか形式が壊れているファイルは復元前に拒否します。v1〜v5を置き換えで復元しても、このブラウザの「表示しない曲」は保持します。キューは別に永続化し、件数と順序が一致するmetadataキャッシュがあれば通信なしで復元します。キャッシュがなければ現在曲と周辺曲を先に取得し、残りを最大100曲ずつ読み込みます。取得済みの周辺曲は全件完了前から次／前・行選択で再生でき、未取得曲への移動はその曲の取得を待ちます。全体保存・削除・shuffle・自動補充は完全復元まで待ちます。

Pages／LANなど異なるoriginや別端末へ保存データは自動同期されません。ブラウザ全体の保存容量やデータ削除の制約も残るため、端末・originを移る場合は完全バックアップを使ってください。

## セットアップ

### フロントエンドのみ

```bash
npm ci
npm run dev
```

Viteは既定で`/backend-api`を`http://localhost:5000`へproxyします。別の開発APIを使う場合は`VITE_API_TARGET`を設定してください。APIを起動しない場合もフロントエンド自体は開けますが、検索・推薦などbackend依存機能は利用できません。

曲調マップの画面だけを軽量に確認する場合は、backendやDockerを起動せず`npm run dev`を実行し、既定設定なら`http://localhost:5173/diva-player/sound-map?demo=1&seedSongId=123`を開きます。`demo=1`は開発サーバーでのみ有効な固定fixtureで、API・PostgreSQL・Qdrantへ接続しません。`VITE_BASE_PATH`を変更している場合は、その値をURLの`/diva-player/`部分へ使います。実データの座標とAPI連携を確認するときだけ、下記のbackend起動と`diva-data-pipeline/ml_pipeline/build_sound_map.py`を使います。

読み取り専用の実データpilotを確認する場合は、`diva-data-pipeline/ml_pipeline/export_sound_map_pilot.py`の出力を`public/.local/sound-map-pilot.json`へ置き、`http://localhost:5173/diva-player/sound-map?pilot=1&seedSongId=<defaultSeedSongId>`を開きます。`.local`以下はGitから無視され、`pilot=1`も開発サーバーでのみ有効です。画面は実際の音響ベクトル・曲名・アーティスト名を使いますが、再生・保存・詳細ボタンはbackend未接続のため無効になります。

### 開発環境（フロント + backend 一括起動）

backend（PostgreSQL、Qdrant、ASP.NET Core API A/B、HAProxy gateway、Web）をDocker Composeで起動し、続けてVite開発サーバーを起動できます。新規環境では`backend/.env.example`を`backend/.env`へコピーし、必須項目をローカル専用の値で設定してください。既存の`backend/.env`がある場合は上書きせず、内容を退避・確認して不足する現行キーだけをmergeします。秘密値をcommitしたり、本番値を開発環境へ流用したりしないでください。

ローカルのAPI build／testには.NET SDK 10.0.404が必要です。repositoryの`global.json`はこのSDKをexact指定し、feature bandの自動roll-forwardを許可しません。productionとtestのNuGet graphはそれぞれの`packages.lock.json`へ固定されるため、依存更新時以外は`dotnet restore diva-player.sln --locked-mode`を使用してください。

`DIVA_API_DB_USER`には、対象PostgreSQLへ事前作成済みのversion付きLOGIN（`diva_api_login_<version>`形式）を指定します。このLOGINは非特権の`diva_api_runtime` roleだけに所属し、`DIVA_API_DB_PASSWORD`と一致している必要があります。migration `0018_runtime_database_roles.sql`はNOLOGINの権限roleを定義しますが、LOGINやpasswordは作成しません。API LOGINへschema ownershipや管理者権限を与えないでください。

新規DBの初回bootstrapは、repository rootから次の順で実行します。role作成helperはBashを使うため、WindowsではWSLまたはGit Bashから実行してください。

1. `backend/.env`の`DIVA_API_DB_USER`を未使用の`diva_api_login_<version>`、`DIVA_API_DB_PASSWORD`を24文字以上のローカル専用secretにします。`DIVA_API_DB_PASSWORD`と同じAPI用secret、およびそれとは別のpipeline用secretを、それぞれ24文字以上としてrepository外の別々のowner-only fileへ1行で保存します。
2. PostgreSQLを起動し、migration 0018まで適用します。

   ```bash
   docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --wait postgres
   docker compose --env-file backend/.env -f backend/docker-compose.yml run --rm migrate
   ```

3. API用secret fileの内容が`backend/.env`の`DIVA_API_DB_PASSWORD`と一致することを確認し、両runtime LOGINを作成します。`/absolute/path/to/postgres-*-password`はrepository外の実在する絶対pathへ置き、POSIXでは`chmod 600`にしてください。pipeline LOGINも作るのは、このhelperがAPI／pipeline両方の最小権限契約を同一transactionで検証するためです。

   ```bash
   DIVA_DB_ADMIN_USER=vocadb \
   DIVA_DB_API_LOGIN_ROLE=diva_api_login_local_v1 \
   DIVA_DB_PIPELINE_LOGIN_ROLE=diva_pipeline_login_local_v1 \
   DIVA_DB_API_PASSWORD_FILE=/absolute/path/to/postgres-api-password \
   DIVA_DB_PIPELINE_PASSWORD_FILE=/absolute/path/to/postgres-pipeline-password \
   bash scripts/provision-sbc-db-roles.sh create
   ```

`DIVA_DB_API_LOGIN_ROLE`は`backend/.env`の`DIVA_API_DB_USER`とexact一致させます。`DIVA_DB_ADMIN_USER`を`backend/.env`で変更した場合も、上の値を一致させます。role名は再利用せず、やり直す場合は新しいversion suffixを使ってください。helperは既存roleのpassword上書きを拒否します。ここまで成功したら、次の実コマンドでbackendとViteを起動できます。

```bash
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --build
npm run dev
```

下記の簡易scriptは、現状`backend/.env`を明示的に渡さないため、同じ必須値を呼出元processの環境変数へ安全に設定済みの場合だけ使用します。通常は上の`--env-file`付きコマンドを使ってください。

- Windows (PowerShell):

```powershell
npm run dev:all:ps1
```

- POSIX (Linux/macOS / WSL):

```bash
npm run dev:all:sh
```

これらは`backend/docker-compose.yml`を使ってbackendを`docker compose up -d --build`で起動し、その後`npm run dev`でViteを起動します。必須値がprocess環境にない、またはruntime LOGINが未作成の場合、backend起動は失敗します。

### Database migrationの整合性

`backend/database/migrations/migration-manifest.tsv`は、migration ID、実行mode、改行をLFへ正規化したSQL本文のSHA-256を固定します。適用済みSQLを編集せず、migrationを追加するときは連番の新しいSQLとmanifest entryを同じcommitへ含め、`npm run test:migration-runner`を実行してください。manifestにないSQL、checksum変更、古いcheckoutから見えない適用済みmigration、同時runnerはすべてDB変更前に拒否されます。

runnerは全体をPostgreSQL advisory lockで直列化します。transaction互換migrationはSQLと`schema_migrations`記録を同一transactionでcommitし、`CREATE INDEX CONCURRENTLY`などの非transactional migrationは`schema_migration_attempts`へ開始証跡を永続化してから実行します。非transactional実行が中断した場合、次回実行は自動retryしません。partial objectとattempt IDを保ったまま運用手順に従って調査し、確認済みattemptを`abandoned`として終了させてから再実行します。


## ビルド

```bash
npm run build
npm run test:api
npm run preview
```

## GitHub Actions実行環境

通常のworkflow jobは`ubuntu-24.04`、SBC Web imageのARM buildだけは`ubuntu-24.04-arm`を指定し、`ubuntu-latest`のOS世代がGitHub側の切替だけで変わることを避けます。GitHubは同じOS世代のrunner image内のツールを更新するため、これはOS世代の固定であり、runner image contents全体の固定ではありません。実行環境の世代を変更するときは、変更後のworkflow・テスト・配備後health checkが成功することを確認します。

## Cloudflare Pagesリリース

`main`のGitHub Actionsはpush差分をdocs／tests／web／fullへ分類します。docsは分類検査だけ、testsはWeb検証を行い公開しません。release対象のweb／fullでCloudflare projectをread-onlyでinspectし、preview／productionに実際に保存されているcompatibility date／flagsとbinding metadataを検証します。通常のtest／E2Eに成功した後でCloudflare用の`dist`を1回だけbuildし、`functions`もその実測compatibility設定を明示してWranglerで再現可能なminify済み`dist/_worker.js`へ1回だけcompileします。その配備可能な`dist`全体をSHA-256 file manifest付きの単一release artifactへ固定します。配備jobはこのartifactを再build／再bundleせず、download後とproduction upload直前にcommit、compatibility設定、全file hashを検証します。backend・共有依存・運用script・未知の差分や手動実行はfullで検証します。

releaseは次の順序で進みます。

1. upload前の`release-candidate` preview deployment ID群を取得してbaselineへ封印し、non-production branchへ固定artifactをdirect uploadします。Cloudflare APIから、baselineに存在しないrun固有のimmutable deployment URLを解決し、commit／artifact hash／GitHub run ID／run attemptを含む完全一致metadataを照合します。同じcommitとpayloadのworkflow rerunでも過去previewを選びません。branch aliasは毎回同じものを更新し、runごとのaliasを増やしません。
2. preview URLの`/`、`/backend-api/api/ready`、`/backend-api/api/health`、origin headers、およびNico autoplay smokeを確認します。
3. 現在のproduction deployment IDを取得し、production URLでも同じhealth／smokeを通過したことと、確認中にdeployment IDが変化していないことを確認してlast-known-goodとして封印します。
4. previewと同じmanifest検証済みpayloadを`main`へdirect uploadし、Cloudflare deployment metadata、公開health／smokeを再確認します。production検証に失敗した場合だけ、Cloudflare公式rollback APIを1回だけ呼び、封印済みproduction deploymentへ戻ったことと公開health／smokeを再確認したうえでworkflow自体は失敗として残します。

Cloudflare Pagesはpreview deploymentそのものをproductionへ昇格できず、previewはrollback先にもできません。そのためこのworkflowの「同じartifact」は、同一のmanifest検証済みupload payloadをpreviewとproductionへ再uploadすることを意味します。未検証のbranch buildや、APIに存在しないpromotion操作は使いません。

このrelease gateには、Cloudflare／GitHub側で次の設定が必要です。workflowは設定差異を検出するとproduction変更前に停止します。

- GitHub repository secretsの`CLOUDFLARE_API_TOKEN`と`CLOUDFLARE_ACCOUNT_ID`。tokenには対象projectのPages Write権限が必要です。
- Pages project `diva-player`のproduction branchは`main`とし、Git連携のautomatic production branch deploymentsを無効化します。productionを更新する経路をこのGitHub Actionsだけに限定するためです。
- Pagesのpreview／productionで「常に最新のcompatibility date」を無効化し、compatibility dateとcompatibility flagsを両環境で同一にします。日付はrepositoryに固定せず、各releaseのpreflightでCloudflareの実設定を読み取り、その値をworker build provenanceへ封印します。同じ`TUNNEL_CONFIG` KV namespaceを両環境へbindし、env varの名前集合、型、plain text値も両環境で完全一致させます。previewだけのenv varによる挙動差は許可しません。`PAGES_PROXY_KEY`、`TUNNEL_SYNC_TOKEN`、`TUNNEL_ORIGIN_PROOF_KEY`は常に両環境でencrypted `secret_text`必須です。`CF_ACCESS_CLIENT_SECRET`は12/13に外したnamed originの名残で、今は読まれません。残っているうちは両環境でencrypted `secret_text`であることを求めます。違反時はpreview upload前に停止します。

初回だけ、Cloudflare dashboardのWorkers & Pages > `diva-player` > Settings > Variables and Secrets／Bindingsでpreview環境を設定します。`TUNNEL_CONFIG`にはproductionと同じKV namespace IDを選び、常時必須の3 secretはそれぞれ正規の保管元からpreviewへ直接encrypted secretとして入力してください。APIへはQuick Tunnelだけでつなぎます。Cloudflare Accessの3項目は要りません。Cloudflare APIから既存のproduction secret値を安全に読み戻せないため、workflowはsecret値のcopyや表示を行いません。正規値を取得できない場合は、対応するorigin／client、Pages production、Pages previewを同じ新しい値へ計画的にrotateする必要があります。これは新しいGitHub secretを必要とせず、設定が揃うまでworkflowはpreview uploadより前に安全停止します。

設定metadataだけを手元で確認する場合は、既存の`CLOUDFLARE_API_TOKEN`／`CLOUDFLARE_ACCOUNT_ID`をprocess環境に読み込んだ状態で次を実行します。このcommandはprojectをGETして日付、flags、binding名／型／ID、canonical deploymentだけを検査し、secret値を出力しません。

```bash
node scripts/cloudflare-pages-release.mjs inspect-project --project diva-player
```

release artifactはGitHub Actionsに30日保存され、manifestの`gitCommit`、compatibility date／flags、compiled worker SHA-256、file別SHA-256、payload SHA-256、およびCloudflare deploymentのartifact hash／GitHub run ID／attempt metadataで追跡できます。

## ディレクトリ構成

```
src/               # React SPA
├── api/           # VocaDB／backend API通信
├── components/    # 再利用可能なUIコンポーネント
├── hooks/         # カスタムフック
├── pages/         # ページコンポーネント
├── stores/        # Zustandストア
├── types/         # TypeScript型定義
└── utils/         # ユーティリティ関数
backend/           # ASP.NET Core API、PostgreSQL migration、Compose、HAProxy
functions/         # Cloudflare Pages Functions（API proxy／Tunnel同期）
scripts/           # 開発起動、検証、rolling配備、runtime監視
```

## ドキュメント

セットアップと公開仕様はこのREADMEを参照してください。稼働状況、内部仕様、運用手順、ロードマップは、privateの
`diva-data-pipeline/docs/diva-player/ACTIVE`を正本とします。このリポジトリには重複する`docs/`を置きません。

## 音響解析と第三者ライセンス

非公開pipelineの音響解析は、元音源・波形・スペクトログラム・音声断片を公開APIやこのリポジトリへ保存せず、BPM、キー、低次元の数値、楽器候補、15秒サビ候補だけを派生値として扱います。歌詞本文も非公開PostgreSQLの逆引き検索だけに使い、検索・詳細・batch APIでは返しません。

- [YAMNet / TensorFlow Models](https://github.com/tensorflow/models/tree/master/research/audioset/yamnet): Apache License 2.0
- [librosa](https://github.com/librosa/librosa/blob/main/LICENSE.md): ISC License
- [AudioSet](https://research.google.com/audioset/download.html): datasetはCC BY 4.0、ontologyはCC BY-SA 4.0
- [OpenMIC-2018 v1.0.0](https://doi.org/10.5281/zenodo.1432913): CC BY 4.0。Humphrey, Durand, McFee, “OpenMIC-2018: An Open Dataset for Multiple Instrument Recognition,” ISMIR 2018

`src/config/audioInstruments.ts`の楽器分類語彙はAudioSet ontologyを基にした日本語対応表を含み、CC BY-SA 4.0として扱います。楽器推定の正解データ評価にはOpenMIC公式train／test partitionを分離して使い、未評価labelをnegativeとして扱いません。解析対象音源の権利や取得元サービスの利用条件は、これらソフトウェア／データライセンスとは別に確認が必要です。

