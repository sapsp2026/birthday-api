import express from "express";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  Browsers
} from "@whiskeysockets/baileys";

import fs from "node:fs/promises";

const app = express();

app.use(express.json({ limit: "10mb" }));

// --------------------------------------------------
// TETAPAN
// --------------------------------------------------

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

// Pilihan override versi manual: "2.3000.1012345678"
const WA_VERSION_OVERRIDE = (process.env.WA_VERSION || "").trim();

// Secara lalai elak memanggil fetchLatestWaWebVersion() di Render (kerap kena 429)
const USE_WA_WEB_VERSION =
  process.env.USE_WA_WEB_VERSION === "true";

const WA_VERSION_CACHE_MS =
  Number(process.env.WA_VERSION_CACHE_MS) || 6 * 60 * 60 * 1000;

const MAX_IMAGE_SIZE = 8 * 1024 * 1024;

const logger = pino({ level: "silent" });

// --------------------------------------------------
// STATUS GLOBAL
// --------------------------------------------------

let sock = null;
let isConnected = false;
let connectionPromise = null;
let reconnectTimer = null;
let pairingTimer = null;
let pairingRequestedForSocket = false;
let pairingInProgress = false;
let stopping = false;
let reconnectAttempts = 0;
let cachedVersionInfo = null;

// --------------------------------------------------
// UTILITI
// --------------------------------------------------

function parseVersionString(raw) {
  if (!raw) return null;
  const parts = raw.split(".").map(n => Number(n.trim()));
  if (
    parts.length === 3 &&
    parts.every(n => Number.isInteger(n) && n >= 0)
  ) {
    return parts;
  }
  return null;
}

function isAuthorized(req) {
  if (!API_SECRET) {
    console.error(
      "BIRTHDAY_API_SECRET belum ditetapkan di Render."
    );
    return false;
  }

  const headerSecret = req.get("x-api-secret");
  const bodySecret = req.body?.secret;

  const supplied =
    typeof headerSecret === "string"
      ? headerSecret
      : typeof bodySecret === "string"
        ? bodySecret
        : "";

  return (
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

function getFileExtension(contentType = "") {
  const type = contentType
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (type === "image/png") return ".png";
  if (type === "image/webp") return ".webp";

  if (
    type === "image/jpeg" ||
    type === "image/jpg"
  ) {
    return ".jpg";
  }

  return ".jpg";
}

function getImageMimeType(contentType = "") {
  return contentType
    .split(";")[0]
    .trim()
    .toLowerCase();
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (pairingTimer) {
    clearTimeout(pairingTimer);
    pairingTimer = null;
  }
}

async function resolveWaVersion() {
  const manualVersion = parseVersionString(WA_VERSION_OVERRIDE);
  if (manualVersion) {
    return {
      version: manualVersion,
      source: "env:WA_VERSION",
      isLatest: true
    };
  }

  const now = Date.now();
  if (
    cachedVersionInfo &&
    now - cachedVersionInfo.fetchedAt < WA_VERSION_CACHE_MS
  ) {
    return {
      version: cachedVersionInfo.version,
      source: `${cachedVersionInfo.source}:cached`,
      isLatest: cachedVersionInfo.isLatest
    };
  }

  if (USE_WA_WEB_VERSION) {
    try {
      const waWeb = await fetchLatestWaWebVersion();
      if (
        Array.isArray(waWeb?.version) &&
        waWeb.version.length === 3 &&
        waWeb.version.every(Number.isInteger)
      ) {
        if (waWeb.error) {
          console.warn(
            "Amaran fetchLatestWaWebVersion:",
            waWeb.error.message || waWeb.error
          );
        }
        const info = {
          version: waWeb.version,
          source: "fetchLatestWaWebVersion",
          isLatest: Boolean(waWeb.isLatest),
          fetchedAt: now
        };
        cachedVersionInfo = info;
        return info;
      }
    } catch (err) {
      console.warn(
        "fetchLatestWaWebVersion gagal, beralih ke fetchLatestBaileysVersion:",
        err.message
      );
    }
  }

  const baileysVer = await fetchLatestBaileysVersion();
  if (
    Array.isArray(baileysVer?.version) &&
    baileysVer.version.length === 3 &&
    baileysVer.version.every(Number.isInteger)
  ) {
    const info = {
      version: baileysVer.version,
      source: "fetchLatestBaileysVersion",
      isLatest: Boolean(baileysVer.isLatest),
      fetchedAt: now
    };
    cachedVersionInfo = info;
    return info;
  }

  throw new Error("Versi WhatsApp Web tidak sah.");
}

// --------------------------------------------------
// SAMBUNGAN SEMULA
// --------------------------------------------------

function scheduleReconnect(customDelayMs = null) {
  if (stopping || reconnectTimer) return;

  reconnectAttempts++;

  // Jarak percubaan: 10, 20, 40, 60 saat (atau nilai tersuai)
  const waitTime =
    typeof customDelayMs === "number"
      ? customDelayMs
      : Math.min(
          10000 * Math.pow(2, reconnectAttempts - 1),
          60000
        );

  console.log(
    `WhatsApp akan cuba sambung semula dalam ${waitTime / 1000} saat.`
  );

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;

    if (stopping || isConnected || sock) return;

    try {
      await startBot();
    } catch (error) {
      console.error(
        "Gagal menyambung semula:",
        error.message
      );

      scheduleReconnect();
    }
  }, waitTime);
}

// --------------------------------------------------
// SAMBUNGAN WHATSAPP
// --------------------------------------------------

async function startBot() {
  if (stopping) return;

  if (isConnected && sock) return;

  if (sock || connectionPromise) {
    return connectionPromise;
  }

  connectionPromise = (async () => {
    console.log("Memulakan sambungan WhatsApp...");

    await fs.mkdir(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    console.log("Menyemak versi WhatsApp Web...");

    const { version, source, isLatest } =
      await resolveWaVersion();

    console.log(
      `Versi WhatsApp: ${version.join(".")} (${source}, isLatest=${isLatest})`
    );

    pairingRequestedForSocket = false;
    pairingInProgress = false;

    const socket = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 15000
    });

    sock = socket;

    socket.ev.on("creds.update", saveCreds);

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
          pairingInProgress = false;

          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }

          if (pairingTimer) {
            clearTimeout(pairingTimer);
            pairingTimer = null;
          }

          console.log(
            "WhatsApp berjaya disambungkan."
          );
        }

        if (connection === "close") {
          isConnected = false;
          pairingInProgress = false;

          if (pairingTimer) {
            clearTimeout(pairingTimer);
            pairingTimer = null;
          }

          if (sock === socket) {
            sock = null;
          }

          const err = lastDisconnect?.error;
          const statusCode =
            err?.output?.statusCode;

          const shouldReconnect =
            statusCode !== DisconnectReason.loggedOut;

          console.log(
            "Sambungan WhatsApp ditutup.",
            "Kod:",
            statusCode,
            "Sambung semula:",
            shouldReconnect
          );

          if (err) {
            console.error(
              "Butiran ralat sambungan:",
              err.message || err
            );
          }

          if (statusCode === 405) {
            // Paksa semak semula versi pada percubaan seterusnya jika tiada override
            cachedVersionInfo = null;
            console.warn(
              "Kod 405 dikesan (sering berkaitan penolakan handshake/pairing, versi klien, atau IP pelayan). Menunggu lebih lama sebelum mencuba semula..."
            );
          }

          if (shouldReconnect && !stopping) {
            const backoffDelay =
              statusCode === 405 ? 45000 : null;
            scheduleReconnect(backoffDelay);
          } else {
            console.error(
              "WhatsApp telah log keluar. Bersihkan folder sesi dan pair semula diperlukan."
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
          "WHATSAPP_PHONE_NUMBER belum ditetapkan di Render."
        );
      } else if (PHONE_NUMBER.length < 10) {
        console.error(
          "WHATSAPP_PHONE_NUMBER tidak sah. Masukkan nombor penuh dengan kod negara (contoh: 60123456789)."
        );
      } else {
        if (pairingTimer) {
          clearTimeout(pairingTimer);
        }

        pairingTimer = setTimeout(async () => {
          pairingTimer = null;

          if (
            stopping ||
            isConnected ||
            state.creds.registered ||
            pairingRequestedForSocket ||
            pairingInProgress ||
            sock !== socket
          ) {
            return;
          }

          pairingRequestedForSocket = true;
          pairingInProgress = true;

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
              "Gagal mendapatkan Pairing Code:",
              error.message
            );
          } finally {
            pairingInProgress = false;
          }
        }, 5000);
      }
    }
  })();

  try {
    await connectionPromise;
  } catch (error) {
    if (sock) {
      try {
        sock.end(
          new Error("Sambungan gagal dimulakan.")
        );
      } catch {
        // Abaikan jika socket sudah ditutup.
      }

      sock = null;
    }

    console.error(
      "Ralat memulakan WhatsApp:",
      error.message
    );

    scheduleReconnect();
  } finally {
    connectionPromise = null;
  }
}

// --------------------------------------------------
// STATUS API
// --------------------------------------------------

app.get("/", (req, res) => {
  res.json({
    service: "Birthday SAPSP WhatsApp API",
    status: "running"
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    whatsappConnected: isConnected,
    reconnectAttempts,
    groupConfigured: Boolean(
      GROUP_JID &&
      GROUP_JID.endsWith("@g.us")
    ),
    apiSecretConfigured: Boolean(API_SECRET)
  });
});

// --------------------------------------------------
// SENARAI GROUP WHATSAPP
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

      const groupList = Object.values(groups)
        .map(group => ({
          name: group.subject,
          id: group.id,
          participants:
            group.participants?.length || 0
        }))
        .sort((a, b) =>
          a.name.localeCompare(b.name)
        );

      console.log(
        "Jumlah kumpulan WhatsApp:",
        groupList.length
      );

      return res.json({
        success: true,
        total: groupList.length,
        groups: groupList
      });
    } catch (error) {
      console.error(
        "Gagal mendapatkan senarai kumpulan:",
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
// HANTAR POSTER HARI LAHIR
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
      // PILIHAN 1: BASE64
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

        const allowedTypes = [
          "image/jpeg",
          "image/jpg",
          "image/png",
          "image/webp"
        ];

        contentType =
          getImageMimeType(contentType);

        if (!allowedTypes.includes(contentType)) {
          return res.status(400).json({
            success: false,
            message:
              "Jenis imej tidak disokong."
          });
        }
      } else {
        // ----------------------------------------
        // PILIHAN 2: URL POSTER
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
              "URL tidak memulangkan jenis imej yang disokong."
          });
        }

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
      }

      // ------------------------------------------
      // HANTAR POSTER KE GROUP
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
        "Ralat menghantar poster:",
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
// MULAKAN SERVER
// --------------------------------------------------

const server = app.listen(
  PORT,
  "0.0.0.0",
  () => {
    console.log(
      "Birthday API berjalan pada port",
      PORT
    );

    if (!API_SECRET) {
      console.error(
        "AMARAN: BIRTHDAY_API_SECRET belum ditetapkan."
      );
    }

    startBot().catch(error => {
      console.error(
        "Gagal memulakan WhatsApp:",
        error.message
      );
    });
  }
);

// --------------------------------------------------
// PENUTUPAN SERVER
// --------------------------------------------------

async function shutdown() {
  if (stopping) return;

  stopping = true;
  isConnected = false;

  console.log("Menutup Birthday API...");

  clearTimers();

  server.close();

  if (sock) {
    try {
      sock.end(
        new Error("Server sedang ditutup.")
      );
    } catch {
      // Socket mungkin telah ditutup.
    }
  }

  sock = null;
  connectionPromise = null;
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
