require('dotenv').config();
const express = require('express');
const { google } = require('googleapis');
const { OAuth2Client } = require('google-auth-library');
const cors = require('cors');
const bodyParser = require('body-parser');
const http = require('http');
const socketIo = require('socket.io');
const jwt = require('jsonwebtoken');

// ── Auth configuration ──────────────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET;
const GOOGLE_OAUTH_CLIENT_ID =
  process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.REACT_APP_GOOGLE_CLIENT_ID;
const SESSION_TTL = process.env.SESSION_TTL || '7d';
const JWT_ISSUER = 'walkie-talkie';
const JWT_AUDIENCE = 'walkie-talkie-web';

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('❌ JWT_SECRET must be set to a random string of at least 32 characters.');
  process.exit(1);
}
if (!GOOGLE_OAUTH_CLIENT_ID) {
  console.error('❌ GOOGLE_OAUTH_CLIENT_ID is required to verify Google sign-ins.');
  process.exit(1);
}

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const corsOptions = {
  origin(origin, callback) {
    // Allow server-to-server calls (no Origin) and allow-listed browsers.
    if (!allowedOrigins.length || !origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Init-Secret'],
};

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: allowedOrigins.length ? allowedOrigins : '*',
    methods: ['GET', 'POST'],
  },
});

app.use(cors(corsOptions));
app.use(bodyParser.json({ limit: '10mb' }));
app.use((req, res, next) => {
  res.header('Cross-Origin-Opener-Policy', 'unsafe-none');
  res.header('Cross-Origin-Embedder-Policy', 'unsafe-none');
  res.header('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

if (!allowedOrigins.length) {
  console.warn('⚠️ ALLOWED_ORIGINS is not set — CORS accepts any origin. Set it in production.');
}

console.log('🚀 Starting Walkie-Talkie Server...');

// ── Web Push (VAPID) ────────────────────────────────────────────────────────
// Optional: without keys the server still runs, it just cannot alert devices.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:noreply@example.com';

let webpush = null;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush = require('web-push');
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    console.log('🔔 Web Push enabled');
  } catch (e) {
    console.error('❌ Web Push setup failed:', e.message);
  }
} else {
  console.warn('⚠️ VAPID keys not set — background push alerts are disabled.');
}

const googleAuthClient = new OAuth2Client(GOOGLE_OAUTH_CLIENT_ID);

// Verify a Google ID token (the credential returned by Google Sign-In).
const verifyGoogleCredential = async (credential) => {
  const ticket = await googleAuthClient.verifyIdToken({
    idToken: credential,
    audience: GOOGLE_OAUTH_CLIENT_ID,
  });
  const payload = ticket.getPayload();
  if (!payload || !payload.sub || !payload.email) {
    throw new Error('Google token is missing identity fields');
  }
  if (payload.email_verified === false) {
    throw new Error('Google account email is not verified');
  }
  return {
    googleId: payload.sub,
    name: payload.name || payload.email.split('@')[0],
    email: payload.email,
    imageUrl: payload.picture || '',
  };
};

const issueSessionToken = (user) =>
  jwt.sign(
    { sub: user.googleId, email: user.email, name: user.name, picture: user.imageUrl },
    JWT_SECRET,
    { expiresIn: SESSION_TTL, issuer: JWT_ISSUER, audience: JWT_AUDIENCE }
  );

const verifySessionToken = (token) =>
  jwt.verify(token, JWT_SECRET, { issuer: JWT_ISSUER, audience: JWT_AUDIENCE });

const requireAuth = (req, res, next) => {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ message: 'Authentication required' });
  }
  try {
    const payload = verifySessionToken(token);
    req.user = {
      sub: payload.sub,
      email: payload.email,
      name: payload.name,
      picture: payload.picture,
    };
    return next();
  } catch {
    return res.status(401).json({ message: 'Session expired or invalid' });
  }
};

const requireSelf = (req, res, userId) => {
  if (!userId || userId !== req.user.sub) {
    res.status(403).json({ message: 'You can only access your own data' });
    return false;
  }
  return true;
};

// Google Sheets Configuration
const configureSheets = () => {
  if (!process.env.GOOGLE_PRIVATE_KEY) {
    console.log('❌ No Google Sheets credentials found');
    return null;
  }
  const credentials = {
    type: process.env.GOOGLE_TYPE,
    project_id: process.env.GOOGLE_PROJECT_ID,
    private_key_id: process.env.GOOGLE_PRIVATE_KEY_ID,
    private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    client_email: process.env.GOOGLE_CLIENT_EMAIL,
    client_id: process.env.GOOGLE_CLIENT_ID,
    auth_uri: process.env.GOOGLE_AUTH_URI,
    token_uri: process.env.GOOGLE_TOKEN_URI,
    auth_provider_x509_cert_url: process.env.GOOGLE_AUTH_PROVIDER_CERT_URL,
    client_x509_cert_url: process.env.GOOGLE_CLIENT_CERT_URL
  };
  const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  return google.sheets({ version: 'v4', auth });
};

const sheets = configureSheets();
const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID;

// Google Sheets helpers
const sheetHelper = {
  getAll: async (sheetName) => {
    try {
      if (!sheets || !SPREADSHEET_ID) throw new Error('Sheets not configured');
      const response = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: sheetName });
      const rows = response.data.values;
      if (!rows || rows.length === 0) return [];
      const headers = rows[0];
      return rows.slice(1).map(row => {
        const obj = {};
        headers.forEach((h, i) => { obj[h] = row[i] || ''; });
        return obj;
      });
    } catch (e) { console.error(`Error reading ${sheetName}:`, e.message); return []; }
  },

  append: async (sheetName, rowData) => {
    try {
      if (!sheets || !SPREADSHEET_ID) throw new Error('Sheets not configured');
      await sheets.spreadsheets.values.append({
        spreadsheetId: SPREADSHEET_ID, range: sheetName, valueInputOption: 'RAW',
        resource: { values: [rowData] }
      });
      return true;
    } catch (e) { console.error(`Error writing to ${sheetName}:`, e.message); return false; }
  },

  find: async (sheetName, criteria) => {
    const all = await sheetHelper.getAll(sheetName);
    return all.find(item => Object.keys(criteria).every(k => item[k] === criteria[k])) || null;
  },

  findAll: async (sheetName, criteria) => {
    const all = await sheetHelper.getAll(sheetName);
    return all.filter(item => Object.keys(criteria).every(k => item[k] === criteria[k]));
  },

  // Update a row by matching criteria, setting fields from updateData
  updateRow: async (sheetName, criteria, updateData) => {
    try {
      if (!sheets || !SPREADSHEET_ID) throw new Error('Sheets not configured');
      const response = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: sheetName });
      const rows = response.data.values;
      if (!rows || rows.length < 2) return false;
      const headers = rows[0];
      for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        const matches = Object.keys(criteria).every(k => {
          const idx = headers.indexOf(k);
          return idx !== -1 && row[idx] === criteria[k];
        });
        if (matches) {
          Object.keys(updateData).forEach(k => {
            const idx = headers.indexOf(k);
            if (idx !== -1) row[idx] = updateData[k];
          });
          const range = `${sheetName}!A${i + 1}`;
          await sheets.spreadsheets.values.update({
            spreadsheetId: SPREADSHEET_ID, range, valueInputOption: 'RAW',
            resource: { values: [row] }
          });
          return true;
        }
      }
      return false;
    } catch (e) { console.error(`Error updating ${sheetName}:`, e.message); return false; }
  }
};

// ── Push subscriptions ──────────────────────────────────────────────────────
// One row per device endpoint; a device that signs into a different account
// moves to that account (the endpoint is unique per browser install).

let pushSheetPromise = null;
const ensurePushSheet = () => {
  if (!sheets || !SPREADSHEET_ID) return Promise.reject(new Error('Sheets not configured'));
  if (!pushSheetPromise) {
    pushSheetPromise = (async () => {
      const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
      const exists = (meta.data.sheets || []).some(
        (s) => s.properties?.title === 'PushSubscriptions'
      );
      if (!exists) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: SPREADSHEET_ID,
          resource: { requests: [{ addSheet: { properties: { title: 'PushSubscriptions' } } }] },
        });
        await sheets.spreadsheets.values.update({
          spreadsheetId: SPREADSHEET_ID,
          range: 'PushSubscriptions!A1',
          valueInputOption: 'RAW',
          resource: { values: [['endpoint', 'userId', 'p256dh', 'auth', 'createdAt']] },
        });
        console.log('✅ Created PushSubscriptions sheet');
      }
      return true;
    })().catch((e) => {
      pushSheetPromise = null;
      throw e;
    });
  }
  return pushSheetPromise;
};

const normalizePushSubscription = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const endpoint = String(raw.endpoint || '');
  const p256dh = String(raw.keys?.p256dh || '');
  const auth = String(raw.keys?.auth || '');
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1200) return null;
  if (!p256dh || p256dh.length > 300 || !auth || auth.length > 100) return null;
  return { endpoint, p256dh, auth };
};

const savePushSubscription = async (userId, sub) => {
  await ensurePushSheet();
  const existing = await sheetHelper.find('PushSubscriptions', { endpoint: sub.endpoint });
  if (existing) {
    // Same device, possibly a different signed-in user.
    await sheetHelper.updateRow(
      'PushSubscriptions',
      { endpoint: sub.endpoint },
      { userId, p256dh: sub.p256dh, auth: sub.auth }
    );
  } else {
    const ok = await sheetHelper.append('PushSubscriptions', [
      sub.endpoint, userId, sub.p256dh, sub.auth, new Date().toISOString(),
    ]);
    if (!ok) throw new Error('Could not store push subscription');
  }
  return true;
};

// Deletes rows matching the given endpoint and/or user.
const deletePushRows = async ({ userId, endpoint }) => {
  if (!sheets || !SPREADSHEET_ID) throw new Error('Sheets not configured');
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: 'PushSubscriptions',
  });
  const rows = response.data.values || [];
  if (rows.length < 2) return false;

  const headers = rows[0];
  const epIdx = headers.indexOf('endpoint');
  const uidIdx = headers.indexOf('userId');
  if (epIdx === -1 || uidIdx === -1) return false;

  const targets = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (endpoint && row[epIdx] !== endpoint) continue;
    if (userId && row[uidIdx] !== userId) continue;
    targets.push(i + 1); // 1-indexed sheet row
  }
  if (!targets.length) return false;

  const sheetId = await getSheetId('PushSubscriptions');
  const requests = targets
    .sort((a, b) => b - a)
    .map((rowNum) => ({
      deleteDimension: {
        range: { sheetId, dimension: 'ROWS', startIndex: rowNum - 1, endIndex: rowNum },
      },
    }));
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, resource: { requests } });
  return true;
};

const sendPushToUser = async (userId, payload) => {
  if (!webpush) return;
  try {
    await ensurePushSheet();
    const subs = await sheetHelper.findAll('PushSubscriptions', { userId });
    if (!subs.length) return;

    const body = JSON.stringify({ type: 'voice-message', ...payload });
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          body,
          { TTL: 3600, urgency: 'high' }
        );
      } catch (err) {
        // Device is gone (uninstalled / permission revoked): drop the row.
        if (err.statusCode === 404 || err.statusCode === 410) {
          deletePushRows({ endpoint: s.endpoint }).catch(() => {});
        } else {
          console.error('Push send failed:', err.statusCode || err.message);
        }
      }
    }));
  } catch (e) {
    console.error('Push dispatch error:', e.message);
  }
};

// ── User & contact helpers ──────────────────────────────────────────────────
const contactCache = new Map();
const CONTACT_CACHE_TTL_MS = 15000;

const getContactRows = async (userId) => {
  const now = Date.now();
  const cached = contactCache.get(userId);
  if (cached && cached.expires > now) return cached.rows;
  const rows = await sheetHelper.findAll('Contacts', { userId });
  contactCache.set(userId, { rows, expires: now + CONTACT_CACHE_TTL_MS });
  return rows;
};

const invalidateContacts = (userId) => {
  if (userId) contactCache.delete(userId);
  else contactCache.clear();
};

const findUserByEmail = async (email) => {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;
  const users = await sheetHelper.getAll('Users');
  return users.find((u) => String(u.email || '').toLowerCase() === target) || null;
};

const upsertUser = async ({ googleId, name, email, imageUrl }) => {
  let user = await sheetHelper.find('Users', { googleId });

  if (!user) {
    await sheetHelper.append('Users', [googleId, name, email, imageUrl, new Date().toISOString()]);
    console.log(`✅ New user: ${name}`);

    // Contacts added by email before this user registered hold a temp contactId.
    try {
      const allContacts = await sheetHelper.getAll('Contacts');
      const tempRows = allContacts.filter((c) => c.email === email && c.contactId !== googleId);
      for (const c of tempRows) {
        await sheetHelper.updateRow(
          'Contacts',
          { userId: c.userId, contactId: c.contactId },
          { contactId: googleId }
        );
        console.log(`🔗 Resolved temp contact ${c.contactId} -> ${googleId} for user ${c.userId}`);
      }
      invalidateContacts();
    } catch (e) {
      console.error('Error resolving temp contacts:', e.message);
    }
  }

  return {
    googleId,
    name: user?.name || name,
    email: user?.email || email,
    imageUrl: user?.imageUrl || imageUrl,
  };
};

// In-memory connected clients: googleId -> { socketId, email }
const clients = new Map();
// Email lookup: lowercase email -> googleId
const emailToGoogleId = new Map();

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token || typeof token !== 'string') return next(new Error('unauthorized'));
  try {
    const payload = verifySessionToken(token);
    socket.user = {
      sub: payload.sub,
      email: payload.email,
      name: payload.name,
      picture: payload.picture,
    };
    return next();
  } catch {
    return next(new Error('unauthorized'));
  }
});

io.on('connection', (socket) => {
  const user = socket.user;
  socket.userId = user.sub;
  clients.set(user.sub, { socketId: socket.id, email: user.email });
  if (user.email) emailToGoogleId.set(user.email.toLowerCase(), user.sub);
  console.log(`🔌 ${user.sub} connected (${user.email || 'no email'})`);

  // Deliver any queued (missed) messages
  (async () => {
    try {
      const pending = await sheetHelper.findAll('Messages', { toId: user.sub, delivered: 'false' });
      if (pending.length > 0) {
        const msgMap = {};
        for (const row of pending) {
          if (!msgMap[row.id]) {
            msgMap[row.id] = {
              id: row.id, fromId: row.fromId, fromName: row.fromName,
              timestamp: row.timestamp,
              totalChunks: parseInt(row.totalChunks) || 1,
              chunks: {}
            };
          }
          msgMap[row.id].chunks[parseInt(row.chunk) || 1] = row.audioData;
        }

        const assembled = Object.values(msgMap);
        console.log(`📬 Delivering ${assembled.length} queued messages to ${user.sub}`);

        for (const msg of assembled) {
          const audioData = Array.from(
            { length: msg.totalChunks },
            (_, i) => msg.chunks[i + 1] || ''
          ).join('');

          socket.emit('audio', {
            from: msg.fromId,
            fromName: msg.fromName,
            data: audioData,
            timestamp: msg.timestamp,
            messageId: msg.id
          });
          // Mark the first chunk as delivered
          await sheetHelper.updateRow('Messages', { id: msg.id, chunk: '1' }, { delivered: 'true' });
        }
      }
    } catch (e) {
      console.error('Error delivering queued messages:', e.message);
    }
  })();

  socket.on('audio', async (data) => {
    if (!data || typeof data.data !== 'string' || data.data.length < 10) {
      console.error('❌ Received empty or invalid audio data — not saving');
      return;
    }

    // Sender identity always comes from the verified socket session.
    const fromId = user.sub;
    const fromName = user.name || (user.email ? user.email.split('@')[0] : '');

    // Resolve recipient: a real googleId or a temp email-based ID.
    let resolvedTo = typeof data.to === 'string' ? data.to : '';
    if (!clients.has(resolvedTo)) {
      const emailMatch = resolvedTo.match(/^email-\d+-(.+)$/);
      if (emailMatch) {
        const realId = emailToGoogleId.get(emailMatch[1].toLowerCase());
        if (realId) resolvedTo = realId;
      }
    }
    if (!resolvedTo || resolvedTo === fromId) {
      console.error('❌ Invalid recipient');
      return;
    }

    // Only contacts may receive this user's messages.
    try {
      const contacts = await getContactRows(fromId);
      if (!contacts.some((c) => c.contactId === resolvedTo)) {
        console.error(`⛔ ${fromId} tried to message non-contact ${resolvedTo}`);
        return;
      }
    } catch (e) {
      console.error('Error checking contacts:', e.message);
      return;
    }

    const messageId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const recipientOnline = clients.has(resolvedTo);

    // Split audio into 40k char chunks to stay under Google Sheets 50k cell limit
    const CHUNK_SIZE = 40000;
    const audioData = data.data;
    const totalChunks = Math.ceil(audioData.length / CHUNK_SIZE);

    console.log(`🎤 ${fromId} -> ${resolvedTo} (${audioData.length} chars, ${totalChunks} chunk(s))`);

    let allSaved = true;
    for (let i = 0; i < totalChunks; i++) {
      const chunk = audioData.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      const msgRow = [
        messageId,
        fromId,
        fromName,
        resolvedTo,
        i + 1,          // chunk number (1-based)
        totalChunks,    // total chunks for this message
        chunk,
        new Date().toISOString(),
        i === 0 ? (recipientOnline ? 'true' : 'false') : 'chunk' // only mark delivery on first chunk
      ];
      const saved = await sheetHelper.append('Messages', msgRow);
      if (!saved) { allSaved = false; break; }
    }
    console.log(`   Save result: ${allSaved ? `✅ ${totalChunks} chunk(s) saved` : '❌ failed'}`);

    // Forward immediately if recipient is online
    const recipientEntry = clients.get(resolvedTo);
    if (recipientEntry) {
      io.to(recipientEntry.socketId).emit('audio', {
        from: fromId,
        fromName,
        fromEmail: user.email || '',
        data: data.data,
        timestamp: new Date().toISOString(),
        messageId
      });
      console.log(`✅ Audio forwarded to ${resolvedTo}`);
    } else {
      console.log(`📭 ${resolvedTo} offline — message queued`);
      // The recipient has no live socket, so alert their devices.
      if (allSaved) {
        sendPushToUser(resolvedTo, {
          fromId,
          fromName,
          fromEmail: user.email || '',
          messageId,
          timestamp: new Date().toISOString(),
        });
      }
    }
  });

  socket.on('disconnect', () => {
    console.log('🔌 Disconnected:', socket.id);
    const entry = clients.get(user.sub);
    // Only clear presence if this is still the active socket (multi-tab safe)
    if (entry?.socketId === socket.id) {
      clients.delete(user.sub);
      if (user.email) emailToGoogleId.delete(user.email.toLowerCase());
    }
  });
});

// ── API Routes ──────────────────────────────────────────────────────────────

// Exchange a verified Google ID token for an app session
app.post('/api/auth/google', async (req, res) => {
  try {
    const { credential } = req.body || {};
    if (!credential || typeof credential !== 'string') {
      return res.status(400).json({ message: 'Missing Google credential' });
    }

    const profile = await verifyGoogleCredential(credential);
    const user = await upsertUser(profile);
    const token = issueSessionToken(user);

    console.log(`🔐 Signed in: ${user.email}`);
    res.json({ token, user });
  } catch (e) {
    console.error('Google sign-in failed:', e.message);
    res.status(401).json({ message: 'Google sign-in could not be verified' });
  }
});

// Create or update the signed-in user's profile
app.post('/api/users', requireAuth, async (req, res) => {
  try {
    const user = await upsertUser({
      googleId: req.user.sub,
      name: req.user.name,
      email: req.user.email,
      imageUrl: req.user.picture,
    });
    res.json(user);
  } catch (e) {
    console.error('Error creating user:', e);
    res.status(500).json({ message: e.message });
  }
});

// Add contact — owner comes from the session, never from the body
app.post('/api/contacts', requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const contact = req.body?.contact;
    const email = String(contact?.email || '').trim().toLowerCase();

    if (!contact || !email) {
      return res.status(400).json({ message: 'Missing contact email' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: 'Invalid email address' });
    }
    if (req.user.email && email === req.user.email.toLowerCase()) {
      return res.status(400).json({ message: "You can't add yourself" });
    }

    // Resolve identity from the email rather than trusting client IDs.
    const registeredUser = await findUserByEmail(email);
    const resolvedId = registeredUser ? registeredUser.googleId : `email-${Date.now()}-${email}`;
    const name = registeredUser?.name || contact.name || email.split('@')[0];
    const imageUrl = registeredUser?.imageUrl ||
      `https://ui-avatars.com/api/?name=${encodeURIComponent(name)}&background=1a1d23&color=f59e0b`;

    const existing = await sheetHelper.find('Contacts', { userId, contactId: resolvedId });
    if (!existing) {
      await sheetHelper.append('Contacts', [
        userId, resolvedId, name, email, imageUrl, new Date().toISOString()
      ]);
      invalidateContacts(userId);
    }

    res.json({ googleId: resolvedId, name, email, imageUrl });
  } catch (e) {
    console.error('Error adding contact:', e);
    res.status(500).json({ message: e.message });
  }
});

// Delete a contact
app.delete('/api/contacts/:userId/:contactId', requireAuth, async (req, res) => {
  try {
    const { contactId } = req.params;
    const userId = req.user.sub;
    if (!requireSelf(req, res, req.params.userId)) return;
    if (!sheets || !SPREADSHEET_ID) throw new Error('Sheets not configured');

    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: 'Contacts'
    });
    const rows = response.data.values;
    if (!rows || rows.length < 2) return res.json({ success: true });

    const headers = rows[0];
    const userIdIdx = headers.indexOf('userId');
    const contactIdIdx = headers.indexOf('contactId');

    // Find the row index to delete
    let rowToDelete = -1;
    for (let i = 1; i < rows.length; i++) {
      if (rows[i][userIdIdx] === userId && rows[i][contactIdIdx] === contactId) {
        rowToDelete = i + 1; // 1-indexed for Sheets API
        break;
      }
    }

    if (rowToDelete === -1) return res.json({ success: true }); // already gone

    // Delete the row using batchUpdate
    const sheetId = await getSheetId('Contacts');
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      resource: {
        requests: [{
          deleteDimension: {
            range: {
              sheetId,
              dimension: 'ROWS',
              startIndex: rowToDelete - 1,
              endIndex: rowToDelete
            }
          }
        }]
      }
    });

    console.log(`✅ Deleted contact ${contactId} for user ${userId}`);
    invalidateContacts(userId);
    res.json({ success: true });
  } catch (e) {
    console.error('Error deleting contact:', e);
    res.status(500).json({ message: e.message });
  }
});

// Helper: get the numeric sheetId for a named sheet
async function getSheetId(sheetName) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const sheet = meta.data.sheets.find(s => s.properties.title === sheetName);
  if (!sheet) throw new Error(`Sheet "${sheetName}" not found`);
  return sheet.properties.sheetId;
}

// Get contacts
app.get('/api/contacts/:userId', requireAuth, async (req, res) => {
  try {
    if (!requireSelf(req, res, req.params.userId)) return;
    const rows = await getContactRows(req.user.sub);
    // Load all users once so we can look up emails for contacts missing them
    const allUsers = await sheetHelper.getAll('Users');
    const userByGoogleId = {};
    const userByEmail = {};
    allUsers.forEach(u => {
      if (u.googleId) userByGoogleId[u.googleId] = u;
      if (u.email) userByEmail[u.email.toLowerCase()] = u;
    });

    res.json(rows.map(c => {
      let email = c.email || '';
      let googleId = c.contactId;
      let name = c.contactName;
      let imageUrl = c.contactImageUrl;

      // If email is missing, try to look it up from Users by googleId
      if (!email && userByGoogleId[googleId]) {
        email = userByGoogleId[googleId].email || '';
      }

      // If contactId is a temp ID, try to resolve to real googleId via email
      if (googleId.startsWith('email-') && email) {
        const realUser = userByEmail[email.toLowerCase()];
        if (realUser) {
          googleId = realUser.googleId;
          name = name || realUser.name;
          imageUrl = imageUrl || realUser.imageUrl;
        }
      }

      return { googleId, name, email, imageUrl };
    }));
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
});

// Get message history between the signed-in user and one of their contacts
app.get('/api/messages/:userId/:contactId', requireAuth, async (req, res) => {
  try {
    if (!requireSelf(req, res, req.params.userId)) return;
    const userId = req.user.sub;
    const { contactId } = req.params;
    const all = await sheetHelper.getAll('Messages');
    const rows = all.filter(m =>
      (m.fromId === userId && m.toId === contactId) ||
      (m.fromId === contactId && m.toId === userId)
    );

    // Group rows by message id and reassemble chunks
    const messageMap = {};
    for (const row of rows) {
      const id = row.id;
      if (!messageMap[id]) {
        messageMap[id] = {
          id,
          from: row.fromId,
          fromName: row.fromName,
          to: row.toId,
          timestamp: row.timestamp,
          totalChunks: parseInt(row.totalChunks) || 1,
          chunks: {}
        };
      }
      const chunkNum = parseInt(row.chunk) || 1;
      messageMap[id].chunks[chunkNum] = row.audioData;
    }

    // Reassemble and return last 50 messages
    const history = Object.values(messageMap)
      .map(msg => {
        const assembled = Array.from(
          { length: msg.totalChunks },
          (_, i) => msg.chunks[i + 1] || ''
        ).join('');
        return {
          id: msg.id,
          from: msg.from,
          fromName: msg.fromName,
          to: msg.to,
          data: assembled || null,
          timestamp: msg.timestamp
        };
      })
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
      .slice(-50);

    res.json(history);
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
});

// Initialize Google Sheets (create headers if sheets are empty)
// Protected: requires the X-Init-Secret header to match INIT_SECRET.
// Returns 404 when INIT_SECRET is unset so the endpoint stays hidden.
app.post('/api/init', async (req, res) => {
  const initSecret = process.env.INIT_SECRET;
  if (!initSecret || req.headers['x-init-secret'] !== initSecret) {
    return res.status(404).json({ message: 'Not found' });
  }
  try {
    if (!sheets || !SPREADSHEET_ID) throw new Error('Sheets not configured');

    const initSheet = async (name, headers) => {
      const existing = await sheetHelper.getAll(name);
      if (existing.length === 0) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: SPREADSHEET_ID,
          range: `${name}!A1`,
          valueInputOption: 'RAW',
          resource: { values: [headers] }
        });
        console.log(`✅ Initialized sheet: ${name}`);
      }
    };

    await initSheet('Users',    ['googleId','name','email','imageUrl','createdAt']);
    await initSheet('Contacts', ['userId','contactId','contactName','email','contactImageUrl','createdAt']);
    await initSheet('Messages', ['id','fromId','fromName','toId','chunk','totalChunks','audioData','timestamp','delivered']);
    await ensurePushSheet();

    res.json({ success: true, message: 'Sheets initialized' });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Who's online — limited to the signed-in user and their contacts.
app.get('/api/online', requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const contacts = await getContactRows(userId);

    const allowedIds = new Set([userId, ...contacts.map((c) => c.contactId)]);
    const allowedEmails = new Set(
      [(req.user.email || ''), ...contacts.map((c) => c.email || '')]
        .filter(Boolean)
        .map((email) => email.toLowerCase())
    );

    const onlineUsers = Array.from(clients.keys()).filter((id) => allowedIds.has(id));
    const onlineEmails = Array.from(clients.values())
      .map((entry) => entry.email)
      .filter(Boolean)
      .filter((email) => allowedEmails.has(email.toLowerCase()));

    res.json({ onlineUsers, onlineEmails });
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
});

// ── Web Push subscriptions ──────────────────────────────────────────────────

// The VAPID public key is not a secret; the client needs it to subscribe.
app.get('/api/push/public-key', (req, res) => {
  res.json({ enabled: !!webpush, publicKey: VAPID_PUBLIC_KEY });
});

app.post('/api/push/subscribe', requireAuth, async (req, res) => {
  if (!webpush) {
    return res.status(503).json({ message: 'Push alerts are not configured on the server' });
  }
  const sub = normalizePushSubscription(req.body?.subscription);
  if (!sub) return res.status(400).json({ message: 'Invalid push subscription' });

  try {
    await savePushSubscription(req.user.sub, sub);
    res.json({ success: true });
  } catch (e) {
    console.error('Error saving push subscription:', e.message);
    res.status(500).json({ message: 'Could not save push subscription' });
  }
});

app.delete('/api/push/subscribe', requireAuth, async (req, res) => {
  const endpoint = String(req.body?.endpoint || '');
  if (!endpoint) return res.status(400).json({ message: 'Missing endpoint' });

  try {
    await deletePushRows({ userId: req.user.sub, endpoint });
    res.json({ success: true });
  } catch (e) {
    console.error('Error deleting push subscription:', e.message);
    res.status(500).json({ message: 'Could not remove push subscription' });
  }
});

// Health check
app.get('/api/health', async (req, res) => {
  res.json({
    status: 'healthy',
    connectedClients: clients.size,
    timestamp: new Date().toISOString()
  });
});

app.get('/', (req, res) => {
  res.json({ message: '🎤 Walkie-Talkie Server running' });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`✅ Server on port ${PORT}`);
});
