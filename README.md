# Kobo Tester Desktop

A small desktop app for **testing KoboToolbox forms on your computer**. Pull forms from your Kobo account, fill them in locally, and check that skip logic, constraints, calculations, choice filters and repeats behave the way you expect. Nothing gets submitted to Kobo, so your real data stays clean.

## Features

- **Pull forms from Kobo.** Lists every form in your account (deployed, draft and archived) and downloads the compiled XForm along with all of its media files. You get the *latest saved version*, so you can test changes before you deploy them.
- **Same page structure as KoboCollect / Enketo "pages".** One question per screen, `field-list` groups (and `field-list` repeats) on one screen, an "Add another …?" step after each repeat, and an end screen. **Next** won't move on until the page's required questions and constraints pass. Use **Back**, or **Jump to…** for any question. **View: one page** switches to Enketo's single scrolling page. The choice is remembered per form.
- **Formatted text, as in Collect.** `**bold**`, `*italic*`, `# headings`, lists, `[links](https://…)` and line breaks, plus inline HTML such as `<span style="color:red">`, `<u>`, `<b>`, `<br>` and `<font color>`. This applies to labels, hints, choices and constraint messages. Answers shown through `${field}` references are always displayed as plain text, and unsafe HTML (scripts, event handlers, `javascript:` links) is shown as text rather than run.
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

## External files (CSV / XML / GeoJSON)

When you download or **Refresh** a form, the app also downloads:

- every file on the form's **Settings → Media** page in Kobo (CSV lookups, images, audio and so on, including files added by URL), and
- the XML for each **linked project** (Kobo's dynamic data attachments). These contain the *current* submissions of the source project, so refresh to pick up new data.

Data files are loaded the same way ODK Collect loads them:

| In your XLSForm | File | How it's used |
|---|---|---|
| `select_one_from_file facilities.csv` | `facilities.csv` | each row is a choice (`name` → value, `label` → label); `choice_filter` works on any column |
| `pulldata('facilities', 'type', 'name', ${facility})` | `facilities.csv` | looks up a column by key |
| `instance('households')/root/item[...]`, linked project | `households.xml` | used as an XML instance |
| `select_one_from_file wells.geojson` | `wells.geojson` | each feature is a choice; `geometry` and `properties` are columns |
| `select_one_external village` + `external_choices` sheet | `itemsets.csv` | rows with `list_name` = `village`; `choice_filter` works on any column; labels from `label::<language>` or `label`. If Kobo has no `itemsets.csv` media file, the app builds one from the form's `external_choices` sheet. |
| appearance `search('markets', 'contains', 'name,town', ${q})` | `markets.csv` | Collect's rules: `contains` / `matches` / `startsWith` / `endsWith` (case-insensitive) over one or more columns, optional 6th-argument exact filter, `sortby` column ordering. The choice row's *name* is the value column, its *label* lists the display column(s) (`name, town` shows "Monday Market (town: Maiduguri)"), its *image* names an image column, and choices with numeric names stay as fixed choices (e.g. `99` Other). |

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
```

Project layout:

```
server.js             local HTTP server, Kobo API proxy, file storage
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

## License

MIT
