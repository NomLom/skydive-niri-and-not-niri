# Skydive protocol and drawing implementation notes

These notes cover the arm64 macOS executable `Skydive.app/Contents/MacOS/Skydive`, build `26.1217.1002610` (SHA-256 `c879ad275dd42ac5b51829d4ad0408dcc3ef4e06bcd6af3d55c6af9bab18f4aa`). All addresses are virtual addresses in this binary. The findings come from static analysis of Swift type information, constants, and branches. The analysis used no traffic captures from the live service.

## Findings from the binary

| Area | Evidence | Behavior |
| --- | --- | --- |
| Capabilities advertised at connection time | `0x100b5e1d0`, `0x100b5e4c0`, and arrays starting at `0x100fbd998` | `computer.timing.client_action_freshness` is a boolean. The drawing extensions are `canvas`, `canvas.list`, `ink`, and `annotations.clear`. The preview name is `label_text`. |
| Action freshness | `0x100b6dc30`, `0x10026cc40`, `0x10042c8ec`, `0x1003623e0` | Updates can include `input_video_capture_ntp_ms`. The client filters out old frames, checks timestamps against earlier frames, and offsets a comparison threshold by 50 ms. An invalid context yields `skipped` with the code `stale_context`. |
| Commands and drawing | Near `0x100b6aad0`, `0x100b6deb4`, `0x100b6e004`, and `0x100e8aac0` | The command ID links `begin`, `delta`, `ready`, and `cancelled` updates. The `points` field for ink is an array of strings. A label's `preview` includes `at` and `style`. Shape dimensions are in image pixels. The `angle` field specifies the mouse pointer's orientation in degrees (±360°). |
| Results and cancellation | `0x1002697d8`, `0x10026e35c`, `0x100366740`, `0x100366910` | `computer.command.results` includes `results` and `held_modifiers`. Canceling a running confirmation yields `interrupted` with the code `review_cancelled`. Creating a canvas returns no output. Listing more than 32 canvases fails with `too_many_canvases`. |
| Command timing | `0x100269a5c`, `0x100a394c4`, `0x100a39598` | A successful command's `timestamp` and a `computer.wait` deadline use the same monotonic clock in seconds. For a half-second wait after a result, send its timestamp plus 0.5. The duration in `computer.sleep.ms` remains in milliseconds. |
| DataChannel | `0x100b9a720`, `0x100b998a8`, `0x100bb2d94`, `0x100bb30c8` | The client passes the receive buffer's `data` to the event decoder. Events are limited to 64 KiB. Some send paths set the binary flag and others leave it unset. |
| History page requests | `0x100b54f3c`, `0x10036f660`, `0x10036fb78` | A request for page 0 with `stream = gzip-binary-v1` starts a stream. A loop advances the index through subsequent pages. |
| Archive order | `0x10044ba6c`, `0x10044be18`, `0x10044d028`, `0x10044e5e4` | Deferred tasks come first, followed by files grouped by owning task, then history items sorted by `created DESC, id ASC`. The usual page limit is 256 KiB, including array brackets and commas. If the first record exceeds the limit, it gets a page of its own. |
| History sequence numbers and conflicts | `0x10044acf8`, `0x10044ae20`, `0x100e75fa1`, `HistorySession` | The client finds the highest six-digit suffix among IDs matching `sessionN/window0/itemNNNNNN` in the current session. It checks file updates against the existing revision. |
| Chunked transfers | `0x10044b7dc`, `0x100b5537c` | The client compresses each page's JSON array with gzip, then splits it into chunks. Each binary chunk starts with the header shown below. |

All integers are big-endian. Each chunk can carry up to 32 KiB of payload.

| Byte offsets | Data |
| --- | --- |
| 0–7 | `origin_revision` (UInt64) |
| 8–15 | `page_index` (UInt64) |
| 16–19 | `chunk_index` (UInt32) |
| 20–23 | `chunk_count` (UInt32) |
| 24 onward | Part of the gzip stream for this page |

A standard page response is a `memory.history.page` JSON event carrying a Base64-encoded chunk of uncompressed data. The client validates both incoming text and byte sequences as UTF-8 JSON events. The analysis found no code path that decompresses arbitrary incoming binary data.

## Acknowledgments and command ordering

- On `session.created`, the client checks the event against the session ID from the HTTPS response, the requested revision, and all six fields of the `history` object it sent. Only then does it commit the history update to SQLite. The restore plan determines the remaining item count and the last item sequence number (`0x100b66a90`, `0x100b4f9d4`).
- Text submissions use the same value for `event_id` and `submission_id`. The client also uses `client_event_id` to track acknowledgments for confirmation results, unsuccessful commands, and successful commands that return output. It skips commands that arrive while it awaits acknowledgment of user input or a confirmation result. Once the server acknowledges user input, the client invalidates all earlier frames (`0x100269dd0`, `0x10026d660`, `0x10026dc6c`).
- A rejection identifies the affected event in `error.client_event_id` (`0x100b6d820`–`0x100b6d86c`). This releases the corresponding pending input. An unrelated event ID leaves the current submission pending.
- Batch sequence numbers start at 1 and increase by one. Gaps, duplicates, and commands received during an incomplete state update are protocol errors. Command names must start with `computer.` (`0x100343e94`, `0x10026d38c`, `0x100353d1c`, `0x100b6f138`).
- Release all keys before typing text. A held key cannot be tapped again. Symbolic shortcuts and confirmation prompts also require all mouse buttons to be up (`0x100a7a8e8`, `0x100a7a984`, `0x100a7b4f4`, `0x100a7a09c`).
- `computer.confirm` requires an `action`, an `at` coordinate pair and a positive `ms` duration of at most 10,000 (`0x100b70148`–`0x100b710dc`). The next click without coordinates uses the point shown during the completed review. Canceling a queued review stops dependent commands in the order they became ready, even when an earlier preview arrived first.
- `computer.canvas` requires a nonempty `canvas_id` string without whitespace, plus `origin` and `size` as pairs of integers. The title is optional (`0x100b6ffec`, `0x100b6e3e0`, `0x100b70c68`, `0x100b70f78`, `0x100b71040`).
- `computer.drag` holds the mouse button down across `computer.move` commands until `computer.release` releases it (`0x100b6f664`). While the button is down, the client uses the difference between successive cursor positions to move the pointer. The client also accepts the older drag format with an explicit endpoint.
- Commands to switch, dismiss, or finish a task identify it by `task_id`. The client uses `submission_id` to look up the local task number. If the mapping is unknown, the client does not mark another task as complete. `computer.hangup` checks frame freshness. On success, it stops further commands and media streams and closes the connection.

## Saving and restoring history

- After at least eight hours of inactivity, the client assigns a new session number and ID and carries over synchronized data (`0x100451538`). If a legacy database lacks an activity timestamp, the client resumes the saved session by default on the first connection only. The `/new` command explicitly offers an empty history.
- Each mutation carries `update_id`, `base_revision`, `next_task_id` and four arrays, even when empty (`upsert_tasks`, `delete_task_ids`, `upsert_files`, `delete_file_ids`). Item arrays are optional. The native task, file and mutation decoders are at `0x100b7c04c`, `0x100b7c644` and `0x100b7ca34`.
- SQLite stores a digest of the latest mutation for retry checks. The Linux client sorts JSON object keys before hashing and preserves array order. On confirmation it replaces the legacy second copy of the mutation with its digest. This local digest does not travel over the channel.
- On confirmation, the Linux client assigns a new `writer_epoch` to the account. This prevents a previously opened session from overwriting cleanup at the same revision. Archive pages and attachment reads also check ownership. The native schema includes a writer epoch and process ownership checks. Linux uses the epoch alone.
- The restore plan excludes expired items that no file references. Conversation text also has a 30-day retention period. The client applies these changes to the database when it confirms the connection. The full set of conditions that trigger cleanup on macOS remains unverified (`0x100455c3c`, `0x1004575c0`).
- New history items require finite timestamps with `created <= expires_at` and distinct positive IDs in `task_ids`. Only `user_text` carries plaintext. An `observation` can omit its sealed body and include up to one JPEG and one WAV attachment. All other kinds require nonempty `ciphertext` (`0x100b4d460`, `0x100b4d9a4`–`0x100b4dbec`).
- Each attachment ID is the lowercase SHA-256 digest of the transferred bytes. The client verifies the size and digest before committing or returning the bytes (`0x100b4c4e4`, `0x100b54ed8`, `0x100454b64`). An observation, image header or system prompt requires a citing file. Removing the last citation removes that item and its attachments from live state (`0x100457f48`, `0x100455c3c`, `0x10045a094`).
- To fetch an attachment, the client requires a reference in the updated file's `referenced_item_ids`. To send it back, the client requires the same reference in the snapshot from the start of the session. It rejects archive read requests that include `update_id` (`0x100454410`, `0x1004547a8`, `0x10036f5e8`). File and history item revisions must increase with each update. Deleting a task also deletes its files.
- The client rejects a live mutation if tasks and files plus the snapshot envelope with an empty `items` array exceed 7 MiB (`0x100466f98`, `0x10046885c`, `0x100468ad0`). Larger snapshots already on disk can still use deferred file groups, then deferred inactive tasks. The client fills the remaining space with history items, newest first. The `wire_bytes` value sums individual JSON row sizes. Array delimiters count toward snapshot and page limits. The remaining item count excludes items already sent. The client rejects requests that skip over unsent pages. Transfers time out after 30 seconds of inactivity.
- If an `invalid_session` error at startup indicates that the server does not support the deferred tasks field, the client retries without deferring tasks. If the server does not support the last item sequence number, the client omits that field (`0x100345854`, `0x100345bd4`). The client retries only when it recognizes the error message and the offer contains the corresponding field. If the tasks and files still do not fit, the client uses a checkpoint. The Linux implementation determines what to defer and which size limits to apply.

## Linux implementation and compatibility limits

- In `desktop.ts`, `FrameContext` accepts reference timestamps from the start of capture through the handoff to the RTP sender, with a 50 ms tolerance at each end. The local limits are 64 frames and a maximum frame age of five seconds. User input invalidates both earlier frames and any frame being captured. Once earlier frames have been invalidated, the client also skips commands without timestamps. The macOS client has a branch that compares capture timestamps directly. The difference between werift's time estimates and the live server's estimates has not been measured.
- As soon as a cancellation arrives, the client signals the `AbortController` to interrupt waits, confirmation prompts, input processes, and drawing. Canceling a confirmation also cancels commands that arrived in other batches while the prompt was open. The UI types 16 characters at a time. Keystrokes already delivered remain in effect after an interruption. The client sends text to the desktop only from the finalized command, ignoring partial input strings.
- `drawing.ts` validates drawing commands and renders them to a Cairo layer before responding. Canvases appear as regions of the existing Wayland overlay. Clearing the overlay closes its canvases. The Linux client remembers the last 32 closed IDs and includes them in the list limit. The macOS client uses separate windows and glass effects, and its selection hit testing differs from the Linux client's. The client interprets signed ink coordinates as offsets from the previous position. Drawings with a specified speed take at most five seconds. A scene is limited to 1 MiB and 1,024 shapes, with up to 8,192 points per path.
- `CaptureBackend`, `InputBackend`, `OverlayBackend`, and the optional `ActivityMonitor` can each be replaced independently. Only the existing niri configuration is currently supported. The client does not implement a dedicated seat or monitor physical input.

## Reproducing the checks

Run `bun run typecheck`, `bun run build:ui`, `bun run build:overlay`, and `bun run test:ui` in order. Then run `bun test protocol.test.ts desktop.test.ts history-sync.test.ts session.test.ts` to check the protocol, mock input, and SQLite behavior. Run `bun test loopback.test.ts` where local UDP sockets are available. None of these checks use a live account, a microphone, or actual screen capture.
