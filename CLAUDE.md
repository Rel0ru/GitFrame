# GitFrame

On-device video frame extractor for a phone browser, served by a Cloudflare
Worker as static assets. Live at <https://gitframe.reloru.workers.dev>.

## Checks

Run all of these before pushing; CI runs the same ones.

```bash
npm run lint
npm run typecheck
npm run coverage   # vitest with thresholds: 90% lines/statements/functions, 85% branches
npm run build
```

## Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`: lint, typecheck, tests,
build, then `wrangler deploy`. `GET /healthz` returns `{"ok":true}` on the live
Worker.

When Actions can't run (jobs fail with "The job was not started because your
account is locked due to a billing issue"), nothing reaches CI or CodeQL:

1. Run the checks above locally on the PR head.
2. Merge with `gh api -X PUT repos/reloru/GitFrame/pulls/<n>/merge -f
   merge_method=squash`. If the ruleset requires CodeQL results again,
   `reloru` is on its bypass list, so this still goes through.
3. From a clean checkout of the merged `main`: `npm ci && npm run deploy`, with
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the environment.
4. Check `/healthz`, and that the live `/app.js` matches `dist/client/app.js`.

## Conventions

- Nothing is uploaded and nothing is stored: no network calls from the page, no
  localStorage / IndexedDB / cookies / service worker, every response
  `Cache-Control: no-store`. The CSP in `worker/index.ts` enforces the first
  part. Do not add persistence or third-party requests.
- Phone-first: every tap target is at least 48px, inputs are 16px or larger,
  nothing scrolls sideways.
- `src/lib/` is pure logic with no DOM. `src/app/extractor.ts` takes every
  browser API through a narrow interface and `src/app/ui.ts` takes its
  capabilities by injection, so both run under test without a real decoder.
- `test/ui.test.ts` mounts the real `src/index.html`; an element id must change
  in the markup and in `ui.ts` together.
- Times handed to the video are frame centres, not frame boundaries. Stepping,
  the ±3/±6-frame skips and batch plans all go through a `FrameTimeline` (`src/lib/time.ts`):
  the file's own frame times from `readFrameTiming` (stts + ctts + edit list)
  when the rate came from the file, else an even 1/fps grid. When a clip's edit
  list starts part-way into a frame, Safari shows that cut frame and Chromium
  (via FFmpeg) drops it and shifts the rest; `readFrameTiming` returns both
  layouts (`trimmed`), and `ui.ts` switches only when a
  `requestVideoFrameCallback` time matches the trimmed layout exactly and the
  file's doesn't. Any other reported time is no evidence: never fall back to
  the grid on a mismatch (on iPhone that replaced correct times with wrong ones).
- A video is identified by byte size and file name (`videoKeyFor`), never by
  `lastModified`: Safari re-reads it on every access and can return the
  current time, which split one video's frames into several gallery groups.
  The gallery groups frames by video, videos in pick order (`rankVideos`),
  with a name row per video when there is more than one; sharpest-first sorts
  within a video.
- `html, body` use `overflow-x: clip`, not `hidden`: `hidden` makes body a
  scroll container that never scrolls, and the gallery's sticky Delete /
  Download bar (`#gallery-bar`) would stop sticking.
- Duplicates are the same frame (`frameTime`), not the same playhead, at any
  output settings. The gallery never holds two copies of a frame: Grab on a
  grabbed frame moves to the next frame (last → first), batch runs skip them.
  Grab waits for a seek in progress to land first (`pictureSettled`).
- A range's end includes the frame on show at it, unless the end sits exactly
  on a frame boundary (`framesInRange`, `indexBefore`).
- What the user reads is a frame's start time (`frameTimeAt`, `Frame.frameTime`):
  the clock, range labels, gallery, toasts and file names. `Frame.time` is the
  mid-frame playhead, used only to seek back to it and to spot duplicates.
- A step that would land on the frame already on screen does not seek
  (`stepTo`): Chrome jumps to the clip's end and fires `ended` when sent into
  the last frame again.
- iOS Safari stops painting a paused video while the page is in the
  background: back in front, seeks don't change the picture and captures are
  black until it plays. `wake()` in `ui.ts` runs a muted play-and-pause on
  return (or on the next tap where Safari refuses, e.g. Low Power Mode), and
  batch runs wait for it (`wakeForRun`). Call `wake()` synchronously inside a
  tap handler, before any await, or Safari won't count the tap.
- Step buttons step on `pointerdown` and repeat while held (`holdToRepeat`); the
  click that follows a press is ignored unless the press didn't step (asleep:
  only a click may play, which `wake()` needs). Deletes go through
  `store.take` and an undo bar; their object URLs are revoked only when the
  undo window ends (`finishUndo`).
- Exports are sized for an iPhone's page memory limit (reported at 1.5–2 GB).
  WebKit's `navigator.share` loads every file at once and peaks at about 5× their
  size, so `shareParts` (`src/lib/share.ts`) splits an export over
  `MAX_SHARE_BYTES` and the save sheet (`#save-sheet`) shares one part per tap.
  The share promise settles only when iOS has finished with the files, minutes
  later for Save to Files, so `share` in `ui.ts` runs outside `track` and the
  sheet shows the wait. The browser refuses a second share meanwhile.
  `ZipWriter` reads each frame once for its CRC, frees the buffer, and builds the
  archive from the frames' own blobs.
- The viewer swaps in a decoded `<img>` rather than changing the `src` of the one
  on show, which blanks it (`preparePicture`, `renderPicture`); the id
  `viewer-img` moves to whichever image is on the page. Neighbours are decoded
  ahead up to `PRELOAD_MAX_PIXELS`.
- WebKit can be measured here: `gir1.2-webkit2-4.1` with `/usr/bin/python3.12`
  under `xvfb-run`, with the `WebShare` and `WebShareFileAPI` features switched
  on. It has no share sheet, so the promise doesn't settle, but it loads the files.
- Double-tap zoom is off: `touch-action: manipulation` on `html, body`, plus a
  `touchend` guard in `ui.ts` (`TapTracker`, `src/lib/taps.ts`) that cancels a
  quick second tap and re-sends its click with `detail: 1`, so `holdToRepeat`
  ignores it after a press that stepped. Text fields and sliders keep their
  touches. Pinch-zoom stays on unless the user turns on the view lock
  (`#view-lock`): it puts `is-view-locked` on `html` (not `body.is-locked`,
  which the frame viewer owns) and cancels drags (except on sliders), pinches
  and ctrl-wheel. A document listener that cancels needs `{ passive: false }`.
- Wide (P3) colour is the default where `supportsWideColour` says the browser
  can draw it; elsewhere `settings.colour` is set to `srgb` at start.
- Behaviour on iOS Safari cannot be tested here. Chromium via Playwright is the
  nearest check; say so when a change depends on Safari specifics.
