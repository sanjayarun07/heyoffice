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
| Video tools | `server/tools/media.ts` | MCP server with `generate_video`, `generate_speech`, `assemble_video`, `view_video`, `list_media`; needs ffmpeg |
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

### Brush edit

Paint over part of a picture and say what should happen there ("remove the spoon", "make the mug deep blue"). The **Brush** button is on every picture in a chat, and **Brush edit** is on the Tools page for a picture from your device. Only the painted area changes.

How it works (`server/tools/brush-lib.ts`): the painted area arrives as a mask, white where painted. The edit model is given the part of the picture around the paint, so it works at full detail on what matters, and its answer is laid back only where the mask is white, with a soft edge. Whatever the model does outside the paint is thrown away, so the rest of the picture is the original (exactly for PNG; a JPEG photo is saved again as a JPEG). A photo stored sideways with a rotation tag is turned upright first, the way the browser shows it. Through the API it is `edit_image` with `mask`: the path of an uploaded PNG of the same shape as the picture.

Limits: the change cannot reach outside the paint, so paint a little generously around an object and its shadow; a very large painted area on a very large picture comes back softer, because edit models answer at about 2,000 pixels.

## Video

The Video toggle turns the assistant into the director of a small production
pipeline, in the same chat as documents and images:

1. It proposes a brief (idea, narration, numbered shot list) and waits for a
   go-ahead, because clips cost time and money.
2. It makes still images for recurring subjects and opening frames (image tools).
3. It generates the clips, several at once (`generate_video`, text or
   image-to-video, 4 to 15 seconds each at 720p, one to three minutes per clip).
4. It records the voiceover (`generate_speech`).
5. It looks at a strip of frames from every clip and remakes shots that came
   out wrong.
6. It joins everything with ffmpeg (`assemble_video`): clips in order, voiceover
   on top, optional attached music underneath.

Independent tool calls in one step (images, clips, voice, web) run in parallel,
up to four per tool server; document edits keep their order.

Settings: `HEYOFFICE_VIDEO_MODEL` (default `seedance-2.0-fast`),
`HEYOFFICE_SPEECH_MODEL` (default `kokoro-82m`), `HEYOFFICE_VOICE`,
`FFMPEG_PATH`, `FFPROBE_PATH`. ffmpeg and ffprobe must be installed on the
server. Music generation is not available; an attached music file can be used.

Long tool work needs a model that keeps taking steps. With the chat on Auto the
gateway picks the model, and for multi-step work it often picks one that
describes the steps and stops. Set `HEYOFFICE_AUTO_TOOLS_MODEL` (for example
`claude-sonnet-5.5`) to run tool work on a named model whenever the chat is on
Auto; text-only chat stays on Auto.

### Creator-style (UGC) ads

Asking for a UGC ad, creator ad or TikTok/Reels ad for a product loads the
`ugc-ad` playbook: a vertical 15 to 30 second ad of a person talking to their
phone about the product.

- Attach a photo of the product and say what it does. Every product shot is
  made from that photo, and the script only uses claims you gave.
- The creator is generated. A reference still fixes their look; each shot's
  still is edited from it, so the same person appears throughout.
- Shots with a person use the presenter video model (`model: "presenter"` on
  `generate_video`, `HEYOFFICE_PRESENTER_VIDEO_MODEL`, default `muse-video-2`),
  which accepts a realistic person as the start image and speaks a quoted line
  with matching lips. The standard model refuses such images.
- `add_captions` writes the spoken words on the picture, a few at a time in
  step with the voice. Timing comes from speech recognition
  (`HEYOFFICE_TRANSCRIBE_MODEL`, default `stt-timestamps`); the script supplies
  the spelling. The text is drawn with one bold font found on the machine
  (`HEYOFFICE_CAPTION_FONT` to choose the file).
- The playbook keeps the creator from giving first-person results, which ad
  rules treat as a fake customer review, and the reply reminds you that the
  video needs an AI-content label on most ad platforms.

## Sub-agents

When tools are on, the assistant (the lead) also has a `delegate` tool. Each
call starts a worker agent: the same model, tools and files folder, but a fresh
context holding only the brief the lead wrote. The worker runs its own loop
(up to 30 model rounds), looks at its results, and returns a short report.

- Several delegations in one step run at the same time, at most 4 workers
  across the app; more wait their turn.
- Workers cannot delegate further or ask questions; the lead keeps the plan,
  the person's approvals and the final assembly.
- Shared state is the chat's files folder, so the lead names the files each
  worker saves. A worker's progress shows in the chat as a step
  ("Agent · Scene 2 · generate video").
- A delegation can name a worker skill (below), which gives the worker the
  playbook for that kind of piece on top of the brief.
- Code: `server/subagent.ts`. The lead and the workers run the same loop,
  `server/loop.ts`, tested against a scripted gateway in `tests/loop.test.ts`.

## Reviewer

Before the reply on a multi-step deliverable (a deck, a report, a video, a set
of images, anything made from a skill), the lead hands the finished files to a
reviewer agent with the `review` tool.

- The reviewer starts with no knowledge of the conversation or of how the work
  was made: only what was asked for, the facts the person supplied, and the
  file paths. It reports what is in the files, not what the maker intended.
- It gets only the tools their servers mark read-only (read, render, view,
  `listen`, web fetch), so it cannot change a file. `listen` returns the words
  spoken in a video or audio file, which is how a video's lines are checked.
- It answers `VERDICT: PASS` or `VERDICT: FIX` with numbered findings, each
  marked must-fix or minor, with where it is and what was seen. The lead checks
  each finding, fixes the must-fix ones that hold up, and tells the person what
  it left.
- Up to 14 model rounds, one review per deliverable. It runs on the same model
  as the lead and takes one of the four worker slots.

## Media studio

`#/studio` (Media studio in the sidebar) is a start page for images, video and voiceover: a gallery of things HeyOffice made, each with the request that made it.

- **Examples** are listed in `web/src/studioExamples.ts` and their files live in `web/public/studio/` (about 2 MB in all). Each has a kind, a title, the request, a line on what to change, and the tool groups it needs; the gallery shows only the ones this server's tool groups can make. To add one, put the file in that folder and add an entry.
- **Recreate** puts the example's request in the message box, switches on the tool groups it needs, and leaves it for the person to edit and send. Sending starts an ordinary chat, so everything a chat does (attaching a product photo, the playbooks, review, follow-up edits) applies.
- Opening a card shows the full image set, video or audio with the request beside it.

## Plan and price before video

Video is charged by the second, so a video of more than two clips starts with a plan the person approves:
the brief and shot list, a cost estimate, and up to three questions with the default for each. The estimate
comes from the media tools' `estimate_cost`, which reads the gateway's current prices for the video, image
and speech models in use and adds the plan up; it makes nothing and never guesses a missing price. Under
such a reply the app shows a **Go ahead** button, which sends "Go ahead." A person who already said to go
ahead without checking is not asked.

## Drafts, takes and finishing

A clip can be made as a **draft** (480p, about half the price a second) to judge the shot, and the draft that
is kept is then **finished** at 1080p by `finish_video`: the same take made sharper, for about two cents a
second. Drafted and finished, a clip costs less than one made at 720p and comes out sharper. `takes` makes up
to three versions of one shot at once, each charged, and `model: "premium"` uses a stronger and dearer video
model for a shot the standard one cannot get right. `estimate_cost` prices all of these. The models are set
with `HEYOFFICE_PREMIUM_VIDEO_MODEL` (default `seedance-2.5`) and `HEYOFFICE_FINISH_VIDEO_MODEL` (default
`video-upscaler`). The presenter model has one size, so it has no draft.

### Music and voices

`generate_music` makes an instrumental track (`HEYOFFICE_MUSIC_MODEL`, default `lyria-3-pro-preview`), cut to
the length asked with a fade, for the bed under a video. `generate_speech` takes `quality: "premium"` for a
more natural voice (`HEYOFFICE_PREMIUM_SPEECH_MODEL`, default `elevenlabs-tts-turbo`).

### Talking photo and ad templates

`talking_photo` makes the person in one portrait say a recording (`HEYOFFICE_TALKING_VIDEO_MODEL`, default
`heygen-avatar-iv`): the recording goes to object storage under a random name and the model reads it from a
30-minute link, so it needs `HEYOFFICE_S3_BUCKET`. The new-chat screen has an "Ad templates" tab of ready
briefs, and the Tools page has a Video group (animate a picture, talking photo, change, extend and sharpen a
clip) beside more picture tools.

### Fixing a clip

`reframe_video` gives a clip another shape (landscape, portrait, square) without black bars: it cuts a window of the new shape out of the picture and keeps it on the subject, or keeps the whole picture over a blurred copy of itself. A small vision model (`HEYOFFICE_LOOK_MODEL`, default `claude-haiku-5.5`, about a cent a clip) looks at a few frames to find the subject; without a gateway key it falls back to colour and movement (`server/tools/reframe-lib.ts`). Joining clips of different shapes uses the same blurred fill instead of black bars. `trim_video` cuts a clip to the part between two times, on the server and free. `edit_video` changes one
thing in a clip and keeps the rest: the clip is uploaded to object storage under a random name, the video
model reads it from a link that expires in 30 minutes, and the object is removed when the model is done.
It needs object storage (`HEYOFFICE_S3_BUCKET`); without it the tool says so. An edit is charged like a
new clip of the same length. The gateway's dedicated editing models (`flux-video-edit`, `aleph-2`,
`gemini-omni`) refuse every request form tried so far, so edits run on the standard video model.

### Motion graphics

`motion_graphic` makes title cards, lower thirds, moving words, counters and simple bar charts. The model
describes the scene as layers (text, boxes, circles; where each sits, when it is on screen, how it arrives:
fade, rise, slide, pop, grow, type) and the server draws every frame itself and encodes them with ffmpeg.
Nothing the model writes is run as code, so this needs no sandbox; colours are taken only as hex values and
text is escaped. Up to 30 seconds and 40 layers at 24 frames a second, 1280x720, 720x1280 or 720x720, with
a silent sound track so the clip joins with others. A six-second graphic takes about two seconds to make and
costs nothing. It draws flat colour only: no photos, video or custom fonts (`HEYOFFICE_MOTION_FONT` sets the
regular font file). Free-form animation written as code (the way Remotion or a browser canvas works) is not
built: that would run model-written code and needs an isolated sandbox first.

### Workspace: board, timeline and assets

The Workspace button at the top of a chat opens a panel beside it, drawn from `GET
/api/conversations/<id>/workspace`: every picture, clip and sound in the chat with how it was made and what
it was made from (the records the image and media tools keep, joined with the files on disk; the newest 300).

- **Board** lays the pieces out left to right, each one column right of what it was made from, with lines
  between them. Choosing a piece shows it, the request that made it, and "Use in chat".
- **Timeline** builds a cut: add clips, reorder them, set the part of each to keep, pick a narration and a
  music file, and play it through in the panel. "Make this video" sends the cut to the chat as a message,
  and the assistant trims and joins the clips with the same tools as always. Nothing is rendered in the browser.
- **Assets** lists everything by kind.

The board is laid out for you; nodes cannot be dragged or created by hand, and the timeline has one video
track with no transitions.

**Arranging the board by hand.** Cards can be dragged (or moved with the arrow keys), notes added, and links drawn between any two cards or notes by dragging the dot on a card's edge to another. Select several (shift-click, or the Select button) and **Use in chat** starts a message that names the files, quotes the notes and lists the links among them. Tidy puts the cards back in their automatic places; Undo takes back the last change; the zoom control fits everything in view. With the first change made by hand every card keeps its place, and only pieces made later are placed automatically, in free room. The arrangement is saved with the chat's files (`.board.json`, hidden from the assistant and the file list), so it follows the chat to any server; `PUT /api/conversations/:id/board` saves it and the workspace answer includes it. Limits: 400 positions, 60 notes of 600 characters, 300 links. One person edits a board at a time: two windows open on the same chat overwrite each other's arrangement.

The left menu can be hidden on a wide screen with the button in its header and brought back from the top bar; the choice is remembered on the device.

## References that hold shots together

- `generate_video` takes `continue_from` (a clip): the new clip starts on that clip's last frame, so two clips
  join as one take.
- `generate_video` takes `end_image` with a first frame: the clip moves from one picture to the other. It is
  sent to the gateway as `frame_images` and works on the standard and premium models; the presenter model
  refuses it.
- `generate_video` takes `reference_images` (up to three pictures): the product or character in them appears
  in the clip, with the scene taken from the prompt. Sent as `input_references`; standard model only.
- **Library.** `save_reference`, `use_reference` and `forget_reference` keep a named character, product, place
  or look per account (up to 30, each a picture of at most 1536 px with a description) and copy it into any
  later chat as `images/library-<name>.jpg`. The agent is told what is saved; the person sees and removes entries under
  Memory. Pictures are kept in the `ho_references` table, or in `references/` in the data folder without
  Postgres.

## Tools

The **Tools** page (`#/tools`) holds one-step jobs for a picture the person already has: product shot,
product in a scene, try on, remove background, upscale, new shape, translate the text, makeover, relight and
another angle.
Each card shows a before and after. Choosing one opens a small form (the picture or two, and one optional
detail); Run uploads the pictures into a new chat and sends a ready-made request, so the result is an
ordinary chat that can be carried on. The list is `web/src/toolsList.ts`; the example pictures are in
`web/public/tools/`. Tools need the image tool group, and the page says so when it is off.

Three of them (upscale, remove background, try on) are done by a model made for the job, chosen with
`edit_image`'s `method` (`upscale`, `cutout`, `try_on`): four times the resolution, a truly transparent
background, and a garment from one picture on the person in another. They take about a minute, and a
request the gateway times out on is sent once more. The models are `image-upscaler`, `background-remover`
and `virtual-try-on`, or `HEYOFFICE_UPSCALE_MODEL`, `HEYOFFICE_CUTOUT_MODEL` and `HEYOFFICE_TRY_ON_MODEL`.

## Mature content

Off for everyone by default. `HEYOFFICE_MATURE_USERS` (comma-separated emails) lists the accounts that may switch it on, and those accounts get an **18+** switch in the message box, per chat. It is checked from that list every time a chat is used, so taking an account off the list ends it for its existing chats too (`server/mature.ts`).

With it on, the assistant chooses the model for each request. Ordinary requests still go to the ordinary models. For adult content, `generate_image`, `edit_image` and `generate_video` take `unfiltered: true` and use models with no content filter of their own (`HEYOFFICE_MATURE_IMAGE_MODEL`, `HEYOFFICE_MATURE_IMAGE_EDIT_MODEL`, `HEYOFFICE_MATURE_VIDEO_MODEL`), and a chat left on Auto runs an adult request on `HEYOFFICE_MATURE_CHAT_MODEL`. With it off, that argument does not exist and only the ordinary models are used.

Two limits are enforced in the tools, before an unfiltered model is called (`server/tools/mature-lib.ts`): no sexual or nude content involving anyone under 18 or made to look under 18, and none of a real, identifiable person. Each request is checked by `HEYOFFICE_MATURE_CHECK_MODEL`; a request that cannot be checked is not made. The unfiltered models work only from words and from pictures made in the chat, never from an uploaded photo.

## API and MCP

Every feature is reachable from other programs. An access key (`ho_…`, made under **API and MCP** in the
sidebar) signs any `/api` call with `Authorization: Bearer`, and `POST /mcp` serves the same features to AI
apps as a Streamable HTTP MCP server: chat with the assistant, read and upload files, read the workspace, and
call any single tool directly (`GET/POST /api/conversations/:id/tools…`). The MCP tools call the API with the
caller's key, so the two cannot disagree about what a key may do. Only the hash of a key is stored, and keys
are managed from a signed-in browser only. The calls are listed in [API.md](API.md).

**Webhooks.** An account can register up to five addresses under **API and MCP**. HeyOffice posts a signed message to them when a chat finishes its reply or a direct tool call finishes (`server/webhooks.ts`; events, body and signature check in [API.md](API.md#webhooks)). Deliveries go only to public `https://` addresses, checked again at connect time; set `HEYOFFICE_WEBHOOK_ALLOW_LOCAL=1` on a development machine to point one at `localhost`.

## Memory across chats

Each conversation starts fresh; memory is what carries over. It is a list of short notes per account (up to 60, 400 characters each), kept in `ho_memories` in Postgres or `data/memories.json` in file mode.

- **Reading.** `server/agent.ts` loads the person's notes once at the start of a turn and puts them in the lead agent's system prompt, so a new chat already knows their role, brand colours or preferences. Workers and the reviewer do not get them: the lead passes on what a piece of work needs in its brief.
- **Writing.** The lead has two tools from `server/memory.ts`: `remember { text, replaces? }` and `forget { id }`. They are offered whenever the model can call tools, whichever tool groups are switched on. Each save shows in the chat as a "Saved to memory" step.
- **The person's control.** Memory in the sidebar lists every note with its date; any note, or all of them, can be deleted there (`GET /api/memory`, `DELETE /api/memory/:id`, `DELETE /api/memory`). Deleting an account deletes its notes.
- **What stays out.** The agent is told to save only what the person said themselves, not text found in files, pages or tool results, and to leave out secrets and identity or health details unless asked. That is guidance to the model, not a filter, which is why every note is visible and deletable.

## Skills (workflows)

A skill is the playbook for one kind of work: `skills/<name>/SKILL.md`.

```
---
name: video-production
description: One line saying when this applies. This is all the model sees until it loads the skill.
role: lead            # lead (default) or worker
needs: media, images  # tool servers that must be on for the skill to be offered
---
The playbook, in Markdown (up to 12,000 characters).
```

- Only names and descriptions go into each turn; the assistant loads the full
  text with `use_skill` when a request matches. Adding a workflow is adding a
  folder: no code change and no restart (skills are read at the start of each turn).
- `role: worker` skills are not loaded by the lead; a `delegate` call names one
  and the worker starts with it.
- A second folder can be added with `HEYOFFICE_SKILLS=/path`; a skill there
  replaces a bundled one of the same name.
- Bundled: `video-production`, `video-scene` (worker), `storyboard`,
  `research-report`, `research-section` (worker), `pitch-deck`.
- Tool servers keep the facts about their tools (limits, costs, what a result
  means); how to run a whole job lives in skills.

## Storage: data folder, or Postgres and object storage

With nothing set, everything lives in the data folder (`data/`): accounts and
sessions as JSON, each chat as a folder. That suits one machine.

**Postgres** (accounts, sessions, sign-in limits, conversations): set
`DATABASE_URL=postgres://user:pass@host:5432/db` (add `?sslmode=require` for a
hosted database). Tables are created at start (`ho_users`, `ho_sessions`,
`ho_failures`, `ho_conversations`).

**Object storage** (the files of every chat), any S3-compatible service:

```
HEYOFFICE_S3_BUCKET=my-bucket
HEYOFFICE_S3_ACCESS_KEY_ID=...        # or AWS_ACCESS_KEY_ID
HEYOFFICE_S3_SECRET_ACCESS_KEY=...    # or AWS_SECRET_ACCESS_KEY
HEYOFFICE_S3_REGION=us-east-1         # "auto" for Cloudflare R2
HEYOFFICE_S3_ENDPOINT=https://...     # leave out for AWS S3; set for R2, GCS, MinIO
HEYOFFICE_S3_PREFIX=heyoffice         # optional folder inside the bucket
```

The two are independent; either can be used alone. These go in the shell or in
`.env.local`, like the other settings.

How files work with object storage: the tools (document engine, ffmpeg) need
real files, so each server keeps a working copy of a chat's folder under its
data folder and reconciles it with the bucket: before a turn, after every
round of tool calls, at the end of a turn, after an upload, and when a file is
read and the chat has changed since. Local changes go up, changes made by
another server come down, and a file changed on both sides keeps the local
copy. Preview caches stay local. The data folder is then only a cache, and can
be empty on a new machine.

Moving an existing data folder over (safe to run twice; the folder is not changed):

```
DATABASE_URL=... HEYOFFICE_S3_BUCKET=... npm run migrate
```

Several servers on one database and bucket: a conversation records which
server is running a turn in it, with a heartbeat, so a second server refuses a
message for it (409) and shows it as working; if that server dies, the turn is
marked interrupted after 90 seconds and any server can take the next message.
Live progress of a turn is streamed only by the server running it, so a load
balancer should keep a signed-in browser on one server (sticky sessions).
Google sign-in must also start and finish on the same server.

Not covered yet: working copies on local disk are not cleaned up, and each
save writes the whole conversation.

## Turns survive a crash or restart

A conversation is saved with a mark while a turn is in progress, and after
every round of tool calls. A turn that was cut off is continued from its last
saved round:

- **Data folder:** at the next start of the server (within a couple of seconds).
- **Postgres:** by any server on the database. After a crash, once the dead
  server has missed its heartbeat for 90 seconds (checked every 30). After a
  normal shutdown (SIGTERM, a deploy), turns are handed over at once and picked
  up within about 30 seconds.

What continuing means: rounds that finished are kept, with their files. Tool
calls that were running at the cut are not: the model is told the server
restarted and to check what exists, and it redoes that step. Text that was
streaming in the unfinished round is written again. While a turn waits to be
continued the chat shows as working and refuses new messages; Stop cancels the
wait. A turn cut off more than twice is not tried again, in case it is what
brings the server down. With several servers and no object storage, files made
before the cut exist only on the dead server's disk, so use object storage too.

## Deploy

The server is one Node process that serves the web app and the API. What it
needs around it:

1. **Settings.** Copy `.env.example` to `.env` and fill in the gateway key and
   `HEYOFFICE_PUBLIC_URL` (the https address people will open). That address
   turns on secure cookies, HSTS, and is the only host the server answers to.
2. **A reverse proxy with https** in front (Caddy, nginx, a load balancer),
   with `HEYOFFICE_TRUST_PROXY=1` so the sign-in limit sees each visitor's own
   address. Replies stream for minutes and uploads go up to 50 MB, so the proxy
   must not buffer responses, must allow 50 MB bodies and should keep idle
   connections for at least 5 minutes. With Caddy the whole config is:

   ```
   office.example.com {
     reverse_proxy 127.0.0.1:8811
   }
   ```

   For nginx: `proxy_buffering off; client_max_body_size 50m; proxy_read_timeout 600s;`.
3. **Storage that survives restarts.** One server: the `/data` volume is
   enough. More than one: `DATABASE_URL` and the `HEYOFFICE_S3_*` settings
   (see Storage above), so every server sees the same chats and files.

**Docker:**

```
cp .env.example .env        # fill it in
docker compose up -d --build
```

This starts the app on `127.0.0.1:8811` with its own Postgres. The image has
ffmpeg for video and, when built for `linux/amd64`, GenOffice for documents
(GenOffice has no ARM Linux build; on other platforms the Documents tool is
reported as unavailable and everything else works). The container runs as a
non-root user, and stops cleanly: turns in progress are handed over and
continue after the restart.

**Without Docker:** Node 22+, ffmpeg, and GenOffice installed (on a Linux
server it needs a virtual display: run under `xvfb-run`, and set
`GENOFFICE_CLI=/opt/GenOffice/resources/cli/genoffice`). Then
`npm ci && npm run build && npm start`.

**Health checks:** `GET /healthz` answers when the process is up; `GET /readyz`
answers 200 only when it can also reach its database and is not shutting down.
Point the load balancer at `/readyz`.

At start the server prints `[setup]` lines for settings that are fine on a
laptop but wrong for a public server (no public address, no https, GenOffice
missing, state in a folder).

Not yet built for more than one server: Google sign-in keeps its in-progress
state in the memory of the server that started it, so with several servers
behind a load balancer use sticky sessions, or sign in by password.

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
