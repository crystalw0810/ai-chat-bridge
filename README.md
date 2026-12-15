# ai-chat-bridge

**Let people reach an AI assistant from the chat app they already use, with no new app, no account sign-up, and no English-language interface.**

Many people who would benefit most from AI assistants never meet them: older adults, people who read mostly in a language other than English, and people who are not comfortable installing apps or navigating settings menus. Most AI tools ask them to do exactly those things. This project goes the other way. The assistant shows up as a contact in WeChat, WeCom, or Discord, and the person simply sends a message, a voice note, a photo, or a file, the way they message anyone else.

> Built with AI assistance, designed and directed by a human who cares about who gets left out. See [docs/accessibility-design.md](docs/accessibility-design.md) for the design reasoning.

## Why

| Barrier | What this does about it |
|---|---|
| "I can't install or learn another app" | The assistant lives inside an app the person already uses daily. |
| "The interface is in English" | The bridge is language-neutral. The person writes in their own language; every wording the bridge adds itself (notices, prefixes) is configurable. |
| "Typing is slow or hard" | WeChat voice messages arrive as the text WeChat already transcribed, so people can talk instead of type. |
| "I'm afraid I'll break something" | Nothing to configure on their side. The helper does one-time setup by scanning a QR code together. |
| "I don't want other people reading my questions" | Each person gets their own private conversation and memory (see [privacy design](docs/privacy-design.md)). |

## How it works

```
 person's phone              this repo (runs on any always-on computer)            your assistant backend
 WeChat / WeCom / Discord ─► bridge (one small process per account) ──HTTPS POST──► decides what to answer
                         ◄──────────── reply helper ◄──────────────────────────────  (any model or service)
```

1. A **bridge** per platform stays connected to the chat service and watches for messages from people on the allowlist.
2. Each message (text, voice transcript, images, files) is turned into one JSON event and POSTed to your **assistant backend** with a secret key, with retries and a dead-letter file so nothing is silently lost.
3. The backend answers by calling a **reply helper** (`helpers/wechat-reply`, `helpers/wecom-reply`, `helpers/discord-reply`), which can send text, images, and files.
4. A small **supervisor** keeps everything running and restarts any bridge that exits or quietly loses its connection.

This repo is the bridge layer. The "brain" is yours to choose. `examples/receiver.mjs` is a tiny backend that shows how to keep a private memory per person; replace its `ASSISTANT_CMD` with a call to the model you use.

### Several people, one machine

Each person binds **their own WeChat bot account** by scanning a QR code (`bin/wechat-qr-login <name>`). Each account runs as its own bridge (`wechat-<name>`) with its own state, allowlist, and message queue. Add as many people as you like.

## Quick start

Requires Node.js 22.19 or newer.

```bash
git clone <this repo> && cd ai-chat-bridge
npm install
cp .env.example .env        # fill in WEBHOOK_URL, WEBHOOK_KEY, WEBHOOK_ALLOWED_HOSTS
npm test                    # plumbing test: two people, two separate memories
```

Try it locally without any chat account:

```bash
RECEIVER_KEY=test-secret-key ASSISTANT_CMD="node examples/echo-assistant.mjs" REPLY_DRY_RUN=1 node examples/receiver.mjs
```

Then follow [docs/setup.md](docs/setup.md) to connect WeChat, WeCom, or Discord and run `npm start`.

## Privacy design (short version)

- **Allowlist, fail-closed.** A bridge forwards nothing unless the sender is explicitly allowed. With an empty allowlist it refuses to start.
- **One person, one memory.** The person key comes from the platform account that sent the message. The example backend gives the assistant only that person's memory file, so one person's information cannot surface in another's conversation.
- **Secrets stay out of the repo.** Keys and tokens live in `.env` and `state/`, both git-ignored; `.env.example` shows the shape.
- **Locked-down files.** State, tokens, and logs are written with owner-only permissions (600/700).
- **Minimal logging.** Logs record message ids and sizes, not message content or keys. A local rolling chat log exists for the reply helpers and can be disabled by deleting `state/*-chat.jsonl`.

Details and honest gaps: [docs/privacy-design.md](docs/privacy-design.md).

## Limitations

- **Bring your own assistant.** The bridge does not include an AI model. You need a backend that accepts the webhook and replies.
- **WeChat support follows a protocol this project does not control.** The WeChat bridge re-implements the bot protocol flow used by Tencent's open-source [`openclaw-weixin`](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin) plugin (MIT, © Tencent; see [NOTICE.md](NOTICE.md)). It is not an official Tencent project. The protocol is not a published, versioned public API, so it can change or be restricted without notice.
- **WeChat reply windows expire.** If a person has not messaged recently, WeChat refuses proactive messages. The bridge queues the reply (up to 7 days) and delivers it the next time that person writes, but a late answer is not instant.
- **Text-centred.** Images and files are received and sent; there is no interactive UI beyond chat.
- **Local storage is not encrypted at rest.** Attachments and the chat log are stored on the machine running the bridge. Use disk encryption and restrict access to that machine.
- **Limited testing.** There is one automated test (message plumbing and memory separation). The platform connections have been exercised by hand, not by a test suite, and have not been evaluated with a large or diverse user group. This cleaned-up public copy was syntax-checked and plumbing-tested, but not re-run against live chat accounts after cleanup.
- **Allowlists need care.** A mistake in an allowlist (for example `WECOM_DM_ALLOW=*`) exposes the assistant to everyone who can message the bot.

## Repository layout

```
discord/ wecom/ wechat/   one forwarder per platform (wechat/ also has the API client, QR login, and delayed-reply queue)
lib/                      webhook sender (retries, dead letter), config, heartbeat, local chat log
helpers/                  reply and history commands the backend calls
bin/wechat-qr-login       bind a person's WeChat account by QR code
supervisor.mjs            starts and watches the bridges
examples/                 a tiny backend that keeps one private memory per person
docs/                     setup, architecture, privacy design, accessibility design
test/                     plumbing test
```

## License

MIT. See [LICENSE](LICENSE). Third-party attributions: [NOTICE.md](NOTICE.md).
