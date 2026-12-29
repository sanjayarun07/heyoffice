# HeyOffice API and MCP

Everything the HeyOffice page does is a call to this API, and every call accepts an access key, so a
program can do whatever a signed-in person can. AI apps can use the same features through the MCP endpoint.

## Access keys

Make a key on the HeyOffice page: sidebar, **API and MCP**, **Create key**. The key (`ho_…`) is shown once;
only its hash is stored. A key acts as the account that made it: it reads that account's chats and files and
spends its credit. An account holds up to 10 keys, and removing one stops it at once.

Send the key on every request:

```
Authorization: Bearer ho_…
```

Keys are made, listed and removed only from a signed-in browser (`/api/keys`); a key cannot manage keys.
Errors are JSON, `{"error": "…"}`, with the usual status codes (400 bad input, 401 no or wrong key, 404 not
found or not yours, 409 the chat is busy, 413 too large, 429 too many calls at once).

## MCP endpoint

`POST /mcp` is a Streamable HTTP MCP server (stateless, JSON answers), signed with the same key.

```bash
claude mcp add --transport http heyoffice https://YOUR-HOST/mcp --header "Authorization: Bearer ho_…"
```

| Tool | What it does |
|---|---|
| `send_message` | Hand a job to the assistant. Starts a chat when no `conversation_id` is given. Waits up to `wait_seconds` (0 to 50, default 30). |
| `get_conversation` | Whether a chat is still working, its latest reply, steps and files. |
| `list_conversations`, `stop_conversation`, `delete_conversation` | Manage chats. |
| `list_models` | Models and tool groups a chat can use. |
| `list_files`, `get_file`, `upload_file` | Files of a chat. Text and pictures come back inline; other files as an address to fetch with the key. Uploads up to 8 MB. |
| `get_workspace` | Every picture, clip and sound with how it was made and from what. |
| `list_tools`, `call_tool`, `get_tool_result` | Call one tool directly, without the assistant (below). `list_tools` gives one line per tool, and the full input schema for the `names` asked for. |
| `list_memory`, `remove_memory`, `list_library` | What is remembered across chats, and saved reference pictures. |

Long work never blocks a call: an answer that says it is still running names the tool to call next.

## Chats

| Call | What it does |
|---|---|
| `GET /api/config` | Models, the default model, tool groups. |
| `GET /api/conversations` | The account's chats, newest first. |
| `POST /api/conversations` `{model?, tools?}` | Start a chat. `tools` is a list of tool group ids; default all. |
| `GET /api/conversations/:id` | The chat with its messages, `running`, and `files`. |
| `PATCH /api/conversations/:id` `{title?, model?, tools?}` | Rename, or change model or tools. |
| `DELETE /api/conversations/:id` | Delete the chat and its files. |
| `POST /api/conversations/:id/messages` `{text, attachments?, tagged?, model?, tools?}` | Send a message. Answers 202 at once; the turn runs on the server. `attachments` and `tagged` are file paths in the chat. |
| `GET /api/conversations/:id/events` | Server-sent events for the running turn: text as it is written, steps, files, then `done`. |
| `POST /api/conversations/:id/stop` | Stop the running turn. |

To wait for a reply without the event stream, poll `GET /api/conversations/:id` until `running` is false.

## Files and workspace

| Call | What it does |
|---|---|
| `POST /api/conversations/:id/upload?name=report.docx` | Upload a file as the request body, up to 50 MB. Answers `{file: {path, size}}`. |
| `GET /api/conversations/:id/file?path=…` | Download a file. Supports `Range`. |
| `GET /api/conversations/:id/preview?path=…` | A preview of a document: page pictures for Office files and PDFs. |
| `GET /api/conversations/:id/workspace` | Pictures, clips and sounds with `how`, `prompt`, `sources`, `seconds`. |

`GET /api/conversations/:id/workspace` also returns `board`: where the person put the cards, their notes and the links they drew. `PUT /api/conversations/:id/board` saves one: `{ "pos": { "images/a.png": { "x": 24, "y": 24 } }, "notes": [{ "id": "n0000001", "x": 300, "y": 40, "w": 200, "h": 120, "text": "Use the warm one" }], "links": [{ "from": "images/a.png", "to": "note:n0000001" }] }`. Anything outside that shape or its limits is dropped, and the answer is the board as kept.

## Calling a tool directly

The assistant's tools can be called one at a time, in a chat's files, with inputs you choose: image
generation and editing, video clips, talking photos, voice, music, motion graphics, captions, assembly,
Office documents (create, read, edit, render, convert), web search and page reading.

| Call | What it does |
|---|---|
| `GET /api/conversations/:id/tools` | Every tool with its description and input schema. |
| `POST /api/conversations/:id/tools/call` `{name, arguments, wait_seconds?}` | Run one tool. 200 with `{status: "done", text, isError, images, files}`, or 202 with `{status: "running", job}` when it is not finished within `wait_seconds` (0 to 50, default 30). |
| `GET /api/conversations/:id/tools/jobs/:job?wait_seconds=…` | Collect a running call's result. |

```bash
curl -X POST https://YOUR-HOST/api/conversations/$ID/tools/call \
  -H "Authorization: Bearer ho_…" -H "Content-Type: application/json" \
  -d '{"name":"motion_graphic","arguments":{"seconds":3,"layers":[{"kind":"text","text":"Hello"}]}}'
```

A result is handed over once, kept for an hour, and lost if the server restarts while the call runs (the
files it had already saved stay). A chat runs up to 4 direct calls at a time. Picture, video, voice and
music tools spend the account's gateway credit, exactly as they do for the assistant.

### Brush edit (change one area of a picture)

Upload a mask (a PNG of the same shape as the picture: white where the change goes, black elsewhere), then call `edit_image` with it:

```json
{ "name": "edit_image", "arguments": { "images": ["images/mug.png"], "mask": "brush-mask.png", "prompt": "Make the mug deep blue" } }
```

Only the white area changes; the rest of the picture is kept. One picture per call, no `method`. A mask with nothing white is refused.

## Memory and library

| Call | What it does |
|---|---|
| `GET /api/memory` | Notes remembered across chats. |
| `DELETE /api/memory/:id`, `DELETE /api/memory` | Forget one, or all. |
| `GET /api/library`, `GET /api/library/:id/image`, `DELETE /api/library/:id` | Saved reference pictures. |

## Limits

- There is no per-key spending limit or rate limit yet: a key can spend as much as its account can in the page.
- Keys have no scopes: every key has the account's full access.
- The MCP endpoint keeps no session, so it sends no progress notifications; use `wait_seconds` and the
  follow-up tools.

## Mature content

For an account the server allows (`HEYOFFICE_MATURE_USERS`), `POST /api/conversations`, `PATCH /api/conversations/:id` and `POST /api/conversations/:id/messages` take `"mature": true` or `false`. Any other account gets `403`. In such a chat `generate_image`, `edit_image` and `generate_video` accept `"unfiltered": true`; see the README for the limits.

## Webhooks

Instead of asking again and again whether work has finished, give HeyOffice an address and it will tell you. Add one under
**API and MCP → Webhooks** in the app (up to 5 per account). The signing secret is shown once, when the webhook is added.

HeyOffice sends a `POST` with a JSON body when:

| Event | When | Body, besides `event`, `delivery` and `created_at` |
| --- | --- | --- |
| `conversation.completed` | A chat finishes its reply, however the message was sent (app, API or MCP) | `conversation {id, title}`, `status` (`completed`, `failed` or `stopped`), `reply`, `files [{path, size, url}]`, `error` when it failed |
| `tool.completed` | A direct tool call finishes | `conversation`, `job`, `tool`, `status` (`completed` or `failed`), `text`, `files` |
| `ping` | You press **Test** | `message` |

Each file's `url` is downloaded with your access key, like any other file.

**Check the signature.** Every delivery carries `X-HeyOffice-Signature: t=<seconds>,v1=<hex>`, where `v1` is the HMAC-SHA256
of `<seconds>.<raw body>` with your signing secret. Compute it over the body exactly as received, compare in constant
time, and refuse a `t` that is more than a few minutes old.

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function fromHeyOffice(secret, header, rawBody) {
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '') ?? []
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest()
  return timingSafeEqual(expected, Buffer.from(v1, 'hex'))
}
```

**Delivery.** Answer with any 2xx within 10 seconds. Anything else is tried again after 5 seconds, 30 seconds and 2
minutes, with the same `X-HeyOffice-Delivery` id, so use that id to ignore a repeat. Retries still waiting when the
server restarts are dropped, so keep a slow check as a fallback for work you cannot afford to miss. The address must be
public and start with `https://`; redirects are not followed.
