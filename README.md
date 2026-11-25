# Kobo Tester Desktop

A small desktop app for **testing KoboToolbox forms on your computer**. Pull forms from your Kobo account, fill them in locally, and check that skip logic, constraints, calculations, choice filters and repeats behave the way you expect. Nothing gets submitted to Kobo, so your real data stays clean.

## Features

- **Pull forms from Kobo.** Lists every form in your account (deployed, draft and archived) and downloads the compiled XForm. You get the *latest saved version*, so you can test changes before you deploy them.
- **Fill forms offline** with live:
  - relevance (skip logic) for questions, groups and repeats
  - constraints with your custom messages, and required fields
  - calculations, `${field}` references in labels, `jr:choice-name()`
  - `choice_filter` (cascading selects) and `select_one_from_file`-style secondary instances embedded in the form
  - repeats, including `repeat_count`
  - multiple languages (switch with the language menu)
- **Data panel.** Shows the live instance XML, every validation problem (click one to jump to it) and any expression the engine couldn't evaluate.
- **Save test entries** as complete or draft, reopen and edit them, download each one as XML, or export them all to CSV.
- **Import an XForm `.xml` file** or try the built-in sample form without a Kobo account.

## Requirements

- [Node.js](https://nodejs.org) 18 or newer (the LTS installer is fine). There are no other dependencies and no `npm install` step.

## Run it

**Windows:** double-click **`Start Kobo Tester.bat`**.
**macOS / Linux:** double-click or run `./start.command`.
**Any platform:** `node server.js` (or `npm start`).

The app opens in its own window (Edge app mode on Windows, otherwise your browser) at `http://127.0.0.1:8737`. Keep the console window open while you use it, and close it to quit.

Options: `node server.js --port 9000` picks a different port, and `--no-open` skips opening a window.

## Connect to Kobo

1. Open **Settings**.
2. Pick your server: Global (`kf.kobotoolbox.org`), EU (`eu.kobotoolbox.org`), Humanitarian, or a self-hosted URL.
3. Either paste your **API token** (in Kobo: profile icon → *Account Settings* → *Security* → *API Key*), or log in with your **username and password**. The password is only used once to fetch your token and is never stored.
4. Go to **Forms → Load my Kobo forms → Download**.

## Where things are stored

Everything lives in `~/.kobo-tester/` (on Windows: `C:\Users\<you>\.kobo-tester\`):

```
config.json          server URL + API token (readable by your user account only)
forms/<uid>.xml      downloaded XForms
forms/<uid>.json     form metadata
submissions/<uid>/   your test entries (.xml + .json)
```

To use a different folder, set the `KOBO_TESTER_HOME` environment variable.

The server listens on `127.0.0.1` only and refuses API calls from other websites. Your token is sent only to the Kobo server you configured.

## What it doesn't do (yet)

This is a testing tool, not a full replacement for Enketo or KoboCollect:

- Media in labels (images, audio, video) is listed by file name but not displayed.
- External CSV/XML files used by `pulldata()`, `select_one_from_file` with external files, or `search()` aren't downloaded.
- For photo, audio and file questions, only the selected file's name is recorded.
- Geopoint questions take typed coordinates. There's also a "Use my location" button.
- Forms are shown on one scrolling page. `field-list` and `pages` styles aren't paginated.
- Entries can't be submitted to Kobo, on purpose. Export them as XML or CSV instead.
- XLSForm spreadsheets aren't compiled locally. Upload them to Kobo first, or convert them with [pyxform](https://github.com/XLSForm/pyxform).

If a form uses an XPath function the engine doesn't support, the problem appears in the **Data panel** under *Expression errors* and the rest of the form keeps working.

## Development

```
npm test          # engine tests (XPath, relevance, repeats, calculations, validation)
```

Project layout:

```
server.js             local HTTP server, Kobo API proxy, file storage
public/index.html     app shell
public/js/xml.js      tiny XML parser / serializer
public/js/xpath.js    XPath 1.0 evaluator + ODK function library
public/js/form.js     XForm parsing and form session (relevance, calculations, repeats, validation)
public/js/render.js   renders a form session to the DOM
public/js/app.js      pages: forms list, settings, fill, submissions
public/sample-form.xml  demo form
```

The engine (`xml.js`, `xpath.js`, `form.js`) has no DOM dependencies, so it runs under Node for the tests.

## License

MIT
