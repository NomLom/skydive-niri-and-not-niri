# Skydive の通信と描画の実装メモ

調査対象は macOS 版 `Skydive.app/Contents/MacOS/Skydive` の arm64 実行ファイル。ビルドは `26.1217.1002610`、SHA-256 は `c879ad275dd42ac5b51829d4ad0408dcc3ef4e06bcd6af3d55c6af9bab18f4aa`。アドレスはこのバイナリの仮想アドレスを示す。Swift の型情報、定数、分岐を静的に調べた。実サービスとの通信記録は使用していない。

## バイナリから確認した内容

| 対象 | 根拠 | 挙動 |
| --- | --- | --- |
| 接続時の能力通知 | `0x100b5e1d0`、`0x100b5e4c0`、`0x100fbd998` 以降の配列 | `computer.timing.client_action_freshness` は真偽値。描画の拡張名は `canvas`、`canvas.list`、`ink`、`annotations.clear`。プレビュー名は `label_text`。 |
| 操作の鮮度 | `0x100b6dc30`、`0x10026cc40`、`0x10042c8ec`、`0x1003623e0` | 更新には任意の `input_video_capture_ntp_ms` がある。古い画像の除外、過去の画像の時刻との照合、境界を50ミリ秒ずらす比較がある。無効な文脈の結果は `skipped` と `stale_context`。 |
| コマンドと描画 | `0x100b6aad0`、`0x100b6deb4`、`0x100b6e004`、`0x100e8aac0` 付近 | `begin`、`delta`、`ready`、`cancelled` をコマンドIDで関連付ける。インクの `points` は文字列配列で、ラベルの `preview` に `at` と `style` がある。図形の寸法は画像のピクセル単位。`angle` はマウスの向きで範囲は ±360 度。 |
| 結果とキャンセル | `0x1002697d8`、`0x10026e35c`、`0x1003667a4` | `computer.command.results` に `results`、`held_modifiers`。成功時に単調時計のミリ秒値を返す経路がある。確認取り消しは `interrupted` と `review_cancelled`。キャンバスは最大32件。 |
| DataChannel | `0x100b9a720`、`0x100b998a8`、`0x100bb2d94`、`0x100bb30c8` | 受信バッファの `data` をイベントのデコーダへ渡す。イベント上限は64 KiB。送信時はバイナリフラグを立てる経路と立てない経路がある。 |
| 履歴のページ要求 | `0x100b54f3c`、`0x10036f660`、`0x10036fb78` | ページ0かつ `stream = gzip-binary-v1` でストリームを開始する。後続ページへインデックスを進めるループがある。 |
| アーカイブの順序 | `0x10044ba6c`、`0x10044be18`、`0x10044d028`、`0x10044e5e4` | 保留したタスク、所有タスクごとのファイル、履歴項目の順。履歴項目は `created DESC, id ASC`。通常256 KiB。配列の括弧とカンマを計上し、最初のレコードが大きければ単独で収める。 |
| 履歴番号と競合 | `0x10044acf8`、`0x10044ae20`、`0x100e75fa1`、`HistorySession` | 現セッションの `sessionN/window0/itemNNNNNN` から末尾6桁の最大値を調べる。ファイルの更新では既存リビジョンと比較する。 |
| 分割転送 | `0x10044b7dc`、`0x100b5537c` | ページごとにJSON配列をgzip圧縮して分割する。バイナリの各断片には下表のヘッダーを付ける。 |

各整数はビッグエンディアン。ペイロードの上限は32 KiB。

| バイト位置 | データ |
| --- | --- |
| 0–7 | `origin_revision`、UInt64 |
| 8–15 | `page_index`、UInt64 |
| 16–19 | `chunk_index`、UInt32 |
| 20–23 | `chunk_count`、UInt32 |
| 24以降 | 同一ページのgzipストリームの一部 |

通常のページ応答は `memory.history.page` のJSONで、非圧縮の断片をBase64にする。受信はテキストとバイト列のどちらもUTF-8のJSONイベントとして検証する。受信した任意のバイナリを展開する経路は確認できなかった。

## Linux 側の実装と互換性の限界

- `desktop.ts` の `FrameContext` は取得開始からRTP送信処理への引き渡しまでを参照時刻の候補とし、前後50ミリ秒の幅を持たせる。最大64枚、5秒以内の範囲はローカルの設定。ユーザーが入力すると過去の画像と取得中の画像を無効化する。過去の画像を失効させた後は、時刻のない操作も見送る。Mac側には取得時刻を直接照合する分岐がある。werift と実サーバーの時刻推定のずれは未測定。
- キャンセルは受信時に `AbortController` に伝え、待機、確認、入力プロセス、描画を中断する。確認中に別のバッチに入った操作も取り消す。UIの文字入力は16文字ずつで、中断時にすでに配送済みのキー操作は残る。未確定の入力文字列はデスクトップに送らず、確定した命令を使う。
- `drawing.ts` で描画を検証し、Cairoのレイヤーに反映してから応答する。キャンバスは既存のWaylandオーバーレイ内の領域として表示する。macOSの独立ウィンドウ、ガラス表現、選択の当たり判定とは差がある。符号付きのインク座標を直前の位置からの差分として解釈する。速度指定の描画は最長5秒。シーンは1 MiB、1024図形、1経路8192点まで。
- 復元時に7 MiBへ収まらない場合、ファイル群、次いでアクティブでないタスクを保留し、空きに新しい履歴項目から詰める。保留対象の選び方、`wire_bytes` の計算、チェックポイントへの切り替え条件はローカルの判断。全件が初期スナップショットに収まった場合でも、明示的なページ要求には開始時の履歴から応答する。転送の無通信タイムアウトは30秒。
- `CaptureBackend`、`InputBackend`、`OverlayBackend`、任意の `ActivityMonitor` を個別に差し替えられる。現状は既存のniri構成のみ。専用seatや物理入力の監視は実装していない。

## 再現方法

`bun run typecheck`、`bun run build:ui`、`bun run build:overlay`、`bun run test:ui` を実行する。続いて `bun test protocol.test.ts desktop.test.ts history-sync.test.ts` でプロトコル、モック入力、SQLiteを検証する。`bun test loopback.test.ts` はローカルUDPが使える環境で実行する。いずれも実アカウント、マイク、実画面を使わない。
