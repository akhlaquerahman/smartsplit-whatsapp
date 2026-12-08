require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const mongoose = require('mongoose');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  useMongoAuthState,
  hasMongoCredentials,
  clearMongoAuthState
} = require('./mongoAuthState');

const PORT = Number(process.env.PORT || 5050);
const BRIDGE_SECRET = (process.env.WHATSAPP_BRIDGE_SECRET || '').trim();
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();
const LOCAL_AUTH_DIR = path.resolve(__dirname, '.baileys_auth');
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const state = {
  sock: null,
  status: 'disconnected', // 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'error'
  qrDataUrl: null,
  connectedUser: null,
  lastError: null,
  connectPromise: null,
  reconnectTimer: null,
  manualDisconnect: false,
  storageMode: MONGODB_URI ? 'mongodb' : 'filesystem'
};

const connectMongoIfConfigured = async () => {
  if (!MONGODB_URI) return false;
  if (mongoose.connection.readyState === 1) return true;
  await mongoose.connect(MONGODB_URI, {
    serverSelectionTimeoutMS: 15000,
    connectTimeoutMS: 15000
  });
  return true;
};

const hasSavedSession = async () => {
  if (MONGODB_URI) {
    try {
      await connectMongoIfConfigured();
      return await hasMongoCredentials();
    } catch {
      return false;
    }
  }
  return fs.existsSync(path.join(LOCAL_AUTH_DIR, 'creds.json'));
};

const clearSavedSession = async () => {
  if (MONGODB_URI) {
    try {
      await connectMongoIfConfigured();
      await clearMongoAuthState();
    } catch (err) {
      console.error('[Bridge] Failed to clear MongoDB auth state:', err.message);
    }
  }
  try {
    if (fs.existsSync(LOCAL_AUTH_DIR)) {
      fs.rmSync(LOCAL_AUTH_DIR, { recursive: true, force: true });
    }
  } catch (err) {
    console.error('[Bridge] Failed to clear local auth dir:', err.message);
  }
};

const extractPhoneFromJid = (jid = '') => {
  const userPart = String(jid).split('@')[0] || '';
  const cleanDigits = userPart.split(':')[0].replace(/\D/g, '');
  return cleanDigits ? `+${cleanDigits}` : '';
};

const getPublicStatus = async () => {
  const saved = await hasSavedSession();
  return {
    status: state.status,
    connected: state.status === 'connected',
    qrDataUrl: state.status === 'qr_ready' ? state.qrDataUrl : null,
    connectedUser: state.connectedUser,
    lastError: state.lastError,
    hasSavedSession: saved,
    storageMode: state.storageMode,
    isServerless: false,
    isRemoteBridge: true
  };
};

const waitForQrOrOpen = (timeoutMs) => {
  if (timeoutMs <= 0) return getPublicStatus();
  if (state.status === 'qr_ready' || state.status === 'connected') {
    return getPublicStatus();
  }

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const interval = setInterval(async () => {
      if (
        state.status === 'qr_ready' ||
        state.status === 'connected' ||
        state.status === 'error' ||
        Date.now() - startedAt >= timeoutMs
      ) {
        clearInterval(interval);
        resolve(await getPublicStatus());
      }
    }, 200);
  });
};

const connectBaileys = async ({ waitForQrMs = 7000 } = {}) => {
  if (state.status === 'connected' && state.sock) {
    return getPublicStatus();
  }

  if (state.connectPromise) {
    await state.connectPromise;
    return waitForQrOrOpen(waitForQrMs);
  }

  state.manualDisconnect = false;
  state.lastError = null;
  state.status = 'connecting';

  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }

  state.connectPromise = (async () => {
    try {
      const baileys = await import('@whiskeysockets/baileys');
      const makeWASocket = baileys.makeWASocket || baileys.default;
      const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } = baileys;

      let authSession;
      if (MONGODB_URI) {
        await connectMongoIfConfigured();
        authSession = await useMongoAuthState(baileys);
        state.storageMode = 'mongodb';
      } else {
        fs.mkdirSync(LOCAL_AUTH_DIR, { recursive: true });
        authSession = await useMultiFileAuthState(LOCAL_AUTH_DIR);
        state.storageMode = 'filesystem';
      }

      let version;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest?.version;
      } catch {
        version = undefined;
      }

      if (state.sock) {
        try {
          state.sock.ev.removeAllListeners();
          state.sock.ws?.close?.();
        } catch {
          // ignore cleanup errors
        }
        state.sock = null;
      }

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: authSession.state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('SmartSplit'),
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false
      });

      state.sock = sock;
      sock.ev.on('creds.update', authSession.saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            state.qrDataUrl = await QRCode.toDataURL(qr, {
              width: 280,
              margin: 2,
              color: { dark: '#0f172a', light: '#ffffff' }
            });
            state.status = 'qr_ready';
            state.lastError = null;
          } catch (qrErr) {
            state.lastError = qrErr.message;
          }
        }

        if (connection === 'open') {
          state.status = 'connected';
          state.qrDataUrl = null;
          state.lastError = null;
          state.connectedUser = sock.user
            ? {
                id: sock.user.id,
                name: sock.user.name || 'Linked WhatsApp',
                phone: extractPhoneFromJid(sock.user.id)
              }
            : { id: '', name: 'Linked WhatsApp', phone: '' };
          console.log(`[Bridge] WhatsApp connected as ${state.connectedUser.phone || state.connectedUser.id}`);
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

          state.sock = null;
          state.connectedUser = null;
          state.qrDataUrl = null;

          if (state.manualDisconnect) {
            state.status = 'disconnected';
            return;
          }

          if (loggedOut) {
            await clearSavedSession();
            state.status = 'disconnected';
            state.lastError = 'WhatsApp device was logged out. Please scan QR code again.';
            return;
          }

          state.status = 'connecting';
          const delayMs = statusCode === DisconnectReason.restartRequired ? 500 : 2500;
          state.reconnectTimer = setTimeout(() => {
            connectBaileys({ waitForQrMs: 0 }).catch((err) => {
              state.status = 'error';
              state.lastError = err.message;
            });
          }, delayMs);
        }
      });
    } catch (err) {
      state.status = 'error';
      state.lastError = err.message || 'Failed to initialize WhatsApp bridge.';
      throw err;
    } finally {
      state.connectPromise = null;
    }
  })();

  await state.connectPromise;
  return waitForQrOrOpen(waitForQrMs);
};

const disconnectBaileys = async () => {
  state.manualDisconnect = true;
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }

  if (state.sock) {
    try {
      await state.sock.logout();
    } catch {
      try {
        state.sock.ws?.close?.();
      } catch {
        // ignore
      }
    }
    state.sock = null;
  }

  await clearSavedSession();
  state.status = 'disconnected';
  state.qrDataUrl = null;
  state.connectedUser = null;
  state.lastError = null;
  return getPublicStatus();
};

const requireBridgeSecret = (req, res, next) => {
  if (!BRIDGE_SECRET) {
    return res.status(503).json({
      success: false,
      message: 'WHATSAPP_BRIDGE_SECRET is not configured on the bridge server.'
    });
  }

  const provided = String(req.headers['x-bridge-secret'] || '');
  const expectedBuf = Buffer.from(BRIDGE_SECRET, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(401).json({ success: false, message: 'Unauthorized bridge request.' });
  }

  next();
};

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Public health check for Render and uptime monitors
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'smartsplit-whatsapp-bridge',
    status: state.status,
    connected: state.status === 'connected',
    storageMode: state.storageMode
  });
});

app.use(requireBridgeSecret);

app.get('/status', async (_req, res) => {
  try {
    if (
      !state.manualDisconnect &&
      state.status === 'disconnected' &&
      !state.connectPromise &&
      (await hasSavedSession())
    ) {
      connectBaileys({ waitForQrMs: 0 }).catch(() => {});
    }
    res.json({ success: true, ...(await getPublicStatus()) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/connect', async (_req, res) => {
  try {
    const status = await connectBaileys({ waitForQrMs: 7000 });
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ success: false, code: 'WHATSAPP_CONNECT_FAILED', message: err.message });
  }
});

app.post('/disconnect', async (_req, res) => {
  try {
    const status = await disconnectBaileys();
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/send-image', async (req, res) => {
  try {
    const { digits, imageBase64, mimeType = 'image/png', caption = '' } = req.body || {};
    const cleanDigits = String(digits || '').replace(/\D/g, '');
    if (!/^[1-9]\d{7,14}$/.test(cleanDigits)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_PHONE_NUMBER',
        message: 'Valid recipient phone digits are required.'
      });
    }

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({
        success: false,
        code: 'INVALID_IMAGE_PAYLOAD',
        message: 'Report image payload is required.'
      });
    }

    const base64Marker = ';base64,';
    const markerIdx = imageBase64.indexOf(base64Marker);
    const rawB64 = (markerIdx !== -1 ? imageBase64.slice(markerIdx + base64Marker.length) : imageBase64).replace(/\s+/g, '');
    const buffer = Buffer.from(rawB64, 'base64');

    if (buffer.length < 64 || buffer.length > MAX_IMAGE_BYTES) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_IMAGE_SIZE',
        message: 'Image must be between 64 bytes and 5 MB.'
      });
    }

    if (state.status !== 'connected' && (await hasSavedSession())) {
      await connectBaileys({ waitForQrMs: 8000 });
    }

    if (state.status !== 'connected' || !state.sock) {
      return res.status(409).json({
        success: false,
        code: 'BAILEYS_NOT_CONNECTED',
        message: 'WhatsApp gateway is currently offline. Please ask an Administrator to link the WhatsApp device in Admin Panel.'
      });
    }

    let targetJid = `${cleanDigits}@s.whatsapp.net`;
    try {
      const lookup = await state.sock.onWhatsApp(cleanDigits);
      if (Array.isArray(lookup) && lookup.length > 0) {
        if (!lookup[0].exists) {
          return res.status(400).json({
            success: false,
            code: 'NOT_ON_WHATSAPP',
            message: `+${cleanDigits} is not registered on WhatsApp.`
          });
        }
        if (lookup[0].jid) targetJid = lookup[0].jid;
      }
    } catch {
      // Proceed with standard JID if onWhatsApp hiccups transiently
    }

    const sentMsg = await state.sock.sendMessage(targetJid, {
      image: buffer,
      mimetype: mimeType,
      ...(caption ? { caption: String(caption).slice(0, 2048) } : {})
    });

    res.json({
      success: true,
      provider: 'baileys',
      messageId: sentMsg?.key?.id || null,
      jid: targetJid
    });
  } catch (err) {
    console.error('[Bridge] Send error:', err);
    res.status(500).json({
      success: false,
      code: 'BAILEYS_SEND_FAILED',
      message: err.message || 'Failed to send WhatsApp image.'
    });
  }
});

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`[Bridge] SmartSplit WhatsApp Bridge listening on port ${PORT}`);
  try {
    if (await hasSavedSession()) {
      console.log('[Bridge] Saved session detected — auto-reconnecting WhatsApp...');
      connectBaileys({ waitForQrMs: 0 }).catch((err) => {
        console.error('[Bridge] Auto-reconnect failed:', err.message);
      });
    }
  } catch (err) {
    console.error('[Bridge] Startup session check failed:', err.message);
  }
});
