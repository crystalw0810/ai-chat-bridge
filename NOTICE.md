# Third-party notices

## openclaw-weixin (Tencent), MIT

The WeChat bridge (`wechat/api.mjs`, `wechat/forwarder.mjs`, `wechat/login.mjs`) re-implements, in this project's own code, the bot protocol flow used by Tencent's open-source `@tencent-weixin/openclaw-weixin` plugin (version 2.4.3): long-poll message retrieval, QR-code login, encrypted media upload and download, and the reply-token behaviour. Parts of that flow were followed closely, so Tencent's license notice is reproduced here as MIT requires:

```
Tencent is pleased to support the open source community by making openclaw-weixin available. 

Copyright (C) 2026 Tencent.  All rights reserved. 

openclaw-weixin is licensed under the MIT.


Terms of the MIT:
--------------------------------------------------------------------
Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## WeCom AI bot SDK

The WeCom bridge uses the `@wecom/aibot-node-sdk` package (MIT, installed from npm, not copied into this repository) and follows the connection behaviour of the WeCom OpenClaw plugin (MIT on npm).

## Other dependencies

`discord.js`, `dotenv` and `qrcode` are installed from npm under their own licenses and are not copied into this repository.
