<div align="center">

<img src="assets/icons/soundcloud.png" width="96" />

# SoundCloud Client

A SoundCloud desktop app for Windows with Discord Rich Presence, slowed / reverb / EQ effects, ad blocking, Last.fm
scrobbling and a lot more.

[Download for Windows](https://github.com/lynchet/soundcloud-client/releases/latest)

</div>

![SoundCloud Client home page](docs/screenshots/home.webp)

## Features

**A real app window.** Native Windows caption buttons with snap layouts, a sidebar for Home, Feed, Library, Likes and
History, search in the title bar, a now-playing card with controls, and a full settings page. Moving between pages never
interrupts playback.

**Discord Rich Presence**

![Discord settings with a live preview of the activity card](docs/screenshots/discord.webp)

- Shows the track, artist, artwork and a live progress bar
- Title and artist link to the track and the uploader on SoundCloud
- Shows your active effect on the card, e.g. "Slowed + Reverb · 0.82×", and stretches the progress bar to match the
  speed
- Reconnects on its own when Discord restarts and picks up where you are
- Live preview and connection status in settings
- Optional "Listen on SoundCloud" button, paused state, custom application ID

**Effects** (`Ctrl+E`)

![Effects panel running the Slowed + Reverb preset](docs/screenshots/effects.webp)

- Speed from 0.5× to 1.5×, with pitch following speed for the slowed sound, or locked to the original key
- Pitch shift of ±12 semitones on its own, without changing speed
- Reverb with mix, size, pre-delay and tone
- 5-band EQ with ±24 dB per band: bass and treble shelves plus low, mid and high bands. Every band's frequency moves,
  and low/mid/high have an adjustable width (Q). Drag the points on the graph, scroll over a point to change its width,
  or scroll the frequency and Q values under each fader
- A soft clipper on the output instead of a limiter: boosts get louder rather than pulling the whole mix down, and peaks
  are rounded off instead of clipping
- Output volume ±12 dB
- Presets: Slowed + Reverb, Nightcore, Bass Boost, Vocal, Lo-fi, Pitched Down, Concert Hall
- Live spectrum analyser
- Remembered between sessions

Speed works on every track, Go+ included. Pitch, reverb and EQ work on standard streams; the panel tells you when a
protected track can only be slowed.

**Everything else**

- Ad blocking with Ghostery's filter lists, on by default
- High-contrast dark mode for SoundCloud itself, plus a light theme
- Hide promoted banners, "Events near you" and Artist Pro prompts
- Last.fm scrobbling
- Webhooks: post each track to Discord or any URL once it passes a set point
- Multiple SoundCloud accounts with separate logins
- Custom CSS themes and JavaScript plugins
- HTTP proxy support
- Taskbar thumbnail controls (like, previous, play/pause, next)
- Tray mode: the first time you close the window it asks whether to keep running in the tray or quit, and can remember
  the answer
- Automatic updates

## Install

Download `soundcloud-client-<version>-setup.exe` from [Releases](https://github.com/lynchet/soundcloud-client/releases)
and run it. Rich Presence needs the Discord desktop app running on the same PC.

## Shortcuts

| Keys                           | Action                |
| ------------------------------ | --------------------- |
| `F1`                           | Settings              |
| `Ctrl+E`                       | Effects panel         |
| `Ctrl+L`                       | Search                |
| `Alt+←` / `Alt+→`              | Back / forward        |
| `Ctrl+R` / `F5`                | Reload                |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Zoom in / out / reset |

## Building from source

Needs Node.js 22 or newer.

```bash
npm install
npm run dev        # run with devtools (F12 / Shift+F12)
npm run build-win  # installer in build/
```

Electron comes from [castlabs' Widevine build](https://github.com/castlabs/electron-releases) so Go+ tracks can play.
Release builds should be VMP-signed with castlabs EVS (`EVS_USERNAME` / `EVS_PASSWORD` secrets in CI). Unsigned builds
work, but some protected tracks may refuse to play.

## Project layout

```
src/
  main.ts                  window, views, IPC, settings
  shell/                   the app frame: title bar, sidebar, effects panel, settings
  content/
    preload.ts             bridge inside the SoundCloud page
    fxEngine.ts            audio engine, injected before SoundCloud's own scripts
    fxTypes.ts             effect state, ranges and presets
  services/
    presenceService.ts     Discord Rich Presence
    fxService.ts           effect state
    contentStyleService.ts dark mode, banner hiding, custom themes
    ...                    Last.fm, webhooks, plugins, themes, taskbar controls
```

Themes: [docs/CUSTOM_THEMES.md](docs/CUSTOM_THEMES.md). Plugins: [plugins/example-plugin.js](plugins/example-plugin.js).

## License

MIT. Originally started from [soundcloud-rpc](https://github.com/richardhbtz/soundcloud-rpc) by Richard Habitzreuter,
whose copyright notice is kept in [LICENSE](LICENSE). Geist and Geist Mono are under the SIL Open Font License
([src/shell/fonts/OFL.txt](src/shell/fonts/OFL.txt)).

Not affiliated with or endorsed by SoundCloud.
