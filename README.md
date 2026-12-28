# HeyOffice

A chat app that makes and edits real Office files. You ask in plain words; the
assistant creates Word, Excel, PowerPoint and PDF files, shows each one as a
card with a rendered preview, and keeps editing it as you ask for changes. With
the Documents toggle off it is a plain text chat.

## Run

```bash
npm install
npm run dev
```

Open http://localhost:5190. The API server listens on 127.0.0.1:8811
(`HEYOFFICE_PORT` to change it).

Needs:

- the GenOffice desktop app installed (its command line is the document engine;
  `GENOFFICE_CLI` points at another copy, for example one built from source)
- the gateway key in `HEYCHAT_GATEWAY_KEY`, or in `.env.local` here; the key is
  read at run time and never stored by the app

## How it is built

| Part | File | What it does |
| --- | --- | --- |
| Agent loop | `server/agent.ts` | model round, tool calls, model round, until the model answers |
| Gateway client | `server/gateway.ts` | streamed OpenAI-compatible chat completions with retries |
| Tool servers | `server/mcp.ts` | MCP clients; GenOffice built in, more from `tool-servers.json` |
| Jobs | `server/runs.ts` | a turn is a server-side job: it survives a closed tab, any tab can attach |
| Storage | `server/store.ts` | one folder per conversation under `data/`, atomic JSON saves |
| Models | `server/models.ts` | chat models read live from the gateway; Auto (the gateway's router) is the default |
| Web tools | `server/tools/web.ts` | MCP server with `web_search` (gateway search) and `web_fetch` (public pages only) |
| Image tools | `server/tools/images.ts` | MCP server with `generate_image`, `edit_image`, `list_images`, `view_image`; files saved in the chat's `images/` folder |
| Previews | `server/preview.ts` | pages rendered to PNG, cached by file version |
| Web app | `web/src` | React; sidebar, chat, composer, preview panel |

## Adding a tool server

Put a `tool-servers.json` next to `package.json`. Each entry is an MCP server,
over stdio or HTTP; its tools appear to the model as `<id>__<tool>` and it gets
a toggle in the composer. Nothing in the agent loop changes.

```json
[
  { "id": "video", "label": "Video", "transport": "http", "url": "http://127.0.0.1:9000/mcp", "scope": "shared" }
]
```

## Accounts and sign-in

Every conversation belongs to the account that made it; another account's
conversation answers as "not found". Conversations made before accounts existed
go to the first account created.

- Sign-in is by Google ("Continue with Google") or email and password.
- Only `@openledger.xyz` addresses can have an account. Change with
  `HEYOFFICE_ALLOWED_DOMAINS` (comma-separated, `*` for any).
- While Google sign-in is on and domains are limited, new accounts are created
  through Google only, because a typed email address is not proof of owning it.
- Settings live in `.env.local` (not in git): `GOOGLE_CLIENT_ID`,
  `GOOGLE_CLIENT_SECRET`, `HEYOFFICE_SIGNUP` (`open`/`closed`),
  `HEYOFFICE_SIGNUP_CODE`, `HEYOFFICE_PUBLIC_URL` (the https address when it is
  hosted; also add `<that address>/api/auth/google/callback` to the Google
  client), `HEYOFFICE_HOST` (`0.0.0.0` to accept other machines).
- Passwords are stored as scrypt hashes and session tokens as SHA-256 hashes, in
  `data/users.json` and `data/sessions.json`.

## Images

The Images toggle lets the assistant create and edit images with the gateway's
image models (`HEYOFFICE_IMAGE_MODEL`, default `gemini-flash-image`;
`HEYOFFICE_IMAGE_EDIT_MODEL`, default `gemini-flash-image-edit`).

- Every image is a file in the chat's `images/` folder. An edit is saved as the
  next version (`logo.jpg`, `logo-2.jpg`, ...) and never replaces its source,
  so any earlier version can be edited again.
- The assistant sees each new image once. Older ones drop out of its view to
  keep long chats small; it looks again with `view_image` when it needs to.
- Tagging: the Tag button on an image, or the @ button in the message box,
  attaches up to 8 of the chat's images to a message, in order, so "put the
  first one on the second" is unambiguous.
- History: each image's instruction and sources are recorded; the assistant
  reads that list (`list_images`) to resolve references like "the one before
  you added the star".
- Attached images can be edited too. Up to 4 source images per edit, 20 MB each.

## Limits

- Models the gateway does not report tool calling for are offered for text chat
  only; the Documents and Web toggles are switched off for them.
- `web_fetch` reads public pages as text: no PDFs, no pages that need JavaScript,
  and nothing on this machine or the local network.
- "Open in editor" opens the file in the GenOffice desktop app on the machine
  the server runs on, so it is for one person at that machine. While a file is
  open there, the assistant's edits to it are refused.
- Previews are page images rendered once per file version and cached, so any
  number of viewers can look at them; they are view-only.
- Local only: the server answers only to pages on this machine and has no sign-in.
- A conversation's model history is not compacted, so a very long conversation
  will eventually exceed the model's context.
- A turn in progress is lost if the server restarts (the conversation shows it
  as interrupted).

## Checks

```bash
npm run typecheck
npm test
```
