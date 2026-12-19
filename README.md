# Video Trimmer

Cut the start and end off a video, remove parts from the middle, check the
result, and save it. **Everything happens on your computer. The video is never
uploaded anywhere.** Works on Mac and Windows.

## Install

| | |
|---|---|
| **Mac with Apple Silicon** (M1, M2, M3, M4…) | Open `VideoTrimmer-1.0.0-AppleSilicon.dmg` and drag **Video Trimmer** to **Applications**. |
| **Mac with an Intel chip** | Open `VideoTrimmer-1.0.0-Intel.dmg` and drag **Video Trimmer** to **Applications**. |
| **Windows** (10 or 11, 64-bit) | Run `VideoTrimmer-Setup-1.0.0.exe`. If SmartScreen says *Windows protected your PC*, click **More info → Run anyway** (the installer isn't code-signed). |

Not sure which Mac you have? Apple menu → **About This Mac**: it says *Chip: Apple M…* or *Processor: Intel…*.

**First time on a Mac:** if the DMG was copied from another computer (AirDrop,
USB stick, download), macOS may say the app *can't be opened because Apple
cannot check it*. Click **Done**, then open **System Settings → Privacy &
Security**, scroll down and click **Open Anyway**. You only have to do this once.

The Windows installer installs for your user only (no administrator needed) and
adds Start-menu and desktop shortcuts. Uninstall it from **Settings → Apps**.

## How to cut a video

1. **Open the video.** Drag it onto the window, click **Choose videos**, or
   press ⌘O / Ctrl+O. On a Mac you can also right-click a video in Finder →
   **Open With → Video Trimmer**.
2. **Set the start and end.** Drag the yellow handles at the ends of the
   timeline, or type exact times in **Start** and **End** (e.g. `1:23.5` or
   `83.5`). You can also move the playhead and press **I** (start) or **O** (end).
3. **Cut out a middle part (optional).** Move the playhead to where the unwanted
   part starts and press **S** (Split). Move to where it ends and press **S**
   again. Click the section in between and press **Delete**. It turns red and
   striped. Do this as many times as you like; **⌘Z / Ctrl+Z** undoes.
4. **Preview and export.** Press **Preview result** (or **P**) to watch only the
   parts you keep. Then choose the export settings and click **Export video**.

### Blur part of the picture

Hide a face, a number plate or a screen:

1. Click **Blur** under the video (or press **D**) and paint over the part to
   hide. The painted part is blurred right away in the player; a light blue
   tint shows where you painted. **[** and **]** change the brush size, the
   **Eraser** (or **E**) rubs painting out, and **Light / Medium / Strong**
   sets how strong the blur is. Click **Done** (or press Esc) when finished.
2. A blur covers the whole video. To blur only while something is on screen,
   select it in the **Blur** panel on the right and set its **From** and **To**
   times (the buttons next to them use the playhead).
3. **Paint a new blur** starts another one, with its own times and strength.
   Each stroke can be undone with ⌘Z / Ctrl+Z.

The painted area stays where you painted it: it doesn't follow something that
moves. Blurring re-encodes the video, so a video with a blur is always
exported **Precise**, even in Fast mode.

### Several videos at once

1. **Add them all.** Drop several videos, or a whole folder, onto the window,
   or pick several in **Add videos** (⌘O / Ctrl+O). They appear in the
   **Videos** list on the left, with a thumbnail and what each will export.
2. **Trim each one.** Click a video in the list (or press ⌘↑ / ⌘↓,
   Ctrl+↑ / Ctrl+↓) to open it. Each video keeps its own start, end, removed
   parts and undo history, so you can switch back and forth freely. A video you
   never open is exported whole.
3. **Export all.** Click **Export all N videos** (⇧⌘E / Ctrl+Shift+E), choose a
   folder, and every video is exported there one after another with the export
   settings below, as "*name* (trimmed).mp4". Existing files are never replaced:
   a number is added instead. If one video fails, the others still export, and
   the summary shows what happened to each. **Export this video** still exports
   just the open one.

Remove a video from the list with the × on its row (or ⌘⌫ / Ctrl+Backspace).

### Keep working while it exports

While a video (or all of them) exports, click **Hide** in the progress window,
press Esc, or click outside it. The export carries on, and its progress shows
at the bottom of the right sidebar (**Show progress** brings the window back;
**Cancel** stops it). Meanwhile you can watch, trim, switch between videos and
add more. Each export uses the cuts and settings it started with. When it
finishes, nothing pops up: the result waits in the sidebar with **Show in
Finder** and **Details**.

### Export settings

- **Precise** (default) cuts on exactly the frames you chose and re-encodes the
  video. Pick the format (MP4, MOV, MKV, WebM or MP3 audio only), the codec
  (H.264 plays everywhere; H.265 makes smaller files and keeps iPhone HDR),
  the quality and the size.
- **Fast, lossless** copies the original without re-encoding: done in seconds
  with no quality loss, but each cut moves to the nearest keyframe, so a part
  can start up to a few seconds earlier than you set. The file keeps the
  original format.
  TV recordings and DVD files (.ts, .m2ts, .mpg, .vob) can't be cut losslessly
  without the sound drifting from the picture, so those are exported
  precisely instead (the export panel says so).

Picture and sound stay in sync in every export, also for TV recordings,
variable-frame-rate phone and screen recordings, and in players that ignore
MP4 edit lists (`npm test` checks this with flashing, beeping test videos).

HDR videos (such as from recent iPhones) are converted to normal colours when
you export them as H.264, so they don't look grey on other screens.

Files the built-in player can't show (AVI, WMV, FLV, old camera formats…) still
work: the app makes a small preview copy first, and the export uses the
original file at full quality.

### Keyboard shortcuts

| Key | Does |
|---|---|
| Space | Play / pause |
| P | Preview the result (skips removed parts) |
| ← → | One frame back / forward (Shift: one second) |
| ↑ ↓ | Jump to the previous / next start, end or split |
| I / O | Set start / end at the playhead |
| S | Split at the playhead |
| Delete | Remove or restore the section under the playhead |
| + / − | Zoom the timeline (or ⌘/Ctrl + scroll) |
| ⌘Z / Ctrl+Z | Undo (⇧⌘Z / Ctrl+Y redo) |
| ⌘E / Ctrl+E | Export this video |
| ⇧⌘E / Ctrl+Shift+E | Export all videos |
| ⌘↑ ⌘↓ / Ctrl+↑ Ctrl+↓ | Previous / next video in the list |
| ⌘⌫ / Ctrl+Backspace | Remove the open video from the list |

Double-click a white split marker to remove it, or drag it to move it.

### Hidden from screen sharing

While you share your screen or record it (Zoom, Teams, Meet, OBS, screenshots…),
the Video Trimmer window is left out of what others see, for as long as the
share lasts. You still see and use the app as usual: an export keeps running,
nothing is closed, and the recording app isn't touched. To share the app on
purpose, turn off **View → Hide from Screen Sharing** (the choice is
remembered). On Windows this needs Windows 10 version 2004 or later; older
versions show a black box where the window is.

### See-through window

Drag the opacity slider at the top of the window (the half-filled circle,
30–100%) to make the whole window see-through, for example to follow a guide
or a call behind it while you edit. Clicks and typing still go to Video
Trimmer, not to what shows through. The setting is remembered.

## Building the installers

Everything is built on a Mac, including the Windows installer:

```sh
./build.sh          # Mac (Intel + Apple Silicon) and Windows → dist/
./build.sh mac      # only the Mac disk images
./build.sh win      # only the Windows installer
SKIP_TESTS=1 ./build.sh
```

Needs Node.js 20 or newer. The first build downloads Electron and ffmpeg
(about 450 MB, kept in `.cache/` and `vendor/`); downloads resume if the
connection drops. The version number is in `package.json`.

To work on the app:

```sh
npm install         # also fetches ffmpeg for this computer into vendor/
npm start           # run it
npm test            # unit tests + real ffmpeg exports on generated clips
VT_SELFTEST=/folder/of/videos VT_SELFTEST_OUT=/output/folder npx electron .
                    # end-to-end: adds the videos in a hidden window, trims each,
                    # exports them all, prints a JSON report (VT_SNAPSHOT=/folder
                    # also saves pictures of the screens)
```

Set `VIDEO_TRIMMER_FFMPEG=/path/to/ffmpeg` to use a different ffmpeg.

## How it's put together

- `src/main/` — Electron main process: window and menus, `ffmpeg.js` (reading
  files, thumbnails, preview copies, the export plans), `media-protocol.js`
  (streams the open video to the player with seeking support; only files you
  opened are served).
- `src/renderer/` — the window: player, timeline, sidebar, export dialog.
- `src/shared/` — the edit model (start/end, splits, removed sections, blurred areas), time
  formatting and the export formats, used by both sides and by the tests.
- `scripts/` — ffmpeg download and icon drawing.

The bundled ffmpeg builds come from the
[ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) project and are
GPL-licensed; their licence files ship inside the app next to ffmpeg.
