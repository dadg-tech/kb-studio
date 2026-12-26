# KB Studio

KB Studio is a read-only browser inspector for [local-kb](https://github.com/dadg-tech/local-kb) vaults. It runs directly on Node.js 20 or later with zero runtime dependencies. Install Git locally to see repository freshness.

## Run locally

```sh
npm start -- --vault /path/to/vault
```

Open `http://127.0.0.1:4173`. To install the command from this checkout, run `npm install --global .` and then `kb-studio --vault /path/to/vault`.

| Option | Behavior |
| --- | --- |
| `--vault <dir>` | Reads this directory. Defaults to `KB_VAULT_DIR`, then `./vault`. |
| `--port <n>` | Defaults to 4173. Use 0 for an available port. |
| `--host <addr>` | Defaults to `127.0.0.1`. Keep this setting for private local use. |
| `--help`, `--version` | Prints usage or version and exits. |

## Inspect a vault

- **Knowledge graph** shows projects, contracts, ADRs, and gotchas. Filter by kind, zoom with the toolbar, and select a node to highlight its connections and open the inspector.
- **Drift & freshness** shows registry paths, repository HEADs, and drifted notes. Studio compares committed revisions using `verified_commits` and applies `watched_paths` when supplied. An absent path is *missing*, an unreadable or invalid repository or commit is *unknown*, and notes without a baseline are *unverified*. Relative registry paths are resolved from the vault directory.
- **Search & tokens** ranks title, ID, tag, summary, heading, and body matches. The estimates cover L0 catalog entries, L1 capsules, and L2 complete Markdown files. The full-vault baseline includes Markdown and `registry.yaml`. Estimates are approximate and model-independent.
- **Note inspector** shows metadata, the Markdown source, outgoing links, and incoming backlinks. A project that appears only in the registry has a registry-backed inspector entry.

Studio reads `registry.yaml` and walks `projects/`, `contracts/`, `adr/`, and `gotchas/` recursively. It recognizes frontmatter IDs, `kb://` references with optional section fragments, and resolvable wikilinks.

## JSON API

| GET route | Response |
| --- | --- |
| `/api/overview` | Vault counts, registered projects, Git status, and drifted notes |
| `/api/graph` | Nodes and project or reference edges |
| `/api/search?q=events&kind=contract&project=orders-api` | Ranked results and L0/L1/L2 estimates |
| `/api/note?uri=kb%3A%2F%2Fcontracts%2Forder-events` | Parsed note, outgoing references, backlinks, and freshness |

The server serves bundled assets and makes no external requests. The browser saves the selected theme locally. The API exposes local note content and registry paths to clients that can reach the server. It has no authentication, so a non-loopback bind grants access to other clients on that network.

## Tests

Run `npm test`. The real-vault smoke test uses the sibling `local-kb/examples/vault` checkout when present. Set `KB_STUDIO_EXAMPLE_VAULT` to point at another copy of the example vault.

The Markdown and YAML parsers are adapted from the MIT-licensed local-kb project. KB Studio is available under the [MIT License](LICENSE).

## Inspect local findings

Set `KB_PATH_RULES=v1` to use the same watched path syntax as Local KB.
Set `KB_REPORTS_DIR` to an approved directory of local finding/v1 JSON reports before starting Studio.
Without that setting Studio reads no reports. It skips links, malformed reports, unknown projects
and files larger than 1 MiB. The overview counts rejected files.

A note matches a finding when its projects include the report project and its `claim_id` matches the finding.
The inspector shows the revision and marks old results as stale. It never updates Git pins.
The browser receives selected fields, excluding local report and repository paths.

## Review queue

Filter drifted notes by owner, project, severity and age. Optional reads frontmatter influences ordering.
Escape closes the inspector and returns to the selected row. Copy the URL for a note link.
Set KB_ANSWERS_DIR to a trusted directory containing HASH.json exports from Local KB.
A matching note hash, project and revision are required. Proposal downloads expire after one day.
Use kb proposal FILE to review the change before explicit application.

KB_DECISION_SOURCES optionally points to a private local JSON array. Each entry has an id, project,
absolute directory containing exported .decision.json files and enabled set to true.
Disable the entry to revoke it on the next read. Close already open inspectors to discard displayed text.
