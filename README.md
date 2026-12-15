# @yuyaxiong/dsh-usage-report

Token usage and cost dashboard for [DeepSeek Harness](https://www.deepseek.com/en/harness/), as a DSH bundle.

Every model call costs tokens, but a session log only records the conversation. This plugin
adds a **Settings → Usage** page that shows where the money went:

- cost / request / token cards for a chosen range,
- an hourly bar chart for a single day, daily charts for longer ranges,
- **a ledger split by model**: every model's cost, requests, tokens and share of the total,
- per-model panels with cost, request and token charts and a cost line in each panel title,
- **a per-purpose split** that separates conversation from auto review, session titles and compaction,
- a custom date range picker and CSV export,
- a manual price form for models outside the built-in table.

## Cost by model

The summary already prices every request per provider and model, so the page can group by
model as well as by purpose:

- **按模型拆分** lists each model with its cost (USD), requests, tokens and share of the
  range total. Click a row to filter the whole page to that model; click it again to clear.
- Each model's detail block repeats its total in the heading (`¥x.xx CNY · $y.yyyy`) and adds
  a cost chart next to the request and token charts.
- The CSV export carries `cost_cny` and one `total` row per model, so the export reconciles
  with the on-screen split.

## The purpose split

Auto review, session titles and compaction call the model through the same route as the
conversation, but they never write an `assistant/message` into the session log. Their tokens
are therefore invisible to any log-based accounting — including this plugin's own charts,
before 0.2.0.

The plugin now installs an `llm/stream` listener (`lib/tracker.js`). It passes chunks through
untouched and, when a call finishes, records the reported `usage` together with the call's
`purpose`:

| purpose | source |
| --- | --- |
| `conversation` | the agent loop; already durable as `assistant/message.usage` |
| `auto-review` | `dsh-experimental-auto-review` |
| `session-title` | `dsh-session-title-llm` |
| `compaction` | `dsh-compaction-basic` |
| `other` | any side call without a `purpose` |

The conversation is **not** recorded twice: the tracker skips requests that
`isAgentLoopRequest()` marks as loop-built, so the existing `assistant/message` record stays
the single source for conversation cost.

### Where the records go

1. **Session log (preferred).** When `@deepseek-ai/dsh-session` resolves, each side call becomes
   a `plugin:dsh-usage/llm-call` record. It is an ignorable event: it never enters the
   model-visible surface, and fork and resume carry it along.
2. **Local ledger (fallback).** When that module does not resolve — a profile is free not to
   install it — records are appended to `$DSH_HOME/storages/usage/ledger.jsonl` instead.

A call is written to exactly one place, so nothing is counted twice. When a session already
has side-call records, its `compaction/summary` usage is ignored: the tracker already covered it.

## Install

```bash
npm install -g @yuyaxiong/dsh-usage-report   # or let `dsh plugin` do it
dsh plugin --profile web add @yuyaxiong/dsh-usage-report
```

Then list the package in `dsh.profile.bundles` of your profile's `package.json`
(a plugin-market index does both steps for you).

Restart the host after install. The usage page appears under **Settings → Usage**.

Requires DSH `0.3.0-rc.2` or newer in the 0.3 line. For DSH 0.2.x, use version 0.4.1.

## Release

```bash
npm version patch --no-git-tag-version   # patch / minor / major
git commit -am "0.2.1"
git tag v0.2.1
git push && git push --tags
```

The tag push runs `.github/workflows/publish.yml`, which checks the tag against
`package.json` and publishes to npm. It needs a repository secret `NPM_TOKEN`:
a granular access token with **Bypass two-factor authentication**, `Read and write
(publish and stage)`, scoped to `@yuyaxiong`.

Manual publishing still works: `./scripts/publish.sh`.

## Pricing

Every `provider × model` route that appears in the logs gets a row in the **定价** panel at the
bottom of the page: requests, tokens, cost so far, which layer supplied the price, the current
unit price, three inputs (cache hit / cache miss / output, per 1M tokens), a currency selector
and Save / Clear. The exchange rate has its own row. Saved prices recompute the whole page.

- Built-in tiers are **USD**. Other vendors quote in **CNY** (Volcengine, for example): fill
  their list prices and pick `CNY`, otherwise the cost is overstated by the USD/CNY rate.
- The panel writes `$DSH_HOME/storages/usage/prices.json`; hand-editing the file still works.
- Saving a price flattens peak/off-peak into one rate for that route. Edit the file if you
  need separate peak and off-peak numbers.
- Saving no longer reloads the page: the row keeps `Saving…` until the recomputed numbers
  arrive, then shows `Saved` for a moment. Charts and scroll position stay where they were.

Costs are estimated, not billed. The built-in table follows
[DeepSeek's published prices](https://api-docs.deepseek.com/quick_start/pricing),
including peak/off-peak hours:

| per 1M tokens | deepseek-flash off/peak | deepseek-v4-pro off/peak |
| --- | --- | --- |
| input (cache hit) | $0.003 / $0.006 | $0.022 / $0.044 |
| input (cache miss) | $0.15 / $0.30 | $0.66 / $1.32 |
| output | $0.60 / $1.20 | $1.98 / $3.96 |

Override anything in `$DSH_HOME/storages/usage/prices.json`:

```json
{
  "usdCny": 7.1,
  "tiers": { "flash": { "hitPeak": 0.006, "hitOff": 0.003, "missPeak": 0.3, "missOff": 0.15, "outPeak": 1.2, "outOff": 0.6 } },
  "models": { "my-model": { "missPeak": 0.5, "outPeak": 2 } },
  "providers": { "my-gateway": { "models": { "gw-model": { "missPeak": 0.5, "outPeak": 2 } } } }
}
```

Resolution order: `providers[provider].models[model]` → `providers[provider].default`
→ `models[model]` → built-in tier. A model that resolves to none is **unpriced**: its tokens
are counted, its cost is excluded, and the pricing panel asks you for a price.

The built-in tier only applies to DeepSeek routes (a `deepseek*` provider or model name).
Before 0.4.0 any model whose name contained `pro` inherited the DeepSeek `pro` price, so a
`doubao-…-pro` route was silently billed at DeepSeek rates.

Web search calls are billed separately ($0.75 / 1000 successful requests) and counted on their own.

## Known limits

- Records start when the plugin first runs. Calls made before that are gone — the model did
  not write them anywhere.
- A stream that ends without a `usage` chunk (network abort, provider error) is not recorded.
  The purpose split therefore counts completed calls only.
- Session logs record `provider` and `model` but **not** `base_url` and not which credential
  paid, so two routes of the same adapter cannot be told apart after the fact. Give each route
  its own provider if you need them separate.
- The purpose split follows the date range and, from 0.3.0, the model filter: the summary
  ships `purposesByModel`, so selecting a model also narrows the purpose rows. A host that
  still runs an older server sends no such field; the page then falls back to the
  whole-install purpose split and says so in the panel header.
- `nodeLinker: hoisted` profiles copy plugin files on install. After editing the source under
  `~/.dsh/profiles/<name>/node_modules/`, run the install again.

## License

MIT
