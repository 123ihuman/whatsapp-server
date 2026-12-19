const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const qrcode = require('qrcode-terminal');
const EventEmitter = require('events');
const baileysEmitter = new EventEmitter();

let sock = null;
let isReady = false;

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('baileys_auth_info');

    sock = makeWASocket({
        auth: state,
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        syncFullHistory: true
    });

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('\n📱 SCAN THIS QR WITH WHATSAPP ON YOUR PHONE:\n');
            qrcode.generate(qr, { small: true });
            console.log('\nWhatsApp → Settings → Linked Devices → Link a Device\n');
        }

        if (connection === 'close') {
            isReady = false;
            const code = (lastDisconnect.error instanceof Boom)?.output?.statusCode;
            const shouldReconnect = code !== DisconnectReason.loggedOut;
            console.log('Baileys closed. Reason code:', code, '— reconnect?', shouldReconnect);
            if (shouldReconnect) connectToWhatsApp();
        } else if (connection === 'open') {
            isReady = true;
            console.log('✅ Baileys WhatsApp connected\n');
        }
    });

    // Sync events
    sock.ev.on('messaging-history.set', ({ messages }) => baileysEmitter.emit('sync-history', { messages }));
    sock.ev.on('groups.upsert', (g) => baileysEmitter.emit('sync-groups', g));
    sock.ev.on('call', (c) => baileysEmitter.emit('sync-calls', c));
    sock.ev.on('contacts.upsert', (c) => baileysEmitter.emit('contacts.upsert', c));
    sock.ev.on('contacts.update', (u) => baileysEmitter.emit('contacts.update', u));
    sock.ev.on('messages.update', (updates) => {
        for (let u of updates) if (u.update.message === null) baileysEmitter.emit('msg-revoked', u.key);
    });
    sock.ev.on('messages.upsert', (m) => {
        const msg = m.messages[0];
        if (msg.key.remoteJid === 'status@broadcast' && !msg.key.fromMe) baileysEmitter.emit('waStatus', msg);
    });
    sock.ev.on('creds.update', saveCreds);
}

async function sendWhatsAppMessage(phone, text) {
    if (!sock || !isReady) return { ok: false, error: 'WhatsApp not connected' };
    try {
        const jid = String(phone).replace(/\D/g, '') + '@s.whatsapp.net';
        await sock.sendMessage(jid, { text });
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

async function reactToStatus(statusKey, emoji) {
    if (!sock || !isReady) return { ok: false, error: 'WhatsApp not connected' };
    try {
        await sock.sendMessage('status@broadcast', {
            react: { text: emoji, key: statusKey }
        });
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

function isWhatsAppReady() { return isReady; }

connectToWhatsApp();

module.exports = { sendWhatsAppMessage, reactToStatus, isWhatsAppReady, baileysEmitter };