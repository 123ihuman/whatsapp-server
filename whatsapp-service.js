const { default: makeWASocket, DisconnectReason } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const EventEmitter = require('events');
const mongoose = require('mongoose');
const baileysEmitter = new EventEmitter();

let sock = null;
let isReady = false;
let lastQr = null;          // 👈 latest QR string for the app
let started = false;

// ---- Mongo-backed auth store (survives every restart) ----
const authSchema = new mongoose.Schema({
    key:   { type: String, unique: true },
    value: { type: mongoose.Schema.Types.Mixed }
});
const BaileysAuth = mongoose.model('BaileysAuth', authSchema);

const mongoAuthState = {
    creds: {
        get:    async () => { const d = await BaileysAuth.findOne({ key: 'creds' }); return d ? d.value : null; },
        set:    async (v) => { await BaileysAuth.updateOne({ key: 'creds' }, { value: v }, { upsert: true }); },
        remove: async () => { await BaileysAuth.deleteOne({ key: 'creds' }); }
    },
    keys: {
        get:    async () => {
            const docs = await BaileysAuth.find({ key: /^app-state-session/ });
            const out = {}; docs.forEach(d => out[d.key] = d.value); return out;
        },
        set:    async (v) => { for (const k in v) await BaileysAuth.updateOne({ key: k }, { value: v[k] }, { upsert: true }); },
        remove: async (k) => { await BaileysAuth.deleteOne({ key: k }); }
    }
};

async function connectToWhatsApp() {
    sock = makeWASocket({
        auth: mongoAuthState,
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        syncFullHistory: true
    });

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) { lastQr = qr; baileysEmitter.emit('qr', qr); }   // 👈 publish QR to app
        if (connection === 'open') { isReady = true; lastQr = null; console.log('✅ Baileys connected (Mongo session)'); }

        if (connection === 'close') {
            isReady = false;
            const code = (lastDisconnect?.error instanceof Boom) ? lastDisconnect.error.output?.statusCode : undefined;
            const shouldReconnect = code !== DisconnectReason.loggedOut;
            console.log('Baileys closed. code:', code, 'reconnect?', shouldReconnect);
            if (shouldReconnect) setTimeout(connectToWhatsApp, 3000);
            else { lastQr = null; baileysEmitter.emit('loggedout'); }
        }
    });

    sock.ev.on('creds.update', async () => {
        // Baileys calls auth.creds.set / keys.set internally; nothing extra needed.
    });

    // ---- your existing sync handlers (unchanged) ----
    sock.ev.on('messaging-history.set', ({ messages }) => baileysEmitter.emit('sync-history', { messages }));
    sock.ev.on('groups.upsert',   (g) => baileysEmitter.emit('sync-groups', g));
    sock.ev.on('call',           (c) => baileysEmitter.emit('sync-calls', c));
    sock.ev.on('contacts.upsert', (c) => baileysEmitter.emit('contacts.upsert', c));
    sock.ev.on('contacts.update', (u) => baileysEmitter.emit('contacts.update', u));
    sock.ev.on('messages.update', (updates) => {
        for (let u of updates) if (u.update.message === null) baileysEmitter.emit('msg-revoked', u.key);
    });
    sock.ev.on('messages.upsert', (m) => {
        const msg = m.messages[0];
        if (msg.key.remoteJid === 'status@broadcast' && !msg.key.fromMe) baileysEmitter.emit('waStatus', msg);
    });
}

async function sendWhatsAppMessage(phone, text) {
    if (!sock || !isReady) return { ok: false, error: 'WhatsApp not connected' };
    try {
        const jid = String(phone).replace(/\D/g, '') + '@s.whatsapp.net';
        await sock.sendMessage(jid, { text });
        return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
}
async function reactToStatus(statusKey, emoji) {
    if (!sock || !isReady) return { ok: false, error: 'WhatsApp not connected' };
    try { await sock.sendMessage('status@broadcast', { react: { text: emoji, key: statusKey } }); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
}
function isWhatsAppReady() { return isReady; }
function getBaileysQr()    { return lastQr; }

// 👇 only start AFTER Mongo is connected (called from server.js)
function startBaileys() { if (started) return; started = true; connectToWhatsApp(); }

module.exports = { startBaileys, sendWhatsAppMessage, reactToStatus, isWhatsAppReady, getBaileysQr, baileysEmitter };