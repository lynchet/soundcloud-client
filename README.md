<div align="center">

<img src="assets/icons/soundcloud.png" width="96" />

# SoundCloud Client

A SoundCloud app for Windows with its own interface: instrumentals made on your PC, slowed / reverb / pitch / EQ
effects, a glow that moves with the bass, Discord Rich Presence and Last.fm scrobbling.

[Download for Windows](https://github.com/lynchet/soundcloud-client/releases/latest)

</div>

![Home page with a track playing](docs/screenshots/home.webp)

## 2.0: rebuilt from scratch

Version 1 was soundcloud.com in a window, restyled and patched from the outside. Version 2 throws all of that away. The
interface is the app's own, built from scratch, and it talks to SoundCloud's API directly: the same API soundcloud.com
itself runs on. Every page, list, menu and button is drawn by the app, so it's quicker, it looks the same everywhere,
and none of the website's banners or upsells ever show up.

- **Its own interface.** A slim icon sidebar, Inter type and a darker, quieter look, with pages for Home, Feed, Library,
  Likes, History, search, tracks, artists, playlists and albums.
- **Make instrumental.** Right-click any track and the app removes the vocals on your PC with an AI separation model,
  lets you preview the result and keeps it in Local files.
- **A sound-reactive glow.** A soft bowl of light along the bottom of the window that breathes with the bass and shifts
  colour with the music.
- **A rebuilt player** with a waveform seek bar, a queue, stations, and autoplay that keeps going with similar tracks.

API requests go through a hidden soundcloud.com page, so they carry your normal SoundCloud session, the same as the
website. When SoundCloud asks for a verification check, the app shows SoundCloud's own check window.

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
- Media keys and the Windows media overlay
- Several SoundCloud accounts, each with its own login

### Make instrumental

![An instrumental ready to keep, with a preview player](docs/screenshots/instrumental.webp)

Right-click a track (or open its ••• menu) and pick **Make instrumental**. The app downloads the audio, runs it through
a vocal separation model on your own PC and lets you listen before you decide to keep it. Nothing is uploaded anywhere.

- **Best quality** (the default) uses a [Mel-Band RoFormer](https://arxiv.org/abs/2310.01809) vocal model. It predicts
  the vocals and subtracts them from the original, so anything that isn't voice stays exactly as it was. In side-by-side
  tests it left less of the voice behind than the Fast model. One-time 464 MB download; a 2 to 4 minute song takes about
  a minute or a minute and a half on an RTX 4060.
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
- 5-band EQ with ±24 dB per band. Every band's frequency moves and the middle three have an adjustable width; drag the
  points on the graph
- A soft clipper on the output, so boosts get louder instead of pulling the whole mix down
- Output volume ±12 dB
- Presets: Slowed + Reverb, Nightcore, Bass Boost, Vocal, Lo-fi, Pitched Down, Concert Hall
- Live spectrum behind the EQ curve
- Optionally remembered between sessions

### Sound-reactive glow

A soft bowl of light rests along the bottom of the window. It rises a little when music starts, then breathes with it:
bass pulses one colour, the mids widen the other, and the two slowly trade places so the light keeps shifting. It only
animates transform and opacity, so it's cheap to draw, and it can be turned off in Settings → General.

### Discord Rich Presence

![Discord settings with a live preview of the activity card](docs/screenshots/discord.webp)

- Shows the track, artist, artwork and a live progress bar
- Pick what the member list shows after "Listening to": SoundCloud, the artist or the track
- Shows your active effects on the card, e.g. "Slowed + Reverb · 0.82×"
- Optional "Listen on SoundCloud" button, SoundCloud badge on the artwork, and keeping the card up while paused
- Splits "Artist - Title" uploads into the right fields
- Live preview and connection status in Settings, and it reconnects when Discord restarts
- Custom application ID

### Everything else

- Last.fm scrobbling
- Webhooks: send each track to Discord or any URL once it passes a set point
- HTTP proxy
- Light theme and adjustable interface size
- Taskbar thumbnail buttons (like, previous, play/pause, next)
- Tray mode: the first time you close the window it asks whether to keep running in the tray or quit
- Choose the page it opens on
- Automatic updates

## Install

Download `soundcloud-client-<version>-setup.exe` from [Releases](https://github.com/lynchet/soundcloud-client/releases)
and run it. The installer isn't code-signed, so Windows SmartScreen may warn you about it: click **More info**, then
**Run anyway**. Rich Presence needs the Discord desktop app running on the same PC.

## Known limitations

- **DRM-protected tracks don't play.** Some tracks, mostly from major labels, are only streamed with Widevine DRM.
  SoundCloud's license server turns this app down, most likely because the build isn't VMP-signed by castlabs, so the
  player skips those tracks. They can't be made into instrumentals either.
- **Verification checks.** Now and then SoundCloud asks for a quick check, as it does on the website. The app opens
  SoundCloud's own check window, and whatever you were doing carries on once it's done.
- **Instrumentals want a graphics card.** Any DirectX 12 card works. On the processor alone, a song can take many
  minutes.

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

Needs Windows and Node.js 22 or newer.

```bash
npm install
npm run dev        # run from source
npm test           # unit tests
npm run build-win  # installer in build/
```

Electron comes from [castlabs' Widevine build](https://github.com/castlabs/electron-releases). Release builds can be
VMP-signed with castlabs EVS (`EVS_USERNAME` / `EVS_PASSWORD` secrets in CI). Unsigned builds work, but DRM-protected
tracks won't play.

## How it fits together

```
src/
  main.ts                main process: window, IPC, settings, tray
  preload/app.ts         the small, allow-listed bridge the interface talks through
  app/                   the interface (Preact + signals)
    sc/api.ts            SoundCloud API calls
    player/player.ts     playback (HLS), queue, autoplay
    audio/graph.ts       the effects chain (Web Audio)
    ui/Glow.tsx          the sound-reactive glow
  services/
    scBridge.ts          sends API requests from a hidden soundcloud.com page
    separator/           vocal removal: STFT, chunking for MDX-Net and RoFormer, the ONNX worker
    separatorService.ts  model downloads, verification and jobs
    localLibrary.ts      Local files
    presenceService.ts   Discord Rich Presence
    ...                  Last.fm, webhooks, proxy, taskbar buttons, play reporting
```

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
