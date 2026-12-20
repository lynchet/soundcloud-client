<div align="center">

<img src="assets/icons/soundcloud.png" width="96" />

# SoundCloud Client

A SoundCloud app for Windows, written in Rust, with its own interface: instrumentals made on your PC, slowed / reverb /
pitch / EQ effects, a dotted glow that moves with the music, Discord Rich Presence and Last.fm scrobbling.

[Download for Windows](https://github.com/lynchet/soundcloud-client/releases/latest)

</div>

![Home page with a track playing](docs/screenshots/home.webp)

## 3.0: rewritten in Rust

Version 2 ran on Electron, which ships a whole copy of Chromium and Node.js inside the app. Version 3 is a Rust program
built with [Tauri](https://tauri.app). The window, tray, settings, the connection to SoundCloud, Discord, Last.fm,
webhooks and the vocal remover are all Rust, and the interface is drawn by WebView2, the web engine that comes with
Windows, instead of a browser bundled with the app.

Measured on the same PC, with the app open and the music paused:

|         | 2.x (Electron)  | 3.0 (Rust)       |
| ------- | --------------- | ---------------- |
| On disk | 369 MB          | 60 MB            |
| Memory  | 634 MB          | 366 MB           |
| CPU     | 12% of one core | 1.3% of one core |

Also new in 3.0:

- **DRM-protected tracks play.** Tracks SoundCloud only streams with Widevine DRM, mostly from major labels, play like
  any other: WebView2 has Widevine built in.
- **A redesigned interface** with lighter type, borderless controls and a darker look.
- **A dotted glow.** Light rises from the bottom of the window in the colours of the artwork, seen through a fine grid
  of dots.
- **Lighter in the background.** Minimized or in the tray, the app hands memory back to Windows and stops drawing, and
  the music keeps playing.

API requests still go through a hidden soundcloud.com page, so they carry your normal SoundCloud session, the same as
the website. When SoundCloud asks for a verification check, the app shows SoundCloud's own check window.

## Features

### Listening

![Search results for an artist](docs/screenshots/search.webp)

- Home with your recent tracks and recommendations, plus your Feed, Library, Likes and History
- Search tracks, artists, playlists and albums, or paste any soundcloud.com link to open it
- Track pages with the description, tags, comments and related tracks; artist pages with popular tracks, albums,
  playlists, reposts and likes
- Like, repost and follow, all synced with your account
- Queue (`Ctrl+J`), shuffle, repeat, stations, and autoplay when the queue runs out
- Plays are reported the way the website reports them, so they count toward play counts and your history
- High quality (AAC 160 kbps when SoundCloud has it) or a data saver mode
- Volume normalization with Spotify's three levels (Quiet, Normal, Loud), or off
- Media keys and the Windows media overlay
- Several SoundCloud accounts, each with its own login

### Make instrumental

![An instrumental ready to keep, with a preview player](docs/screenshots/instrumental.webp)

Right-click a track (or open its ••• menu) and pick **Make instrumental**. The app downloads the audio, runs it through
a vocal separation model on your own PC and lets you listen before you decide to keep it. Nothing is uploaded anywhere.

- **Best quality** (the default) uses a [Mel-Band RoFormer](https://arxiv.org/abs/2310.01809) vocal model. It predicts
  the vocals and subtracts them from the original, so anything that isn't voice stays exactly as it was. In side-by-side
  tests it left less of the voice behind than the Fast model. One-time 464 MB download; on an RTX 4060 a 1:43 song takes
  about a minute.
- **Fast** uses UVR's MDX-Net Inst HQ 5: a 59 MB download that takes about a third of the time.
- Runs on your graphics card through DirectML when it can, and falls back to the processor (much slower) when it can't.
- Kept instrumentals live in **Local files**. Play or shuffle them like a playlist, save a copy as a WAV, or show the
  file in Explorer.
- Switch models, or skip the "keep it?" question, in Settings → Playback → Instrumentals.

![Local files with saved instrumentals](docs/screenshots/local.webp)

### Effects (`Ctrl+E`)

![Effects panel with the live spectrum behind the EQ curve](docs/screenshots/effects.webp)

- Speed from 0.5× to 1.5×, with pitch following speed for the slowed sound, or locked to the original key
- Pitch shift of ±12 semitones on its own, without changing speed
- Reverb with mix, size, pre-delay and tone
- 5-band EQ with ±12 dB per band. Every band's frequency moves and the middle three have an adjustable width; drag the
  points on the graph
- An output stage that keeps boosts honest: when a boost doesn't fit under full scale it gives back just that boost for
  the moment, instead of turning the rest of the song down, and a look-ahead limiter (-1 dB, measured between samples)
  catches whatever is left. The panel shows when either is working
- Output volume ±12 dB
- Presets: Slowed + Reverb, Nightcore, Bass Boost, Vocal, Lo-fi, Pitched Down, Concert Hall
- Live spectrum behind the EQ curve
- Works on DRM-protected tracks too
- Optionally remembered between sessions

### Sound-reactive glow

Light rises from the bottom of the window in the colours of the track's artwork, seen through a fine grid of dots. Bass,
mids and highs each lift their own colour, and on the hi-hats a few dots flare for a moment. In the dark theme, text and
buttons over it get a dark halo, so the player stays readable. It draws at most 30 times a second, stops completely when
the music is paused or the window is hidden, and can be turned off in Settings → General.

### Discord Rich Presence

- Shows the track, artist, artwork and a live progress bar
- Pick what the member list shows after "Listening to": SoundCloud, the artist or the track
- Shows your active effects on the card, e.g. "Slowed + Reverb · 0.82×"
- Optional "Listen on SoundCloud" button, SoundCloud badge on the artwork, and keeping the card up while paused
- Splits "Artist - Title" uploads into the right fields
- Live preview and connection status in Settings, and it reconnects when Discord restarts
- Custom application ID

### Everything else

![General settings: theme, interface size, glow, startup page and tray](docs/screenshots/settings.webp)

- Last.fm scrobbling
- Webhooks: send each track to Discord or any URL once it passes a set point
- HTTP proxy
- Light theme and adjustable interface size
- Tray mode: the first time you close the window it asks whether to keep running in the tray or quit
- Choose the page it opens on

## Install

Download the `_x64-setup.exe` installer (19 MB) from [Releases](https://github.com/lynchet/soundcloud-client/releases)
and run it. It installs for your Windows user only, no administrator rights needed. The installer isn't code-signed, so
Windows SmartScreen may warn you about it: click **More info**, then **Run anyway**.

The app runs on WebView2, which Windows 10 and 11 already have; the installer fetches it if it's missing. Rich Presence
needs the Discord desktop app running on the same PC.

**Coming from 2.x:** install 3.0, then uninstall 2.x. Your settings, kept instrumentals and downloaded models carry
over. Sign in to SoundCloud once more, since 3.0 keeps its own browser session.

## Known limitations

- **No automatic updates yet.** 3.0 doesn't update itself; get new versions from Releases.
- **Verification checks.** Now and then SoundCloud asks for a quick check, as it does on the website. The app opens
  SoundCloud's own check window, and whatever you were doing carries on once it's done.
- **Instrumentals want a graphics card.** Any DirectX 12 card works. On the processor alone, a song can take many
  minutes.
- **No instrumentals from DRM-protected tracks.** They play, but the app never gets their audio to remove the vocals
  from.

## Shortcuts

| Keys                                    | Action                       |
| --------------------------------------- | ---------------------------- |
| `Space`                                 | Play / pause                 |
| `Shift+←` / `Shift+→`                   | Back / forward 5 seconds     |
| `Ctrl+K` or `Ctrl+L`                    | Search                       |
| `Ctrl+E`                                | Effects                      |
| `Ctrl+J`                                | Queue                        |
| `F1`                                    | Settings                     |
| `Alt+←` / `Alt+→` or mouse side buttons | Back / forward between pages |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0`          | Interface size               |

## Building from source

Needs Windows, Node.js 22 or newer, and Rust (stable, MSVC toolchain).

```bash
npm install
npm test           # interface and audio tests
cd src-tauri
cargo test         # app tests
npx tauri build    # installer in src-tauri/target/release/bundle/nsis
```

`npx tauri build --debug --no-bundle` makes a quicker debug build with the interface bundled in. The build puts DirectML
and the Visual C++ runtime next to the app, so the installer works on PCs that don't have them.

## How it fits together

```
src-tauri/               the app: a Rust program built with Tauri
  src/main.rs            startup, the main window, accounts
  src/shell.rs           window chrome, tray, resting in the background
  src/ipc.rs             the channels the interface talks to the app over
  src/bridge.rs          sends API requests from a hidden soundcloud.com page
  src/challenge.rs       SoundCloud's verification check window
  src/auth.rs            sign-in on SoundCloud's own page
  src/telemetry.rs       play reporting, the way the web player does it
  src/services.rs        Discord, Last.fm, webhooks and the vocal remover, kept in step with the player
  src/library.rs         Local files
  src/store.rs           settings
crates/
  separator/             vocal removal: STFT, chunking for MDX-Net and RoFormer, ONNX Runtime with DirectML
  integrations/          Discord Rich Presence, Last.fm, webhooks
src/app/                 the interface (Preact + signals), drawn by WebView2
  sc/api.ts              SoundCloud API calls
  player/player.ts       playback (HLS, Widevine for protected tracks), queue, autoplay
  audio/graph.ts         the effects chain (Web Audio and AudioWorklets)
  ui/Glow.tsx            the dotted glow (WebGL)
```

The 2.x Electron app (`src/main.ts`, `src/services/`, `src/preload/`) is still in the repository for now.

## Credits and license

MIT. Originally started from [soundcloud-rpc](https://github.com/richardhbtz/soundcloud-rpc) by Richard Habitzreuter,
whose copyright notice is kept in [LICENSE](LICENSE).

- The vocal models are downloaded on first use, not shipped with the app: the Mel-Band RoFormer vocal model by
  [KimberleyJSN](https://huggingface.co/KimberleyJSN/melbandroformer), converted to ONNX by
  [audiojs](https://huggingface.co/audiojs/mel-roformer), and UVR-MDX-NET Inst HQ 5 from
  [Ultimate Vocal Remover](https://github.com/Anjok07/ultimatevocalremovergui). They run on
  [ONNX Runtime](https://onnxruntime.ai).
- Inter is under the SIL Open Font License ([src/app/fonts/OFL.txt](src/app/fonts/OFL.txt)).

Not affiliated with or endorsed by SoundCloud.
