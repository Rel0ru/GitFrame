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

The tests need `ffmpeg`, 5.1 or later (`apt-get install -y ffmpeg`).

`overrides` in `package.json` lifts the `ws` that miniflare (part of Wrangler)
pins at 8.23.1 to the patched 8.23.4. It can go once `npm view miniflare
dependencies.ws` says 8.23.4 or later.

## Deploy

The repo is `Rel0ru/GitFrame`. Merging to `main` deploys: the push runs
`.github/workflows/deploy.yml` (lint, typecheck, tests, build, then
`wrangler deploy`). To confirm a deploy, wait for that run to succeed, then
check that the live `/app.js` matches `dist/client/app.js` built from the merged
`main`. `GET /healthz` says `{"ok":true}`, whatever the version.

Only if Actions can't run (in December 2026 jobs failed for a while with "account
is locked due to a billing issue"): run the checks locally on the PR head, merge
with `gh api -X PUT repos/Rel0ru/GitFrame/pulls/<n>/merge -f merge_method=squash`
(`reloru` can bypass a ruleset that wants CodeQL), and deploy as the README says.

## Looking inside a video from here

`.mcp.json` registers a local MCP server, `gitframe`, that hands frames back as
images: `clip_info`, `contact_sheet` (skim a clip in one image), `view_frames`
and `save_frames`. From a shell, `node src/cli/gitframe.ts help` has the same as
commands (`info`, `sheet`, `extract`). They need ffmpeg and no `npm install`.

- They read iPhone HEVC and whatever else ffmpeg does, with no 300-frame cap, and
  give standard sRGB colour. Frames that couldn't be decoded are under `failed`.
- Frame numbers, times, file names and `manifest.json` are the app's: both use
  `src/lib`. For a clip trimmed part-way into a frame the tool counts as ffmpeg
  and Chromium do; `--cut-frame counted` (`cutFrame` over MCP) counts as the
  iPhone does, one higher.
- For WebM and Matroska the app assumes 30 fps; the tool reads the real times.

## Driving GitFrame from a script

`window.gitframe` runs the same app the buttons do; its types, with every field
explained, are in `src/lib/script.ts`. From Playwright:

```js
await page.goto('https://gitframe.reloru.workers.dev/?format=jpeg&quality=85&maxEdge=720&colour=srgb');
await page.setInputFiles('#file-input', 'clip.mp4');
const clip = await page.evaluate(() => gitframe.ready()); // duration, size, fps, frameCount…
await page.evaluate(() => gitframe.setSettings({ mode: 'count', count: 12, start: 2, end: 8 }));
const { added } = await page.evaluate(() => gitframe.extract());
const { base64 } = await page.evaluate((id) => gitframe.getFrame(id), added[0].id);
```

- That link is the preset for frames an AI will read: sRGB, JPEG 85%, 720 px. A
  link can set `format`, `quality`, `maxEdge`, `colour`, `mode`, `interval` and
  `count`. A bad value in a link keeps its default, with a console warning;
  `setSettings` throws instead and changes nothing.
- `setSettings` also takes `fps`, `start` and `end` (`null` for the end of the
  clip), which belong to the loaded clip: loading another resets the range.
  Setting `fps` stops the app using the file's own frame times. `quality` is a
  whole percent, and `maxEdge` one of the sizes on screen (0 is full size).
- Always `await ready()` after loading a file. It waits for the frame rate and,
  for a clip trimmed part-way into a frame, for which frame layout this browser
  uses.
- `frameNumber` counts from 1, as the app's labels and file names do;
  `frameIndex` is the same from 0. Times are seconds, and `startTime` is the one
  in labels and file names.
- `cutFrame` in the clip's facts is only set for a clip trimmed part-way into a
  frame. `dropped` (Chromium) numbers every frame one lower than `counted`
  (Safari, so the iPhone) does.
- One run is at most 300 frames. Past that, `interval` and `count` runs are
  spread evenly and `extract` says `truncated`; `every-frame` pulls the range's
  end in instead, so check the `end` that `getSettings` returns.
- A frame already in the gallery is not captured again, even at other settings
  (`alreadyInGallery`): reload the page to start over.
- `contactSheet({ count, start, end, maxEdge })` resolves to one labelled JPEG of
  small frames (`base64`) and the `frames` on it, leaving the gallery alone. To
  extract one of them: `mode: 'count'`, `count: 1`, its `startTime` as `start`.
- `getFrame` returns the bytes as base64 because a Blob can't leave the page;
  `getBlob` is for code running in it.
- Every ZIP ends with a `manifest.json`: the same facts per file, and those of
  each clip. `#download-zip` makes a ZIP for two or more frames where there is no
  share sheet, as in headless Chromium on Linux. The share sheet gets the images
  alone, and one frame is saved as a plain image.
- Playwright's Chromium plays H.264 and VP9 but not HEVC, which iPhones record by
  default ("High Efficiency"): `ready` rejects, naming the codec, with or without
  sound in the clip. Use the command-line tool for those.

## Conventions

- A file with sound the browser can play and a picture it can't decode loads
  without an `error`, at 0×0. `ui.ts` rejects it at `loadeddata`, not at
  `loadedmetadata`, in case a browser reports the size late.
- The codec comes from the file itself (`readCodec`, `src/lib/codec.ts`), for
  MP4, MOV, WebM and Matroska. `rejectVideo` waits for it, so the message can
  name it.
- A file name is the video, the frame's number on screen and its time
  (`frameFileName`), with nothing in it about the export. The first video keeps
  its name and a second one with the same name gets `-2` (`savedAs` in `ui.ts`).
- Nothing is uploaded and nothing is stored: no network calls from the page, no
  localStorage / IndexedDB / cookies / service worker, every response
  `Cache-Control: no-store`. The CSP in `worker/index.ts` enforces the first
  part. Do not add persistence or third-party requests.
- Phone-first: every tap target is at least 48px, inputs are 16px or larger,
  nothing scrolls sideways.
- `src/cli/` runs under plain Node, which only strips types: imports name the
  `.ts` file, and syntax that needs compiling (enums, parameter properties) is a
  type error. It has no dependencies, so the MCP server starts in a fresh clone.
- The tool finds a frame by its timestamp, from the same table as the app's
  (`clip.ts`), not by counting what ffmpeg puts out, so a seek that lands wrong
  gives a missing frame rather than another one (`decode.ts`).
- `src/lib/sheet.ts` lays a contact sheet out, `src/app/sheet.ts` draws it on a
  canvas and `src/cli/sheet.ts` in memory, with letters of its own.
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
  layouts (`trimmed`). `settleLayout` finds out which one applies before the
  first capture, and `ui.ts` switches only when a
  `requestVideoFrameCallback` time matches the trimmed layout exactly and the
  file's doesn't. Any other reported time is no evidence: never fall back to
  the grid on a mismatch (on iPhone that replaced correct times with wrong ones).
- A video is identified by byte size and file name (`videoKeyFor`), never by
  `lastModified`: Safari re-reads it on every access and can return the
  current time, which split one video's frames into several gallery groups.
  The gallery groups frames by video, videos in pick order (`rankVideos`),
  with a name row per video when there is more than one.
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
