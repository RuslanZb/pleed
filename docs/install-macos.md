# Install on macOS

English · [Русский](install-macos.ru.md)

From nothing to your first transcript; most of the waiting is the model download. Works on Apple silicon (M1 and later) and Intel Macs.

You need:

- macOS with about 2 GB free for the speech model (more for the large ones, see [engines.md](engines.md#local-models)) and some room for recordings (32 kbit/s per audio track, deleted after 30 days by default).
- A browser: Chrome 116 or newer or another Chromium browser (Edge, Brave, Arc, Vivaldi, Opera, Yandex Browser), or Firefox 128 or newer or another Firefox browser (Zen, LibreWolf, Floorp). Not Safari.
- [uv](https://docs.astral.sh/uv/), the Python tool installer. If `uv --version` prints nothing, install it with Homebrew (`brew install uv`) or with uv's own installer:

  ```sh
  curl -LsSf https://astral.sh/uv/install.sh | sh
  ```

## 1. Install pleed

Pick the line for your Mac. `mlx` is the local engine for Apple silicon, `faster` the local engine for every other machine, `openai` adds the OpenAI cloud engine (it needs no extra packages; the other cloud engines are always included).

Apple silicon:

```sh
uv tool install "pleed[mlx,openai] @ git+https://github.com/Zaitun101/pleed#subdirectory=daemon"
```

Intel:

```sh
uv tool install "pleed[faster,openai] @ git+https://github.com/Zaitun101/pleed#subdirectory=daemon"
```

The built browser extension comes with the package, so Node.js is not needed. You need git; while the repository is private, git also needs access to it: a logged-in `gh`, an SSH key, or a token.

If the shell then says `command not found: pleed`, run `uv tool update-shell` and open a new terminal (it adds uv's tool folder to your `PATH`).

### Install from a checkout

If you want to change pleed or follow a branch, install from your own clone instead. The built extension is in the repository (`daemon/src/pleed/extension_dist/`), so this needs no Node.js either:

```sh
git clone https://github.com/Zaitun101/pleed
cd pleed
uv tool install "pleed[mlx,openai] @ ./daemon"
```

On an Intel Mac use `pleed[faster,openai]`. If you change the extension's code, rebuild that folder before installing (it needs [Node.js](https://nodejs.org/) 22.22.2+, 24.15.0+ or 26+): `cd extension && npm ci && node scripts/bundle.mjs`. See [CONTRIBUTING.md](../CONTRIBUTING.md).

## 2. Run the guided setup

```sh
pleed setup
```

It speaks English or Russian (system language, or `--lang en` / `--lang ru`) and goes through ten steps. Every step shows what it recommends; Enter takes it. When a step fails you can try again, answer differently or skip it, and the run always ends with the same checks `pleed doctor` makes.

1. **Welcome**: what will happen.
2. **System check**: macOS version, Python, free disk, whether port 47811 is free, and an existing install (your settings are kept).
3. **Transcription**: the engine recommended for this Mac (Apple silicon: `mlx-whisper`), the model with its download size, then the download with a progress bar. If you pick a cloud engine, the API key is asked with hidden input and stored in the keychain; a test request is sent only after you agree. See [engines.md](engines.md).
4. **Language and your name**: the language spoken in your calls (`auto` detects it per call) and the name for your own microphone track (empty: the name the call shows for you).
5. **Where transcripts go**: the folder (default `~/pleed/transcripts`), a preview of the file name, and the formats: Markdown, JSON, SRT, WebVTT, plain text.
6. **Recording**: per platform, on or off, and how recording starts: **Always**, **Ask** (default: a banner on every call) or **Manual** (only when you press record in the extension). See [privacy.md](privacy.md#consent-and-start-modes).
7. **Calendar** (optional): paste a calendar's secret iCal address so calls get their meeting titles. The help for Google, Yandex and Outlook is right there; details in [calendar.md](calendar.md).
8. **Background service**: installs a launchd agent (`io.github.pleed`) that starts pleed at login, and checks that it answers.
9. **Browser extension**: lists the browsers it finds, copies the extension into a stable folder, opens that folder and prints the steps to load it (below). Then it shows a large 6-digit pairing code and waits up to 10 minutes for the extension to use it.
10. **All set**: the result of every check, and how to make a test call.

**Keep the terminal open after step 9:** it is waiting for the pairing code while you do [3. Load the extension](#3-load-the-extension-in-your-browser) and [4. Pair the browser](#4-pair-the-browser) below. If it stops waiting (10 minutes), finish the setup anyway and get a new code later with `pleed pair`.

Run `pleed setup` again whenever you like: it keeps your settings, keys and recordings and offers to repair, review or continue.

For scripts, `pleed setup --non-interactive` asks nothing and uses the flags you give, else the current settings, else the recommendation for the machine (it never sends a test request to a cloud engine). Useful flags: `--engine <name>`, `--model <size or repo>`, `--output-dir <folder>`, `--formats markdown,json`, `--no-service`, `--no-extension`, `--yes` (download and install without asking), `--calendar-url-stdin` (reads a calendar address from standard input, never as an argument). See `pleed setup --help`.

## 3. Load the extension in your browser

The setup's step 9 does the copying and prints these steps with the real paths. To do it again later, or for another browser, run `pleed extension open` (add `--browser chrome`, `--browser zen` and so on; `pleed extension --help` lists the names). The extension lives in the pleed data folder, `~/Library/Application Support/pleed/extension/`, and keeps its path across updates.

**Chrome and other Chromium browsers**

1. Open `chrome://extensions` (paste it into the address bar; Edge: `edge://extensions`, Brave: `brave://extensions`).
2. Turn on **Developer mode** (the switch at the top right).
3. Press **Load unpacked** and choose `~/Library/Application Support/pleed/extension/chromium`. In the file dialog, Cmd+Shift+G lets you paste the path.
4. Pin pleed: the puzzle icon in the toolbar, then the pin next to pleed.

**Zen, LibreWolf, Floorp, Firefox Developer Edition, Nightly**

These keep an unsigned extension for good. Open `about:addons`, press the gear, **Install Add-on From File…** and choose `pleed.xpi` from `~/Library/Application Support/pleed/extension/` (`pleed extension path --browser zen` prints it). All of them except Zen first need `xpinstall.signatures.required` set to `false` in `about:config`. After an update Firefox may not grant the new sites to the extension: the popup then shows **Allow pleed on call sites**; press **Allow** and reload the call tabs ([troubleshooting](troubleshooting.md#firefox-zen-the-popup-says-allow-pleed-on-call-sites-or-the-record-button-stays-grey-on-a-call-page)).

**Firefox (release)**

Firefox keeps only signed extensions installed, and the signed build comes with the first release. Until then: open `about:debugging#/runtime/this-firefox`, press **Load Temporary Add-on…** and choose `manifest.json` in `~/Library/Application Support/pleed/extension/firefox`. It is gone after a browser restart; repeat the step then.

When the extension is installed it opens its welcome page:

![The extension's welcome page: install and start pleed, pair this browser, try a call](img/onboarding-light-en.png)

## 4. Pair the browser

Pairing lets this browser talk to pleed on your computer. Click the pleed icon in the toolbar and type the 6-digit code from the setup (or from `pleed pair`). A code works once, for 10 minutes. The welcome page has the same code boxes.

![The popup asking for the pairing code](img/popup-pair.png)

The popup then shows **Ready**. Pair another browser any time with `pleed pair`.

## 5. Make a test call

Open [meet.new](https://meet.new) and join the call. With the start mode **Ask**, a banner at the top centre of the page asks "Record this call?". Press **Record** (or **Record this call** in the popup). The toolbar icon turns red while it records.

![The popup while a call waits for consent](img/popup-consent.png)

Say a few sentences, then leave the call. Processing starts 2 minutes after the call ends and takes a little while; `pleed sessions` shows the state (`recording`, `ended`, `queued`, `processing`, `done`, `failed`) and the transcript appears in `~/pleed/transcripts`. The settings page (`pleed settings`) lists the call with a button that shows the file.

If something is off, `pleed doctor` names the problem and the command that fixes it; [troubleshooting.md](troubleshooting.md) explains each check.

## Update

```sh
uv tool upgrade pleed
```

This fetches the latest version from the same source and keeps every extra you installed, including the ones setup added later (such as `faster`) and a `--with` entry for GigaAM. Re-running the install command instead would replace that set with the extras on the command line.

From a checkout: `git pull`, then `uv tool install --reinstall-package pleed "pleed[mlx,openai] @ ./daemon"` from the repository folder. Name every extra you use: this command replaces the installed set.

Then run `pleed setup` once more and keep your settings: it registers the background service again with the new version and copies the new extension over the folders it installed before. Reload the extension in the browser (the circular arrow on its card in `chrome://extensions`; Firefox family with the `.xpi`: install the new `.xpi` the same way as the first time). Then reload the tabs of open calls. Until the browser reloads it, it keeps running the old build: `pleed doctor` (`extension_build`) and the popup warn about that.

## Uninstall

```sh
pleed uninstall
uv tool uninstall pleed
```

`pleed uninstall` removes the background service, the pairings, the settings, the recorded sessions and the keys pleed stored in the keychain. Transcripts already written to your output folders are never touched. `--keep-data` keeps settings, sessions and keys. Remove the extension in the browser yourself.
