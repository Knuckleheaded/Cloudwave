<p align="center"><img src="assets/cloudwave-256.png" width="128" alt="Cloudwave logo"></p>

<h1 align="center">Cloudwave</h1>

<p align="center">A fast, good-looking desktop SoundCloud client for Windows, written in Rust.</p>

---

## Features

- **Your SoundCloud, no ads.** Sign in with any method (email code, password, Google, Apple); ads are blocked.
- **Discover home** with your mixes, recently played, artists to follow, likes and feed.
- **Search everything** with filters: all, songs, albums, playlists, people.
- **Profiles**: tracks, popular, albums, playlists, reposts, likes, following, followers. Follow and unfollow.
- **Playlists**: create, rename, delete, add and remove songs, save other people's playlists.
- **1–5 star ratings** that sort songs into private SoundCloud playlists automatically, with blinking stars on hover.
- **16-band EQ** with presets from [squig.link](https://squig.link), plus a limiter.
- **Spinning-disc now-playing panel**, audio visualizer and adaptive colours from the cover art.
- **Themes**: Midnight, Catppuccin (all 4 flavours), Cyberpunk, Toxic Lime, Sunset Vapor, Deep Ocean, Ember, Blood Moon, Aurora, Sakura, Arctic.
- **Custom themes**: make your own, save it with a name, share it as a code.
- **Custom fonts**: pick an installed font or load a font file.
- **Discord status**: "Listening to Cloudwave" with the song, cover and a Listen on SoundCloud button (opt-in).
- **Light on CPU**: animations are capped at about 30 fps, so high-refresh monitors don't waste CPU.

## Download

Grab `Cloudwave.exe` from the [Releases](../../releases) page. It's a single portable exe; Windows 10/11 with the
[WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/) (preinstalled on Windows 11) is all it needs.

## Build from source

Requires [Rust](https://rustup.rs) (stable, MSVC toolchain).

```powershell
cargo build --release
```

The exe is written to `target\release\cloudwave.exe`.

## How it works

- `src/main.rs`: windows, the WebView2 shell and the sign-in window.
- `src/net.rs`: the local backend the UI talks to (`https://app.localhost/`); calls SoundCloud's API with your session.
- `src/discord.rs`: Discord status over the local Discord IPC pipe.
- `src/dpapi.rs`: encrypts the saved session with Windows DPAPI.
- `ui/`: the interface (plain HTML, CSS and JS, no framework).

Account changes (ratings, playlists, follows) are sent from a hidden soundcloud.com page inside the app, the same way
the SoundCloud website sends them. If SoundCloud asks for a security check, that window appears so you can complete it.
Cloudwave never solves or skips it.

## Privacy and security

- Your session is stored encrypted with Windows DPAPI in `%APPDATA%\Cloudwave` and never leaves your PC except to SoundCloud.
- The UI can't make arbitrary changes to your account: only specific actions are allowed, and playlist edits are limited
  to playlists you own.
- Everything shown from SoundCloud is inserted as text, never as HTML. Shared theme codes are strictly validated.
- The Discord status is off by default and only talks to the Discord app on your PC.

## Disclaimer

Cloudwave is an unofficial, fan-made client. It isn't affiliated with or endorsed by SoundCloud or Discord. It uses
SoundCloud's web API, which can change without notice.
