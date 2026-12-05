
import express from "express";
import pino from "pino";

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers
} from "@whiskeysockets/baileys";

import fs from "node:fs/promises";

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const app = express();

app.use(express.json({ limit: "10mb" }));

const PORT = process.env.PORT || 3000;

const AUTH_DIR =
  process.env.AUTH_DIR || "./auth_info_baileys";

const API_SECRET =
  process.env.BIRTHDAY_API_SECRET || "";

const GROUP_JID =
  process.env.WHATSAPP_GROUP_JID || "";

const PHONE_NUMBER =
  (process.env.WHATSAPP_PHONE_NUMBER || "")
    .replace(/\D/g, "");

const MAX_IMAGE_SIZE = 8 * 1024 * 1024;

const logger = pino({ level: "silent" });

// --------------------------------------------------
// GLOBAL STATE
// --------------------------------------------------

let sock = null;
let isConnected = false;
let connectionPromise = null;
let reconnectTimer = null;
let stopping = false;
let reconnectAttempts = 0;
let activeVersion = null;
let activePairingRequest = false;

// --------------------------------------------------
// UTILITIES
// --------------------------------------------------

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isAuthorized(req) {
  if (!API_SECRET) return false;

  const supplied =
    req.get("x-api-secret") ||
    req.body?.secret ||
    "";

  return (
    typeof supplied === "string" &&
    supplied.length > 0 &&
    supplied === API_SECRET
  );
}

function requireSecret(req, res, next) {
  if (!isAuthorized(req)) {
    return res.status(401).json({
      success: false,
      message: "API secret tidak sah."
    });
  }

  next();
}

function getImageMimeType(type = "") {
  return type.split(";")[0].trim().toLowerCase();
}

function getFileExtension(type = "") {
  const mime = getImageMimeType(type);

  if (mime === "image/png") return ".png";
  if (mime === "image/webp") return ".webp";

  return ".jpg";
}

// --------------------------------------------------
// GET LIVE WHATSAPP WEB VERSION
// --------------------------------------------------

async function getWhatsAppVersion() {
  console.log(
    "Mengambil versi LIVE WhatsApp Web..."
  );

  const result =
    await fetchLatestWaWebVersion({});

  console.log(
    "Maklumat versi WhatsApp:",
    JSON.stringify(result)
  );

  const version = result?.version;

  if (
    !Array.isArray(version) ||
    version.length !== 3 ||
    !version.every(
      value =>
        Number.isInteger(value) && value > 0
    )
  ) {
    throw new Error(
      "Versi LIVE WhatsApp Web tidak sah. Sambungan dibatalkan."
    );
  }

  if (result.error) {
    throw new Error(
      "Gagal mengambil versi LIVE WhatsApp Web: " +
      result.error.message
    );
  }

  console.log(
    "LIVE WHATSAPP WEB VERSION:",
    version.join(".")
  );

  console.log(
    "Version source: web.whatsapp.com"
  );

  return version;
}

// --------------------------------------------------
// RECONNECT MANAGEMENT
// --------------------------------------------------

function scheduleReconnect() {
  if (
    stopping ||
    reconnectTimer ||
    isConnected
  ) {
    return;
  }

  reconnectAttempts++;

  const waitTime = Math.min(
    10000 * Math.pow(2, reconnectAttempts - 1),
    60000
  );

  console.log(
    `Percubaan sambungan semula dalam ${waitTime / 1000} saat.`
  );

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;

    if (stopping || isConnected || sock) return;

    try {
      await startBot();
    } catch (error) {
      console.error(
        "Reconnect error:",
        error.message
      );

      scheduleReconnect();
    }
  }, waitTime);
}

// --------------------------------------------------
// START WHATSAPP BOT
// --------------------------------------------------

async function startBot() {
  if (stopping) return;

  if (isConnected && sock) return;

  if (connectionPromise) {
    return connectionPromise;
  }

  if (sock) return;

  connectionPromise = (async () => {

    console.log(
      "================================="
    );

    console.log(
      "MEMULAKAN WHATSAPP SAPSP BOT"
    );

    console.log(
      "================================="
    );

    await fs.mkdir(AUTH_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    // Get current live WhatsApp Web version.
    const version = await getWhatsAppVersion();

    if (stopping) return;

    activeVersion = version.join(".");

    // Create WhatsApp socket.
    const socket = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.macOS("Chrome"),
      markOnlineOnConnect: false,
      printQRInTerminal: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 15000
    });

    sock = socket;

    socket.ev.on(
      "creds.update",
      saveCreds
    );

    // ----------------------------------------------
    // CONNECTION UPDATE
    // ----------------------------------------------

    socket.ev.on(
      "connection.update",
      async update => {

        const {
          connection,
          lastDisconnect
        } = update;

        if (connection === "connecting") {
          console.log(
            "Sedang menyambung ke WhatsApp..."
          );
        }

        if (connection === "open") {
          isConnected = true;
          reconnectAttempts = 0;
          activePairingRequest = false;

          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }

          console.log(
            "================================="
          );

          console.log(
            "WHATSAPP BERJAYA DISAMBUNGKAN!"
          );

          console.log(
            "WhatsApp Web Version:",
            activeVersion
          );

          console.log(
            "================================="
          );
        }

        if (connection === "close") {

          isConnected = false;
          activePairingRequest = false;

          if (sock === socket) {
            sock = null;
          }

          const error = lastDisconnect?.error;

          const statusCode =
            error?.output?.statusCode;

          console.error(
            "WHATSAPP CONNECTION CLOSED"
          );

          console.error(
            "Status Code:",
            statusCode
          );

          console.error(
            "Error Message:",
            error?.message
          );

          console.error(
            "Disconnect Details:",
            error
          );

          const shouldReconnect =
            statusCode !==
            DisconnectReason.loggedOut;

          if (
            statusCode === 405
          ) {
            console.error(
              "405 CLIENT_TOO_OLD: WhatsApp menolak versi client."
            );
          }

          if (shouldReconnect && !stopping) {
            scheduleReconnect();
          } else {
            console.error(
              "Sesi WhatsApp telah log keluar. Pairing semula diperlukan."
            );
          }
        }
      }
    );

    // ----------------------------------------------
    // PAIRING CODE
    // ----------------------------------------------

    if (!state.creds.registered) {

      if (!PHONE_NUMBER) {
        console.error(
          "WHATSAPP_PHONE_NUMBER belum ditetapkan."
        );
      } else {

        setTimeout(async () => {

          if (
            stopping ||
            isConnected ||
            state.creds.registered ||
            sock !== socket ||
            activePairingRequest
          ) {
            return;
          }

          activePairingRequest = true;

          try {

            console.log(
              "Meminta WhatsApp Pairing Code..."
            );

            const code =
              await socket.requestPairingCode(
                PHONE_NUMBER
              );

            console.log(
              "WHATSAPP PAIRING CODE:",
              code
            );

            console.log(
              "Buka WhatsApp > Linked Devices > Link a device > Link with phone number."
            );

          } catch (error) {

            console.error(
              "Pairing Code Error:",
              error.message
            );

          } finally {
            activePairingRequest = false;
          }

        }, 5000);
      }
    }

  })();

  try {
    await connectionPromise;
  } catch (error) {

    console.error(
      "WHATSAPP START ERROR:",
      error.message
    );

    if (sock) {
      try {
        sock.end(
          new Error("WhatsApp startup failed.")
        );
      } catch {}
    }

    sock = null;

    scheduleReconnect();

  } finally {
    connectionPromise = null;
  }
}

// --------------------------------------------------
// HOME API
// --------------------------------------------------

app.get("/", (req, res) => {
  res.json({
    service: "Birthday SAPSP WhatsApp API",
    status: "running"
  });
});

// --------------------------------------------------
// HEALTH API
// --------------------------------------------------

app.get("/health", (req, res) => {

  res.json({
    status: "ok",
    whatsappConnected: isConnected,
    whatsappVersion: activeVersion,
    groupConfigured: Boolean(
      GROUP_JID &&
      GROUP_JID.endsWith("@g.us")
    ),
    apiSecretConfigured: Boolean(API_SECRET)
  });

});

// --------------------------------------------------
// WHATSAPP GROUP LIST
// --------------------------------------------------

app.get(
  "/groups",
  requireSecret,
  async (req, res) => {

    try {

      if (!isConnected || !sock) {
        return res.status(503).json({
          success: false,
          whatsappConnected: false,
          message: "WhatsApp belum bersambung."
        });
      }

      const groups =
        await sock.groupFetchAllParticipating();

      const groupList =
        Object.values(groups)
          .map(group => ({
            name: group.subject,
            id: group.id,
            participants:
              group.participants?.length || 0
          }))
          .sort((a, b) =>
            a.name.localeCompare(b.name)
          );

      return res.json({
        success: true,
        total: groupList.length,
        groups: groupList
      });

    } catch (error) {

      console.error(
        "Group fetch error:",
        error.message
      );

      return res.status(500).json({
        success: false,
        message:
          "Gagal mendapatkan senarai kumpulan."
      });
    }
  }
);

// --------------------------------------------------
// BIRTHDAY POSTER API
// --------------------------------------------------

app.post(
  "/birthday",
  requireSecret,
  async (req, res) => {

    try {

      if (!isConnected || !sock) {
        return res.status(503).json({
          success: false,
          whatsappConnected: false,
          message: "WhatsApp belum bersambung."
        });
      }

      if (
        !GROUP_JID ||
        !GROUP_JID.endsWith("@g.us")
      ) {
        return res.status(500).json({
          success: false,
          message:
            "WHATSAPP_GROUP_JID tidak sah."
        });
      }

      const {
        posterUrl,
        posterBase64,
        mimeType
      } = req.body || {};

      if (!posterUrl && !posterBase64) {
        return res.status(400).json({
          success: false,
          message:
            "Sila berikan posterUrl atau posterBase64."
        });
      }

      let imageBuffer;
      let contentType =
        mimeType || "image/jpeg";

      // ------------------------------------------
      // BASE64 IMAGE
      // ------------------------------------------

      if (posterBase64) {

        const cleanBase64 =
          posterBase64.replace(
            /^data:image\/[^;]+;base64,/i,
            ""
          );

        imageBuffer = Buffer.from(
          cleanBase64,
          "base64"
        );

        if (
          imageBuffer.length === 0 ||
          imageBuffer.length > MAX_IMAGE_SIZE
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Saiz poster kosong atau melebihi 8 MB."
          });
        }

        contentType =
          getImageMimeType(contentType);

      } else {

        // ----------------------------------------
        // DOWNLOAD IMAGE FROM URL
        // ----------------------------------------

        let parsedUrl;

        try {
          parsedUrl = new URL(posterUrl);
        } catch {
          return res.status(400).json({
            success: false,
            message: "URL poster tidak sah."
          });
        }

        if (
          !["https:", "http:"].includes(
            parsedUrl.protocol
          )
        ) {
          return res.status(400).json({
            success: false,
            message:
              "URL poster mesti menggunakan HTTP atau HTTPS."
          });
        }

        const response = await fetch(
          posterUrl,
          {
            redirect: "error",
            signal: AbortSignal.timeout(20000)
          }
        );

        if (!response.ok) {
          return res.status(400).json({
            success: false,
            message:
              `Gagal memuat turun poster. HTTP ${response.status}.`
          });
        }

        contentType = getImageMimeType(
          response.headers.get("content-type") || ""
        );

        const declaredLength = Number(
          response.headers.get("content-length") || 0
        );

        if (declaredLength > MAX_IMAGE_SIZE) {
          return res.status(400).json({
            success: false,
            message:
              "Saiz poster melebihi 8 MB."
          });
        }

        const arrayBuffer =
          await response.arrayBuffer();

        imageBuffer = Buffer.from(arrayBuffer);
      }

      const allowedTypes = [
        "image/jpeg",
        "image/jpg",
        "image/png",
        "image/webp"
      ];

      if (!allowedTypes.includes(contentType)) {
        return res.status(400).json({
          success: false,
          message:
            "Jenis imej tidak disokong."
        });
      }

      if (
        imageBuffer.length === 0 ||
        imageBuffer.length > MAX_IMAGE_SIZE
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Saiz poster kosong atau melebihi 8 MB."
        });
      }

      // ------------------------------------------
      // SEND POSTER TO GROUP
      // ------------------------------------------

      await sock.sendMessage(
        GROUP_JID,
        {
          image: imageBuffer,
          mimetype: contentType,
          fileName:
            `Birthday_SAPSP${getFileExtension(contentType)}`
        }
      );

      console.log(
        "Poster hari lahir berjaya dihantar."
      );

      return res.json({
        success: true,
        message: "Poster berjaya dihantar."
      });

    } catch (error) {

      console.error(
        "Birthday API error:",
        error.message
      );

      return res.status(500).json({
        success: false,
        message: "Gagal menghantar poster."
      });

    }
  }
);

// --------------------------------------------------
// START EXPRESS SERVER
// --------------------------------------------------

const server = app.listen(
  PORT,
  "0.0.0.0",
  () => {

    console.log(
      "Birthday API berjalan pada port",
      PORT
    );

    console.log(
      "API Secret:",
      API_SECRET ? "Configured" : "MISSING"
    );

    startBot().catch(error => {
      console.error(
        "Bot startup error:",
        error.message
      );
    });

  }
);

// --------------------------------------------------
// GRACEFUL SHUTDOWN
// --------------------------------------------------

async function shutdown() {

  if (stopping) return;

  stopping = true;
  isConnected = false;

  console.log(
    "Menutup Birthday API..."
  );

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  server.close();

  if (sock) {
    try {
      sock.end(
        new Error("Server sedang ditutup.")
      );
    } catch {}
  }

  sock = null;
  connectionPromise = null;
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
