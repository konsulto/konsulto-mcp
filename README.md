<p align="center">
  <a href="https://konsulto.io/platform/agents"><img src="https://raw.githubusercontent.com/konsulto/konsulto-mcp/002c9a5f4b08157056ca2f723fe086843c40a049/assets/banner.png" alt="Konsulto MCP: your AI agent writes the finding, your team signs it off" width="100%"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@konsulto/mcp"><img src="https://img.shields.io/npm/v/@konsulto/mcp?color=0f4f48&label=npm" alt="npm version"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D20-0f4f48" alt="Node.js 20 or newer"></a>
  <a href="https://github.com/konsulto/konsulto-mcp/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-0f4f48" alt="MIT license"></a>
</p>

Work on your [Konsulto](https://konsulto.io) engagements from Claude Code, Claude Desktop, Cursor, VS Code or any other tool that supports [MCP](https://modelcontextprotocol.io).

## Connect

```bash
npx -y @konsulto/mcp@latest connect
```

Approve in the browser, and Konsulto is added to the AI tools on your computer. There is no key to copy.

You need Node.js 20 or newer, and a Konsulto workspace where an admin has turned AI agents on and your role may use them. No workspace yet? [Get access](https://konsulto.io/demo).

## Then just ask

> Write up the SQL injection from the screenshots in `./sqli-login`

> Which critical findings are still open?

> The client fixed the login issue. Record the retest, here is the proof.

## What your agent can do

- **Write findings** from a folder of screenshots and notes, in your firm's format and language.
- **Attach the proof** exactly where it belongs in the text.
- **Read and update** findings, severity and status across the engagement.
- **Record retests** after a fix, with what was seen.
- **Keep scope and assets in order**, and link each finding to what it affects.

## You stay in control

- Your agent works under your name and can only do what your role allows.
- Deleting a finding or recording a retest shows a preview first.
- You can disconnect it at any time from your Konsulto profile.
- Every release is published with [npm provenance](https://docs.npmjs.com/generating-provenance-statements), so you can check where it was built.

## Work in folders

Run this once inside a project folder, and your agent always knows which engagement you are in:

```bash
npx @konsulto/mcp init
```

## Help

Something not working? This finds the problem and tells you how to fix it:

```bash
npx @konsulto/mcp doctor
```

[Setup guide](https://github.com/konsulto/konsulto-mcp/blob/main/docs/setup.md) · [What's new](https://github.com/konsulto/konsulto-mcp/blob/main/CHANGELOG.md) · [About agents in Konsulto](https://konsulto.io/platform/agents) · [Contact](https://konsulto.io/contact)

MIT licensed.
