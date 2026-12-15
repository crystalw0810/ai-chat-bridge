# Setup

You need an always-on computer (a small cloud server, a spare mini PC, or a Raspberry Pi works) with Node.js 22.19+ and outbound internet access. The bridges connect outward; you do not open any inbound ports for them.

## 1. Install and configure

```bash
npm install
cp .env.example .env
chmod 600 .env
```

Set the assistant endpoint:

```
WEBHOOK_URL=https://assistant.example.com/inbound
WEBHOOK_KEY=<long random secret shared with your backend>
WEBHOOK_ALLOWED_HOSTS=assistant.example.com
```

The bridge refuses to start unless the URL is HTTPS (plain HTTP is accepted only for `localhost` testing) and its host is on `WEBHOOK_ALLOWED_HOSTS`.

## 2. Connect a platform

### WeChat (one account per person)

```bash
bin/wechat-qr-login alice
```

A QR code appears in the terminal (and as `qr/alice.png`). The person scans it with WeChat and confirms. It is easiest on a video call: you run the command, they scan. A QR code expires in about two minutes; the command refreshes it up to three times. If WeChat shows a PIN on their phone, type the digits into the terminal. The person who scans becomes the only person allowed to use that account, unless you add others:

```bash
helpers/wechat-accounts list
helpers/wechat-accounts allow alice <their_wechat_user_id>
```

Set `BRIDGES_ENABLED=wechat` (the supervisor also picks up every bound named account automatically).

### WeCom AI bot

Create an AI bot in the WeCom admin console, then set `WECOM_BOT_ID`, `WECOM_SECRET`, and `WECOM_DM_ALLOW` (a comma list of WeCom user ids). Add `wecom` to `BRIDGES_ENABLED`.

### Discord

Create a bot in the Discord developer portal with the Message Content intent, invite it to one server, and set `DISCORD_BOT_TOKEN`, `FWD_GUILD_ID`, `FWD_CHANNEL_ALLOWLIST`, and `FWD_AUTHOR_ALLOWLIST`. All three lists are required. Add `discord` to `BRIDGES_ENABLED`.

## 3. Run

```bash
npm start
```

To keep it running after reboot, run `npm start` from a systemd service or any process manager on your machine. Logs: `state/logs/<bridge>.log`.

## 4. Backend contract

The bridge POSTs one JSON event per message with `Authorization: Bearer <WEBHOOK_KEY>` (header name and prefix are configurable). Every event has `platform` (`wechat`, `wecom`, `discord`), a human-readable `context` sentence, and the message text in `content`. Fields that identify the sender and where to reply:

| Platform | Sender | Reply with |
|---|---|---|
| wechat | `from_user`, `wechat_account` | `helpers/wechat-reply <from_user> - --account <wechat_account> < text` (add `--file /abs/path` for images or files) |
| wecom | `from_userid`, `chat_id`, `req_id` | `helpers/wecom-reply <chat_id> <req_id> < text` |
| discord | `author_id`, `channel_id`, `message_id` | `helpers/discord-reply <channel_id> <message_id> < text` |

Respond `2xx` quickly. The bridge retries on network errors, 429, and 5xx (up to 6 attempts with backoff) and writes anything undeliverable to `state/<platform>-failed.jsonl`.

If a WeChat reply fails because the person's reply window has closed, `helpers/wechat-reply` exits with code 3 after queueing the message; it is delivered when they next write. `helpers/wechat-pending` lists or clears the queue.

## Troubleshooting

- *Bridge exits immediately with "config error"*: read the message; it names the missing setting.
- *WeChat: "session expired"*: the bridge pauses for an hour; bind the account again with `bin/wechat-qr-login <name> --force`.
- *Nothing arrives*: check the sender is on the allowlist (the log shows "dropped (not allowlisted)" with a shortened id).
