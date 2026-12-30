# Setup guide

The short version is in the [README](../README.md). This page is for the less common cases.

- [Connect options](#connect-options)
- [Connect with a token made by hand](#connect-with-a-token-made-by-hand)
- [Link a folder to an engagement](#link-a-folder-to-an-engagement)
- [Several firms on one computer](#several-firms-on-one-computer)
- [Screenshots](#screenshots)
- [Keeping your token safe](#keeping-your-token-safe)
- [Troubleshooting](#troubleshooting)

## Connect options

```bash
npx -y @konsulto/mcp@latest connect
```

| Option | What it does |
|---|---|
| `--endpoint <url>` and `--app <url>` | For a firm with its own Konsulto address: the API and the web app |
| `--no-setup` | Signs in and leaves your AI tools as they are |
| `--no-browser` | Prints the address instead of opening it. The browser still has to be on the same computer |

## Connect with a token made by hand

For a computer with no browser, or a tool `connect` does not know:

1. In the web app, open **Profile → MCP Tokens** and make a token. The `kon_mcp_…` value is shown once.
2. Save it on the computer. The command asks for the token and does not show it, so it stays out of the terminal's history:

   ```bash
   npx -y @konsulto/mcp@latest login
   ```

   This writes `~/.konsulto/credentials` (directory `0700`, file `0600`). Add `--endpoint <url>` for a firm with its own Konsulto address, and `--force` to replace an existing file. You can set `KONSULTO_TOKEN` instead if you'd rather not write a file.
3. Add the server to your tool. For Claude Code:

   ```bash
   claude mcp add --scope user konsulto -- npx -y @konsulto/mcp@latest
   ```

   On Windows put `cmd /c` before `npx`. Other tools take this in their MCP settings file:

   ```json
   {
     "mcpServers": {
       "konsulto": {
         "command": "npx",
         "args": ["-y", "@konsulto/mcp@latest"]
       }
     }
   }
   ```

Did you once run `login` with the token written in the command? It is still in the terminal's history. Revoke that token and connect again.

## Link a folder to an engagement

Run `npx @konsulto/mcp init` inside an engagement folder to pin it to one audit:

```
~/audits/acme-q2-pentest/
├── .konsulto.yml          ← pins this folder to one audit
├── recon/
└── notes.md
```

An AI tool started in that folder, or in any folder under it, works on that audit.

You can share the file with your team: it contains only an audit ID, **no secrets**. It cannot change the API endpoint: that comes only from your credentials file or `KONSULTO_ENDPOINT`, so a `.konsulto.yml` inside a cloned repo or a client's folder can never redirect your token.

Without a linked folder, tell your agent "switch to <engagement name>", or name the engagement in the request.

## Several firms on one computer

Set `KONSULTO_PROFILE=acme` to read `~/.konsulto/credentials.acme` instead of the default file.

## Screenshots

An image pasted into the chat reaches the model, not this server. To attach one, drag the image file into the chat so your agent has its path, or ask it to use the clipboard or your latest screenshot (macOS and Windows).

## Keeping your token safe

Whoever holds your token can do what your role allows, so do not share or commit it. If it leaked, revoke it in the web app under **Profile → MCP Tokens**; it stops working at the next request. Konsulto emails you about unusual activity.

## Troubleshooting

Run `npx @konsulto/mcp doctor` first: it prints a one-line fix for the first failure. For the rest:

| Symptom | Fix |
|---|---|
| `No Konsulto credentials found` | Run `npx -y @konsulto/mcp@latest connect` or set `KONSULTO_TOKEN`. |
| `The certificate of … was not accepted` | Your network or a local proxy signs its own certificates. Set `NODE_EXTRA_CA_CERTS` to the path of its root certificate, also in the environment of the AI tool. |
| Token rejected as the wrong type | You used a non-MCP token. Make one under Profile → MCP Tokens. |
| Authentication errors on every call | Token revoked or expired. Make a new one. |
| Permission errors after working previously | Your role or tenant settings changed. Ask an admin. |
| Loose-permissions warning at startup | `chmod 600 ~/.konsulto/credentials` |
