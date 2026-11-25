# Kobo Tester Desktop

A small desktop app for **testing KoboToolbox forms on your computer**. Pull forms from your Kobo account, fill them in locally, and check that skip logic, constraints, calculations, choice filters and repeats behave the way you expect. Nothing gets submitted to Kobo, so your real data stays clean.

## Features

- **Pull forms from Kobo.** Lists every form in your account (deployed, draft and archived) and downloads the compiled XForm along with all of its media files. You get the *latest saved version*, so you can test changes before you deploy them.
- **Fill forms offline** with live:
  - relevance (skip logic) for questions, groups and repeats
  - constraints with your custom messages, and required fields
  - calculations, `${field}` references in labels, `jr:choice-name()`
  - `choice_filter` (cascading selects), including filters on external lists
  - **external files from the form's media**: `select_one_from_file` / `select_multiple_from_file` (CSV, XML, GeoJSON), `pulldata()` lookups and Kobo linked projects ("dynamic data attachments")
  - `select_one_external` (choices from `itemsets.csv` / the `external_choices` sheet) and Collect's `search()` appearance
  - a filter box on long choice lists and on `autocomplete` / `search` appearances
  - images, audio and video in question and choice labels
  - repeats, including `repeat_count`
  - multiple languages (switch with the language menu)
- **Data panel.** Shows the live instance XML, every validation problem (click one to jump to it), any expression the engine couldn't evaluate, and the form's media files.
- **Save test entries** as complete or draft, reopen and edit them, download each one as XML, or export them all to CSV.
- **Import an XForm `.xml` file** or try the built-in sample form without a Kobo account.

## Install (Windows)

1. Install [Node.js](https://nodejs.org) 18 or newer, if you don't already have it. The LTS installer is fine.
2. Download **`Kobo-Tester-<version>-windows.zip`** from the repo's [**Releases**](../../releases/latest) page.
3. Right-click the zip and choose **Extract All**, then double-click **`Install Kobo Tester.cmd`** in the extracted folder.

The installer doesn't need admin rights. It:
- copies the app to `%LOCALAPPDATA%\Programs\Kobo Tester`;
- adds **Kobo Tester** shortcuts to the Start menu and the desktop;
- adds an entry in **Settings › Apps**, so you can uninstall it there.

Kobo Tester opens in its own window, runs without a console window, and quits when you close that window. If you start it while it's already running, it opens another window onto the same app.

**To update,** download the new zip and run its installer. Your forms, test entries and Kobo token stay in `%USERPROFILE%\.kobo-tester`, and installing or uninstalling never touches them. If something goes wrong, look in `%USERPROFILE%\.kobo-tester\kobo-tester.log`.

> **Why not a plain `.exe`?** Many organization-managed PCs block unsigned executables that are new to Microsoft's reputation service. One example is the Defender attack-surface-reduction rule "Block executable files from running unless they meet a prevalence, age, or trusted list criterion". The installer avoids this by running the app on the Node.js you already have installed, which is signed and trusted.
>
> `npm run build:exe` still builds a self-contained `dist/Kobo Tester.exe` (about 100 MB, with Node built in). It works on PCs without that rule, or once IT allowlists or signs it.

## Run from source (any platform)

**Windows:** double-click **`Start Kobo Tester.bat`**.
**macOS / Linux:** double-click or run `./start.command`.
**Any platform:** `node server.cjs` (or `npm start`).

The app opens in its own window (Edge or Chrome app mode, otherwise your browser) at `http://127.0.0.1:8737`. Keep the console open while you use it, and press Ctrl+C to quit.

Options:
- `--port 9000` picks a different port.
- `--no-open` skips opening a window.
- `--exit-when-closed` quits when the last app window closes.

## Connect to Kobo

1. Open **Settings**.
2. Pick your server: Global (`kf.kobotoolbox.org`), EU (`eu.kobotoolbox.org`), Humanitarian, or a self-hosted URL.
3. Either paste your **API token** (in Kobo: profile icon → *Account Settings* → *Security* → *API Key*), or log in with your **username and password**. The password is only used once to fetch your token and is never stored.
4. Go to **Forms → Load my Kobo forms → Download**.

## External files (CSV / XML / GeoJSON)

When you download or **Refresh** a form, the app also downloads:

- every file on the form's **Settings → Media** page in Kobo (CSV lookups, images, audio and so on, including files added by URL), and
- the XML for each **linked project** (Kobo's dynamic data attachments). These contain the *current* submissions of the source project, so refresh to pick up new data.

Data files are loaded the same way ODK Collect loads them:

If a file the form needs is missing, a yellow warning names it with an **Upload it** button. You can also use **Data panel → + Add or replace a media file** to try different lookup data or to supply files for an imported XForm. Files you add by hand are kept when you refresh from Kobo, unless Kobo has a file with the same name.

## Where things are stored

Everything lives in `~/.kobo-tester/` (on Windows: `C:\Users\<you>\.kobo-tester\`):

```
config.json          server URL + API token (readable by your user account only)
forms/<uid>.xml      downloaded XForms
forms/<uid>.json     form metadata
forms/<uid>.media/   the form's media files (CSV, XML, images...)
submissions/<uid>/   your test entries (.xml + .json)
```

To use a different folder, set the `KOBO_TESTER_HOME` environment variable.

The server listens on `127.0.0.1` only and refuses API calls from other websites. Your token is sent only to the Kobo server you configured.

## What it doesn't do (yet)

This is a testing tool, not a full replacement for Enketo or KoboCollect:

- For photo, audio and file questions, only the selected file's name is recorded.
- Geopoint questions take typed coordinates. There's also a "Use my location" button.
- Formatting follows Collect's rules. Enketo is slightly stricter about spaces inside `** … **`, so a few labels may look different there.
- Entries can't be submitted to Kobo, on purpose. Export them as XML or CSV instead.
- XLSForm spreadsheets aren't compiled locally. Upload them to Kobo first, or convert them with [pyxform](https://github.com/XLSForm/pyxform).

If a form uses an XPath function the engine doesn't support, the problem appears in the **Data panel** under *Expression errors* and the rest of the form keeps working.

## Development

```
npm test          # engine tests (XPath, relevance, repeats, calculations, validation)
npm run package   # dist/Kobo-Tester-<version>-windows.zip (installer + app)
npm run build:exe # dist/Kobo Tester.exe (single executable; run with Node 26+ on Windows)
```

**Releasing:** bump `version` in `package.json`, commit, then tag and push:

```
git tag v0.2.2 && git push origin v0.2.2
```

The *Release* GitHub Action runs the tests, builds the zip and publishes it on the Releases page.
```

Project layout:

```
server.cjs            local HTTP server, Kobo API proxy, file storage
launch.cjs            starts the server in the background (used by the installed shortcuts)
installer/            Windows per-user installer script
scripts/              release zip and single-executable build scripts
public/index.html     app shell
public/js/xml.js      tiny XML parser / serializer
public/js/xpath.js    XPath 1.0 evaluator + ODK function library
public/js/form.js     XForm parsing and form session (relevance, calculations, repeats, validation)
public/js/external.js CSV / XML / GeoJSON media files → secondary instances
public/js/render.js   renders a form session to the DOM (pages / one-page views)
public/js/format.js   markdown + safe inline HTML for labels
public/js/app.js      pages: forms list, settings, fill, submissions
public/sample-form.xml  demo form (uses public/sample-media/)
```

The engine (`xml.js`, `xpath.js`, `form.js`) has no DOM dependencies, so it runs under Node for the tests.

