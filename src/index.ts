import express from "express";
import cors from "cors";
import multer from "multer";
import path from "path";
import fs from "fs";
import { convex } from "./convex";
import { startWAManager, getSocket, getSessionOwnerIds, resolveJid } from "./waManager";

const PORT = parseInt(process.env.PORT || "8080", 10);

const app = express();

app.use(cors());
app.use(express.json());

const UPLOADS_DIR = path.join(__dirname, "..", "uploads");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

app.use("/uploads", express.static(UPLOADS_DIR));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const ext = path.extname(file.originalname) || "";
    cb(null, `${unique}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
});

app.post("/api/broadcast", async (req, res) => {
  try {
    const { ownerId, contactIds, message } = req.body;

    if (!ownerId || !contactIds || !Array.isArray(contactIds) || !message) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    const sock = getSocket(ownerId);
    if (!sock) {
      res.status(400).json({
        sent: 0,
        failed: contactIds.length,
        error: "WhatsApp not connected",
      });
      return;
    }

    let sent = 0;
    let failed = 0;

    for (const contactId of contactIds) {
      try {
        const contact = await convex.query("contacts:getById" as any, {
          id: contactId,
        });
        const contactData = contact as any;
        if (!contactData?.phone) {
          failed++;
          continue;
        }

        const jid = resolveJid(contactData.phone);
        await sock.sendMessage(jid, { text: message });
        sent++;

        await convex.mutation("messages:saveOutgoing" as any, {
          ownerId: ownerId as any,
          contactId: contactId as any,
          content: message,
          messageType: "text",
          timestamp: Date.now(),
        });
      } catch {
        failed++;
      }
    }

    res.json({ sent, failed });
  } catch (err) {
    console.error("[Broadcast] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.post("/api/upload", upload.single("file"), (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: "No file provided" });
      return;
    }

    const mediaUrl = `/uploads/${req.file.filename}`;
    res.json({
      mediaUrl,
      mimetype: req.file.mimetype,
      fileName: req.file.originalname,
    });
  } catch (err) {
    console.error("[Upload] Error:", err);
    res.status(500).json({ error: "Upload failed" });
  }
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    connections: getSessionOwnerIds().length,
  });
});

startWAManager().catch(console.error);

app.listen(PORT, () => {
  console.log(`[Server] WhatsApp server running on http://localhost:${PORT}`);
  console.log(`[Server] Convex URL: ${process.env.NEXT_PUBLIC_CONVEX_URL || "not set"}`);
});
