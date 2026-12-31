# GitFrame

Pull still frames out of a video, on your phone.

GitFrame is a mobile-first frame extractor that runs **entirely on your device**.
Pick a video, scrub to the moment you want, and save it as an image — or extract
a few hundred frames in one pass and download them as a ZIP.

## On-device by design

The video never leaves the phone. There is no upload, no account, and no
server-side processing — decoding and encoding happen in the browser via
`<video>` and `<canvas>`.

Nothing is stored, either:

- no `localStorage`, `sessionStorage`, `IndexedDB`, or cookies
- no service worker and no offline cache
- every response is served `Cache-Control: no-store`
- settings live in memory for the session and are gone when the tab closes

The Worker that serves the app has no storage bindings at all — it hands back
static files and a health check, and that is the whole of it. A
`connect-src 'self'` Content-Security-Policy means the page cannot phone home
even if it wanted to.

## Built for thumbs

The mobile requirements drove most of the design:

- **No tiny buttons.** Every control is at least 48px; primary actions are 60px.
  The range slider gets a 30px thumb instead of the ~12px native one, and number
  fields are paired with 56px steppers rather than the unusable native spinners.
- **No zoom surprises.** Pinch-zoom stays enabled for accessibility, but the
  layout never needs it: nothing overflows horizontally, and every input is 16px+
  so iOS Safari doesn't zoom the page when a field takes focus. Double-tapping
  never zooms, so quick taps on the step buttons only step. The padlock under
  the video locks the view: no scrolling and no zooming until it is tapped
  again (the scrubber still drags). Heights use `dvh`, so the browser's
  collapsing chrome can't clip the controls.
- **No hanging screens.** Extraction yields to the event loop between frames, so
  the UI keeps painting and **Stop** stays live throughout. Every seek has a
  deadline, so one undecodable frame can't wedge a run — it's recorded as skipped
  and the run continues. A frame that's already been captured is never lost to a
  later failure.

## Features

- Frame-accurate stepping: ±1 frame, and ±6 or ±3 frames on the outer buttons
  (6 by default; the choice holds when you switch videos, and sits with the
  frame rate under Frame stepping). Hold any of them to
  keep stepping, or swipe sideways on the video to step one frame. Tap the
  frame counter to type a frame number and go straight there. For MP4 and MOV
  files the steps follow the time the file records for every frame, so a
  variable-rate phone clip, a screen recording that holds still, or a video
  track that starts after its audio steps one real frame at a time. Other
  files, or a rate you type in, step every 1/fps. Every step and every batch
  capture lands on the centre of a frame, never on the boundary between two,
  so no frame is skipped or shown twice
- The clock shows when the frame on screen starts (frame 2 at 30 fps reads
  0:00.033), next to a frame counter, so the last frame reads "frame 300 / 300"
  even though it starts one frame before the clip's end time. A small green
  check beside the counter means that frame is already in the gallery. Grabbed
  frames are labelled by the same time, and the viewer shows each one's frame
  number
- A saved frame is named after its video, its frame number in the clip as the
  counter shows it, and its time: frame 376 of `Beach.mov` is
  `Beach_376_00h00m12s500.jpg` however many frames it is saved with
- Grab the current frame, or batch-extract every N seconds, N frames total, or
  every frame in a range
- No duplicates: Grab on a frame already in the gallery (at any output
  settings) moves on to the next frame instead, and from the last frame back
  to the first; batch runs leave out frames already grabbed
- PNG, JPG, or WebP output with a quality slider and longest-edge downscaling
- Wide (Display P3) colour by default where the browser supports it, or
  standard: wide keeps more of the colour phone videos record, and the saved
  file carries a Display P3 profile. Elsewhere frames are standard colour
- Pick several videos at once from Photos or Files; Next video (under Grab)
  loads the next one, round to the first after the last. The gallery keeps
  every video's frames together, videos in the order you picked them, each
  under its video's name and saved under that name
- A full-screen viewer: tap the arrows in a tile's corner to see the frame at
  full size, page or swipe through the gallery, pinch to zoom, select, save or
  delete it, or send the video back to the moment it came from
- Deleting frames (one, a selection, or Delete all frames) can be undone for a
  few seconds
- Frames you have saved or shared get a small green mark. "Select saved" and
  "Select unsaved" pick either set, since nothing survives the tab being closed
  or reloaded; tapped again, each select button (Select all too) takes its
  selection back off
- Tap to select frames; Delete and Download stay at the bottom of the screen
  while you scroll the gallery. Save one as an image or many through the share
  sheet (a ZIP where there is no share sheet). More than 100 MB goes to the
  share sheet in parts, a tap for each, which suits Photos; or as one ZIP file,
  which is quicker for Files. While the phone is still saving a part, the app
  counts how long it has been and everything else keeps working
- Every ZIP includes a `manifest.json` saying which frame of which video each
  image is, with its time, size, format and colour
- A video the browser can't decode is turned down by name: "This browser can't
  show HEVC video"
- Scriptable: a link can set the starting settings, and `window.gitframe` runs
  the app from code (see [CLAUDE.md](CLAUDE.md#driving-gitframe-from-a-script)),
  contact sheets included
- A command-line tool and an MCP server do the same on a computer (below)
- Runs offline once loaded — there is nothing to talk to

## Built for long runs on a phone

- The gallery shows small thumbnails and keeps each tile in place between
  updates; the full-size image is only decoded in the viewer, which gets the
  frames either side ready so paging doesn't flash.
- Saving hundreds of full-size frames doesn't need the memory to hold them all:
  a ZIP refers to the frames instead of copying them, and the share sheet, which
  loads everything it is given, gets at most about 100 MB at a time.
- Dragging the scrubber keeps one seek in flight and jumps to the latest
  position when it lands, instead of queueing every position the thumb passed.
- A batch run shows how long it has taken as it goes, and the last run's time
  and milliseconds per frame stay under the Extract button, so runs can be
  compared (Low Power Mode on an iPhone roughly doubles them).
- A batch run holds a screen wake lock where the browser offers one, and if the
  page is sent to the background it waits there and carries on when it is back,
  rather than writing each stalled frame off as skipped.
- iOS Safari stops drawing a paused video while you're in another app; coming
  back, the app plays it for an instant, muted, and returns to the same frame,
  so the picture moves again and grabs aren't black. Where Safari won't allow
  that (Low Power Mode), your next tap does it, and a batch run asks for a tap.
- "Delete all frames" asks for a second tap when more than one frame is at
  stake — frames exist nowhere but in the page.

## On the command line, and for Claude

`src/cli/gitframe.ts` gets the same frames out of a video file on a computer, under
the same numbers, times and file names. [ffmpeg](https://ffmpeg.org) (5.1 or later)
does the decoding, so it takes iPhone HEVC and anything else ffmpeg reads, and as
many frames as you ask for. It needs Node 22.18 or later and no `npm install`.

```bash
node src/cli/gitframe.ts info clip.mov
node src/cli/gitframe.ts extract clip.mov --frames 1,54,100-120
node src/cli/gitframe.ts extract clip.mov --every-frame --format png --out frames
node src/cli/gitframe.ts sheet clip.mov
```

- `info` prints the clip's length, size, frame rate, number of frames and codec
- `extract` saves frames by number, by time, evenly spread, or all of a range, with
  the `manifest.json` that the app puts in its ZIPs
- `sheet` makes a contact sheet: one image with a grid of small frames, each marked
  with its frame number and time

`node src/cli/gitframe.ts help` lists every option. Claude Code, opened in this
repository, gets the same as tools that return the frames as images: `.mcp.json`
registers the server in `src/cli/mcp.ts`. To have them in every project:

```bash
claude mcp add --scope user gitframe -- node "$PWD/src/cli/mcp.ts"
```

A clip that was trimmed part-way into a frame has two numberings. Safari, and so the
iPhone, counts the frame that was cut into; Chromium and ffmpeg leave it out. The
tool does as ffmpeg does unless given `--cut-frame counted`.

## Development

```bash
npm install
npm run dev        # wrangler dev
npm test           # vitest; needs ffmpeg
npm run coverage   # vitest + coverage report
npm run lint
npm run typecheck
npm run build      # bundles the client into dist/client
```

### Layout

| Path              | What's in it                                             |
| ----------------- | -------------------------------------------------------- |
| `src/lib/`        | Pure logic: timecodes, extraction planning, ZIP, naming   |
| `src/app/`        | Seek-and-capture engine and the DOM controller            |
| `src/cli/`        | The command-line tool and the MCP server                  |
| `src/index.html`  | The markup the controller binds to                        |
| `worker/`         | Cloudflare Worker that serves the built client            |
| `test/`           | Unit tests plus jsdom tests that mount the real markup    |
| `docs/`           | Research notes, e.g. [on scoring sharpness](docs/sharpness/README.md) |

The extraction engine takes every browser API through a narrow interface, so the
whole pipeline is tested against a fake decoder rather than a real one. The jsdom
tests mount `src/index.html` itself, so the tests fail if the markup and the
controller's element ids ever drift apart. The command-line tool is tested with
ffmpeg itself, on clips whose every frame is a different shade.

## Deployment

Deployed to Cloudflare Workers with static assets, at
<https://gitframe.reloru.workers.dev>. Every push to `main` runs
`.github/workflows/deploy.yml`: lint, typecheck, tests, build, then
`wrangler deploy`. It needs two repository secrets:

- `CLOUDFLARE_API_TOKEN` — needs the **Workers Scripts: Edit** permission
- `CLOUDFLARE_ACCOUNT_ID`

Without them the workflow skips the deploy step with a notice rather than
failing.

To deploy by hand, e.g. while GitHub Actions can't run: from a clean checkout of
`main`, with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` set in the
environment, run the same checks the workflow runs, then deploy:

```bash
npm ci && npm run lint && npm run typecheck && npm run coverage && npm run deploy
```

`npm run deploy` builds `dist/client` first, so it never ships a stale build.

## Licence

MIT — see [LICENSE](LICENSE).
