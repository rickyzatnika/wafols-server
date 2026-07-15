import path from "path";
import fs from "fs";
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  type WASocket,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import pino from "pino";
import { convex } from "./convex";

const AUTH_DIR = path.join(__dirname, "..", "auth_data");
const POLL_INTERVAL = 5000;
const FOLLOWUP_INTERVAL = 30000;

if (!fs.existsSync(AUTH_DIR)) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
}

interface SessionInfo {
  sock: WASocket;
  sessionId: string;
  ownerId: string;
}

const activeSessions = new Map<string, SessionInfo>();

const jidMap = new Map<string, string>();

const reconnectCounters = new Map<string, number>();

let pollingOutgoing = false;
const processingMsgIds = new Set<string>();

const logger = pino({ level: "silent" });

function stripSuffix(jid: string): string {
  return jid.replace(/@[^@]+$/g, "");
}

function getAuthPath(ownerId: string): string {
  return path.join(AUTH_DIR, ownerId.replace(/[^a-zA-Z0-9_-]/g, "_"));
}

export function resolveJid(phone: string): string {
  if (phone.includes("@")) return phone;
  const mapped = jidMap.get(phone);
  if (mapped) return mapped;
  return `${phone}@s.whatsapp.net`;
}

function extractMessageContent(msg: any): string {
  if (!msg.message) return "";
  const key = Object.keys(msg.message).find(
    (k) =>
      !k.endsWith("ContextInfo") &&
      !k.endsWith("Message") &&
      k !== "messageContextInfo"
  );
  if (!key) return "";
  const content = msg.message[key];
  if (key === "conversation") return content || "";
  if (key === "extendedTextMessage") return content?.text || "";
  if (key === "imageMessage") return content?.caption || "";
  if (key === "videoMessage") return content?.caption || "";
  if (key === "documentMessage") return content?.caption || "";
  if (key === "audioMessage") return "";
  if (key === "stickerMessage") return "";
  if (key === "reactionMessage") return content?.text || "";
  if (typeof content === "object" && content !== null && content.text) {
    return content.text;
  }
  return "";
}

function getMessageType(msg: any): "text" | "image" | "document" | "other" {
  if (!msg.message) return "other";
  const key = Object.keys(msg.message).find(
    (k) =>
      !k.endsWith("ContextInfo") &&
      !k.endsWith("Message") &&
      k !== "messageContextInfo"
  );
  if (!key) return "other";
  if (key === "conversation" || key === "extendedTextMessage") return "text";
  if (key === "imageMessage") return "image";
  if (key === "documentMessage") return "document";
  if (key === "videoMessage") return "other";
  if (key === "audioMessage") return "other";
  if (key === "stickerMessage") return "other";
  return "other";
}

function getMediaInfo(msg: any): {
  mediaUrl?: string;
  mimetype?: string;
  fileName?: string;
} {
  if (!msg.message) return {};
  const img = msg.message.imageMessage;
  if (img) return { mimetype: img.mimetype, fileName: img.caption || "image" };
  const doc = msg.message.documentMessage;
  if (doc)
    return {
      mimetype: doc.mimetype,
      fileName: doc.fileName || "document",
    };
  const video = msg.message.videoMessage;
  if (video)
    return { mimetype: video.mimetype, fileName: video.caption || "video" };
  return {};
}

function isGroupMessage(msg: any): boolean {
  return (msg.key?.remoteJid || "").endsWith("@g.us");
}

function isStatusMessage(msg: any): boolean {
  return (msg.key?.remoteJid || "").endsWith("@broadcast");
}

function isOwnMessage(msg: any): boolean {
  return msg.key?.fromMe === true;
}

function getSenderJid(msg: any): string {
  return msg.key?.participant || msg.key?.remoteJid || "";
}

const MAX_RECONNECT_ATTEMPTS = 3;

let waVersion: [number, number, number] | null = null;

async function fetchVersion() {
  try {
    const result = await fetchLatestWaWebVersion({});
    if (result.isLatest) {
      waVersion = result.version;
      console.log(`[WA] Using WhatsApp Web version: ${waVersion.join(".")}`);
    } else {
      console.warn("[WA] Could not fetch latest version, using default");
    }
  } catch (err) {
    console.warn("[WA] Version fetch failed, using default");
  }
}

async function connectWA(ownerId: string, sessionId: string) {
  const authPath = getAuthPath(ownerId);

  const hasExistingAuth = fs.existsSync(authPath);
  const stateInfo = hasExistingAuth ? "with saved auth" : "fresh (no auth)";
  console.log(`[WA] Connecting ${ownerId} (${stateInfo})`);

  const { state, saveCreds } = await useMultiFileAuthState(authPath);

  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    browser: ["Wafols CRM", "Chrome", "1.0.0"],
    logger,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    version: waVersion || undefined,
  });

  activeSessions.set(ownerId, { sock, sessionId, ownerId });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      reconnectCounters.delete(ownerId);
      try {
        const dataUrl = await QRCode.toDataURL(qr, {
          width: 400,
          margin: 2,
        });
        await convex.mutation("waSessions:updateQr" as any, {
          sessionId: sessionId as any,
          qr: dataUrl,
        });
      } catch (err) {
        console.error("[WA] QR generation error:", err);
        await convex.mutation("waSessions:updateQr" as any, {
          sessionId: sessionId as any,
          qr,
        });
      }
    }

    if (connection === "connecting") {
      await convex.mutation("waSessions:updateStatus" as any, {
        sessionId: sessionId as any,
        status: "connecting",
      });
    }

    if (connection === "open") {
      reconnectCounters.delete(ownerId);
      const phone = sock.user?.id
        ? sock.user.id.split(":")[0]
        : undefined;
      await convex.mutation("waSessions:updateStatus" as any, {
        sessionId: sessionId as any,
        status: "connected",
        phone,
        pushName: sock.user?.name,
      });
      console.log(`[WA] Connected: ${ownerId} (${phone || "unknown"})`);
    }

    if (connection === "close") {
      activeSessions.delete(ownerId);
      const err = lastDisconnect?.error as any;
      const statusCode = err?.output?.statusCode ?? err?.status;
      const errMessage = err?.message || err?.toString() || "unknown";
      if (statusCode !== undefined) {
        console.log(`[WA] Disconnect detail: code=${statusCode}, msg=${errMessage}`);
      } else {
        console.log(`[WA] Disconnect detail:`, err);
      }

      const isBadSession = statusCode === DisconnectReason.badSession;

      if (isBadSession) {
        console.log(`[WA] Bad session (corrupted auth): ${ownerId} (code: ${statusCode})`);
        reconnectCounters.delete(ownerId);
        const authPathClean = getAuthPath(ownerId);
        if (fs.existsSync(authPathClean)) {
          fs.rmSync(authPathClean, { recursive: true, force: true });
          console.log(`[WA] Auth data cleared for ${ownerId}`);
        }
        await convex.mutation("waSessions:resetStaleSession" as any, {
          ownerId: ownerId as any,
        });
      } else {
        const attempts = (reconnectCounters.get(ownerId) || 0) + 1;
        reconnectCounters.set(ownerId, attempts);

        console.log(
          `[WA] Disconnected: ${ownerId} (code: ${statusCode}, attempt: ${attempts}/${MAX_RECONNECT_ATTEMPTS})`
        );

        if (attempts >= MAX_RECONNECT_ATTEMPTS) {
          console.log(`[WA] Max reconnect reached, clearing auth: ${ownerId}`);
          reconnectCounters.delete(ownerId);
          const authPathClean = getAuthPath(ownerId);
          if (fs.existsSync(authPathClean)) {
            fs.rmSync(authPathClean, { recursive: true, force: true });
          }
          await convex.mutation("waSessions:resetStaleSession" as any, {
            ownerId: ownerId as any,
          });
        } else {
          await convex.mutation("waSessions:updateStatus" as any, {
            sessionId: sessionId as any,
            status: "disconnected",
          });
          setTimeout(() => connectWA(ownerId, sessionId), 3000);
        }
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      try {
        if (isGroupMessage(msg) || isStatusMessage(msg)) continue;
        if (isOwnMessage(msg)) continue;

        const senderJid = getSenderJid(msg);
        if (!senderJid) continue;

        const base = stripSuffix(senderJid);
        jidMap.set(base, senderJid);

        const content = extractMessageContent(msg);
        const msgType = getMessageType(msg);
        const media = getMediaInfo(msg);
        const timestamp = (msg.messageTimestamp as number) * 1000 || Date.now();

        const contactResult = await convex.mutation(
          "contacts:findOrCreate" as any,
          {
            ownerId: ownerId as any,
            phone: senderJid,
            name: msg.pushName || undefined,
          }
        );

        const contactId = (contactResult as any) as string;

        await convex.mutation("messages:saveIncoming" as any, {
          ownerId: ownerId as any,
          contactId: contactId as any,
          content,
          messageType: msgType,
          mediaUrl: media.mediaUrl,
          mimetype: media.mimetype,
          fileName: media.fileName,
          timestamp,
        });
      } catch (err) {
        console.error("[WA] Error processing incoming message:", err);
      }
    }
  });

  sock.ev.on("messaging-history.set", async ({ messages, contacts }) => {
    try {
      for (const m of messages as any[]) {
        const rj = m.key?.remoteJid;
        if (rj && !rj.endsWith("@g.us") && !rj.endsWith("@broadcast")) {
          jidMap.set(stripSuffix(rj), rj);
        }
      }

      for (const c of contacts || []) {
        if (c.id) {
          jidMap.set(stripSuffix(c.id), c.id);
        }
      }

      const filtered = (messages as any[]).filter(
        (m: any) =>
          m.key?.remoteJid &&
          !m.key.remoteJid.endsWith("@g.us") &&
          !m.key.remoteJid.endsWith("@broadcast") &&
          m.key.remoteJid !== "status@broadcast"
      );

      if (filtered.length === 0) return;

      const batch = filtered.map((m: any) => ({
        remoteJid: m.key!.remoteJid!,
        pushName: m.pushName,
        content: extractMessageContent(m),
        messageType: getMessageType(m),
        mediaUrl: getMediaInfo(m).mediaUrl,
        mimetype: getMediaInfo(m).mimetype,
        fileName: getMediaInfo(m).fileName,
        timestamp: ((m.messageTimestamp as number) || 0) * 1000,
        fromMe: m.key?.fromMe || false,
      }));

      const contactNames = (contacts || [])
        .filter((c: any) => c.id && !c.id.endsWith("@g.us") && c.name)
        .map((c: any) => ({
          jid: c.id,
          name: c.name || c.notify || "",
        }));

      const lidToName = (contacts || [])
        .filter((c: any) => c.id && c.id.endsWith("@lid") && c.name)
        .map((c: any) => ({
          lid: c.id,
          name: c.name || "",
        }));

      await convex.mutation("messages:batchSaveHistory" as any, {
        ownerId: ownerId as any,
        messages: batch,
        contactNames,
        lidToName,
      });

      console.log(
        `[WA] History synced: ${ownerId} - ${batch.length} messages`
      );
    } catch (err) {
      console.error("[WA] Error syncing history:", err);
    }
  });

  sock.ev.on("contacts.upsert", async (contacts) => {
    try {
      for (const c of contacts as any[]) {
        if (c.id) {
          jidMap.set(stripSuffix(c.id), c.id);
        }
      }

      const cNames = (contacts as any[])
        .filter((c: any) => c.id && !c.id.endsWith("@g.us") && c.name)
        .map((c: any) => ({ jid: c.id, name: c.name || c.notify || "" }));

      const lids = (contacts as any[])
        .filter((c: any) => c.id && c.id.endsWith("@lid") && c.name)
        .map((c: any) => ({ lid: c.id, name: c.name || "" }));

      if (cNames.length > 0 || lids.length > 0) {
        await convex.mutation("messages:resolveContactNames" as any, {
          ownerId: ownerId as any,
          contactNames: cNames,
          lidToName: lids,
        });
      }
    } catch (err) {
      console.error("[WA] Error resolving contact names:", err);
    }
  });

  return sock;
}

async function reconnectOrphanedSessions() {
  try {
    const connectedSessions = await convex.query("waSessions:getActiveSessions" as any);
    const sessionsArray = connectedSessions as any[];

    for (const session of sessionsArray) {
      const oid = session.ownerId as string;
      if (activeSessions.has(oid)) continue;

      console.log(`[WA] Reconnecting orphaned session: ${oid} (was "connected" but no socket)`);
      reconnectCounters.delete(oid);
      connectWA(oid, session._id).catch((err) =>
        console.error(`[WA] Failed to reconnect ${oid}:`, err)
      );
    }
  } catch (err) {
    console.error("[WA] Reconnect orphaned sessions error:", err);
  }
}

async function pollPendingSessions() {
  try {
    const sessions = await convex.query("waSessions:getPendingSessions" as any);
    const sessionsArray = sessions as any[];

    for (const session of sessionsArray) {
      const oid = session.ownerId as string;
      if (activeSessions.has(oid)) continue;

      reconnectCounters.delete(oid);

      console.log(`[WA] Starting new session: ${oid}`);
      await convex.mutation("waSessions:updateStatus" as any, {
        sessionId: session._id,
        status: "connecting",
      });
      connectWA(oid, session._id).catch((err) =>
        console.error(`[WA] Failed to connect ${oid}:`, err)
      );
    }

    await reconnectOrphanedSessions();
  } catch (err) {
    console.error("[WA] Poll pending sessions error:", err);
  }
}

async function pollPendingOutgoing() {
  if (pollingOutgoing) return;
  pollingOutgoing = true;
  try {
    const messages = await convex.query(
      "messages:getPendingOutgoing" as any
    );
    const msgArray = messages as any[];

    for (const msg of msgArray) {
      if (processingMsgIds.has(msg._id)) continue;
      processingMsgIds.add(msg._id);

      const oid = msg.ownerId as string;
      const session = activeSessions.get(oid);
      if (!session) {
        processingMsgIds.delete(msg._id);
        continue;
      }

      try {
        const contact = await convex.query("contacts:getById" as any, {
          id: msg.contactId,
        });
        const contactData = contact as any;
        if (!contactData?.phone) {
          await convex.mutation("messages:markAsFailed" as any, {
            messageId: msg._id,
          });
          processingMsgIds.delete(msg._id);
          continue;
        }

        const jid = resolveJid(contactData.phone);

        if (msg.messageType === "image") {
          const mediaUrl = msg.mediaUrl;
          if (mediaUrl && fs.existsSync(mediaUrl.replace(/^\//, ""))) {
            await session.sock.sendMessage(jid, {
              image: fs.readFileSync(mediaUrl.replace(/^\//, "")),
              mimetype: msg.mimetype,
              caption: msg.content || undefined,
            });
          } else {
            await session.sock.sendMessage(jid, {
              text: msg.content || "[Image]",
            });
          }
        } else if (msg.messageType === "document") {
          const mediaUrl = msg.mediaUrl;
          if (mediaUrl && fs.existsSync(mediaUrl.replace(/^\//, ""))) {
            await session.sock.sendMessage(jid, {
              document: fs.readFileSync(mediaUrl.replace(/^\//, "")),
              mimetype: msg.mimetype,
              fileName: msg.fileName,
              caption: msg.content || undefined,
            });
          } else {
            await session.sock.sendMessage(jid, {
              text: msg.content || "[Document]",
            });
          }
        } else {
          await session.sock.sendMessage(jid, {
            text: msg.content,
          });
        }

        await convex.mutation("messages:markAsSent" as any, {
          messageId: msg._id,
        });

        console.log(`[WA] Sent message to ${contactData.phone}`);
      } catch (err) {
        console.error("[WA] Error sending message:", err);
        await convex.mutation("messages:markAsFailed" as any, {
          messageId: msg._id,
        });
      } finally {
        processingMsgIds.delete(msg._id);
      }
    }
  } catch (err) {
    console.error("[WA] Poll pending outgoing error:", err);
  } finally {
    pollingOutgoing = false;
  }
}

async function pollFollowUpCandidates() {
  try {
    const sessions = await convex.query(
      "waSessions:getActiveSessions" as any
    );
    const activeList = sessions as any[];

    for (const ws of activeList) {
      const oid = ws.ownerId as string;
      const session = activeSessions.get(oid);
      if (!session) continue;

      const candidates = await convex.query(
        "autoRules:getFollowUpCandidates" as any,
        { ownerId: oid as any }
      );
      const candidatesArray = candidates as any[];

      for (const c of candidatesArray) {
        try {
          const jid = resolveJid(c.phone);

          const text = c.template.replace(
            /\{name\}/g,
            c.contactName || c.phone || ""
          );
          await session.sock.sendMessage(jid, { text });

          await convex.mutation("autoRules:markFollowUpSent" as any, {
            ruleId: c.ruleId as any,
            contactId: c.contactId as any,
            ownerId: c.ownerId as any,
          });

          console.log(
            `[WA] Follow-up sent: ${c.phone} (rule: ${c.ruleName})`
          );
        } catch (err) {
          console.error("[WA] Follow-up send error:", err);
        }
      }
    }
  } catch (err) {
    console.error("[WA] Poll follow-up error:", err);
  }
}

export async function startWAManager() {
  console.log("[WA] Starting WhatsApp manager...");

  await fetchVersion();

  await reconnectOrphanedSessions();

  const pendingPoll = async () => {
    await pollPendingSessions();
    await pollPendingOutgoing();
  };

  const followUpPoll = async () => {
    await pollFollowUpCandidates();
  };

  pendingPoll();
  setInterval(pendingPoll, POLL_INTERVAL);
  setInterval(followUpPoll, FOLLOWUP_INTERVAL);

  console.log("[WA] Polling started");
}

export function getSocket(
  ownerId: string
): WASocket | undefined {
  return activeSessions.get(ownerId)?.sock;
}

export function getSessionOwnerIds(): string[] {
  return Array.from(activeSessions.keys());
}
