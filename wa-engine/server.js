const express = require('express');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = 3000;

let waStatus = 'DISCONNECTED';
let currentQr = null;
let cachedChats = [];

// Simpan daftar chatId yang sudah dihapus oleh pengguna agar tidak muncul lagi saat di-Sync
const DELETED_FILE = path.join(__dirname, 'deleted_chats.json');
let deletedChatIds = new Set();
try {
    if (fs.existsSync(DELETED_FILE)) {
        const saved = JSON.parse(fs.readFileSync(DELETED_FILE, 'utf8'));
        if (Array.isArray(saved)) deletedChatIds = new Set(saved);
    }
} catch (e) {}

function saveDeletedChats() {
    try {
        fs.writeFileSync(DELETED_FILE, JSON.stringify([...deletedChatIds]), 'utf8');
    } catch (e) {}
}

// Cari binary chromium di Raspberry Pi
const chromePaths = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
const executablePath = chromePaths.find(p => fs.existsSync(p)) || '/usr/bin/chromium';

const client = new Client({
    authStrategy: new LocalAuth({
        dataPath: './.wwebjs_auth'
    }),
    puppeteer: {
        executablePath: executablePath,
        headless: true,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu'
        ]
    }
});

client.on('qr', async (qr) => {
    try {
        currentQr = await qrcode.toDataURL(qr);
        waStatus = 'QR_READY';
        console.log('QR Code Ready');
    } catch (err) {
        console.error('QR Generate Error:', err);
    }
});

client.on('authenticated', () => {
    console.log('WhatsApp Authenticated!');
});

client.on('ready', () => {
    waStatus = 'CONNECTED';
    currentQr = null;
    console.log('WhatsApp Connected!');
    console.log('Catatan: Sinkronisasi chat awal dilewati secara aman.');
});

client.on('disconnected', (reason) => {
    console.log('WhatsApp Disconnected:', reason);
    waStatus = 'DISCONNECTED';
    currentQr = null;
    client.initialize().catch(err => console.error('Re-init error:', err));
});

// Update cache ketika ada pesan masuk/keluar baru
client.on('message_create', async (msg) => {
    try {
        const chatId = msg.fromMe ? msg.to : msg.from;
        if (!chatId || chatId === 'status@broadcast' || chatId.includes('@g.us') || chatId === '0@c.us') return;

        // Jika ada pesan baru masuk/keluar pada chat yang pernah dihapus, buka kembali dari daftar terhapus
        if (deletedChatIds.has(chatId)) {
            deletedChatIds.delete(chatId);
            saveDeletedChats();
        }

        const idx = cachedChats.findIndex(c => c.id === chatId);
        let name = chatId.split('@')[0];
        try {
            const contact = await msg.getContact();
            if (contact && (contact.name || contact.pushname || contact.number)) {
                name = contact.name || contact.pushname || contact.number;
            }
        } catch (e) {}

        const item = {
            id: chatId,
            name: idx !== -1 ? cachedChats[idx].name : name,
            lastMessage: msg.body || '',
            timestamp: msg.timestamp || Math.floor(Date.now() / 1000),
            unreadCount: msg.fromMe ? 0 : ((idx !== -1 ? cachedChats[idx].unreadCount : 0) + 1)
        };
        if (idx !== -1) cachedChats.splice(idx, 1);
        cachedChats.unshift(item);
    } catch (err) {}
});

// 1. Cek Status & QR
const handleStatus = (req, res) => {
    const connected = waStatus === 'CONNECTED';
    const phone = (client.info && client.info.wid && client.info.wid.user) ? client.info.wid.user : null;
    res.json({
        status: waStatus,
        connected: connected,
        phone: phone,
        qr: currentQr
    });
};
app.get('/api/status', handleStatus);
app.get('/status', handleStatus);

// 2. Ambil Daftar Chat
app.get('/api/chats', async (req, res) => {
    if (waStatus !== 'CONNECTED') {
        return res.json([]);
    }
    res.json(cachedChats.filter(c => !deletedChatIds.has(c.id)));
});

// 3. Sinkronisasi Kontak & Chat WA (Safe Mode - Hanya chat aktif yang belum dihapus)
app.post('/api/sync', async (req, res) => {
    if (waStatus !== 'CONNECTED') {
        return res.status(400).json({ success: false, error: 'WhatsApp belum terhubung. Silakan scan QR terlebih dahulu.' });
    }
    try {
        let chats = [];
        try {
            const rawChats = await client.getChats();
            chats = rawChats
                .filter(c => {
                    if (!c || c.isGroup || !c.id) return false;
                    const id = c.id._serialized;
                    if (id === 'status@broadcast' || id === '0@c.us') return false;
                    // Jangan tampilkan chat yang sudah dihapus di WA pusat (tidak punya lastMessage & timestamp kosong)
                    const hasLastMsg = Boolean(c.lastMessage && (c.lastMessage.body || c.lastMessage.type));
                    const hasTimestamp = Boolean(c.timestamp && c.timestamp > 0);
                    return hasLastMsg || hasTimestamp;
                })
                .slice(0, 40)
                .map(c => ({
                    id: c.id._serialized,
                    name: c.name || c.id.user,
                    lastMessage: c.lastMessage ? (c.lastMessage.body || '') : '',
                    timestamp: c.timestamp || Math.floor(Date.now() / 1000),
                    unreadCount: c.unreadCount || 0
                }))
                .filter(c => c.lastMessage !== '' && !deletedChatIds.has(c.id));
        } catch (err) {
            console.error('Metode standard getChats gagal, mencoba metode alternative...');
            const rawAlt = await client.pupPage.evaluate(() => {
                const models = (window.Store && window.Store.Chat && window.Store.Chat.getModelsArray)
                    ? window.Store.Chat.getModelsArray()
                    : [];
                return models
                    .filter(c => {
                        if (!c || c.isGroup || !c.id) return false;
                        const id = c.id._serialized;
                        if (id === 'status@broadcast' || id === '0@c.us') return false;
                        // Hanya ambil obrolan yang benar-benar masih punya riwayat pesan aktif di WA
                        const lastMsg = (c.msgs && c.msgs.length > 0) ? c.msgs.last() : null;
                        const hasBody = Boolean(lastMsg && (lastMsg.body || lastMsg.type));
                        return hasBody && Boolean(c.t && c.t > 0);
                    })
                    .slice(0, 40)
                    .map(c => {
                        const lastMsg = (c.msgs && c.msgs.length > 0) ? c.msgs.last() : null;
                        // Jika ID bertipe @lid dan punya nomor telepon asli di contact, simpan juga
                        return {
                            id: c.id._serialized,
                            name: c.formattedTitle || c.name || c.id.user,
                            lastMessage: lastMsg ? (lastMsg.body || '') : '',
                            timestamp: c.t || Math.floor(Date.now() / 1000),
                            unreadCount: c.unreadCount || 0
                        };
                    });
            });
            chats = (rawAlt || []).filter(c => !deletedChatIds.has(c.id));
        }
        cachedChats = chats;
        res.json({ success: true, message: 'Berhasil menyinkronkan ' + chats.length + ' obrolan aktif!', data: chats });
    } catch (error) {
        console.error('Error Sync Chats:', error);
        res.status(500).json({ success: false, error: 'Gagal menyinkronkan obrolan: ' + error.message });
    }
});

// 4. Ambil Riwayat Pesan
app.get('/api/messages', async (req, res) => {
    const { chatId } = req.query;
    if (!chatId || waStatus !== 'CONNECTED') return res.json([]);
    try {
        const idx = cachedChats.findIndex(c => c.id === chatId);
        if (idx !== -1) cachedChats[idx].unreadCount = 0;

        const chat = await client.getChatById(chatId);
        const messages = await chat.fetchMessages({ limit: 30 });
        const formatted = messages.map(m => ({
            id: m.id._serialized,
            body: m.body,
            fromMe: m.fromMe,
            timestamp: m.timestamp
        })).reverse();
        res.json(formatted);
    } catch (error) {
        res.json([]);
    }
});

// Helper: Resolve target chatId (mendukung @lid, @c.us, maupun nomor HP biasa)
async function resolveSendTarget(number, rawChatId) {
    // 1. Jika ada rawChatId dengan @lid atau @c.us
    if (rawChatId && typeof rawChatId === 'string') {
        if (rawChatId.endsWith('@lid')) {
            // Coba cari nomor telepon (@c.us) dari contact atau nama chat jika memungkinkan
            try {
                const resolved = await client.pupPage.evaluate((lid) => {
                    try {
                        if (window.Store && window.Store.Contact) {
                            const contact = window.Store.Contact.get(lid);
                            if (contact && contact.phoneNumber && contact.phoneNumber._serialized) {
                                return contact.phoneNumber._serialized;
                            }
                        }
                        if (window.Store && window.Store.LidUtils && window.Store.LidUtils.getPhoneNumber) {
                            const pn = window.Store.LidUtils.getPhoneNumber(lid);
                            if (pn && pn._serialized) return pn._serialized;
                        }
                    } catch (e) {}
                    return null;
                }, rawChatId);
                if (resolved) return resolved;
            } catch (e) {}
            return rawChatId;
        }
        if (rawChatId.endsWith('@c.us') || rawChatId.endsWith('@g.us')) {
            return rawChatId;
        }
    }

    // 2. Format dari nomor telepon standar
    let str = String(number || '').trim();
    if (str.endsWith('@lid') || str.endsWith('@c.us') || str.endsWith('@g.us')) {
        return str;
    }

    let digits = str.replace(/[^0-9]/g, '');
    if (digits.startsWith('0')) {
        digits = '62' + digits.slice(1);
    }

    // Pastikan nomor valid dengan getNumberId jika memungkinkan
    try {
        const numberId = await client.getNumberId(digits);
        if (numberId && numberId._serialized) {
            return numberId._serialized;
        }
    } catch (e) {}

    return digits + '@c.us';
}

// 5. Kirim Pesan (mendukung Pengaduan RS: /api/send + number, dan MedTechLog: /send-message + phone)
const handleSend = async (req, res) => {
    const number = req.body.number || req.body.phone;
    const rawChatId = req.body.chatId;
    const message = req.body.message;
    if (waStatus !== 'CONNECTED') {
        return res.status(400).json({ error: 'WhatsApp belum terhubung (Silakan scan QR Code terlebih dahulu).' });
    }
    if (!number && !rawChatId) {
        return res.status(400).json({ error: 'Nomor tujuan tidak boleh kosong.' });
    }
    if (!message) {
        return res.status(400).json({ error: 'Pesan tidak boleh kosong.' });
    }

    try {
        const targetId = await resolveSendTarget(number, rawChatId);

        try {
            // Percobaan 1: Kirim langsung ke targetId (sendSeen: false mencegah crash di WA Web terbaru)
            await client.sendMessage(targetId, message, { sendSeen: false });
        } catch (err1) {
            // Percobaan 2: Jika targetId adalah @lid dan gagal, coba kirim via objek Chat langsung
            const fallbackId = rawChatId || targetId;
            const chatObj = await client.getChatById(fallbackId);
            await chatObj.sendMessage(message, { sendSeen: false });
        }

        res.json({ success: true });
    } catch (error) {
        console.error('Error Send Message:', error);
        res.status(500).json({ error: error.message });
    }
};

app.post('/api/send', handleSend);
app.post('/api/send-message', handleSend);
app.post('/send-message', handleSend);

// 6. Hapus Chat (Mendukung req.query.chatId maupun req.body.chatId + blacklist deletedChatIds)
app.delete('/api/chats', async (req, res) => {
    const chatId = (req.query && req.query.chatId) || (req.body && req.body.chatId);
    if (!chatId) return res.status(400).json({ success: false, error: 'chatId diperlukan' });
    try {
        deletedChatIds.add(chatId);
        saveDeletedChats();
        cachedChats = cachedChats.filter(c => c.id !== chatId);

        try {
            const chat = await client.getChatById(chatId);
            await chat.delete();
        } catch (e) {
            // Coba hapus juga dari Store.Chat di browser Puppeteer agar bersih dari memori WA Web
            try {
                await client.pupPage.evaluate((id) => {
                    if (window.Store && window.Store.Chat) {
                        const c = window.Store.Chat.get(id);
                        if (c && window.Store.Chat.remove) window.Store.Chat.remove(c);
                    }
                }, chatId);
            } catch (e2) {}
        }
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// 7. Reset / Logout Sesi WA untuk Scan Ulang
app.post('/api/logout', async (req, res) => {
    try {
        waStatus = 'DISCONNECTED';
        currentQr = null;
        cachedChats = [];
        try { await client.logout(); } catch (e) {}
        try { await client.destroy(); } catch (e) {}
        fs.rmSync('./.wwebjs_auth', { recursive: true, force: true });
        client.initialize();
        res.json({ success: true, message: 'Sesi WhatsApp direset. Menyiapkan QR Code baru...' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

client.initialize().catch(err => console.error('Failed to initialize WA Client:', err));

app.listen(PORT, () => {
    console.log('WA Gateway berjalan di Port ' + PORT);
});