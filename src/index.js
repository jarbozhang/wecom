import express from "express";
import morgan from "morgan";
import { WebSocket } from "ws";
import { v4 as uuidv4 } from "uuid";
import { parseStringPromise, Builder } from "xml2js";
import WXBizMsgCrypt from "wechat-crypto";

// Env
const {
  PORT = "8080",
  // WeCom callback crypto
  WECOM_TOKEN,
  WECOM_ENCODING_AES_KEY,
  WECOM_CORP_ID,

  // Clawdbot Gateway
  GATEWAY_WS_URL = "ws://127.0.0.1:18789",
  GATEWAY_TOKEN,
  GATEWAY_MIN_PROTOCOL = "1",
  GATEWAY_MAX_PROTOCOL = "1",
  // Session routing
  SESSION_PREFIX = "wecom:dm:",
  SESSION_FALLBACK = "main",

  // Behavior
  REQUIRE_MENTION = "false",
  MENTION_TEXT = "@clawd",
} = process.env;

if (!WECOM_TOKEN || !WECOM_ENCODING_AES_KEY || !WECOM_CORP_ID) {
  console.error("Missing required env: WECOM_TOKEN / WECOM_ENCODING_AES_KEY / WECOM_CORP_ID");
  process.exit(1);
}
if (!GATEWAY_TOKEN) {
  console.error("Missing required env: GATEWAY_TOKEN (Clawdbot gateway auth token)");
  process.exit(1);
}

const crypt = new WXBizMsgCrypt(WECOM_TOKEN, WECOM_ENCODING_AES_KEY, WECOM_CORP_ID);

const app = express();
app.use(morgan("combined"));
app.use(express.text({ type: "*/xml" }));

function shouldTrigger(text) {
  if (REQUIRE_MENTION.toLowerCase() !== "true") return true;
  return (text || "").includes(MENTION_TEXT);
}

function extractTextFromWeComMsg(msg) {
  // msg is decrypted inner XML parsed as JS object
  const type = msg?.MsgType?.[0];
  if (type === "text") return msg?.Content?.[0] || "";
  if (type === "image") return "[image]";
  if (type === "voice") return "[voice]";
  if (type === "event") return `[event:${msg?.Event?.[0] || ""}]`;
  return `[${type || "unknown"}]`;
}

function pickSessionKey(fromUser) {
  if (!fromUser) return SESSION_FALLBACK;
  return `${SESSION_PREFIX}${String(fromUser).trim()}`;
}

async function gatewayChatOnce({ sessionKey, message }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(GATEWAY_WS_URL);
    let runId = null;
    let finalText = "";
    let connected = false;

    const timeout = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("gateway timeout"));
    }, 45000);

    function send(frame) {
      ws.send(JSON.stringify(frame));
    }

    ws.on("open", () => {
      // hello/connect handshake
      const helloId = uuidv4();
      send({
        type: "req",
        id: helloId,
        method: "hello",
        params: {
          minProtocol: Number(GATEWAY_MIN_PROTOCOL),
          maxProtocol: Number(GATEWAY_MAX_PROTOCOL),
          client: {
            id: "gateway-client",
            version: "wecom-bridge/0.1.0",
            platform: "docker",
            mode: "backend",
          },
          auth: { token: GATEWAY_TOKEN },
          userAgent: "wecom-bridge",
        },
      });
    });

    ws.on("message", (data) => {
      let frame;
      try { frame = JSON.parse(String(data)); } catch { return; }

      if (frame.type === "res" && frame.ok === true && frame.payload && frame.payload.snapshot) {
        // hello ok
        if (connected) return;
        connected = true;
        const sendId = uuidv4();
        const idempotencyKey = uuidv4();
        send({
          type: "req",
          id: sendId,
          method: "chat.send",
          params: {
            sessionKey,
            message,
            idempotencyKey,
          },
        });
        return;
      }

      if (frame.type === "res" && frame.ok === true && frame.payload && frame.payload.runId) {
        // chat.send ack
        runId = frame.payload.runId;
        return;
      }

      if (frame.type === "event" && frame.event === "chat" && frame.payload) {
        // payload matches ChatEvent; collect deltas for this runId (or session)
        const p = frame.payload;
        if (runId && p.runId && p.runId !== runId) return;
        if (p.sessionKey && p.sessionKey !== sessionKey) return;

        // Best-effort: extract text if present
        const msg = p.message;
        if (typeof msg === "string") {
          finalText += msg;
        } else if (msg && typeof msg === "object") {
          if (typeof msg.text === "string") finalText += msg.text;
          else if (typeof msg.delta === "string") finalText += msg.delta;
        }

        if (p.state === "final") {
          clearTimeout(timeout);
          try { ws.close(); } catch {}
          resolve(finalText.trim() || "(no output)");
        }
      }

      if (frame.type === "event" && frame.event === "agent" && frame.payload) {
        // Some builds may stream on agent events instead of chat; try to capture text if any
        const p = frame.payload;
        if (p && typeof p.text === "string") finalText += p.text;
      }

      if (frame.type === "res" && frame.ok === false) {
        clearTimeout(timeout);
        try { ws.close(); } catch {}
        reject(new Error(frame.error?.message || "gateway error"));
      }
    });

    ws.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    ws.on("close", () => {
      if (!finalText) {
        // do nothing; may have resolved
      }
    });
  });
}

// WeCom URL verification
app.get("/wecom/callback", async (req, res) => {
  const { msg_signature, timestamp, nonce, echostr } = req.query;
  if (!msg_signature || !timestamp || !nonce || !echostr) {
    return res.status(400).send("missing params");
  }
  try {
    const plain = crypt.decrypt(echostr, msg_signature, timestamp, nonce);
    res.send(plain);
  } catch (e) {
    res.status(401).send(String(e));
  }
});

// WeCom message callback (encrypted XML)
app.post("/wecom/callback", async (req, res) => {
  const { msg_signature, timestamp, nonce } = req.query;
  try {
    const xml = req.body;
    const parsed = await parseStringPromise(xml, { explicitArray: true });
    const encrypt = parsed?.xml?.Encrypt?.[0];
    if (!encrypt) return res.status(400).send("no Encrypt");

    const decryptedXml = crypt.decrypt(encrypt, msg_signature, timestamp, nonce);
    const msgObj = await parseStringPromise(decryptedXml, { explicitArray: true });
    const msg = msgObj?.xml || {};

    const fromUser = msg?.FromUserName?.[0];
    const text = extractTextFromWeComMsg(msg);

    if (!shouldTrigger(text)) {
      // Acknowledge silently
      return res.send("success");
    }

    const sessionKey = pickSessionKey(fromUser);
    const replyText = await gatewayChatOnce({ sessionKey, message: text });

    // Build plaintext reply XML (WeCom expects encrypted response)
    const builder = new Builder({ rootName: "xml", headless: true, cdata: true });
    const now = Math.floor(Date.now() / 1000);
    const plainReply = builder.buildObject({
      ToUserName: fromUser,
      FromUserName: msg?.ToUserName?.[0] || "",
      CreateTime: now,
      MsgType: "text",
      Content: replyText,
    });

    const encrypted = crypt.encrypt(plainReply, nonce, now);
    // encrypt() returns full XML response
    res.type("application/xml").send(encrypted);
  } catch (e) {
    console.error(e);
    res.status(500).send("error");
  }
});

app.get("/health", (req, res) => res.json({ ok: true }));

app.listen(Number(PORT), () => {
  console.log(`wecom-bridge listening on :${PORT}`);
});
