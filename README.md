# Kobo Tester Desktop

A small desktop app for **testing KoboToolbox forms on your computer**. Pull forms from your Kobo account, fill them in locally, and check that skip logic, constraints, calculations, choice filters and repeats behave the way you expect. Nothing gets submitted to Kobo, so your real data stays clean.

Good for very large forms that run up against limits of KoboToolBox's Enketo online tester. Also, allows you test page displays as enumerators would see them in KoboCollect. 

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
- **Test scenarios.** Save a set of answers, for example a household roster of 6 (2 adults, 4 children), and load it into a new entry whenever you need it, including after the form is updated. You go straight to the part of the form you're testing. See [Test scenarios](#test-scenarios).
- **Synthetic data.** Fill a form automatically, as many times as you like, with an **AI agent** that plays respondents you describe, or with **random valid answers** (brute force). You get a dataset in Kobo's CSV format and a report of what broke. See [Synthetic data](#synthetic-data-ai-agent-and-brute-force).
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

## Test scenarios

Testing the end of a long form shouldn't mean refilling the household roster every time. A **scenario** is a saved set of answers that you can load into any new entry. This is similar to scenarios in the Survey Solutions Designer tester.

**Save one:** fill the form as far as you need, then click **Scenarios** in the form's toolbar. Give the scenario a name and an optional description, tick the **sections** to include, and click **Save scenario**.
- You can save the whole form or only some sections. For example, save just *Household* and *Household members*, so you can combine the roster with different answers later.
- To turn an entry you saved earlier into a scenario, click **Save as scenario** next to it on the test entries page.

**Load one:** open **Scenarios** and pick one.
- **New entry from this** starts a fresh entry with the scenario's answers, including every repeat entry (all 6 roster members), then jumps to the first unanswered question after the scenario's last answer.
- **Add to current answers** fills the scenario in on top of what you've already entered. If the scenario contains a repeat, its entries replace the ones in the form. This is how you combine scenarios, e.g. "6-person roster" + "head of household employed".

**After the form changes:** load the scenario into the new version as usual. Answers are matched by question path, and if a question has moved to another group, by its name (XLSForm names are unique). A report at the top of the form lists everything that didn't carry over cleanly:

- questions that were removed or renamed, or changed between question and group;
- answers that are no longer one of the choices (those are left out);
- answers that now fail a constraint;
- answers hidden by changed skip logic;
- questions that were found by name in a new place;
- the form version the scenario was saved with, if it differs.

Some details:
- Calculations, `start`/`end`, `deviceid` and the `meta` block aren't saved, since they're recalculated for each new entry.
- Values from `random()` calculations *are* saved, so a reloaded scenario selects the same random respondent or module.
- Each new entry still gets its own `instanceID`.
- **Export** saves a scenario as a `.scenario.json` file to share with colleagues, and **Import file…** adds one.
- Scenarios from other forms are listed too. Because answers are matched by name, a scenario from a similar form, such as another country's version of the questionnaire, can fill in the questions the two forms share.

Scenarios are kept separately from forms, so deleting and re-importing a form doesn't lose them.

## Synthetic data (AI agent and brute force)

Click **Synthetic data** next to a form on the Forms page. This is separate from filling the form by hand: runs are stored on their own and never mixed with your test entries.

1. Pick a **method**:
   - **AI agent** plays one respondent per interview. Describe the **respondent profiles** (e.g. "60% rural farming households, 40% displaced households in camps; about 1 in 10 refuses consent") and the **testing objectives** (e.g. "take every branch of the eligibility questions; try out-of-range ages to check the constraints; households with 15+ members"). The agent first writes a short brief for each interview that follows your profiles and objectives, then fills the form as that respondent.
   - **Brute force** picks random answers that the form accepts. It needs no AI and runs entirely on your computer, so it's good for hundreds of interviews.
2. Choose the **number of interviews**, the **fieldwork dates** and **interview length** (used for `start`, `end` and `today()`), and click **Start**. You can keep using the app while a run is going. Closing the window stops it.

How the interviews are filled:
- The form is walked like an enumerator would: only questions that are shown are answered, in order, and every answer goes through the form's own types, constraints, required fields, choice filters and repeat counts. A rejected answer isn't kept; the agent sees the form's message and tries again.
- The agent decides how many entries each repeat gets (repeats with a `repeat_count` follow it).
- If the agent doesn't answer a question, or keeps giving rejected answers, a random valid value is used instead, and the report says so.
- If your objectives ask for it, the agent may deliberately try an invalid value (say age 150). If the form **accepts** it, that is reported as a finding.

**The dataset:** each run writes CSV files like Kobo's CSV export with *XML values and headers*: group names in the headers (`hh/age`), a 1/0 column for each choice of a `select_multiple`, `_latitude`/`_longitude`/`_altitude`/`_precision` columns for geopoints, and `_id`, `_uuid`, `_submission_time`, `_status`, `__version__`, `_index` and so on at the end. Notes and the `meta` group are left out. Each **repeat group** gets its own CSV linked by `_parent_index`, like the sheets of Kobo's XLS export. The separator is `;` (Kobo's default) or `,`. **Download dataset (.zip)** on the run's report (or the ZIP link in the runs table) gives you all of a run's CSV files in one zip.

**The report** lists, for each run:
- **findings:** expression errors, required questions with no choices to pick from, questions where no value passes the constraint, invalid values the form accepted, problems left in a finished entry, and things the agent noticed (confusing wording, skip logic that shows a question that makes no sense for the respondent, a missing answer option…);
- **coverage:** questions that were never answered in any interview (unreachable, or always skipped) and choices never picked;
- every interview with its brief, its answers (including rejected ones) and an **Open in form** button that loads it into the form as a new, unsaved entry.

### Choosing the AI model

Set this up in **Settings › AI agent**. Pick a provider, paste its API key, then click **List models** to see the models your key can use and pick one:

| Provider | API key from | Notes |
|---|---|---|
| **Claude (Anthropic)** | console.anthropic.com › API keys, or `ANTHROPIC_API_KEY` | Default model `claude-opus-5-5` at *low* effort, enough for filling in answers; planning the interviews uses at least *medium*. The form description is cached, so later interviews in a run cost less. |
| **OpenAI** | platform.openai.com › API keys, or `OPENAI_API_KEY` | The model must support structured outputs (JSON schema). |
| **Google Gemini** | aistudio.google.com › Get API key, or `GEMINI_API_KEY` / `GOOGLE_API_KEY` | |
| **Other OpenAI-compatible API** | depends on the service | Any service with an OpenAI-style `/chat/completions` endpoint: OpenRouter (`https://openrouter.ai/api/v1`), Groq (`https://api.groq.com/openai/v1`), Mistral (`https://api.mistral.ai/v1`), Azure OpenAI (`https://YOUR-RESOURCE.openai.azure.com/openai/v1`), DeepSeek, Together, or a local server such as LM Studio (`http://localhost:1234/v1`) or vLLM. Give the base URL, the key if the service needs one, and the model name. If the service doesn't support JSON-schema output, plain JSON mode is used instead. |
| **Ollama** | none | Install [Ollama](https://ollama.com) and pull a model (e.g. `ollama pull qwen3:14b`). Nothing leaves your computer. Larger models follow the form more reliably; raise the context window if your form is long. |

**Planning model (optional).** A run has two kinds of requests: planning, which happens once per run (the interview briefs, each household's members, and finding the roster questions), and filling in the interviews, turn by turn, which is most of the requests. Under the model there is a separate **Planning model** (and, for Claude, **Planning effort**) so planning can use a stronger model than filling, e.g. `claude-opus-5-5` at *high* effort to plan and `claude-sonnet-5-5` or `claude-haiku-5-5` at *low* effort to fill. Leave it blank to plan with the interview model. It is saved per provider, and the run's report shows which model planned it.

Each provider's key is saved separately, so you can switch providers without re-entering keys. Keys are stored in `config.json` and only sent to the provider they belong to. With any provider except Ollama (or a local OpenAI-compatible server), the form's questions and the generated answers are sent to that provider.

**Go deeper into the form (brute force).** Purely random answers rarely get past screening questions: one "no consent" or "not at home" and the interview is over. The *Go deeper* slider (default 80%) sets how often brute force looks ahead instead: for a question the form branches on, it tries each kind of answer and keeps the one that leaves the most of the form still to answer, and repeat groups get at least one entry. At 0% every answer is random; at 100% screen-out answers are almost never picked; in between you get mostly long interviews with some screen-outs and skipped sections. The lookahead only sees one question ahead, so a gate that depends on several answers together is still reached less often. Looking ahead makes brute force slower on long forms (on a 2,400-question form at 80%: about 4× the time per answer of purely random answers, and interviews are 3–4× longer, so roughly 10 s instead of 1 s per interview).

**Plan each household's members up front (AI agent, on by default).** On forms with a household roster, most turns go on the same few questions for every member. With this setting the run first asks the model once which roster questions record a member's name, age, sex, relationship and birth year/month, which choice codes mean what, and in what order the form wants members listed (e.g. respondent first, then the head). The planner then lists each interview's members along with its brief, and those roster answers are entered directly from the plan instead of being asked turn by turn; the agent sees the household in its brief and answers everything else. A planned answer waits until the questions it depends on are answered (a relationship list filtered by "are you the head?", for example), and if the form rejects it, the question goes to the agent as usual (reported as *Planned answer rejected*). Mappings the model gets wrong about the form (a question or repeat that doesn't exist, a choice value not in the list) are dropped. Answers from the plan show as `plan` in each interview's answer list.

**Long forms.** The agent gets an outline of the whole form plus the questions currently on screen. For very long forms (more than about 120,000 characters of outline, e.g. 2,000+ questions) the outline is shortened to section names, their conditions and question names; each question still comes with its full text and choices when it is asked. Older turns of the conversation are replaced by a recap of the answers so far. A long interview can still take dozens of requests, so try a few interviews first and raise **Max turns** in Advanced if interviews hit the limit. The note under that setting shows how many questions the form has and, after an AI run, how many answers per turn it actually averaged (often 5–10 on forms with rosters and cascading lists), so you can set the limit to roughly the answers a full interview needs divided by that number.

Use **Save & test** to check the connection. In **Advanced** on the run page you can set how many interviews run at the same time, how many questions the agent sees per turn, a random seed (the same seed with brute force gives the same data, including the form's own `random()` calculations), the CSV separator and the `_submitted_by` name.

## External files (CSV / XML / GeoJSON)

When you download or **Refresh** a form, the app also downloads:

- every file on the form's **Settings → Media** page in Kobo (CSV lookups, images, audio and so on, including files added by URL), and
- the XML for each **linked project** (Kobo's dynamic data attachments). These contain the *current* submissions of the source project, so refresh to pick up new data.

If a file the form needs is missing, a yellow warning names it with an **Upload it** button. You can also use **Data panel → + Add or replace a media file** to try different lookup data or to supply files for an imported XForm. Files you add by hand are kept when you refresh from Kobo, unless Kobo has a file with the same name.


## Where things are stored

Everything is stored in `~/.kobo-tester/` (on Windows: `C:\Users\<you>\.kobo-tester\`):

```
config.json          server URL + API token, AI settings (readable by your user account only)
forms/<uid>.xml      downloaded XForms
forms/<uid>.json     form metadata
forms/<uid>.media/   the form's media files (CSV, XML, images...)
submissions/<uid>/   your test entries (.xml + .json)
scenarios/<id>.json  saved test scenarios (kept even if you delete the form)
synthetic/<uid>/<run>/  synthetic-data runs: run.json, interviews/*.json, files/*.csv
```

To use a different folder, set the `KOBO_TESTER_HOME` environment variable.

## What it doesn't do (yet)

This is a testing tool, not a full replacement for Enketo or KoboCollect:

- For photo, audio and file questions, only the selected file's name is recorded.
- Geopoint questions take typed coordinates. There's also a "Use my location" button.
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
git tag v0.3.2 && git push origin v0.3.2
```

The *Release* GitHub Action runs the tests, builds the zip and publishes it on the Releases page.
```
Project layout:

server.cjs            local HTTP server, Kobo API proxy, AI model relay (Anthropic / Ollama), file storage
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
public/js/scenario.js test scenarios: capture answers, load them into a (newer) form, report differences
public/js/synth.js    synthetic interviews: walk the form, agent prompts, random answers, findings, coverage
public/js/koboexport.js  Kobo-style CSV export (main table + one table per repeat)
public/js/synthetic.js   synthetic data page: runs, progress, report
public/js/app.js      pages: forms list, settings, fill, submissions
public/sample-form.xml  demo form (uses public/sample-media/)
```

The engine (`xml.js`, `xpath.js`, `form.js`) has no DOM dependencies, so it runs under Node for the tests.

