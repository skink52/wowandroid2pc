# wowandroid2pc

Play WoW Forever (`app.wowforever`), running on an Android phone, on a Windows PC: the PC shows the game and sends its keyboard and mouse to the phone. **Nothing is installed on the PC.** It is a web page that talks to the phone over USB (WebUSB) in Chrome or Edge. Built on [Tango / ya-webadb](https://github.com/yume-chan/ya-webadb) and [scrcpy](https://github.com/Genymobile/scrcpy).

## PC mode
The page gives the game its own monitor-shaped (16:9) screen on the phone instead of mirroring the phone's screen, so it renders like the PC game.

To get the PC interface, install the **PC edition** of the app from [skink52/wow-forever-android-to-pc releases](https://github.com/skink52/wow-forever-android-to-pc/releases/latest). On that screen it turns off WoW's gamepad interface, the on-screen controls and the FPS overlay. It keeps separate UI settings for PC and phone play, so playing on the phone still gets the handheld setup. It is signed with a different key from the official app, so uninstall the official one first. Your game files stay; you sign in again.

Your action bars, keybinds and macros come from Blizzard's servers when you log in, so the phone matches your PC install with nothing to copy, from any PC. The app keeps the game's server-sync settings switched on.

**Copy UI from PC** (optional) copies only what Blizzard doesn't sync: add-ons (tick *incl. add-ons*), their settings, and UI scale. Pick the PC's `World of Warcraft\_forever_` folder; the phone's old settings are kept in `WTF/Account.backup-…`. Add `?mirror=1` to the URL to mirror the phone's screen instead.

## Phone (one-time)
1. Settings → About phone → Software information → tap **Build number** 7 times.
2. Settings → Developer options → **USB debugging** on.

## Each session
1. Settings → Security and privacy → **Auto Blocker** off (it blocks USB debugging). Turn it back on when done.
2. When the phone asks **Allow USB debugging?**, tap **Allow**. Leave *Always allow* unticked if you don't want the PC remembered.

## PC
1. Plug in the phone and open the page in Chrome or Edge.
2. Click **Connect phone**, pick the phone, and tap **Allow** on the phone.
3. Click **Play fullscreen** or click the picture. To leave fullscreen, hold Esc.

After the first time, the browser remembers the phone, so with the page open it connects by itself when the phone is plugged in. You still tap Allow on the phone each time.

Options are set in the URL: `?vd=2560x1440` (PC-mode screen size, default 1080p shaped like your monitor), `?codec=h265`, `?bitrate=16` (in Mbit/s, default 8), `?fps=60`, `?size=1920` (largest dimension in pixels). Key auto-repeat is off (holding a key holds it in the game); `?keyrepeat=1` turns it on. If the picture falls behind, the page asks the phone for a fresh frame and skips the backlog.

## Troubleshooting
- **"Phone is busy"**: another ADB program on the PC (adb, scrcpy, Android Studio, another tab) is holding the phone. Close it.
- **Phone not listed in the picker**: set the phone's USB mode to *File transfer*, or try another cable or port.
- **"This browser can't do it"**: use Chrome or Edge. Some work PCs block WebUSB through policy.

## Build / hosting
`web/` is the source. `cd web && npm ci && npm run build` gives `web/dist/`. A single `index.html` is all you need. The workflow in `.github/workflows/pages.yml` publishes it to GitHub Pages. Pages needs the repo to be public, or a GitHub Pro/Team plan for a private repo. Enable it in Settings → Pages → Source: *GitHub Actions*.
