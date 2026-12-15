<p align="center">
  <img src="assets/banner.svg" alt="Cloudwave — a Rust SoundCloud app" width="100%">
</p>

<p align="center">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-2021-ff5a1f?style=for-the-badge&logo=rust&logoColor=white&labelColor=1a1a24">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%20%7C%2011-c04cfd?style=for-the-badge&logo=windows&logoColor=white&labelColor=1a1a24">
  <img alt="WebView2" src="https://img.shields.io/badge/WebView2-UI-3b82f6?style=for-the-badge&logo=microsoftedge&logoColor=white&labelColor=1a1a24">
  <img alt="SoundCloud" src="https://img.shields.io/badge/SoundCloud-client-ff2e93?style=for-the-badge&logo=soundcloud&logoColor=white&labelColor=1a1a24">
  <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-9dff00?style=for-the-badge&labelColor=1a1a24">
</p>

<p align="center">
  <b>Your SoundCloud, reimagined.</b> No ads, a 16-band EQ, spinning vinyl, themes, and ratings that sort themselves.
  <br>
  <a href="../../releases">Download</a> · <a href="#-features">Features</a> · <a href="#-themes">Themes</a> · <a href="#-build-from-source">Build</a>
</p>

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🎧 Listening
- **Ad-free playback**, sign in with any method (email code, password, Google, Apple)
- **Spinning-cover** now-playing panel with an audio visualizer: a vinyl record, just the cover art, or the
  original square picture (Settings → Appearance → Album art); right-click the cover to **save or copy** it
- **Audio quality setting**: Best available (AAC 256 kbps with Go+), Standard or Data saver
- **16-band EQ** with presets from [squig.link](https://squig.link) and a limiter
- **Adaptive colours** that follow the cover art
- **Gapless playback**: the next song starts the moment one ends
- **Crossfade** (1–12 s) with **Smart transitions** that use each song's waveform to skip silent endings and intros
- **Volume leveling** so quiet and loud uploads play at about the same loudness (optional)
- **Speed and reverb**: 0.5×–1.5×, keep pitch or not, and a **Slowed + reverb** preset
- **Autoplay**: when your playlist or queue ends, similar songs keep playing, like SoundCloud's autoplay station
- **Track stations**: right-click any song → **Go to station** for a page of songs like it, picked by SoundCloud
- **Recommended**: scroll past the end of your own playlist or Liked Songs for songs like the ones in it, each with an **Add** button (**Refresh** for others)
- **Notifications**: the bell in the title bar shows who liked, reposted or commented on your tracks and who followed you, with a dot for new ones; **View all notifications** has filters
- **Timed comments** under the progress bar that pop up as the song reaches them (or only when you hover them); press **C** to comment at the current moment
- **Your stats** in Settings → Account: hours in Cloudwave, listening time, most played songs and artists (kept on your PC)
- **Cloudwave Wrapped**: your year in music (minutes, day-by-day calendar, top artist, top songs) in your theme's
  colours, with a picture to save or copy
- **Discord status**: "Listening to" plus a name you choose, with song, cover and a Listen button
- **Keeps playing in the tray** when you close the window (optional); right-click the icon for a mini player with
  progress bar, play/pause, previous/next and Exit
- **Mini player** that stays on top of other windows, and **Start with Windows** (optional)
- **Taskbar controls**: previous, play/pause and next under the taskbar preview, and the song name as the window title
- **Go+ / Artist Pro badge** showing your plan and how long until it renews or ends

</td>
<td width="50%" valign="top">

### 🔎 Discover
- **Discover home**: your mixes, recently played, artists to follow, likes and feed
- **Search everything** with filters: all · songs · albums · playlists · people
- **Profiles**: tracks, popular, albums, playlists, reposts, likes, following, followers
- **Follow and unfollow** right from a profile
- **Repost** songs, playlists and albums (press **R** for the current song), with Undo

</td>
</tr>
<tr>
<td width="50%" valign="top">

### ⭐ Ratings and playlists
- **Rate songs 1–5 stars**; they sort themselves into private SoundCloud playlists
- Ratings **sync both ways**: songs you add, move or remove in those playlists on SoundCloud show up here
- A smart **4★ and up** playlist on SoundCloud keeps every song you rated 4 or 5 (private unless you share it)
- Give the ★ playlists **your own photos**; a small star chip keeps them recognisable
- Stars **blink on hover**, wanted-level style (can be turned off)
- **Create, rename and delete playlists**; add and remove songs; make them public or private; change their photo
- **Folders** for your playlists: name them, drag playlists in (kept on this PC)
- **Resizable library**: drag its edge, or click **Your Library** to fold it into a rail of covers; on small windows
  (or a big UI scale) it folds by itself and the panels make room
- **Save** other people's playlists to your library
- **Save the queue** as a playlist
- **Shuffle that favors your ratings**: higher-rated songs come up sooner (optional)

</td>
<td width="50%" valign="top">

### 🎨 Make it yours
- **14 built-in themes** (below)
- **Custom themes**: pick 6 colours (with opacity) in the built-in colour picker, name it, share it as a code
- **Background pictures**: put your own image behind the app, with dim and blur sliders; share it as a theme file
- **Fill, Stretch or Original size**: cover the window keeping the picture's shape, stretch the whole picture to the
  window, or show it pixel for pixel, never scaled
- **Custom fonts**: any installed font or your own font file
- **Transparency** slider for the theme's panels
- Toggle glass panels, spinning cover, visualizer and background motion
- **Your own keyboard shortcuts**: change any of them in Settings → Shortcuts, with Reset for each and Reset all

</td>
</tr>
</table>

## 🎨 Themes

<p align="center">
  <img src="assets/themes.svg" alt="Cloudwave themes: Midnight, Catppuccin Mocha, Macchiato, Frappé, Latte, Cyberpunk, Toxic Lime, Sunset Vapor, Deep Ocean, Ember, Blood Moon, Aurora, Sakura, Arctic" width="100%">
</p>

Make your own in **Settings → Appearance → Create theme**, then hit **Share** to copy a code your friends can import.
Add a **background picture** to it in the same editor; to share the picture too, use **Share → Save file with picture**
and send the `.cwtheme` file.

## ⚡ Light on your PC

Cloudwave caps its animations at about 30 fps and only animates while music is playing, so a 144 Hz or 240 Hz
monitor doesn't burn CPU. While playing with every effect on it uses roughly a fifth of one CPU core; paused, close to
nothing. Eco mode pauses everything while the window is in the background. Minimized or in the tray, Cloudwave stops
drawing and hands back the memory it can spare, while the music keeps playing. To check, turn on the **Usage Overlay**
(Settings → Appearance → Performance): it shows Cloudwave's CPU and memory use and the visualizer's frame rate.

## 📦 Download

Grab **`Cloudwave.exe`** from [Releases](../../releases). It's a single portable exe: no installer. You need Windows 10 or
11 with the [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/) (already included in Windows 11).

From v1.3.0 on, Cloudwave tells you when a new version is out, shows what changed, and can update itself with one
click (or later, if you prefer). You can turn the check off in **Settings → About & privacy**.

### 🔏 Is it safe to run?

Releases aren't code-signed, so Windows SmartScreen may warn the first time: click **More info → Run anyway**.

Every release is built from this repository by [GitHub Actions](.github/workflows/release.yml), never on someone's
PC, and the release notes list the exe's SHA-256 fingerprint. To check your download matches, run this in PowerShell
and compare the result with the release notes:

```powershell
(Get-FileHash .\Cloudwave.exe -Algorithm SHA256).Hash
```

The built-in updater does this check for you before it installs anything.

## 🛠 Build from source

Requires [Rust](https://rustup.rs) (stable, MSVC toolchain).

```powershell
git clone https://github.com/Knuckleheaded/Cloudwave.git
cd Cloudwave
cargo build --release
```

The app is written to `target\release\cloudwave.exe`.

Releases are built by [GitHub Actions](.github/workflows/release.yml) from the tagged commit, so every
`Cloudwave.exe` on the Releases page can be traced back to the exact source it came from.

<details>
<summary><b>Project layout</b></summary>

| Path | What it does |
|---|---|
| `src/main.rs` | Windows, the WebView2 shell, sign-in window, SoundCloud security-check window |
| `src/net.rs` | Local backend the UI talks to (`https://app.localhost/`); calls SoundCloud with your session |
| `src/discord.rs` | Discord status over the local Discord IPC pipe |
| `src/dpapi.rs` | Encrypts the saved session with Windows DPAPI |
| `src/update.rs` | Update check and verified self-update from this repository's releases |
| `ui/` | The interface: plain HTML, CSS and JS, no framework |
| `assets/` | Icon, banner and theme artwork |
| `release-notes/` | Notes shown on each GitHub release |
| `.github/workflows/` | Builds, tests and publishes releases |

</details>

## 🔒 Privacy and security

- Your session is **encrypted with Windows DPAPI** in `%APPDATA%\Cloudwave` and only ever sent to SoundCloud.
- The interface **can't make arbitrary changes** to your account: only specific actions are allowed, and playlist
  edits are limited to playlists you own.
- Account changes are sent from a hidden soundcloud.com page, like the website does. If SoundCloud asks for a
  security check, the window appears for **you** to complete; Cloudwave never solves or skips it.
- Everything from SoundCloud is shown as text, never as HTML. Shared theme codes are strictly validated.
- Background pictures are decoded and re-encoded before they're saved, so only plain pixels are kept (no metadata,
  no scripts). They stay in `%APPDATA%\Cloudwave\themes` and are only shared when you save a theme file.
- Listening stats (and Wrapped, which is made from them) are counted on your PC (`%APPDATA%\Cloudwave\stats-*.json`) and never sent anywhere.
- Comments are posted only after you confirm them, as plain text (1–1000 characters), and you can delete your own.
- The Discord status is **off by default** and only talks to the Discord app on your PC.
- The update check only asks this repository's GitHub releases. An update is installed only when you click
  **Update now**, and only if it's newer, has the size GitHub lists and matches the SHA-256 checksum GitHub
  published for it. Your current version is kept until the new one is in place.

## 📄 License

Cloudwave is open source under the [MIT License](LICENSE).

## ⚠️ Disclaimer

Cloudwave is an unofficial, fan-made client. It isn't affiliated with or endorsed by SoundCloud or Discord. It uses
SoundCloud's web API, which can change without notice.
