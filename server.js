// Force IPv4 globally — Render free tier doesn't support IPv6
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

require('dotenv').config();

// Firebase Admin — modular API
const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
    if (serviceAccount.project_id) {
        initializeApp({ credential: cert(serviceAccount) });
        console.log('✅ Firebase Admin ready');
    } else {
        console.warn('⚠️ FIREBASE_SERVICE_ACCOUNT missing in .env — push disabled');
    }
} catch (e) {
    console.warn('⚠️ Firebase Admin init failed:', e.message);
}
const nodemailer = require('nodemailer');
const { sendWhatsAppMessage, reactToStatus, isWhatsAppReady, getBaileysQr, baileysEmitter, startBaileys } = require('./whatsapp-service');
// Gmail SMTP transporter — uses App Password (not your Gmail password)
const mailer = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    family: 4,                  // ← force IPv4 (Render doesn't support IPv6)
    auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD
    }
});

mailer.verify().then(() => {
    console.log('✅ Gmail SMTP ready');
}).catch(err => {
    console.warn('⚠️ Gmail SMTP not ready:', err.message);
});
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');

const GOOGLE_CLIENT_ID = '399508571725-ooqfl87744gc5gln645vid2u7jnmbd9r.apps.googleusercontent.com';
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error('JWT_SECRET missing in .env');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] }
});

// ---------- MONGO ----------
const MONGO_URI = process.env.MONGO_URI;

mongoose.set('bufferCommands', false);   // fail fast instead of waiting 10s

let mongoReady = false;
mongoose.connect(MONGO_URI, {
    serverSelectionTimeoutMS: 8000,
    socketTimeoutMS: 45000,
    maxPoolSize: 10
})
    .then(() => { mongoReady = true; console.log('Connected to MongoDB Atlas'); startBaileys(); })
    .catch(err => console.error('MongoDB error:', err.message));

// Gate every API request until Mongo is ready
app.use('/api', (req, res, next) => {
    if (!mongoReady) return res.status(503).json({ error: 'Database not ready, retry in 5s' });
    next();
});
// Status schema — auto-deletes after 24h via TTL index
const statusSchema = new mongoose.Schema({
    userId: String,
    userName: String,
    phone: String, // 👈 ADD THIS LINE
    mediaUrl: String,
    mediaType: String,
    text: String,        // 👈 NEW: for text statuses
    bgColor: String,     // 👈 NEW: background color for text statuses
    createdAt: { type: Date, default: Date.now, expires: 86400 },
    views: [{ userId: String, userName: String, viewedAt: Date }]
});
const Status = mongoose.model('Status', statusSchema);

// Message schema
const messageSchema = new mongoose.Schema({
    roomId:    { type: String, required: true },
    sender:    { type: String, required: true },
    senderName:{ type: String, required: true },
    text:      { type: String, default: '' },
    mediaUrl:  { type: String, default: null },
    mediaType: { type: String, default: null },
    viewOnce:  { type: Boolean, default: false },
    replyTo:   { type: mongoose.Schema.Types.Mixed, default: null },
    reactions: { type: mongoose.Schema.Types.Mixed, default: {} },
    edited:    { type: Boolean, default: false },
    forwarded: { type: Boolean, default: false },
    read:      { type: Boolean, default: false },
    readBy:    [{ userId: String, readAt: Date }], 
    pinned:    { type: Boolean, default: false },  
        deleted:   { type: Boolean, default: false },
    scheduledAt: { type: Date, default: null },
    sent: { type: Boolean, default: true }, // 👈 COMMA ADDED HERE
    deletedByUser: { type: Boolean, default: false }, 
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, default: null, index: { expires: 0 } }
});
const Message = mongoose.model('Message', messageSchema);

const userPrefsSchema = new mongoose.Schema({
    userId: String,
    pinned: [String],
    archived: [String],
    starred: [String],
    blocked: [String],
    starredMsgs: [String],
    privacy: { type: mongoose.Schema.Types.Mixed, default: {} },
    defaultTimer: { type: Number, default: 0 } // 👈 ADD THIS LINE
});
const UserPrefs = mongoose.model('UserPrefs', userPrefsSchema);

const groupSchema = new mongoose.Schema({
    groupId:   { type: String, required: true, unique: true },
    description: { type: String, default: '' },
    name:      { type: String, required: true },
    icon:      { type: String, default: null },
    members:   { type: [String], default: [] },
    admins:    { type: [String], default: [] },
    createdBy: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
});
const Group = mongoose.model('Group', groupSchema);
// ============ REAL WHATSAPP CONTACTS ============
const waContactSchema = new mongoose.Schema({
    jid: { type: String, required: true, unique: true },
    name: String,
    notify: String,
    updatedAt: { type: Date, default: Date.now }
});
const WaContact = mongoose.model('WaContact', waContactSchema);

// Listen for contacts from the Baileys service
baileysEmitter.on('contacts.upsert', async (contacts) => {
    console.log(`💾 Saving ${contacts.length} real WhatsApp contacts to database...`);
    for (let c of contacts) {
        // We only care about actual phone numbers (ignore groups/broadcasts)
        if (c.id.endsWith('@s.whatsapp.net')) {
            await WaContact.findOneAndUpdate(
                { jid: c.id },
                { name: c.name, notify: c.notify, updatedAt: new Date() },
                { upsert: true }
            ).catch(err => console.warn('Failed to save contact:', err.message));
        }
    }
    console.log(`✅ Real WhatsApp contacts saved!`);
});
// ============ SYNC WHATSAPP HISTORY, GROUPS, & CALLS ============

baileysEmitter.on('sync-history', async ({ messages }) => {
    console.log(`💾 Saving ${messages.length} historical messages...`);
    for (let msg of messages) {
        try {
            if (!msg.message) continue;
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
            const sender = msg.key.participant || msg.key.remoteJid;
            const roomId = msg.key.remoteJid;
            
            // Check if message already exists to avoid duplicates
            const exists = await Message.findOne({ _id: msg.key.id });
            if (!exists) {
                await Message.create({
                    _id: msg.key.id, // Use WhatsApp's ID
                    roomId: roomId,
                    sender: sender,
                    senderName: msg.pushName || 'WhatsApp User',
                    text: text,
                    createdAt: new Date(msg.messageTimestamp * 1000),
                    read: true // Assume historical messages are read
                });
            }
        } catch (e) { /* ignore duplicates */ }
    }
    console.log(`✅ Historical messages saved!`);
});

baileysEmitter.on('sync-groups', async (groups) => {
    for (let g of groups) {
        try {
            const exists = await Group.findOne({ groupId: g.id });
            if (!exists) {
                await Group.create({
                    groupId: g.id,
                    name: g.subject || 'WhatsApp Group',
                    members: g.participants.map(p => p.id),
                    admins: g.participants.filter(p => p.admin).map(p => p.id),
                    createdBy: g.owner || 'Unknown'
                });
            }
        } catch(e) {}
    }
    console.log(`✅ Groups saved!`);
});

baileysEmitter.on('sync-calls', async (calls) => {
    // Save real WhatsApp calls into the app's Call history
    // (Implementation depends on Baileys call event structure, keeping it simple for now)
    console.log(`📞 Received call event:`, calls[0].status);
});

// ANTI-DELETE GHOST FEATURE DB UPDATE
baileysEmitter.on('msg-revoked', async (key) => {
    try {
        // Instead of deleting the message, we mark it as "deleted by user" 
        // BUT we keep the text so our app can reveal it!
        await Message.updateOne(
            { _id: key.id },
            { $set: { deleted: true, deletedByUser: true } }
        );
        console.log(`👻 Ghost Feature: Saved deleted message!`);
    } catch(e) {}
});
// ===============================================
// Schema for Real WhatsApp Statuses
const waStatusSchema = new mongoose.Schema({
    senderJid: String,
    senderName: String,
    mediaUrl: String,
    mediaType: String,
    createdAt: { type: Date, default: Date.now, expires: 86400 } // Auto delete 24h
});
const WaStatus = mongoose.model('WaStatus', waStatusSchema);

// Listen for incoming statuses from Baileys
baileysEmitter.on('waStatus', async (msg) => {
    try {
        const senderJid = msg.key.participant;
        let mediaType = 'text';
        let text = '';
        
        if (msg.message.imageMessage) mediaType = 'image';
        else if (msg.message.videoMessage) mediaType = 'video';
        else if (msg.message.extendedTextMessage) text = msg.message.extendedTextMessage.text;
        
        // Save to DB
        await WaStatus.create({
            senderJid: senderJid,
            senderName: msg.pushName || senderJid.split('@')[0],
            mediaUrl: text, // For text statuses, we just save the text. Media requires downloading via Baileys.
            mediaType: mediaType
        });
        console.log('✅ Saved real WA Status from', msg.pushName);
    } catch (e) { console.warn('Failed to save WA status', e); }
});

// API to fetch real WA Statuses
app.get('/api/whatsapp-status', async (req, res) => {
    try {
        const statuses = await WaStatus.find().sort({ createdAt: -1 });
        res.json(statuses);
    } catch (e) { res.status(500).json({ error: e.message }); }
});
// Merged statuses: app statuses + real Baileys WhatsApp statuses
app.get('/api/statuses-all', async (req, res) => {
    try {
        const [appStatuses, waStatuses] = await Promise.all([
            Status.find().sort({ createdAt: -1 }).lean(),
            WaStatus.find().sort({ createdAt: -1 }).lean()
        ]);

        // Normalize WaStatus to match Status shape
        const waNormalized = waStatuses.map(s => ({
            _id: s._id,
            userId: 'wa_' + s.senderJid,
            userName: s.senderName,
            phone: s.senderJid.split('@')[0],
            mediaUrl: s.mediaUrl,
            mediaType: s.mediaType,
            senderJid: s.senderJid,
            createdAt: s.createdAt,
            isBaileys: true
        }));

        res.json([...appStatuses, ...waNormalized]);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});
// ===============================================

const callSchema = new mongoose.Schema({
    callerId:     { type: String, required: true },
    callerName:   { type: String, required: true },
    receiverId:   { type: String, required: true },
    receiverName: { type: String, required: true },
    type:         { type: String, enum: ['audio', 'video'], required: true },
    direction:    { type: String, enum: ['outgoing', 'incoming', 'missed'], required: true },
    createdAt:    { type: Date, default: Date.now }
});
const Call = mongoose.model('Call', callSchema);
const userSchema = new mongoose.Schema({
    identifier:  { type: String, required: true, unique: true },
    name:        { type: String, required: true },
    password:    { type: String, required: true },
    avatarUrl:   { type: String, default: null },
    fcmToken:    { type: String, default: null },
    backupEmail: { type: String, default: null },
    otpHash:     { type: String, default: null },
    otpExpiry:   { type: Date,   default: null },
    otpAttempts: { type: Number, default: 0 },
   avatarVideo: { type: String, default: null }, // 👈 NEW: For video DPs
    lastSeen:    { type: Date, default: Date.now },
    createdAt:   { type: Date, default: Date.now }
});
const User = mongoose.model('User', userSchema);

// ---------- FILE UPLOADS ----------
const uploadDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.bin';
        cb(null, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
    }
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });
// Google OAuth Redirect Bridge (Handles both Web and Mobile)
app.get('/oauth', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head><title>Authenticating...</title></head>
        <body style="background:#111b21; color:white; font-family:sans-serif; text-align:center; padding-top:50px;">
            <h2>Authenticating...</h2>
            <script>
                const hash = window.location.hash.substring(1);
                const params = new URLSearchParams(hash);
                const idToken = params.get('id_token');
                
                if (idToken) {
                    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
                    if (isMobile) {
                        window.location.href = 'com.weathertimer.app://oauth#' + hash;
                    } else {
                        localStorage.setItem('wa_google_token', idToken);
                        window.location.href = '/';
                    }
                } else {
                    window.location.href = '/?error=no_token';
                }
            </script>
        </body>
        </html>
    `);
});
// Make sure this is right above app.use(express.static('public'));

// ---------- MIDDLEWARE ----------
app.use(express.json());
app.use(express.static('public'));

// ---------- STATUS ROUTES ----------
// Alias so frontend's POST /api/statuses-all also works (fixes the 404)
app.post('/api/statuses-all', upload.single('media'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
        const { userId, userName, phone, mediaType } = req.body;
        if (!userId || !userName || !mediaType) return res.status(400).json({ error: 'Missing fields' });
        const status = await Status.create({
            userId, userName, phone, mediaType,
            mediaUrl: `/uploads/${req.file.filename}`
        });
        io.emit('newStatus', status);
        res.json(status);
    } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/status', upload.single('media'), async (req, res) => {
    try {
                if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
        const { userId, userName, phone, mediaType } = req.body; // 👈 Added phone
        if (!userId || !userName || !mediaType) return res.status(400).json({ error: 'Missing fields' });

                const status = await Status.create({
            userId,
            userName,
            phone, // 👈 Added phone
            mediaType,
            mediaUrl: `/uploads/${req.file.filename}`
        });
        io.emit('newStatus', status);
        res.json(status);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ---------- TEXT STATUS (no file) ----------
app.post('/api/status-text', async (req, res) => {
  try {
    const { userId, userName, phone, text, bgColor } = req.body;
    if (!userId || !userName || !text) return res.status(400).json({ error: 'Missing fields' });
    const status = await Status.create({
      userId, userName, phone,
      mediaType: 'text',
      text,
      bgColor: bgColor || '#00a884',
      mediaUrl: null
    });
    io.emit('newStatus', status);
    res.json(status);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/status/:statusId', async (req, res) => {
  try {
    await Status.findByIdAndDelete(req.params.statusId);
    io.emit('newStatus'); 
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/status', async (req, res) => {
    try {
        const [appList, waList] = await Promise.all([
            Status.find().sort({ createdAt: -1 }).lean(),
            WaStatus.find().sort({ createdAt: -1 }).lean()
        ]);
        // Shape Baileys statuses to match what the frontend renderer expects
        const waNormalized = waList.map(s => ({
            _id: s._id,
            userId: 'wa_' + s.senderJid,
            userName: s.senderName,
            phone: String(s.senderJid || '').split('@')[0],
            senderJid: s.senderJid,
            mediaType: s.mediaType,
            text: (s.mediaType === 'text') ? (s.mediaUrl || '') : null,
            mediaUrl: (s.mediaType === 'text') ? null : (s.mediaUrl || null),
            bgColor: null,
            views: [],
            createdAt: s.createdAt,
            isBaileys: true
        }));
        const merged = [...appList, ...waNormalized]
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        res.json(merged);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// 1. Record a view
app.post('/api/status/:id/view', async (req, res) => {
  try {
    const { userId, userName } = req.body;
    const status = await Status.findById(req.params.id);
    if (!status) return res.status(404).json({error: 'Not found'});
    if (status.userId === userId) return res.json({ok: true}); // Don't record own views
    
    // Check if already viewed
    const alreadyViewed = status.views.find(v => v.userId === userId);
    if (!alreadyViewed) {
      status.views.push({ userId, userName, viewedAt: new Date() });
      await status.save();
    }
    res.json({ok: true});
  } catch(e) { res.status(500).json({error: e.message}); }
});

// 2. Get views for my status
app.get('/api/status/:id/views', async (req, res) => {
  try {
    const status = await Status.findById(req.params.id);
    res.json(status ? status.views.reverse() : []); // Newest first
  } catch(e) { res.status(500).json({error: e.message}); }
});

// ---------- MESSAGE MEDIA UPLOAD ----------
app.post('/api/message-media', upload.single('media'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        res.json({ url: `/uploads/${req.file.filename}` });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ---------- MESSAGE ROUTES ----------
app.get('/api/messages/:roomId', async (req, res) => {
    try {
        const list = await Message.find({ roomId: req.params.roomId })
                                 .sort({ createdAt: 1 })
                                 .limit(200);
        res.json(list);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/messages/read', async (req, res) => {
    try {
        const { roomId, userId } = req.body;
        
        // Find messages in this room that I haven't read yet
        const unreadMsgs = await Message.find({ 
            roomId, 
            sender: { $ne: userId }, // Don't mark my own messages as read
            'readBy.userId': { $ne: userId } // Check if my ID is NOT already in the readBy array
        });
        
        // Update them one by one
        for (let msg of unreadMsgs) {
            msg.read = true;
            msg.readBy.push({ userId: userId, readAt: new Date() });
            await msg.save();
        }
        
        // Tell the sender that the messages were read (Blue Ticks)
        io.to(roomId).emit('messagesRead', { roomId });
        
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/messages/clear', async (req, res) => { try { await Message.deleteMany({ roomId: req.body.roomId }); io.to(req.body.roomId).emit('chatCleared', { roomId: req.body.roomId }); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); } });
app.post('/api/messages/deleteRoom', async (req, res) => { try { await Message.deleteMany({ roomId: req.body.roomId }); io.to(req.body.roomId).emit('chatCleared', { roomId: req.body.roomId }); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); } });

app.post('/api/messages/setDisappearing', async (req, res) => {
  try {
    const { roomId, seconds } = req.body;
    const cutoff = seconds > 0 ? new Date(Date.now() + seconds * 1000) : null;
    await Message.updateMany({ roomId, expiresAt: null }, { $set: { expiresAt: cutoff } });
    io.to(roomId).emit('disappearingUpdated', { roomId, seconds });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/messages/react', async (req, res) => {
  try {
    const { msgId, userId, emoji } = req.body;
    const msg = await Message.findById(msgId);
    if (!msg) return res.status(404).json({ error: 'Not found' });
    const r = { ...(msg.reactions || {}) };
    if (r[userId] === emoji) delete r[userId]; else r[userId] = emoji;
    msg.reactions = r; await msg.save();
    io.to(msg.roomId).emit('messageReacted', { msgId: msg._id, roomId: msg.roomId, reactions: r });
    res.json({ ok: true, reactions: r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/messages/edit', async (req, res) => {
  try {
    const { msgId, userId, text } = req.body;
    const msg = await Message.findById(msgId);
    if (!msg) return res.status(404).json({ error: 'Not found' });
    if (msg.sender !== userId) return res.status(403).json({ error: 'Not yours' });
    msg.text = text; msg.edited = true; await msg.save();
    io.to(msg.roomId).emit('messageEdited', { msgId: msg._id, roomId: msg.roomId, text });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/messages/forward', async (req, res) => {
  try {
    const { msgId, targetRoomId, userId, senderName } = req.body;
    const src = await Message.findById(msgId);
    if (!src) return res.status(404).json({ error: 'Not found' });
    const m = await Message.create({ roomId: targetRoomId, sender: userId, senderName, text: src.text, mediaUrl: src.mediaUrl, mediaType: src.mediaType, forwarded: true });
    io.to(targetRoomId).emit('newMessage', m);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/messages/delete', async (req, res) => {
    try {
        const { msgId, userId } = req.body;
        const msg = await Message.findById(msgId);
        if (!msg) return res.status(404).json({ error: 'Not found' });
        if (msg.sender !== userId) return res.status(403).json({ error: 'Not your message' });
        msg.deleted = true;
        msg.text = '';
        msg.mediaUrl = null;
        msg.mediaType = null;
        msg.replyTo = null;
        await msg.save();
        io.to(msg.roomId).emit('messageDeleted', { msgId: msg._id, roomId: msg.roomId });
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/unread/:userId', async (req, res) => {
  try {
    const uid = req.params.userId;
    const msgs = await Message.aggregate([
      { $match: { read: false, sender: { $ne: uid }, deleted: false } },
      { $group: { _id: '$roomId', count: { $sum: 1 } } }
    ]);
    const rooms = {}; let total = 0;
    for (const m of msgs) { if (m._id.includes(uid)) { rooms[m._id] = m.count; total += m.count; } }
    res.json({ rooms, total });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/prefs/:userId', async (req, res) => {
  try { let p = await UserPrefs.findOne({ userId: req.params.userId }); if (!p) p = await UserPrefs.create({ userId: req.params.userId }); res.json(p); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/starred/:userId', async (req, res) => {
  try {
    const uid = req.params.userId;
    const prefs = await UserPrefs.findOne({ userId: uid });
    if (!prefs || !prefs.starred || prefs.starred.length === 0) return res.json([]);
    const msgs = await Message.find({ roomId: { $in: prefs.starred }, deleted: false }).sort({ createdAt: -1 }).limit(200);
    res.json(msgs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/unblock', async (req, res) => {
  try {
    const { userId, targetId } = req.body;
    await UserPrefs.updateOne({ userId }, { $pull: { blocked: targetId } });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/prefs/:userId', async (req, res) => {
  try { const { field, value } = req.body; const upd = {}; upd[field] = value;
    await UserPrefs.findOneAndUpdate({ userId: req.params.userId }, { $set: upd }, { upsert: true });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- AUTH ROUTES ----------
app.post('/api/signup', async (req, res) => {
    try {
        const { identifier, name, password, backupEmail } = req.body;
        if (!identifier || !name || !password) return res.status(400).json({ error: 'Missing fields' });
        const existing = await User.findOne({ identifier });
        if (existing) return res.status(400).json({ error: 'User already exists' });
        const hashed = await bcrypt.hash(password, 10);
        const user = await User.create({
            identifier,
            name,
            password: hashed,
            backupEmail: backupEmail || null
        });
        const token = jwt.sign({ id: user._id, name: user.name, identifier: user.identifier }, JWT_SECRET, { expiresIn: '30d' });
        res.json({ token, user: { id: user._id, name: user.name, identifier: user.identifier } });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Firebase Phone Login
app.post('/api/firebase-phone-login', async (req, res) => {
    try {
        const { credential } = req.body;
        if (!credential) return res.status(400).json({ error: 'No token provided' });

        // Verify the token with Firebase Admin
        const decodedToken = await admin.auth().verifyIdToken(credential);
        const phone = decodedToken.phone_number;
        
        if (!phone) return res.status(400).json({ error: 'No phone number in token' });

        // Check if user exists
        let user = await User.findOne({ identifier: phone });
        if (!user) {
            // Create new user if they don't exist
            user = await User.create({
                identifier: phone,
                name: phone, // Default name
                password: 'firebase_otp_user' // Dummy password
            });
        }

        const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET || 'secret', { expiresIn: '30d' });
        res.json({ token, user: { id: user._id, name: user.name, identifier: user.identifier, avatarUrl: user.avatarUrl } });
    } catch (e) {
        console.error('Firebase auth error:', e);
        res.status(401).json({ error: 'Invalid Firebase token' });
    }
});
// ============ WHATSAPP OTP LOGIN ============
const otpStore = {}; // Temporary memory to store OTPs

app.post('/api/request-phone-otp', async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) return res.status(400).json({ error: 'Phone number required' });

        // Generate 6-digit OTP
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        const expires = Date.now() + 5 * 60 * 1000; // Valid for 5 minutes

        otpStore[phone] = { code, expires };

        // Send via Baileys
        const result = await sendWhatsAppMessage(phone, `Your WhatsApp Pro login code is: *${code}*\n\nDo not share this code with anyone.`);
        
        if (!result.ok) throw new Error(result.error);
        res.json({ ok: true, message: 'OTP sent via WhatsApp' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/verify-phone-otp', async (req, res) => {
    try {
        const { phone, otp } = req.body;
        if (!phone || !otp) return res.status(400).json({ error: 'Phone and OTP required' });

        const record = otpStore[phone];
        if (!record) return res.status(400).json({ error: 'No OTP requested for this number' });
        if (Date.now() > record.expires) return res.status(400).json({ error: 'OTP expired' });
        if (record.code !== otp) return res.status(400).json({ error: 'Invalid OTP' });

        // Success! Clear the OTP
        delete otpStore[phone];

        // Find or create user
        let user = await User.findOne({ identifier: phone });
        if (!user) {
            user = await User.create({
                identifier: phone,
                name: 'User ' + phone.slice(-4), // Default name
                password: 'whatsapp_otp_user'    // Dummy password
            });
        }

        // Generate JWT Token
        const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET || 'secret', { expiresIn: '30d' });
        res.json({ token, user: { id: user._id, name: user.name, identifier: user.identifier, avatarUrl: user.avatarUrl } });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});
// ============ END WHATSAPP OTP LOGIN ============
app.post('/api/google-login', async (req, res) => {
  try {
    const { credential } = req.body;
    if (!credential) return res.status(400).json({ error: 'Missing credential' });
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    const identifier = payload.email;
    const name = payload.name || payload.email.split('@')[0];
    const picture = payload.picture || null;
    let user = await User.findOne({ identifier });
    if (!user) {
      const hashed = await bcrypt.hash('google_' + payload.sub + '_' + Date.now(), 10);
      user = await User.create({ identifier, name, password: hashed, avatarUrl: picture });
    } else if (picture && !user.avatarUrl) {
      user.avatarUrl = picture;
      await user.save();
    }
    const token = jwt.sign({ id: user._id, name: user.name, identifier: user.identifier }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: { id: user._id, name: user.name, identifier: user.identifier, avatarUrl: user.avatarUrl } });
  } catch (err) { console.error('Google login error:', err); res.status(401).json({ error: 'Invalid Google token' }); }
});

// ---------- OTP PASSWORD RESET ----------
const OTP_TTL_MS = 10 * 60 * 1000;
// ... (first block: generateOtp, maskEmail, both routes) ...
app.post('/api/forgot-password/verify', async (req, res) => {
    // ... first verify handler ...
});

app.post('/api/login', async (req, res) => {
    try {
        const { identifier } = req.body;
        if (!identifier) return res.status(400).json({ error: 'Missing identifier' });

        const user = await User.findOne({ identifier });
        // Do not leak whether the account exists
        if (!user) return res.json({ ok: true, sentTo: null, generic: true });

        if (!user.backupEmail) {
            return res.status(400).json({ error: 'No backup email on file for this account' });
        }

        // Rate limit
        const lastSent = lastOtpSentAt.get(String(user._id)) || 0;
        if (Date.now() - lastSent < OTP_RATE_WINDOW) {
            const wait = Math.ceil((OTP_RATE_WINDOW - (Date.now() - lastSent)) / 1000);
            return res.status(429).json({ error: 'Please wait ' + wait + 's before requesting a new code' });
        }

        const otp = generateOtp();
        user.otpHash = await bcrypt.hash(otp, 10);
        user.otpExpiry = new Date(Date.now() + OTP_TTL_MS);
        user.otpAttempts = 0;
        await user.save();
        lastOtpSentAt.set(String(user._id), Date.now());

        const mail = {
            from: '"WhatsApp Clone" <' + process.env.GMAIL_USER + '>',
            to: user.backupEmail,
            subject: 'Your password reset code',
            text:
                'Hi ' + user.name + ',\n\n' +
                'Your password reset code is: ' + otp + '\n\n' +
                'This code expires in 10 minutes. If you did not request a password reset, you can safely ignore this email.\n\n' +
                '— WhatsApp Clone',
            html:
                '<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;">' +
                '<h2 style="color:#111b21;">Password reset</h2>' +
                '<p style="color:#667781;">Hi ' + user.name + ',</p>' +
                '<p style="color:#667781;">Use the code below to reset your password. It expires in <b>10 minutes</b>.</p>' +
                '<div style="font-size:32px;font-weight:700;letter-spacing:6px;background:#e7fce3;color:#008069;padding:18px;text-align:center;border-radius:12px;margin:20px 0;">' + otp + '</div>' +
                '<p style="color:#8696a0;font-size:13px;">If you did not request this, ignore this email.</p>' +
                '</div>'
        };

        await mailer.sendMail(mail);
        res.json({ ok: true, sentTo: maskEmail(user.backupEmail) });
    } catch (err) {
        console.error('OTP request failed:', err);
        res.status(500).json({ error: 'Could not send code. Try again later.' });
    }
});

// Step 2: Verify OTP + set new password
app.post('/api/forgot-password/verify', async (req, res) => {
    try {
        const { identifier, otp, newPassword } = req.body;
        if (!identifier || !otp || !newPassword) return res.status(400).json({ error: 'Missing fields' });
        if (newPassword.length < 4) return res.status(400).json({ error: 'Password too short' });

        const user = await User.findOne({ identifier });
        if (!user) return res.status(400).json({ error: 'Invalid code' });
        if (!user.otpHash || !user.otpExpiry) return res.status(400).json({ error: 'No code requested' });
        if (user.otpExpiry.getTime() < Date.now()) return res.status(400).json({ error: 'Code expired — request a new one' });
        if (user.otpAttempts >= OTP_MAX_ATTEMPTS) return res.status(400).json({ error: 'Too many attempts — request a new code' });

        const ok = await bcrypt.compare(String(otp).trim(), user.otpHash);
        if (!ok) {
            user.otpAttempts = (user.otpAttempts || 0) + 1;
            await user.save();
            return res.status(400).json({ error: 'Invalid code' });
        }

        user.password = await bcrypt.hash(newPassword, 10);
        user.otpHash = null;
        user.otpExpiry = null;
        user.otpAttempts = 0;
        await user.save();

        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ---------- OTP PASSWORD RESET ----------

app.post('/api/forgot-password/request', async (req, res) => {
    try {
        const { identifier } = req.body;
        if (!identifier) return res.status(400).json({ error: 'Missing identifier' });

        const user = await User.findOne({ identifier });
        if (!user) return res.json({ ok: true, sentTo: null, generic: true });

        if (!user.backupEmail) {
            return res.status(400).json({ error: 'No backup email on file for this account' });
        }

        const lastSent = lastOtpSentAt.get(String(user._id)) || 0;
        if (Date.now() - lastSent < OTP_RATE_WINDOW) {
            const wait = Math.ceil((OTP_RATE_WINDOW - (Date.now() - lastSent)) / 1000);
            return res.status(429).json({ error: 'Please wait ' + wait + 's before requesting a new code' });
        }

        const otp = generateOtp();
        user.otpHash = await bcrypt.hash(otp, 10);
        user.otpExpiry = new Date(Date.now() + OTP_TTL_MS);
        user.otpAttempts = 0;
        await user.save();
        lastOtpSentAt.set(String(user._id), Date.now());

        await mailer.sendMail({
            from: '"WhatsApp Clone" <' + process.env.GMAIL_USER + '>',
            to: user.backupEmail,
            subject: 'Your password reset code',
            text:
                'Hi ' + user.name + ',\n\n' +
                'Your password reset code is: ' + otp + '\n\n' +
                'This code expires in 10 minutes. If you did not request this, ignore this email.\n\n' +
                '— WhatsApp Clone',
            html:
                '<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;">' +
                '<h2 style="color:#111b21;">Password reset</h2>' +
                '<p style="color:#667781;">Hi ' + user.name + ',</p>' +
                '<p style="color:#667781;">Use the code below to reset your password. Expires in <b>10 minutes</b>.</p>' +
                '<div style="font-size:32px;font-weight:700;letter-spacing:6px;background:#e7fce3;color:#008069;padding:18px;text-align:center;border-radius:12px;margin:20px 0;">' + otp + '</div>' +
                '<p style="color:#8696a0;font-size:13px;">If you did not request this, ignore this email.</p>' +
                '</div>'
        });

        res.json({ ok: true, sentTo: maskEmail(user.backupEmail) });
    } catch (err) {
        console.error('OTP request failed:', err);
        res.status(500).json({ error: 'Could not send code. Try again later.' });
    }
});

app.post('/api/forgot-password/verify', async (req, res) => {
    try {
        const { identifier, otp, newPassword } = req.body;
        if (!identifier || !otp || !newPassword) return res.status(400).json({ error: 'Missing fields' });
        if (newPassword.length < 4) return res.status(400).json({ error: 'Password too short' });

        const user = await User.findOne({ identifier });
        if (!user) return res.status(400).json({ error: 'Invalid code' });
        if (!user.otpHash || !user.otpExpiry) return res.status(400).json({ error: 'No code requested' });
        if (user.otpExpiry.getTime() < Date.now()) return res.status(400).json({ error: 'Code expired — request a new one' });
        if (user.otpAttempts >= OTP_MAX_ATTEMPTS) return res.status(400).json({ error: 'Too many attempts — request a new code' });

        const ok = await bcrypt.compare(String(otp).trim(), user.otpHash);
        if (!ok) {
            user.otpAttempts = (user.otpAttempts || 0) + 1;
            await user.save();
            return res.status(400).json({ error: 'Invalid code' });
        }

        user.password = await bcrypt.hash(newPassword, 10);
        user.otpHash = null;
        user.otpExpiry = null;
        user.otpAttempts = 0;
        await user.save();

        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { identifier, password } = req.body;
        if (!identifier || !password) return res.status(400).json({ error: 'Missing fields' });
        const user = await User.findOne({ identifier });
        if (!user) return res.status(400).json({ error: 'User not found' });
        const ok = await bcrypt.compare(password, user.password);
        if (!ok) return res.status(400).json({ error: 'Wrong password' });
        const token = jwt.sign({ id: user._id, name: user.name, identifier: user.identifier }, JWT_SECRET, { expiresIn: '30d' });
        res.json({ token, user: { id: user._id, name: user.name, identifier: user.identifier } });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/blocked/:userId', async (req, res) => {
  try { const p = await UserPrefs.findOne({ userId: req.params.userId }); res.json(p ? p.blocked : []); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- FCM TOKEN ----------
app.post('/api/fcm-token', async (req, res) => {
    try {
        const { userId, token } = req.body;
        if (!userId || !token) return res.status(400).json({ error: 'Missing fields' });
        await User.findByIdAndUpdate(userId, { fcmToken: token });
        console.log('✅ FCM token saved for user', userId);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Route to send a custom reaction to a real WhatsApp number
app.post('/api/status-react-whatsapp', async (req, res) => {
  try {
    const { phone, emoji } = req.body;
    if (!phone || !emoji) return res.status(400).json({ error: 'Missing phone or emoji' });
    
    // We use the existing whatsapp-service to send the emoji as a text message
    const result = await sendWhatsAppMessage(phone, `Reacted to your status: ${emoji}`);
    
    if (!result.ok) return res.status(500).json({ error: result.error });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// ---------- SEND VIA WHATSAPP ----------
app.post('/api/send-whatsapp', async (req, res) => {
    try {
        const { phone, text } = req.body;
        if (!phone || !text) return res.status(400).json({ error: 'Missing phone or text' });
        const result = await sendWhatsAppMessage(phone, text);
        if (!result.ok) return res.status(500).json({ error: result.error });
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ---------- AI CHAT (Grok / xAI) ----------
// ---------- AI CHAT (Groq, with model fallback) ----------
app.post('/api/ai-chat', async (req, res) => {
    try {
        const { messages } = req.body;
        if (!messages || !Array.isArray(messages)) return res.status(400).json({ error: 'No messages' });
        const KEY = process.env.GROQ_API_KEY;
        if (!KEY) return res.status(500).json({ error: 'GROQ_API_KEY not set on server' });

        // Try these in order; first one that returns a reply wins.
        const MODELS = [
            'openai/gpt-oss-120b',
            'qwen/qwen3.6-27b',
            'meta-llama/llama-4-scout-17b-16e-instruct',
            'llama-3.1-8b-instant',
            'llama-3.3-70b-versatile'
        ];
        const payload = (model) => ({
            model,
            messages: [
                { role: 'system', content: 'You are a helpful, friendly assistant inside a WhatsApp-style app. Be concise and warm.' },
                ...messages
            ],
            temperature: 0.7,
            max_tokens: 600
        });

        let lastErr = 'No model responded';
        for (const model of MODELS) {
            try {
                const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + KEY },
                    body: JSON.stringify(payload(model))
                });
                const data = await r.json();
                const reply = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
                if (reply) return res.json({ reply, model });
                lastErr = (data && data.error && data.error.message) || ('model ' + model + ' empty');
            } catch (e) { lastErr = e.message; }
        }
        res.status(500).json({ error: lastErr });
    } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/whatsapp-status', (req, res) => {
    res.json({ ready: isWhatsAppReady() });
});
app.get('/api/whatsapp-qr', (req, res) => {
    res.json({ ready: isWhatsAppReady(), qr: getBaileysQr() });
});

// Fetch Real WhatsApp Contacts
// Baileys real WhatsApp contacts (used when phone-contacts API is unavailable, e.g. desktop)
app.get('/api/contacts/baileys', async (req, res) => {
    try {
        const list = await WaContact.find().sort({ name: 1 }).lean();
        res.json(list.map(c => ({
            _id: 'wa_' + c.jid,
            identifier: c.jid.split('@')[0],
            name: c.name || c.notify || c.jid.split('@')[0],
            avatarUrl: null, avatarVideo: null, isBaileys: true
        })));
    } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/whatsapp-contacts', async (req, res) => {
    try {
        const contacts = await WaContact.find().sort({ name: 1 });
        res.json(contacts);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});
// Get last message timestamp for each room
app.get('/api/messages/last-timestamps', async (req, res) => {
    try {
        const rooms = await Message.aggregate([
            { $group: { _id: '$roomId', lastAt: { $max: '$createdAt' } } }
        ]);
        const out = {};
        rooms.forEach(r => { out[r._id] = r.lastAt; });
        res.json(out);
    } catch (e) { res.status(500).json({ error: e.message }); }
});
// ---------- PRIVACY: Only return users whose phone/email is in requester's contacts ----------
app.post('/api/users/match-contacts', async (req, res) => {
    try {
        const { phones, emails } = req.body;
        const phonesList = Array.isArray(phones) ? phones : [];
        const emailsList = Array.isArray(emails) ? emails : [];
        if (phonesList.length === 0 && emailsList.length === 0) {
            return res.json([]);
        }
        const normalizedPhones = phonesList.map(p => String(p).replace(/\D/g, '')).filter(p => p.length >= 8);
        const normalizedEmails = emailsList.map(e => String(e).toLowerCase().trim()).filter(Boolean);

        const query = { $or: [] };
        if (normalizedPhones.length) query.$or.push({ identifier: { $in: normalizedPhones } });
        if (normalizedEmails.length) query.$or.push({ identifier: { $in: normalizedEmails } });
        if (normalizedPhones.length) {
            const rx = normalizedPhones.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
            query.$or.push({ identifier: { $regex: '(' + rx + ')$' } });
        }
        const appUsers = await User.find(query, { password: 0 }).sort({ name: 1 }).lean();

        let baileysToAdd = [];
        if (normalizedPhones.length) {
            const rx2 = normalizedPhones.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
            const baileysContacts = await WaContact.find({ jid: { $regex: '(' + rx2 + ')@s\\.whatsapp\\.net$' } }).lean();
            const registered = new Set(appUsers.map(u => String(u.identifier).replace(/\D/g, '')));
            baileysToAdd = baileysContacts
                .filter(c => !registered.has(c.jid.split('@')[0].replace(/\D/g, '')))
                .map(c => ({
                    _id: 'wa_' + c.jid,
                    identifier: c.jid.split('@')[0],
                    name: c.name || c.notify || c.jid.split('@')[0],
                    avatarUrl: null,
                    avatarVideo: null,
                    isBaileys: true
                }));
        }

        res.json([...appUsers, ...baileysToAdd]);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});
app.get('/api/users', async (req, res) => {
    try {
        const list = await User.find({}, { password: 0 }).sort({ name: 1 }).lean();
        const allPrefs = await UserPrefs.find({ userId: { $in: list.map(u => String(u._id)) } }).lean();
        const prefsMap = {};
        allPrefs.forEach(p => { prefsMap[p.userId] = p; });

        const out = list.map(u => {
            const p = prefsMap[String(u._id)] || {};
            const privacy = p.privacy || {};
            const hideLastSeen   = privacy.lastSeen === 'nobody';
            const hidePhoto      = privacy.profilePhoto === 'nobody';
            const hideAbout      = privacy.about === 'nobody';
                        return {
                _id: u._id,
                identifier: u.identifier,
                name: u.name,
                avatarUrl: hidePhoto ? null : u.avatarUrl,
                avatarVideo: hidePhoto ? null : u.avatarVideo,   // 👈 ADD THIS LINE
                about:     hideAbout ? null : (u.about || null),
                lastSeen:  hideLastSeen ? null : u.lastSeen,
                hideLastSeen,
                hidePhoto,
                hideAbout
            };
        });
        res.json(out);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Update Profile (Name & About)
app.post('/api/update-profile', async (req, res) => {
    try {
        const { userId, name, about } = req.body;
        if (!userId || !name) return res.status(400).json({ error: 'Missing fields' });
        
        const updatedUser = await User.findByIdAndUpdate(
            userId, 
            { name: name, about: about }, 
            { new: true }
        );
        
        if (!updatedUser) return res.status(404).json({ error: 'User not found' });
        io.emit('userAvatarUpdated'); // Tell other clients to refresh contacts
        res.json(updatedUser);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});
// ---------- AVATAR UPLOAD ----------
app.post('/api/avatar', upload.single('avatar'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        const { userId } = req.body;
        const url = `/uploads/${req.file.filename}`;
        
        const update = {};
        // Check if the uploaded file is a video
        if (req.file.mimetype.startsWith('video/')) {
            update.avatarVideo = url;
            update.avatarUrl = null; // Remove image if video is set
        } else {
            update.avatarUrl = url;
            update.avatarVideo = null; // Remove video if image is set
        }
        
        await User.findByIdAndUpdate(userId, update);
        io.emit('userAvatarUpdated', { userId, ...update });
        res.json(update);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ---------- CALL ROUTES ----------
app.post('/api/calls', async (req, res) => {
    try {
        const { callerId, callerName, receiverId, receiverName, type, direction } = req.body;
        const call = await Call.create({ callerId, callerName, receiverId, receiverName, type, direction });
        io.emit('newCallLogged', { receiverId, callerId });
        res.json(call);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Insert a call-log message into the chat thread (so it shows like WhatsApp)
app.post('/api/calls/log-to-chat', async (req, res) => {
    try {
        const { roomId, callerId, callerName, receiverId, receiverName, type, direction, duration, missed } = req.body;
        if (!roomId) return res.status(400).json({ error: 'No roomId' });

        // Build the display text
        let text = '';
        const icon = type === 'video' ? '📹' : '📞';
        if (missed) text = `${icon} Missed ${type === 'video' ? 'video' : 'voice'} call`;
        else if (direction === 'outgoing') text = `${icon} Outgoing ${type === 'video' ? 'video' : 'voice'} call${duration ? ' · ' + formatDuration(duration) : ''}`;
        else text = `${icon} Incoming ${type === 'video' ? 'video' : 'voice'} call${duration ? ' · ' + formatDuration(duration) : ''}`;

        const msg = await Message.create({
            roomId,
            sender: 'system',
            senderName: 'System',
            text,
            mediaType: 'call_log',
            callType: type,
            callDirection: direction,
            callDuration: duration || 0,
            callMissed: !!missed,
            system: true,
            read: true
        });
        io.to(roomId).emit('newMessage', msg);
        res.json({ ok: true, msg });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

function formatDuration(sec) {
    sec = Math.floor(sec || 0);
    const m = Math.floor(sec / 60), s = sec % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

app.get('/api/calls/:userId', async (req, res) => {
    try {
        const uid = req.params.userId;
        const list = await Call.find({
            $or: [{ callerId: uid }, { receiverId: uid }]
        }).sort({ createdAt: -1 }).limit(100);
        res.json(list);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Post a system message to a group room (e.g. "X added Y")
async function postSystemMessage(groupId, text) {
  try {
    const msg = await Message.create({
      roomId: groupId,
      sender: 'system',
      senderName: 'System',
      text,
      system: true,
      read: true
    });
    io.to(groupId).emit('newMessage', msg);
    return msg;
  } catch (e) { console.warn('system message failed', e); }
}
app.post('/api/groups', async (req, res) => {
  try {
    const { name, members, createdBy } = req.body;
    if (!name || !createdBy) return res.status(400).json({ error: 'Missing fields' });
    const gid = 'group_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const g = await Group.create({
      groupId: gid,
      name,
      members: [createdBy, ...(members || [])],
      admins:  [createdBy],
      createdBy
    });
    io.emit('groupCreated', { groupId: gid, name, members: g.members, admins: g.admins });

    // System message — inside the route, before res.json
    const creator = await User.findById(createdBy).catch(() => null);
    await postSystemMessage(
      gid,
      (creator ? creator.name : 'Someone') + ' created this group'
    );

    res.json(g);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/groups/:userId', async (req, res) => {
  try { 
      const list = await Group.find({ members: req.params.userId }); 
      res.json(list); 
  } catch (e) { 
      res.status(500).json({ error: e.message }); 
  }
});
app.get('/api/groups/info/:groupId', async (req, res) => {
  try { const g = await Group.findOne({ groupId: req.params.groupId }); res.json(g || {}); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Promote or demote a group member
app.post('/api/groups/setRole', async (req, res) => {
  try {
    const { groupId, userId, role, requesterId } = req.body;
    const g = await Group.findOne({ groupId });
    if (!g) return res.status(404).json({ error: 'Group not found' });
    const isAdmin = g.admins.includes(requesterId);
    if (!isAdmin) return res.status(403).json({ error: 'Admins only' });

    if (role === 'admin') {
      await Group.updateOne({ groupId }, { $addToSet: { admins: userId } });
    } else {
      await Group.updateOne({ groupId }, { $pull: { admins: userId } });
    }
    io.emit('groupUpdated', { groupId });
        const actor = await User.findById(requesterId).catch(() => null);
    const target = await User.findById(userId).catch(() => null);
    await postSystemMessage(
      groupId,
      (actor ? actor.name : 'Someone') + (role === 'admin' ? ' made ' : ' removed ') +
      (target ? target.name : 'a member') + (role === 'admin' ? ' an admin' : ' as admin')
    );
res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/groups/addMember', async (req, res) => {
  try {
    const { groupId, userId, requesterId } = req.body;
    const g = await Group.findOne({ groupId });
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!g.admins.includes(requesterId)) return res.status(403).json({ error: 'Only admins can add members' });
    await Group.updateOne({ groupId }, { $addToSet: { members: userId } });
    io.emit('groupUpdated', { groupId });
        const adder = await User.findById(requesterId).catch(() => null);
    const added = await User.findById(userId).catch(() => null);
    await postSystemMessage(
      groupId,
      (adder ? adder.name : 'Someone') + ' added ' + (added ? added.name : 'a member')
    );
res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/groups/removeMember', async (req, res) => {
  try {
    const { groupId, userId, requesterId } = req.body;
    const g = await Group.findOne({ groupId });
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!g.admins.includes(requesterId)) return res.status(403).json({ error: 'Only admins can remove members' });
    await Group.updateOne({ groupId }, { $pull: { members: userId, admins: userId } });
    io.emit('groupUpdated', { groupId });
        const remover = await User.findById(requesterId).catch(() => null);
    const removed = await User.findById(userId).catch(() => null);
    await postSystemMessage(
      groupId,
      (remover ? remover.name : 'Someone') + ' removed ' + (removed ? removed.name : 'a member')
    );
res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/groups/leave', async (req, res) => {
  try {
    const { groupId, userId } = req.body;
    const g = await Group.findOne({ groupId });
    if (!g) return res.status(404).json({ error: 'Group not found' });
    await Group.updateOne({ groupId }, { $pull: { members: userId, admins: userId } });
    const updated = await Group.findOne({ groupId });
    if (updated && updated.members.length > 0 && updated.admins.length === 0) {
      await Group.updateOne({ groupId }, { $set: { admins: [updated.members[0]] } });
    }
    io.emit('groupUpdated', { groupId });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/groups/rename', async (req, res) => {
  try {
    const { groupId, name, requesterId } = req.body;
    const g = await Group.findOne({ groupId });
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!g.admins.includes(requesterId)) return res.status(403).json({ error: 'Only admins can rename' });
    await Group.updateOne({ groupId }, { $set: { name } });
    io.emit('groupUpdated', { groupId });
        const renamer = await User.findById(requesterId).catch(() => null);
    await postSystemMessage(
      groupId,
      (renamer ? renamer.name : 'Someone') + ' changed the subject to "' + name + '"'
    );
res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/groups/setIcon', async (req, res) => {
  try {
    const { groupId, iconUrl, requesterId } = req.body;
    const g = await Group.findOne({ groupId });
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!g.admins.includes(requesterId)) return res.status(403).json({ error: 'Only admins can change icon' });
    await Group.updateOne({ groupId }, { $set: { icon: iconUrl } });
    io.emit('groupUpdated', { groupId });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Match users by phone contacts (privacy-safe)
// Set group description
app.post('/api/groups/setDescription', async (req, res) => {
  try {
    const { groupId, description, requesterId } = req.body;
    const g = await Group.findOne({ groupId });
    if (!g) return res.status(404).json({ error: 'Not found' });
    if (!g.admins.includes(requesterId)) return res.status(403).json({ error: 'Admins only' });
    await Group.updateOne({ groupId }, { $set: { description: String(description).slice(0, 200) } });
    io.emit('groupUpdated', { groupId });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- QR LOGIN ----------
const qrSessionSchema = new mongoose.Schema({
    sessionId: { type: String, required: true, unique: true },
    createdAt: { type: Date, default: Date.now, expires: 120 }
});
const QrSession = mongoose.model('QrSession', qrSessionSchema);

app.post('/api/qr/generate', async (req, res) => {
    try {
        const sessionId = crypto.randomBytes(32).toString('hex');
        await QrSession.create({ sessionId });
        res.json({ sessionId });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/qr/scan', async (req, res) => {
    try {
        const { sessionId, userId } = req.body;
        const session = await QrSession.findOne({ sessionId });
        if (!session) return res.status(400).json({ error: 'Invalid or expired QR code' });
        const user = await User.findById(userId);
        if (!user) return res.status(400).json({ error: 'User not found' });
        const token = jwt.sign({ id: user._id, name: user.name, identifier: user.identifier }, JWT_SECRET, { expiresIn: '30d' });
        io.to(sessionId).emit('qr-login-success', {
            id: user._id, name: user.name, identifier: user.identifier,
            avatarUrl: user.avatarUrl, token
        });
        await QrSession.deleteOne({ sessionId });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------- SOCKET.IO ----------
const onlineUsers = new Map();

async function broadcastOnline() {
    const uniqueUserIds = [...new Set(onlineUsers.values())];
    try {
        const hidden = await UserPrefs.find({
            userId: { $in: uniqueUserIds },
            'privacy.lastSeen': 'nobody'
        }).select('userId').lean();
        const hiddenSet = new Set(hidden.map(p => p.userId));
        io.emit('onlineUsers', uniqueUserIds.filter(id => !hiddenSet.has(id)));
    } catch(e) {
        io.emit('onlineUsers', uniqueUserIds);
    }
}

// Check for scheduled messages every 30 seconds
setInterval(async () => {
    try {
        const now = new Date();
        const pendingMsgs = await Message.find({ scheduledAt: { $lte: now }, sent: false });
        for (let msg of pendingMsgs) {
            io.to(msg.roomId).emit('newMessage', msg); // Send to chat room
            msg.sent = true;
            await msg.save();
            console.log('⏰ Sent scheduled message to', msg.roomId);
        }
    } catch(e) {}
}, 30000);
io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('userOnline', (userId) => {
        onlineUsers.set(socket.id, userId);
        broadcastOnline();
    });

    socket.on('join-qr-session', (sessionId) => {
        socket.join(sessionId);
        console.log(`Desktop waiting for QR session: ${sessionId}`);
    });

        socket.on('joinRoom', (roomId) => {
        socket.join(roomId);
        // Send the new user's socket ID to everyone else in the room
        socket.to(roomId).emit('userJoined', { peerId: socket.id }); 
    });

        socket.on('offer', (d) => socket.to(d.roomId).emit('offer', { ...d, senderId: socket.id }));
    socket.on('callType', (d) => socket.to(d.roomId).emit('callType', d));
    socket.on('answer', (d) => socket.to(d.roomId).emit('answer', { ...d, senderId: socket.id }));
    socket.on('iceCandidate', (d) => socket.to(d.roomId).emit('iceCandidate', { ...d, senderId: socket.id }));
    socket.on('endCall', (d) => socket.to(d.roomId).emit('endCall'));

    socket.on('typing', (data) => {
        socket.to(data.roomId).emit('typing', { from: data.senderName });
    });

       socket.on('sendMessage', async (data) => {
        try {
                const msg = await Message.create({
        roomId: data.roomId,
        sender: data.sender,
        senderName: data.senderName,
        text: data.text,
        mediaUrl: data.mediaUrl,
        mediaType: data.mediaType,
        replyTo: data.replyTo,
        scheduledAt: data.scheduledAt || new Date(),
        sent: !data.scheduledAt // If scheduled, sent = false
    });
    if (!data.scheduledAt) {
        io.to(data.roomId).emit('newMessage', msg); // Send now
    }

            // ---- PUSH if recipient(s) offline ----
            try {
                // roomId format: "userA_userB" — split to find recipient
                const parts = String(data.roomId).split('_');
                const recipientId = parts.find(p => p !== data.sender);
                if (recipientId){
                    const stillOnline = [...onlineUsers.values()].includes(recipientId);
                    if (!stillOnline){
                        const recipient = await User.findById(recipientId).select('fcmToken name');
                        if (recipient && recipient.fcmToken){
                            await getMessaging().send({
    token: recipient.fcmToken,
    notification: {
        title: data.senderName || 'New message',
        body:  data.text || (data.mediaType ? '(' + data.mediaType + ')' : 'New message')
    },
    data: { roomId: String(data.roomId), senderId: String(data.sender) }
});
                        }
                    }
                }
            } catch (pushErr){ console.warn('FCM send failed:', pushErr.message); }
        } catch (err) {
            console.error('Message save error:', err);
        }
    });

    socket.on('joinChat', (roomId) => {
        socket.join(roomId);
        console.log(`${socket.id} joined chat ${roomId}`);
    });

    socket.on('disconnect', async () => {
        console.log('User disconnected:', socket.id);
        const userId = onlineUsers.get(socket.id);
        if (userId) {
            onlineUsers.delete(socket.id);
            const stillOnline = [...onlineUsers.values()].includes(userId);
            if (!stillOnline) {
                try { await User.findByIdAndUpdate(userId, { lastSeen: new Date() }); } catch (e) {}
            }
            broadcastOnline();
        }
    });
});

// ---------- AUTO-CLEANUP: delete old uploads + old sent messages, keep scheduled ----------
const UPLOADS_DIR = path.join(__dirname, 'public', 'uploads');
const RETENTION_DAYS = 3; // 👈 change to 2 or 7 as you like
const DAY = 24 * 60 * 60 * 1000;

async function cleanupOldMedia() {
    const cutoff = Date.now() - RETENTION_DAYS * DAY;
    // 1) Delete uploaded files older than cutoff (by file mtime)
    try {
        const files = fs.readdirSync(UPLOADS_DIR);
        for (const f of files) {
            const fp = path.join(UPLOADS_DIR, f);
            try {
                const st = fs.statSync(fp);
                if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(fp);
            } catch (e) {}
        }
    } catch (e) { console.warn('cleanup scan failed', e.message); }

    // 2) Delete OLD SENT messages + their media refs (never touch scheduled/pending)
    try {
        const oldMsgs = await Message.find({
            createdAt: { $lt: new Date(cutoff) },
            sent: true,                       // 👈 scheduled (sent:false) are NEVER deleted
            $or: [{ scheduledAt: null }, { scheduledAt: { $lt: new Date() } }]
        });
        for (const m of oldMsgs) {
            if (m.mediaUrl && m.mediaUrl.startsWith('/uploads/')) {
                const fp = path.join(__dirname, 'public', m.mediaUrl);
                try { fs.unlinkSync(fp); } catch (e) {}
            }
        }
        await Message.deleteMany({
            createdAt: { $lt: new Date(cutoff) },
            sent: true,
            $or: [{ scheduledAt: null }, { scheduledAt: { $lt: new Date() } }]
        });
        console.log(`🧹 Cleanup done: removed ${oldMsgs.length} old sent messages + expired files`);
    } catch (e) { console.warn('cleanup msgs failed', e.message); }
}

// Run once on boot, then every 6 hours
cleanupOldMedia();
setInterval(cleanupOldMedia, 6 * 60 * 60 * 1000);
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));