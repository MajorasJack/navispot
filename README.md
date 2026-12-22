<p align="center">
  <img src="public/navispot.png" alt="NaviSpot Logo" width="200">
</p>

---

# NaviSpot

> Export Spotify playlists to your self-hosted Navidrome music server

[![Live Demo](https://img.shields.io/badge/Live%20Demo-navispot.gaga.pro.et-blue?style=flat&logo=vercel)](https://navispot.gaga.pro.et/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

---

## 🤖 AI-Assisted Development Notice

> **This project has been developed with the assistance of various Large Language Models (LLMs) for planning and writing code.** All features and functionalities have been tested to meet the project's requirements and quality standards.

---

## 📋 Table of Contents

- [✨ Features](#-features)
- [🚀 Quick Start](#-quick-start)
- [🎯 How It Works](#-how-it-works)
- [📸 Screenshots](#-screenshots)
- [⚙️ Setup](#%EF%B8%8F-setup)
- [📦 Deployment](#-deployment)
- [💝 Donations](#-donations)
- [🛠️ Tech Stack](#%EF%B8%8F-tech-stack)
- [📚 Documentation](#-documentation)
- [📝 License](#-license)

---

## ✨ Features

- **🌐 Public Playlist Import** – Paste any public Spotify playlist URL to export it to Navidrome, no Spotify login required
- **🔐 Two Auth Paths** – Connect your Spotify account for personal/private exports, or skip Spotify and use only Navidrome
- **🎯 Smart Matching** – ISRC, fuzzy, and strict matching strategies
- **📊 Batch Export** – Export multiple playlists at once (mix Spotify-owned and imported in one batch)
- **🔄 Differential Exporting** – Sync only new tracks (single browser session)
- **📤 JSON Export** – Export unmatched tracks as JSON
- **⚡ Real-time Progress** – Live export tracking with match statistics
- **👁️ Export Preview** – Review matches before committing
- **🧹 Clear Imported** – One-click button with confirmation modal to wipe all imported playlists

---

## 🚀 Quick Start

### Path A: With Spotify (full library access)

> **Requires a Spotify Premium account** if you're using the live demo linked above, since the deployed app is in Spotify's Development mode and Premium is required to authorize it. If you're self-hosting with your own dev-mode Spotify app, any account you add to the app's allowlist will work — but the user completing the OAuth flow still needs to be on the Premium tier to authorize.

1. **Connect Spotify** – Click "Connect Spotify" and authorize the app
2. **Enter Navidrome** – Fill in your Navidrome server URL, username, and password
3. **Select & Export** – Browse your playlists, check what to export, click Export

### Path B: Without Spotify (public playlists only)

> **No Spotify Premium required** — Path B uses the server's Client Credentials flow, which works with any Spotify account (or no account at all) and is powered entirely by the app's own Spotify developer credentials. This is the path to take if you're on a free Spotify account.

1. **Enter Navidrome** – Fill in your Navidrome server URL, username, and password
2. **Click "Continue without Spotify"** on the login page
3. **Paste a public Spotify playlist URL** into the search box on the dashboard
4. **Click Import** (the green button next to the search box)
5. **Select & Export** – The imported playlist is auto-selected; click Export

> **Tip:** The search field does double duty — type text to filter, or paste a Spotify URL and the import button enables automatically.

---

## 🎯 How It Works

### Matching Strategy Chain

1. **ISRC** → Exact match via unique recording code
2. **Fuzzy** → Similarity matching (80% threshold)
3. **Strict** → Normalized exact string match

Unmatched tracks can be exported as JSON for later addition to Navidrome.

---

## 📸 Screenshots

|              Login              |             Dashboard              |                    Export Progress                    |
| :-----------------------------: | :--------------------------------: | :---------------------------------------------------: |
| ![Login](public/login-page.png) | ![Dashboard](public/dashboard.png) | ![Progress](public/dashboard-exporting-playlists.png) |
| Connect to Spotify & Navidrome  |    Browse and select playlists     |              Real-time progress tracking              |

---

## ⚙️ Setup

### Prerequisites

- Node.js 20.9+ (the minimum for Next.js 16); self-hosted mode needs Node.js 24, which Docker and CI use
- Spotify Developer account
- Spotify account — **Premium is only required if you want to export your own personal/private playlists.** Public playlist imports work with a free Spotify account (or no Spotify account at all — only your app's dev-mode keys are used).
- Running Navidrome instance

### Local Development

```bash
# Clone & install
git clone https://github.com/betsha1830/navispot.git
cd navispot
bun install

# Configure
cp .env.example .env.local
# Edit .env.local with your credentials

# Run
bun dev
```

> **Note:** Spotify requires HTTPS for redirect URIs. If you're developing locally, use `bun dev --experimental-https` instead of `bun dev`. This generates a self-signed cert and serves your app over HTTPS at `https://localhost:3000`. You may also need to use your local network address (e.g., `https://192.168.x.x:3000`) and add it as a redirect URI in the Spotify Developer Dashboard.

**Spotify Setup:**

1. Create app at [Spotify Developer Dashboard](https://developer.spotify.com/dashboard)
2. Add one of the following as your Redirect URI. or to Redirect URIs. Spotify only allows the following loopback addresses: `http://127.0.0.1:PORT` or `http://[::1]:PORT`
  1. localhost: `http://127.0.0.1:3000/api/auth/callback`
  2. Remote host: `https://your-domain.com/api/auth/callback`
4. Copy Client ID & Secret to `.env.local`

---

## 📦 Deployment

### Docker (Recommended)

```bash
docker compose up -d
```

**Production Variables:**

```env
SPOTIFY_REDIRECT_URI=https://your-domain.com/api/auth/callback # localhost: http://127.0.0.1:3000/api/auth/callback
NEXT_PUBLIC_APP_URL=https://your-domain.com #localhost: http://127.0.0.1:3000
```

Update Spotify Dashboard with your production redirect URI.

### Self-hosted mode

Self-hosted mode lets the NaviSpot server talk to your Navidrome, and optionally your Lidarr, on its own, so syncing can run on the server rather than only while a browser tab is open, and missing songs can be requested from Lidarr. Hosted mode and the browser login are unchanged: leave these variables unset and nothing differs.

```env
NAVIDROME_URL=http://navidrome:4533
NAVIDROME_USERNAME=your-admin-user
NAVIDROME_PASSWORD=your-password
NAVISPOT_ACCESS_CODE=your-access-code   # at least 12 characters
# NAVISPOT_DATA_DIR=./data   # optional, defaults to ./data
# LIDARR_URL=http://lidarr:8686   # optional, needs both Lidarr variables
# LIDARR_API_KEY=
# LIDARR_ROOT_FOLDER=/music   # optional, see below
# LIDARR_QUALITY_PROFILE=Lossless   # optional
# LIDARR_METADATA_PROFILE=Standard   # optional
# HARMONY_URL=https://harmony.pulsewidth.org.uk   # optional, https only
# NAVISPOT_TRUSTED_PROXY=true   # set when NaviSpot sits behind a reverse proxy
```

- When NaviSpot adds an artist to Lidarr, it uses the first root folder, quality profile and metadata profile that Lidarr lists. Set `LIDARR_ROOT_FOLDER` (a path Lidarr already has as a root folder), `LIDARR_QUALITY_PROFILE` and `LIDARR_METADATA_PROFILE` (matched by exact name) to choose different ones. If a name does not exist in Lidarr, the request fails with a clear message rather than falling back. When asking for a single, NaviSpot switches to a metadata profile that allows singles if yours does not.
- `HARMONY_URL` is the Harmony instance (a MusicBrainz release seeder) that NaviSpot links to for songs MusicBrainz lacks. It defaults to the public instance at `https://harmony.pulsewidth.org.uk` and must be an `https` URL. Settings shows whether it can be reached.
- Self-hosted mode needs Node.js 24 (its store uses the built-in `node:sqlite`). The Docker image and CI already use Node.js 24; hosted mode runs on any supported Node.js version.
- The mode is on only when all four of `NAVIDROME_URL`, `NAVIDROME_USERNAME`, `NAVIDROME_PASSWORD` and `NAVISPOT_ACCESS_CODE` are set.
- The Navidrome account must be an admin, so NaviSpot can start library scans.
- In Docker the store (`navispot.db`) lives in the `navispot-data` volume, mounted at `/app/data`; keep the volume to retain state across restarts. Under `next dev` or `next start` it lives in `./data`.
- `NAVISPOT_DATA_DIR` changes the location; in Docker it must stay inside the mounted `/app/data`.
- Enter the access code in **Settings → Self-hosted** to see the connection checks.
- Behind a reverse proxy (Traefik, nginx, Caddy, Cloudflare Tunnel), set `NAVISPOT_TRUSTED_PROXY=true` so wrong access codes are counted per visitor. Without it, wrong codes from everyone count together, and 10 wrong codes in 15 minutes pause access-code checks for everyone for 15 minutes, the right code included; the browser then stops asking and says how long is left. Only set it when a proxy really sits in front of NaviSpot, because it trusts the visitor address the proxy passes on.
- When the variables are only partly set or invalid, the mode stays off, the server logs a warning naming the variable at fault, and the same message is returned by `/api/self-hosted/status`.

#### Exporting playlists on the server

Once you have entered the access code, exporting a playlist hands it to the NaviSpot server instead of running it in your browser. Once every playlist shows as sent, you can close the tab and the server finishes the matching. Until the server has accepted your access code, playlists are not exported at all: NaviSpot asks you to enter it in **Settings → Self-hosted** first.

- The server keeps a copy of each exported Spotify playlist. About every 30 seconds it matches any songs it has not checked yet against Navidrome, then writes the Navidrome playlist with the matched songs in Spotify order.
- It recognises its own playlists by a note in the Navidrome playlist's comment, so exporting the same playlist again updates that playlist rather than creating a second one.
- Songs that are not in Navidrome yet are left out for now. After every Navidrome library scan, the server checks those songs again and adds any that have arrived, keeping the Spotify order. Songs that have gone from Navidrome are taken out at the same time.
- Without Lidarr, a missing song only appears once you add it to your library some other way and Navidrome scans it. With Lidarr set up, you can ask for it to be downloaded, as described below.
- Liked Songs are still exported from the browser, as in hosted mode.

#### Requesting missing songs from Lidarr

When `LIDARR_URL` and `LIDARR_API_KEY` are set, NaviSpot can ask Lidarr to download the songs a playlist is missing. Nothing is sent to Lidarr until you have reviewed and confirmed it.

- Once the server has checked a playlist against Navidrome, the playlist shows a **Find N missing songs in Lidarr** button. Clicking it looks up each missing song in Lidarr, by its ISRC where Spotify has one and otherwise by title and artist, and shows the release (album, EP or single) it belongs to. When neither finds the song, which happens for small or very new artists Lidarr's search does not know, NaviSpot also searches MusicBrainz by artist and title. Songs that none of these find show as not found in the review. Pointing at or tabbing to the button already starts reading Lidarr's artists and looking the songs up in MusicBrainz, so the review opens sooner; this happens at most once every 2 minutes per playlist, and only for the playlist you reach.
- MusicBrainz, which Lidarr's own metadata server also relies on, is often busy. NaviSpot keeps retrying a busy lookup for about 10 seconds while you review missing songs (30 seconds in the background), and caches answers for a day. Songs that still could not be looked up are tried once more automatically 3 seconds after the review has looked everything up. Any still busy after that are listed apart from the songs not found, with a **Try again** button that looks up just those songs again.
- When NaviSpot finds nothing, or the wrong release, use **Find it myself** (on a not-found song or album) or **Wrong release? Choose another** (on a release). It has an **Artist** and a **Release** box, filled in with the song's artist (without a qualifier such as "(NYC)", as MusicBrainz and Lidarr call the band "Irate") and album, which you can edit. It searches Lidarr and MusicBrainz and lists the releases by that artist with that title first (ignoring case and punctuation, so "1134" finds "11:34", and including longer editions such as "Serotonin (Deluxe)"), then the artist's other releases on MusicBrainz, newest first, each with the artist's MusicBrainz note (for example "US hardcore band, NYC"). Leave Release empty to list only the artist's releases. **Pick** puts the songs on that release, after the same checks as any other release; a release only MusicBrainz knows may need a while before Lidarr has it. When the release is not on MusicBrainz yet, the search says so and offers **Add to MusicBrainz**. When MusicBrainz is busy, only Lidarr's results are shown.
- In the review you choose which releases to request, and for each one whether to ask for the full release or only the single. Then press **Request N releases**. A release several songs share is requested once.
- For each release you confirm, NaviSpot adds the artist to Lidarr if it is not there yet, with "monitor new albums" turned off so Lidarr does not start downloading the artist's whole catalogue. It then monitors that one album, asks Lidarr to search for it, and checks that the search really ran. It does not delete or unmonitor anything in Lidarr. NaviSpot also monitors the artist of every album it requests, once, when it asks Lidarr for the album, including an artist already in Lidarr that you had unmonitored. After that it leaves the artist alone, so you can unmonitor it again. If that artist has "monitor new albums" turned on in Lidarr, Lidarr will grab the artist's new releases as well.
- Lidarr cannot import into two artists with the same name ("Expected one artist, but found 2"). So NaviSpot will not add an artist when Lidarr already has a different artist of that name: the review shows such a release as not requestable with the reason, and a request for it gives up at once with the same message.
- The server then follows each request through Lidarr: searching, downloading, importing and finally in your library. At most three requests search or download at once; the rest wait their turn.
- If Lidarr cannot get a release, NaviSpot tries again after 1 hour, then 6 hours, then 1 day, then 3 days. If the last try also fails, it gives up and marks the songs as unavailable. There is no button to try again yet; `POST /api/sync/requests/{id}/retry` (with the access code in the `X-NaviSpot-Access-Code` header) starts a failed or given-up request over.
- Lidarr can reject every release it finds with "Album duration is 0" when MusicBrainz has no track lengths for the release. The request then fails and is retried as above. Adding the track lengths in MusicBrainz (the request then shows in Needs you with an **Add to MusicBrainz** button), or grabbing the release by hand in Lidarr, fixes it.
- Songs MusicBrainz lacks are grouped by album (same album name and first artist), and each album shows one **Add to MusicBrainz** button. It opens Harmony in a new tab, prefilled from the Spotify album (see `HARMONY_URL` above), so you can submit the release to MusicBrainz. Each of the album's songs then waits: NaviSpot checks again after 1 hour, 6 hours, then daily for 30 days, and requests it once Lidarr's metadata has the release. Lidarr's metadata server can lag behind MusicBrainz, so this can take a while. **Undo** stops one song's waiting. A song that Navidrome gets in the meantime stops waiting by itself.
- A download Lidarr will not import moves to **Needs you**, with Lidarr's reason and these buttons. NaviSpot only acts on downloads of releases it requested.
  - **Try a different download** blocklists that release in Lidarr and searches again. The files stay in the download client; NaviSpot never asks Lidarr to remove them.
  - **Import by hand in Lidarr** links to Lidarr's queue. NaviSpot notices the import on its next check.
  - **Add to MusicBrainz** appears only for "Album duration is 0".
  - **Stop** gives up on the request.
- A release that is already downloaded but not imported shows as "Downloaded, waiting for import in Lidarr" and cannot be requested again. Playlist rows show a count badge for the songs that are waiting or need you.
- Downloaded songs arrive in the playlist after Navidrome's next library scan, in their Spotify position, in the same way as any other song that turns up in your library.

### Live Site + Local Navidrome (Cloudflare Tunnel)

The hosted demo is served over HTTPS, and browsers block plain-HTTP requests
from HTTPS pages. A LAN address like `http://192.168.1.50:4533` will fail even
though the server is reachable from your network. Give Navidrome an HTTPS URL
instead — a tunnel does that without opening a port on your router.

**1. Install `cloudflared` on the machine running Navidrome**

```bash
# macOS
brew install cloudflared

# Windows
winget install --id Cloudflare.cloudflared

# Linux (Debian/Ubuntu)
curl -L -o cloudflared.deb \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i cloudflared.deb
```

Or use Docker, if you'd rather not install anything:

```bash
docker run --rm --network host cloudflare/cloudflared:latest \
  tunnel --url http://localhost:4533
```

**2. Start the tunnel, pointing at your Navidrome** (default port `4533`)

```bash
cloudflared tunnel --url http://localhost:4533
```

If Navidrome runs on a different machine or port, use that address instead.

**3. Copy the URL from the output**

```text
https://random-words-here.trycloudflare.com
```

**4. Open the live site and use that URL**

Go to [navispot.gaga.pro.et](https://navispot.gaga.pro.et/), enter the tunnel
URL as your server address, and log in with your normal Navidrome credentials.
Keep the tunnel command running while you use the site.

**Notes**

- The `trycloudflare.com` hostname is random and changes every time the tunnel
  restarts, so you'll need to re-enter it in NaviSpot. For a fixed address, set
  up a named Cloudflare tunnel (requires a free Cloudflare account and a domain
  you own), or use Tailscale instead: `tailscale serve --bg 4533`.
- The tunnel URL is reachable from the internet, protected only by your
  Navidrome login. Stop the tunnel when you're done.

---

## 💝 Donations

If NaviSpot helps you migrate your music library, consider supporting development:

| Coin           | Address                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------- |
| **BTC**        | `bc1q8madmx95n2ve8e7xr38d2fyldafxjg25ffeuts`                                                      |
| **ETH**        | `0xFee844879Bd716BE64580b8D2B8835ff76622671`                                                      |
| **BCH**        | `qqep38q5t9fm3kxe96pek4cr49xz3u4exsq0x9t4xe`                                                      |
| **TRX**        | `TM5evHNFfcy2WbrDbMpUMZdKotZw958WcG`                                                              |
| **SOL**        | `9tXhy1xhs1MkXVonNkozwxwYHHwH4iifjrFakeY5wS55`                                                    |
| **XNO (NANO)** | `nano_371m8ijecct9csm18eubojmfkf7rt1bxq4frs43bo5ybmsbpwxyywhqz9wh3`                               |
| **POL**        | `0xFee844879Bd716BE64580b8D2B8835ff76622671`                                                      |
| **LTC**        | `ltc1qaf5an5qultyw47xjees3d7uwnext2rszg93njj`                                                     |
| **XMR**        | `84euv4YWNe4WGBm8hrPWKV8PSQpGvRzsFB9jyWhSCs45Z13mfU8qAyARaiqjc9CPCcSspyprd4Qv1KfbSVaHwxH9HRNmTjC` |

**[❤️ Support on Patreon](https://www.patreon.com/667702/join)** · **[❤️ Support on Patreon with one-time donation](https://www.patreon.com/posts/one-time-support-153508783?utm_medium=clipboard_copy&utm_source=copyLink&utm_campaign=postshare_creator&utm_content=join_link)**

Your support helps maintain and improve this open-source project! 🙏

---

## 🐛 Bug Reports & Feature Requests

Found a bug or have a feature idea? We welcome your feedback!

### Reporting Bugs 🐞

Please [open an issue](../../issues/new?labels=bug) and include:

- **Error messages** (screenshots or console logs)
- **Spotify account type** (Free or Premium)
- **Navidrome setup** (Local or Remote server)
- **Browser** you're using to access NaviSpot
- **Steps to reproduce** the issue
- **Expected vs actual behavior**

### Requesting Features ✨

Please [open an issue](../../issues/new?labels=enhancement) and include:

- **Feature description** – What you'd like to see
- **Use case** – Why this would be helpful
- **Any examples** from other apps (if applicable)

We appreciate detailed reports that help us improve NaviSpot for everyone!

---

## 🛠️ Tech Stack

- **Framework:** Next.js 16 (App Router)
- **Language:** TypeScript
- **Styling:** Tailwind CSS
- **APIs:** Spotify Web API (User Auth + Client Credentials), Navidrome Subsonic API
- **HTTP (server-side):** Node's built-in `https` module for the public-client flow (bypasses `undici` connection timeouts that some environments hit with `fetch`)

### Spotify App Configuration Notes

- The app only requests three scopes: `playlist-read-private`, `playlist-read-collaborative`, `user-library-read`. No write scopes.
- In **Development Mode**, only the app owner and explicitly added users can complete the OAuth flow. The Client Credentials flow (used for public playlist imports) has no such restriction — your dev-mode keys are enough.
- The public-client server route caches the Client Credentials token in memory for its full 1-hour lifetime, so repeated imports of public playlists don't re-authenticate.

---

## 📚 Documentation

Feature docs available in `docs/`:

| Phase  | Features                                          |
| ------ | ------------------------------------------------- |
| **F1** | Setup, OAuth, API Clients, Auth                   |
| **F2** | Matching (ISRC, Fuzzy, Strict), Export, Favorites |
| **F3** | UI Components, Dashboard, Progress Tracking       |

See [full feature index](docs/) for details.

---

## 👥 Contributors

We appreciate all contributions to NaviSpot!

<a href="https://github.com/FaKiieZ"><img src="https://github.com/FaKiieZ.png" width="50" height="50" alt="FaKiieZ" style="border-radius: 50%; margin: 5px;"></a>
<a href="https://github.com/WB2024"><img src="https://github.com/WB2024.png" width="50" height="50" alt="WB2024" style="border-radius: 50%; margin: 5px;"></a>
<a href="https://github.com/drunkrhin0"><img src="https://github.com/drunkrhin0.png" width="50" height="50" alt="drunkrhin0" style="border-radius: 50%; margin: 5px;"></a>

Want to contribute? Check out our [issue tracker](../../issues) for ways to help!

---

## 📝 License

MIT License – Open Source

Copyright (c) 2026 NaviSpot

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
