# Architecture

```
discord/forwarder.mjs ─┐
wecom/forwarder.mjs   ─┼─► lib/webhook.mjs (serial queue, retries, dead letter) ─► your backend (HTTPS POST)
wechat/forwarder.mjs  ─┘            ▲
        ▲                           │ one process per WeChat account (wechat, wechat-<name>)
        │ heartbeat file run/<bridge>.alive
supervisor.mjs  (restart on exit, restart on stale heartbeat)

backend ─► helpers/*-reply ─► chat platform
```

## Design decisions

**One process per account.** Each WeChat account has its own long-poll cursor, context tokens, allowlist, and queue under `state/wechat/accounts/<name>/`. A problem with one person's account cannot stall another's.

**Outbound-only connections.** Bridges dial out to the chat service. There is no inbound port to expose.

**Heartbeats instead of trusting "the process is up".** A bridge writes `run/<name>.alive` only while it is truly connected (Discord: gateway ready and acknowledged; WeCom: authenticated and receiving frames; WeChat: the server answered a poll). The supervisor restarts a bridge whose heartbeat goes stale. This catches the "alive but silently disconnected" failure that a plain process monitor misses.

**Serial delivery.** Messages are sent to the backend one at a time, in order, so a conversation is never answered out of order.

**Delayed-reply queue (WeChat).** WeChat only allows replies while a recent context token is valid. If a send is refused because it expired, the reply (text and files) is saved under `state/wechat/.../pending/` and delivered, oldest first, before the person's next message is forwarded. Entries expire after 7 days. Each item has a fixed id so a crash cannot cause a double send of the same item.

**Fail closed.** Missing or empty allowlists stop the bridge from starting rather than defaulting to "everyone".

**Replies are separate from receiving.** The reply helpers use plain HTTP calls (or a local socket for WeCom, which allows only one live connection per bot), so they never compete with the bridge for a connection.
