# Privacy design

The people this tool is for are often trusting it with personal questions: health, money, family, paperwork. The design tries to make that trust reasonable.

## What the design does

1. **Only allowlisted senders are heard.** Everyone else is dropped before anything is stored or forwarded, and the log records only a shortened id.
2. **One person, one conversation, one memory.** Each WeChat account is a separate bot identity bound to one person. The example backend (`examples/receiver.mjs`) derives a folder name from the platform and sender, hashed so an unusual id cannot point outside its folder, and gives the assistant only that folder's `memory.md`. The test `test/plumbing.test.mjs` checks that two people end up with two separate memories and that neither contains the other's messages.
3. **Secrets never travel in code.** `.env`, `state/`, `memory/`, `qr/` and logs are git-ignored. Webhook keys are sent only in an HTTP header and are stripped of stray whitespace, scheme, or header-name prefixes if pasted wrongly. The sender refuses redirects and refuses hosts not on `WEBHOOK_ALLOWED_HOSTS`.
4. **Owner-only files.** State, tokens, queues, and logs are created with mode 600 (directories 700).
5. **No content in operational logs.** Logs contain ids, sizes, and status, not what people wrote.
6. **QR codes are short-lived and cleaned up.** The QR image is deleted when login finishes, and the login link is never logged.

## What it does not do (known gaps)

- Memory and attachments are stored as plain files. Use full-disk encryption and restrict who can log in to the host.
- A local rolling chat log (`state/*-chat.jsonl`, newest 5,000 lines) is kept so the history helpers work. Delete it if you do not want it.
- Whoever runs the bridge and backend can read the conversations. People should be told this plainly before they start, in their own language.
- Messages pass through the chat platform and through whatever model or service your backend uses; their privacy terms apply.
- The isolation of memory depends on the backend actually using the per-person key. The example does; a different backend must too.

## Recommended practice

- Get the person's consent, explain what is stored and who can see it, and offer to delete their memory folder on request.
- Keep one account per person; do not share a bot account between people.
- Review `WECOM_DM_ALLOW`, `FWD_AUTHOR_ALLOWLIST`, and `helpers/wechat-accounts list` periodically.
