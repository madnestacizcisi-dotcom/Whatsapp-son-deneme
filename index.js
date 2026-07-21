'use strict';

// Global Crypto Tanımı (Node.js/Baileys Web Crypto Uyumluluğu)
if (!global.crypto) {
  global.crypto = require('crypto').webcrypto || require('crypto');
}

const express = require('express');
const qrcode  = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');
const Pino = require('pino');

const app  = express();
const PORT = process.env.PORT || 3000;
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ========== DURUM DEĞİŞKENLERİ ==========
let sock               = null;
let isReady            = false;
let qrCodeData         = null;
let spamInterval       = null;
let spamActive         = false;
let spamSpeed          = 3000;
let targetChatId       = null;
let messageList        = [];
let currentMessageIndex = 0;
let sentCount          = 0;

let reconnectDelay = 5000;
let isConnecting   = false;
const MAX_DELAY    = 60000;

const FALLBACK_VERSION = [2, 3000, 1023411963];

function scheduleReconnect() {
  if (isConnecting) return;
  console.log(`🔄 Yeniden bağlanılıyor... (${reconnectDelay / 1000}s sonra)`);
  setTimeout(() => connectToWhatsApp(), reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, MAX_DELAY);
}

// ========== WHATSAPP BAĞLANTISI ==========
async function connectToWhatsApp() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState('session');

    let version = FALLBACK_VERSION;
    try {
      const result = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000)),
      ]);
      version = result.version;
      console.log('📦 WA versiyon alındı:', version.join('.'));
    } catch (e) {
      console.warn('⚠️ Versiyon alınamadı, fallback kullanılıyor:', FALLBACK_VERSION.join('.'));
    }

    const logger = Pino({ level: 'silent' });

    sock = makeWASocket({
      version,
      logger,
      auth: {
        creds: state.creds,
        keys:  makeCacheableSignalKeyStore(state.keys, logger),
      },
      browser:                      ['Ubuntu', 'Chrome', '120.0.0'],
      syncFullHistory:              false,
      markOnlineOnConnect:          false,
      connectTimeoutMs:             60000,
      defaultQueryTimeoutMs:        60000,
      keepAliveIntervalMs:          25000,
      retryRequestDelayMs:          2000,
      maxMsgRetryCount:             3,
      generateHighQualityLinkPreview: false,
      getMessage: async () => ({ conversation: '' }),
      patchMessageBeforeSending: (msg) => {
        if (msg.buttonsMessage || msg.templateMessage || msg.listMessage) {
          return {
            viewOnceMessage: {
              message: {
                messageContextInfo: {
                  deviceListMetadataVersion: 2,
                  deviceListMetadata: {},
                },
                ...msg,
              },
            },
          };
        }
        return msg;
      },
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      // QR Geldiğinde Anında Data URL'e Dönüştür
      if (qr) {
        try {
          qrCodeData = await qrcode.toDataURL(qr, { width: 300, margin: 2 });
          isReady    = false;
          console.log('📱 QR KOD YENİLENDİ — Arayüz için hazır!');
        } catch (err) {
          console.error('❌ QR üretilemedi:', err.message);
        }
      }

      if (connection === 'close') {
        isReady      = false;
        isConnecting = false;
        qrCodeData   = null;
        stopSpam();

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason     = lastDisconnect?.error?.message || 'bilinmiyor';
        console.log(`🔌 Bağlantı kapandı | kod: ${statusCode ?? 'undefined'} | sebep: ${reason}`);

        if (statusCode === DisconnectReason.loggedOut) {
          console.log('🚪 Oturum kapatıldı — Oturum sıfırlanıyor.');
          return;
        }

        if (statusCode === DisconnectReason.badSession) {
          console.log('❌ Geçersiz session.');
          return;
        }

        scheduleReconnect();
      }

      if (connection === 'open') {
        isReady        = true;
        isConnecting   = false;
        reconnectDelay = 5000;
        qrCodeData     = null; // Oturum açıldığında QR'ı kaldır
        console.log('✅ WhatsApp Bağlantısı Başarılı!');
      }
    });

    sock.ev.on('creds.update', saveCreds);
    console.log('📱 WhatsApp bağlantı süreci başlatıldı...');

  } catch (error) {
    isConnecting = false;
    console.error('❌ connectToWhatsApp hatası:', error.message);
    scheduleReconnect();
  }
}

// ========== SPAM VE YAZIYOR... EFEKTİ ==========
function startSpam() {
  if (!isReady || !targetChatId || messageList.length === 0) return false;
  if (spamActive) return false;

  spamActive          = true;
  currentMessageIndex = 0;
  sentCount           = 0;

  spamInterval = setInterval(async () => {
    try {
      if (!isReady || !sock) { stopSpam(); return; }

      const msg = messageList[currentMessageIndex];

      // "Yazıyor..." efekti
      try { await sock.sendPresenceUpdate('composing', targetChatId); } catch (_) {}

      const typingMs = Math.max(800, Math.min(msg.length * 50, 3000));
      await new Promise(r => setTimeout(r, typingMs));

      await sock.sendMessage(targetChatId, { text: msg });

      try { await sock.sendPresenceUpdate('paused', targetChatId); } catch (_) {}

      sentCount++;
      console.log(`✅ [${sentCount}] [${currentMessageIndex + 1}/${messageList.length}] ${msg.substring(0, 50)}`);

      currentMessageIndex = (currentMessageIndex + 1) % messageList.length;

    } catch (err) {
      console.error('❌ Gönderim hatası:', err.message);
    }
  }, spamSpeed);

  return true;
}

function stopSpam() {
  if (spamInterval) { clearInterval(spamInterval); spamInterval = null; }
  spamActive          = false;
  currentMessageIndex = 0;
  console.log('⏹️ Spam durduruldu');
}

// ========== ARAYÜZ (HTML / JS) ==========
app.get('/', (_req, res) => res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
  <title>WA Spammer</title>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    *{margin:0;padding:0;box-sizing:border-box}
    body{font-family:Arial,sans-serif;background:#0a0a0a;color:#fff;padding:15px}
    .c{max-width:700px;margin:0 auto;background:#1a1a1a;padding:20px;border-radius:12px}
    h1{text-align:center;color:#25D366;margin-bottom:20px}
    .status{display:flex;align-items:center;gap:12px;background:#222;padding:12px;border-radius:8px;margin-bottom:15px}
    .dot{width:12px;height:12px;border-radius:50%;display:inline-block}
    .on{background:#25D366;box-shadow:0 0 10px #25D366}
    .off{background:#ff4444;box-shadow:0 0 10px #ff4444}
    .qrbox{text-align:center;background:#111;padding:20px;border-radius:8px;margin-bottom:15px;min-height:220px;display:flex;flex-direction:column;align-items:center;justify-content:center}
    .qrbox img{max-width:240px;background:#fff;padding:10px;border-radius:10px;box-shadow: 0 0 15px rgba(255,255,255,0.2)}
    .ctrl{background:#222;padding:15px;border-radius:8px;margin-bottom:15px}
    .ctrl label{display:block;color:#aaa;font-size:13px;margin-bottom:4px}
    .ctrl input,.ctrl textarea{width:100%;padding:8px;border:1px solid #444;border-radius:6px;background:#111;color:#fff;font-size:14px;margin-bottom:10px}
    .btn{padding:10px 20px;border:none;border-radius:6px;font-weight:bold;cursor:pointer;margin:3px}
    .gs{background:#25D366;color:#000}.rs{background:#ff4444;color:#fff}.bs{background:#0066ff;color:#fff}
    .btn:disabled{opacity:.4;cursor:not-allowed}
    .msgbox{background:#111;padding:10px;border-radius:8px;max-height:200px;overflow-y:auto;border:1px solid #333}
    .mi{padding:5px 10px;border-bottom:1px solid #222;font-size:13px}
    .chats{background:#111;padding:10px;border-radius:8px;max-height:150px;overflow-y:auto;margin-bottom:10px;border:1px solid #333}
    .ci{padding:5px 10px;border-bottom:1px solid #222;cursor:pointer}
    .ci:hover{background:#222}
    .cn{color:#25D366}.cid{color:#666;font-size:11px}
    .flex{display:flex;gap:10px;flex-wrap:wrap}
    .tw{display:flex;align-items:center;gap:8px;margin-top:8px}
    .dots{display:flex;gap:4px}.dots span{width:7px;height:7px;border-radius:50%;background:#25D366;animation:b .8s infinite}
    .dots span:nth-child(2){animation-delay:.15s}.dots span:nth-child(3){animation-delay:.3s}
    @keyframes b{0%,80%,100%{transform:scale(1)}40%{transform:scale(1.6)}}
    .prog{color:#25D366;font-size:12px}
    .footer{text-align:center;margin-top:20px;color:#555;font-size:11px}
    .rbtn{background:#444;color:#fff;border:none;padding:8px 16px;border-radius:5px;cursor:pointer;margin-top:10px}
  </style>
</head>
<body>
<div class="c">
  <h1>💬 WA Spammer</h1>

  <div class="status">
    <span class="dot off" id="sd"></span>
    <span><b>Durum:</b> <span id="st">⏳ Bağlanıyor...</span></span>
    <span style="margin-left:auto;font-size:11px;color:#666" id="sd2">QR Bekleniyor</span>
  </div>

  <div class="qrbox" id="qb">
    <div style="color:#888;">⏳ Sunucuya bağlanılıyor, QR kodu bekleniyor...</div>
  </div>

  <div class="ctrl">
    <label>⏱️ Gönderim aralığı (ms)</label>
    <input type="number" id="speed" value="3000" min="500" step="500"/>
    <label>📌 Hedef ID</label>
    <input type="text" id="target" placeholder="905551234567@c.us"/>
    <label>📝 Mesajlar (her satır 1 mesaj — sonsuz döngü)</label>
    <textarea id="msgs" rows="4">Merhaba!
Nasılsın?
Test mesajı</textarea>
    <div class="flex">
      <button class="btn gs" id="bstart" onclick="doStart()" disabled>▶ Başlat</button>
      <button class="btn rs" id="bstop"  onclick="doStop()"  disabled>⏹ Durdur</button>
      <button class="btn bs"             onclick="getChats()">🔄 Sohbetler</button>
    </div>
    <div class="tw" id="tw" style="display:none">
      <div class="dots"><span></span><span></span><span></span></div>
      <span class="prog" id="prog">Gönderiliyor...</span>
    </div>
  </div>

  <div class="chats" id="cl"><div style="color:#666;text-align:center;padding:10px">"Sohbetler"e tıklayın</div></div>

  <div class="ctrl">
    <div style="display:flex;justify-content:space-between;margin-bottom:8px"><span>📜 Log</span></div>
    <div class="msgbox" id="log"><div style="color:#555;text-align:center;padding:15px">Buraya mesajlar gelecek</div></div>
  </div>

  <div class="footer">⚠️ Eğitim amaçlıdır</div>
</div>

<script>
let lc = 0;
function log(m){
  const b = document.getElementById('log');
  if(lc===0) b.innerHTML = '';
  const d = document.createElement('div');
  d.className = 'mi';
  d.textContent = '#' + (++lc) + ' ' + m;
  b.appendChild(d);
  b.scrollTop = b.scrollHeight;
  if(lc>200){ b.removeChild(b.firstChild); lc--; }
}

async function doStart(){
  const speed = parseInt(document.getElementById('speed').value) || 3000;
  const target = document.getElementById('target').value.trim();
  const msgs = document.getElementById('msgs').value.split('\\n').filter(m => m.trim());
  if(!target){ alert('Hedef girin!'); return; }
  if(!msgs.length){ alert('Mesaj girin!'); return; }
  const d = await (await fetch('/api/start', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({speed, target, messages: msgs})
  })).json();
  if(d.success){
    log('🚀 Spam başlatıldı!');
    document.getElementById('bstart').disabled = true;
    document.getElementById('bstop').disabled = false;
    document.getElementById('tw').style.display = 'flex';
  } else alert('Hata: ' + d.error);
}

async function doStop(){
  const d = await (await fetch('/api/stop', {method: 'POST'})).json();
  if(d.success){
    log('⏹️ Durduruldu');
    document.getElementById('bstart').disabled = false;
    document.getElementById('bstop').disabled = true;
    document.getElementById('tw').style.display = 'none';
  }
}

async function getChats(){
  const d = await (await fetch('/api/chats')).json();
  if(d.success && d.chats){
    document.getElementById('cl').innerHTML = d.chats.map(c => 
      '<div class="ci" onclick="sel(\''+c.id+'\')"><span class="cn">'+c.name+'</span> <span class="cid">'+c.id+'</span></div>'
    ).join('');
  } else alert(d.error || 'Sohbetler alınamadı');
}

function sel(id){ document.getElementById('target').value = id; log('📌 Hedef seçildi: ' + id); }
function refreshQR(){ fetch('/api/refreshqr', {method: 'POST'}); log('🔄 QR Yenileniyor...'); }

let currentQrData = '';

// Her 1 saniyede bir duruma bakıp QR koda müdahale eder
setInterval(async () => {
  try {
    const res = await fetch('/api/status');
    const d = await res.json();

    document.getElementById('sd').className = 'dot ' + (d.isReady ? 'on' : 'off');
    document.getElementById('st').textContent = d.isReady ? '✅ Bağlı' : '⏳ Bağlanıyor...';
    document.getElementById('sd2').textContent = d.isReady ? 'Oturum Aktif' : 'QR Bekleniyor';

    const qb = document.getElementById('qb');

    if (d.isReady) {
      if (currentQrData !== 'READY') {
        currentQrData = 'READY';
        qb.innerHTML = '<div style="color:#25D366;font-size:18px;font-weight:bold;">✅ WhatsApp Oturumu Hazır!</div>';
        log('✅ WhatsApp bağlantısı kuruldu.');
      }
      document.getElementById('bstart').disabled = d.spamActive;
      document.getElementById('bstop').disabled = !d.spamActive;
    } else {
      if (d.qr) {
        if (currentQrData !== d.qr) {
          currentQrData = d.qr;
          qb.innerHTML = '<img src="' + d.qr + '"/><div style="font-size:12px;color:#aaa;margin-top:10px">📱 WhatsApp -> Bağlı Cihazlar kısmından tara</div><button class="rbtn" onclick="refreshQR()">🔄 QR Yenile</button>';
          log('📱 QR Kod Ekrana Basıldı.');
        }
      } else {
        if (currentQrData !== 'WAITING') {
          currentQrData = 'WAITING';
          qb.innerHTML = '<div style="color:#888;">⏳ QR Kod üretiliyor, lütfen bekleyin...</div><button class="rbtn" onclick="refreshQR()">🔄 QR Yenile</button>';
        }
      }
      document.getElementById('bstart').disabled = true;
      document.getElementById('bstop').disabled = true;
    }

    if (d.spamActive) {
      document.getElementById('tw').style.display = 'flex';
      document.getElementById('prog').textContent = '📨 ' + d.sentCount + ' gönderildi | ' + (d.currentIndex + 1) + '/' + d.messageCount;
    } else {
      document.getElementById('tw').style.display = 'none';
    }
  } catch (e) {}
}, 1000);
</script>
</body></html>`));

// ========== ENDPOINT'LER ==========
app.post('/api/start', (req, res) => {
  const { speed, target, messages } = req.body;
  if (!isReady || !sock) return res.json({ success: false, error: 'WhatsApp bağlı değil' });
  if (!target)           return res.json({ success: false, error: 'Hedef girilmedi' });
  if (!messages?.length) return res.json({ success: false, error: 'Mesaj yok' });
  spamSpeed = parseInt(speed) || 3000; 
  targetChatId = target; 
  messageList = messages;
  res.json({ success: startSpam() });
});

app.post('/api/stop', (_req, res) => { 
  stopSpam(); 
  res.json({ success: true }); 
});

app.get('/api/status', (_req, res) => {
  res.json({ 
    isReady, 
    qr: qrCodeData, 
    spamActive, 
    messageCount: messageList.length, 
    currentIndex: currentMessageIndex, 
    sentCount 
  });
});

app.post('/api/refreshqr', (_req, res) => {
  qrCodeData = null; 
  isReady = false; 
  isConnecting = false; 
  reconnectDelay = 5000;
  if (sock) { try { sock.end(); } catch (_) {} sock = null; }
  setTimeout(() => connectToWhatsApp(), 1000);
  res.json({ success: true });
});

app.get('/api/chats', async (_req, res) => {
  if (!isReady || !sock) return res.json({ success: false, error: 'Bağlı değil' });
  try {
    const g = await sock.groupFetchAllParticipating();
    res.json({ success: true, chats: Object.keys(g).map(k => ({ id: k, name: g[k].subject || 'Grup' })) });
  } catch (e) { 
    res.json({ success: false, error: e.message }); 
  }
});

// ========== BAŞLAT ==========
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 Sunucu yayında: http://localhost:${PORT}`);
  connectToWhatsApp();
});

process.on('uncaughtException',  e => console.error('[uncaught]', e.message));
process.on('unhandledRejection', e => console.error('[unhandled]', e));
process.on('SIGINT', () => { stopSpam(); if (sock) sock.end(); process.exit(0); });
