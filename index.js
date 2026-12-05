
import express from "express";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion
} from "@whiskeysockets/baileys";

import fs from "node:fs/promises";
import path from "node:path";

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

const MAX_IMAGE_SIZE = 8 * 1024 * 1024;

const logger = pino({ level: "silent" });

// --------------------------------------------------
// STATUS GLOBAL
// --------------------------------------------------

let sock = null;
let isConnected = false;
let connectionPromise = null;
let reconnectTimer = null;
let stopping = false;
let reconnectAttempts = 0;

// --------------------------------------------------
// UTILITI
// --------------------------------------------------

const delay = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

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

// --------------------------------------------------
// SAMBUNGAN SEMULA
// --------------------------------------------------

function scheduleReconnect() {
  if (stopping || reconnectTimer) return;

  reconnectAttempts++;

  // Jarak percubaan: 10, 20, 40, 60 saat
  const waitTime = Math.min(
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

  // Elakkan sambungan berganda
  if (isConnected && sock) return;

  if (sock || connectionPromise) {
    return connectionPromise;
  }

  connectionPromise = (async () => {

    console.log(
      "Memulakan sambungan WhatsApp..."
    );

    await fs.mkdir(
      AUTH_DIR,
      { recursive: true }
    );

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    // ----------------------------------------------
    // DAPATKAN VERSI WHATSAPP WEB TERKINI
    // ----------------------------------------------

    console.log(
      "Menyemak versi WhatsApp Web..."
    );

    const waVersion =
      await fetchLatestWaWebVersion();

    const version = waVersion?.version;

    if (
      !Array.isArray(version) ||
      version.length !== 3 ||
      !version.every(Number.isInteger)
    ) {
      throw new Error(
        "Versi WhatsApp Web tidak sah."
      );
    }

    console.log(
      "Versi WhatsApp Web:",
      version.join(".")
    );

    // ----------------------------------------------
    // BINA SOCKET
    // ----------------------------------------------

    const socket = makeWASocket({
      version,
      auth: state,
      logger,
      markOnlineOnConnect: false,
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
    // STATUS SAMBUNGAN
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

        // ------------------------------------------
        // BERJAYA DISAMBUNGKAN
        // ------------------------------------------

        if (connection === "open") {
          isConnected = true;
          reconnectAttempts = 0;

          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }

          console.log(
            "WhatsApp berjaya disambungkan."
          );
        }

        // ------------------------------------------
        // SAMBUNGAN DITUTUP
        // ------------------------------------------

        if (connection === "close") {

          isConnected = false;

          if (sock === socket) {
            sock = null;
          }

          const statusCode =
            lastDisconnect?.error?.output?.statusCode;

          const shouldReconnect =
            statusCode !== DisconnectReason.loggedOut;

          console.log(
            "Sambungan WhatsApp ditutup.",
            "Kod:",
            statusCode,
            "Sambung semula:",
            shouldReconnect
          );

          if (shouldReconnect && !stopping) {
            scheduleReconnect();
          } else {
            console.error(
              "WhatsApp telah log keluar. Pairing semula diperlukan."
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
      } else {

        setTimeout(async () => {

          try {

            if (
              stopping ||
              isConnected ||
              state.creds.registered ||
              sock !== socket
            ) {
              return;
            }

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
    } catch {
      // Socket mungkin telah ditutup.
    }

  }

  sock = null;
  connectionPromise = null;

}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
