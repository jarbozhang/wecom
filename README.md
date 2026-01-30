# wecom-clawdbot-bridge

A small Docker-friendly bridge:

WeCom (企业微信自建应用回调) ⇄ Clawdbot Gateway WebSocket (chat.send)

## What you need

- WeCom self-built app (自建应用): get **CorpID**, **AgentId**, **Secret**.
- In app settings, enable callback:
  - URL: `https://<your-domain>:<port>/wecom/callback`
  - Token: set `WECOM_TOKEN`
  - EncodingAESKey: set `WECOM_ENCODING_AES_KEY`
- Clawdbot Gateway reachable from this container:
  - `GATEWAY_WS_URL` like `ws://<gateway-host>:18789`
  - `GATEWAY_TOKEN` from `~/.clawdbot/clawdbot.json` (`gateway.auth.token`)

## Deploy

```bash
cd wecom-bridge
cp .env.example .env
# fill env vars

docker compose up -d --build
```

## Environment (.env)

```bash
WECOM_TOKEN=...
WECOM_ENCODING_AES_KEY=...   # 43 chars
WECOM_CORP_ID=ww...

GATEWAY_WS_URL=ws://127.0.0.1:18789
GATEWAY_TOKEN=...
```

## Notes

- This bridge routes each sender to sessionKey `wecom:dm:<FromUserName>`.
- If you want to require a trigger word in group chats, set:
  - `REQUIRE_MENTION=true`
  - `MENTION_TEXT=@clawd`

## WeChat "in-WeChat" chat

You can often chat from WeChat to WeCom via WeCom's "WeChat plugin / 外部联系人" features.
Exact availability depends on your WeCom settings and account type. Start by verifying
that your personal WeChat can add your WeCom contact.

If WeChat-only DM is not available for your setup, use WeCom app DM (most reliable).
