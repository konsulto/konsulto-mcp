# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.12.2] - 2026-12-30

### Changed

- A shorter README. The less common ways to connect, and troubleshooting, moved
  to `docs/setup.md`.

## [0.12.1] - 2026-12-30

### Changed

- `konsulto_compose_finding` and `konsulto_prepare_finding` tell the agent that
  the finding's name goes only in `title`. Written again inside the body, it
  showed twice.

## [0.12.0] - 2026-12-30

### Changed

- Severity follows from impact and likelihood. `konsulto_compose_finding` and
  `konsulto_update_finding` explain the table to the agent, work out the severity
  from the two, and refuse one that contradicts them (such as low + low as "low",
  which is informative) before anything is written. A severity without the two
  is refused as well, with the pairs that give it.
- A finding without a template needs both.
- `konsulto_get_finding` and the answers after a change show the impact and
  likelihood beside the severity.

## [0.11.0] - 2026-12-29

### Added

- `konsulto_record_retest`: record that a finding was checked again after a fix.
  It takes the result (fixed, partially fixed, not fixed), what was seen and
  proof, shows a preview, and records the round only after the user agreed. The
  status follows the result, as on the retest screen of the web app.
- `konsulto_get_finding` lists the earlier retests of the finding.

### Changed

- `konsulto_update_finding` and `konsulto_bulk_update_status` point to
  `konsulto_record_retest` for a fix that was checked. They work as before.

### Fixed

- `konsulto_list_scope` returned scope elements without their names. It now gives
  the name, assets, exclusions and dates of each, up to 100 instead of 10.

## [0.10.0] - 2026-12-29

### Added

- `konsulto_start_writing`: before an agent writes a section of a finding, it
  says so. People who have the finding open see where it works, and the section
  is kept for it until it wrote. A Konsulto that does not know this yet is
  written to as before.

### Fixed

- A server certificate that Node.js does not trust (a company network or a local
  proxy that signs its own) is now named as the cause, with what to do. It used
  to read as a connection problem.

## [0.9.0] - 2026-12-29

### Added

- **`connect` — one command, no token to copy.** `npx -y @konsulto/mcp@latest
  connect` opens the web app, you approve, and the token goes straight to
  `~/.konsulto/credentials`. It then adds the server to Claude Code, Claude
  Desktop, Cursor and VS Code when they are on the computer; an existing
  `konsulto` entry is left alone. Needs the backend and web app release that
  ship the approval page; until then it says so and changes nothing. A server
  other than Konsulto's own is named before anything opens.

### Changed

- The README asks for the token in a hidden prompt instead of writing it in
  the command, and adds the server to Claude Code with `claude mcp add`
  (`~/.claude/mcp.json` is not read by Claude Code).

`login` (with a token, on stdin or in the prompt), `KONSULTO_TOKEN`, existing
credentials files and existing tool settings work exactly as before.

## [0.8.0] - 2026-11-29

### Added

- **`konsulto_prepare_finding` — a finding from a folder of raw material.**
  Point it at a folder (or a list of files) holding one finding's
  screenshots, request/response dumps and notes. One call uploads the
  screenshots, reads the text files, and returns a preview and evidence id
  per image, the text, the audit's section format and language, and matching
  templates — so the AI can write the PoC as a story with each image in its
  place and create the finding with a single `konsulto_compose_finding`.
  Files are taken in name order (`1-…`, `2-…`, `10-…`); sub-folders, hidden
  files, credential/key files, binaries and duplicates are skipped and
  listed. Limits: 24 images, 20 text files. It never creates a finding, and
  the existing tools work exactly as before.

## [0.7.0] - 2026-11-27

Requires the backend release that ships inline evidence anchors; against an
older backend the new options are ignored and behaviour is unchanged.

### Security

- **`.konsulto.yml` can no longer set the API endpoint.** The file is found by
  walking up the folder tree, so one inside a cloned repo or a client's
  archive could redirect every request — and the bearer token — to another
  server. It now only pins an audit; an `endpoint:` line is ignored and
  reported. **Breaking** if you relied on it: put the endpoint in your
  credentials (`login --endpoint`) or `KONSULTO_ENDPOINT`.
- **Endpoints must be `https://`** (`http://` only for localhost), from every
  source. Redirects are never followed.
- **`konsulto_attach_evidence` vets `filePath`:** regular files only, 50 MB
  cap, and no hidden files/folders, credential folders (`.ssh`, `.aws`,
  `.konsulto`…) or key/credential files — including through symlinks.
- **Every id is validated** as a 24-hex ObjectId, and the HTTP client refuses
  paths with `..`, a query or a fragment, so a crafted id cannot reach another
  API route.
- **`login` can read the token from a hidden prompt or stdin** instead of the
  command line.
- Dependencies updated (axios, follow-redirects, MCP SDK).

### Added

- **Inline image anchors.** Place a screenshot exactly where it belongs by
  writing `![caption](evidence:<evidenceId>)` in the section markdown of
  `konsulto_compose_finding`, `konsulto_append_to_section` and
  `konsulto_replace_section` — story-style PoCs (text → image → text → code →
  image) now come out in order instead of every image landing at the end.
- **Image placeholders.** A template line such as
  `[Insert screenshot of the 200 response]` can be replaced by an image:
  `placeholder` on `konsulto_add_evidence_to_finding` and on
  `konsulto_compose_finding`'s `evidence[]`. Unfilled placeholders are
  reported back.
- **`afterText` on `konsulto_add_evidence_to_finding`** — insert an image
  right after the step/paragraph containing a text snippet.
- **`language` on `konsulto_compose_finding`** so section headings match the
  language requested from `konsulto_get_finding_format`.
- **Placement report.** Compose / add-evidence / section edits now say where
  each image landed, which placeholders are unfilled, and which image links
  were dropped.
- **`konsulto_delete_finding`.** Deletes one finding by ID — a soft delete to
  Trash, restorable from the web app. Two-step by design: the first call
  returns a preview and deletes nothing; `confirm: true` performs the delete.
  Requires the `findings:delete` permission. No bulk or delete-by-search.
- **`dropImages` on `konsulto_replace_section`.** A replace that would delete
  an existing screenshot is refused unless this is set.

### Changed

- **Section names are resolved by the backend only.** The MCP's hand-copied
  alias table is gone; section tools pass the name through and the backend
  maps standard keys, aliases (any language) and custom heading text. Needs
  the backend that serves `GET /findings/:id/sections`.

### Fixed

- **Content landing in the wrong place on layouts with free-form headings.**
  Composing with standard keys (`description`, `poc`, `references`) on a
  layout whose headings are worded differently (e.g. Hebrew "תיאור הממצא",
  "תיאור ושחזור", "קישורים") left the layout's sections empty and appended
  duplicates. The backend now maps each heading to its standard key, and
  `konsulto_compose_finding` reports `unmatchedSections` + `validSections`
  when a key still matches nothing, instead of appending silently.
- **`konsulto_get_finding` lists the finding's `sections`** (key + title), and
  `konsulto_read_section` / the section write tools address the same section
  whatever its heading is called.
- **Images in `konsulto_get_finding` / `konsulto_read_section` output** are
  rendered as clean `![caption](ref)` lines (previously dropped inside lists
  or rendered with raw attributes), and can be sent back unchanged to keep
  them when rewriting a section.

## [0.6.0] - 2026-11-22

### Added

- **`language` option on `konsulto_get_finding_format`.** Forwards to the
  backend's existing `language` query param so an agent can request the
  authoring contract in a specific language (e.g. `he`) instead of the audit's
  report language.

- **`likelihood` and `impactLevel` on `konsulto_compose_finding` and
  `konsulto_update_finding`.** Composed findings were saved with a severity
  only, so the report's findings rows omitted both dimensions. When omitted on
  compose, the backend uses the template's defaults (while the template
  severity is kept) and otherwise leaves them empty.

### Fixed

- **`layoutId` on `konsulto_get_finding_format` is validated as a 24-char hex
  ID.** With no `language` option available, agents were passing language
  codes as `layoutId`, which the backend failed on with a 500.

## [0.5.0] - 2026-10-28

### Added

- **Local image capture in `konsulto_attach_evidence`.** New `source` option
  (`"clipboard"` | `"latest-screenshot"`, macOS + Windows) grabs screenshot
  bytes from the OS, since images pasted into an MCP client's chat never
  reach the server. Clipboard reads use `osascript` / PowerShell built-ins
  (no new dependencies); `latest-screenshot` picks the newest image in the
  OS screenshots folder (honoring `com.apple.screencapture location`) and
  reports its age (warn-only, no hard cutoff). Local grabs upload as
  *unlinked* evidence and echo a downscaled JPEG back as MCP image content
  so the agent can visually verify the grab with the user before linking;
  `kind` defaults to `screenshot`.

### Fixed

- **Asset refs are validated at the tool boundary.** `konsulto_compose_finding`
  and `konsulto_update_finding` now require `assets[]` entries shaped as
  `{ type, ref, endpoint? }` (previously `z.any()`), so a mis-shaped ref can
  no longer be stored as a bare `{ _id }` that broke every later save of the
  finding. `konsulto_link_asset` also drops any such legacy entries before
  patching, so findings damaged earlier heal on the next link.
- The MCP server now reports its real package version to clients (it was
  pinned at `0.2.0`).

### Changed

- `konsulto_attach_evidence`'s exactly-one rule now spans
  `filePath`/`content`/`contentBase64`/`source`, and the tool description
  explains why chat-pasted images can't be uploaded directly and which
  routes to use instead.

## [0.4.0] - 2026-06-29

### Added

- **`login` CLI subcommand.** `npx @konsulto/mcp login <kon_mcp_token>
  [--endpoint <url>]` writes `~/.konsulto/credentials` (dir 0700, file 0600)
  with one cross-platform command — no shell-specific mkdir/here-doc/chmod.
  Validates the token prefix before writing (rejects `kon_live_*` tenant keys),
  omits the endpoint line when it matches the default, and refuses to clobber
  an existing file without `--force`.
- **`konsulto_list_finding_statuses` tool.** Lists the tenant's finding-status
  catalog (key, label, semantic, isDefault, system; archived omitted) so the
  agent uses real status keys. Statuses are tenant-customizable.
- **`konsulto_list_my_audits` gains a `scope` filter** (`mine` default | `all`).
  `mine` lists audits you are attached to (creator / lead / reviewer /
  contributor); `all` lists every audit in the tenant you can read. Default
  behaviour is unchanged.

### Changed

- **Finding status inputs are no longer a hardcoded enum.** `update_finding`,
  `bulk_update_status`, and `search_findings` now take a free-form status
  **key** (validated server-side against the tenant's catalog), so agents can
  set/filter custom statuses like "Partly Fixed". Built-in keys
  (open/accepted/mitigated/closed/rejected) still work. Pair with
  `konsulto_list_finding_statuses` to discover valid keys.

## [0.3.0] - 2026-06-28

### Fixed

- **`konsulto_attach_evidence` upload rejected with "purpose must be one of
  evidence.attachment, editor.derived".** The presign-upload call sent
  `purpose: kind ?? 'evidence'`, conflating the API's `purpose` enum with the
  `kind` render hint — so any `kind` (e.g. `screenshot`) or the `'evidence'`
  default failed the backend's `@IsIn` validation and no evidence was created.
  Now sends the constant `purpose: 'evidence.attachment'` (this tool is the
  evidence flow); `kind` remains an independent rendering hint. Affects all
  three input modes (filePath / content / contentBase64).

### Added

- **`konsulto_get_finding_format` tool.** Returns the ordered section
  structure + markdown authoring rules for an audit (and an optional
  template "starter" markdown to adapt). Call it before
  `konsulto_compose_finding` so the body matches every other finding.

### Changed

- **`konsulto_compose_finding` now takes per-section markdown.** New
  `sections` map (`description`/`poc`/`impact`/`remediation`/… → GFM
  markdown) + `title`; the backend converts markdown to fully-rich Tiptap
  (code blocks, tables, lists, links) instead of the old flat
  plain-paragraph fields. The legacy `fields` input is still accepted
  (now also markdown-parsed) but deprecated. Section keys accept the same
  aliases as the section-edit tools. Non-breaking: existing `fields`
  callers keep working.

- **Bin renamed `mcp` → `konsulto-mcp`.** The `mcp` name collided with
  Homebrew's `python-mcp` package (`/opt/homebrew/bin/mcp`) on machines
  that have it installed; npx's bin resolution picked the existing PATH
  entry instead of our package's bin. `konsulto-mcp` is namespace-unique
  and — since it's the only bin declared — npm/npx auto-selects it.
  Subcommand dispatch unchanged: `npx @konsulto/mcp <subcommand>` works.

## [0.2.0] - 2026-05-12

### Added

- `konsulto_audit_summary` tool — aggregate finding counts for an audit
  (total, by severity, by status, last 7d / 30d, last-finding timestamp).
  Orientation tool meant to pair with `konsulto_whoami` at session start.
  Backed by a new `GET /audits/:id/summary` endpoint on `konsulto-backend`
  using a single `$facet` aggregation, gated by `findings:read`.

## [0.1.2] - 2026-05-08

### Changed

- **Single bin (`mcp`)** — collapsed `konsulto-mcp` and `konsulto`
  binaries into one `mcp` entrypoint with subcommand dispatch
  (init / whoami / doctor / help). Default invocation runs the stdio
  MCP server.
- **CLI invocation** is now `npx @konsulto/mcp <subcommand>` instead of
  the multi-bin `npx -p @konsulto/mcp konsulto <subcommand>`.

### Fixed

- `npx -y @konsulto/mcp` errored with "could not determine executable to
  run" because npm 10 stopped auto-resolving a bin matching the unscoped
  package name when multiple bins are declared. The 0.1.1 mitigation
  (adding a `mcp` alias alongside the others) wasn't enough — single-bin
  refactor was needed.
- See 0.1.3 for the follow-up `mcp` → `konsulto-mcp` rename to dodge a
  PATH collision with the Python `mcp` CLI from Homebrew.

## [0.1.1] - 2026-05-08

### Added

- GitHub Actions CI workflow — runs `npm ci && npm run typecheck && npm run build`
  on every push to `main`/`dev` and every PR.
- Tag-triggered publish workflow — pushing a `vX.Y.Z` tag publishes
  `@konsulto/mcp@X.Y.Z` to npm with Sigstore provenance. Refuses to
  publish if the tag doesn't match `package.json` version.
- `mcp` bin alias alongside `konsulto-mcp` and `konsulto` (turned out
  not to fully fix `npx @konsulto/mcp`; see 0.1.2 Unreleased fix).

### Security

- Tightened README **Security** and **Troubleshooting** sections to
  remove attacker-recon material (exact auth-gate names, storage paths,
  anomaly-detection heuristics, feature-flag wording). User-facing
  actions remain.

## [0.1.0] - 2026-05-08

Initial release.

### Added

- **Stdio MCP server** that exposes the Konsulto cybersecurity audit platform
  to MCP-capable clients (Claude Code, etc.) via per-user personal access
  tokens (`kon_mcp_*`).
- **17 tools** organized into six domains:
  - Identity & context: `konsulto_whoami`, `konsulto_list_my_audits`,
    `konsulto_set_active_audit`, `konsulto_get_audit_context`.
  - Templates: `konsulto_search_templates` (slim shape — id, title,
    severity, summary, slot names, taxonomy).
  - Findings — read: `konsulto_search_findings`, `konsulto_get_finding`
    (returns body as markdown), `konsulto_read_section` (single section
    as markdown).
  - Findings — write: `konsulto_compose_finding` (structured fields →
    backend builds Tiptap body), `konsulto_update_finding` (scalar fields
    only), `konsulto_bulk_update_status` (with `dryRun` preview),
    `konsulto_append_to_section`, `konsulto_replace_section` (markdown
    in, Tiptap out, server-side conversion).
  - Evidence: `konsulto_attach_evidence` (file path / inline content /
    base64), `konsulto_add_evidence_to_finding`.
  - Scope & assets: `konsulto_list_scope`, `konsulto_list_assets`,
    `konsulto_create_asset`, `konsulto_link_asset` (match-or-create).
- **Section name aliases** — natural-language section names normalize to
  canonical keys server-side. "Recommendations" / "mitigation" / "fix" all
  map to `remediation`; "summary" maps to `description`; "steps to
  reproduce" maps to `poc`.
- **Helper CLI** (`konsulto`) with three subcommands:
  - `konsulto init` — interactive `.konsulto.yml` writer that pins a
    folder to one audit (sharable with the team, no secrets).
  - `konsulto whoami` — verify token, show identity + permissions +
    pinned audit.
  - `konsulto doctor` — sanity-check credentials file mode, token
    validity, tenant MCP-enabled flag, role-has-`mcp:use` permission.
- **Three workflow patterns** for activating an audit:
  - Folder-pinned via `.konsulto.yml` (recommended for repeat work).
  - Set per session via `konsulto_set_active_audit`.
  - Explicit per-call via the `audit` argument on each tool.
- **Multi-engagement support** via `KONSULTO_PROFILE=<name>` env var, which
  reads `~/.konsulto/credentials.<name>` instead of the default file.
- **Agent-actionable error messages** — HTTP failures map to specific
  next-step text the LLM can read and react to (revoke token, ask admin
  for permission, retry after rate-limit, etc.) rather than raw status
  codes.
- **429 backoff with single retry** in the API client; surfaces a clear
  rate-limited message when the retry also fails so the LLM stops
  hammering.
- **Deep-link `webUrl`** in every write response so a pentester can click
  through to refine in the web UI when needed.

### Security

- Token storage defaults to `~/.konsulto/credentials` with a chmod 600
  check at startup; warns on loose permissions, hard-fails in
  `konsulto doctor`.
- Refuses tenant integration keys (`kon_live_*`) with a specific message —
  only per-user MCP tokens (`kon_mcp_*`) are accepted.
- Three live gates checked on every backend request: tenant feature flag
  enabled, role has `mcp:use`, token not revoked/expired. Disabling any
  gate stops MCP traffic immediately, no token revocation needed.
- First-time-from-new-IP email notifies the token owner so a leaked PAT
  is detectable.
- Default token expiry: 90 days. Maximum 365.

[Unreleased]: https://github.com/konsulto/konsulto-mcp/compare/v0.9.1...HEAD
[0.9.1]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.9.1
[0.9.0]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.9.0
[0.8.0]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.8.0
[0.7.0]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.7.0
[0.6.0]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.6.0
[0.5.0]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.5.0
[0.4.0]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.4.0
[0.3.0]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.3.0
[0.1.0]: https://github.com/konsulto/konsulto-mcp/releases/tag/v0.1.0
