# Local WhatsApp Search & Auto-Message API

एक **लोकल WhatsApp** REST API और वेब डैशबोर्ड (बिना WhatsApp Business API के), जिसमें आप मोबाइल नंबर डालकर:
1. फोन में **Contact Save किए बिना** सीधे जांच सकते हैं कि वह नंबर WhatsApp पर है या नहीं।
2. यदि नंबर WhatsApp पर है, तो ऑटोमेटिक उसका **JID** निकालकर तुरंत **मैसेज भेज** सकते हैं।
3. इसे REST API के जरिए अपनी किसी भी वेबसाइट, मोबाइल ऐप, CRM, Python या JavaScript स्क्रिप्ट से जोड़ सकते हैं।

## जरूरी तकनीकी बात (Please Read)

WhatsApp पर **बिना किसी अकाउंट लॉगिन के** मैसेज भेजना तकनीकी रूप से संभव नहीं है।
यह सिस्टम **लोकल WhatsApp Multi-Device (`@whiskeysockets/baileys`)** का उपयोग करता है:
- आप अपना मुख्य/पर्सनल नंबर लॉगिन न करके किसी **अलग/सेकेंडरी WhatsApp नंबर** को **सिर्फ एक बार** QR कोड या 8-अंकों के Pairing Code से लिंक कर सकते हैं।
- लॉगिन सेशन आपके कंप्यूटर के `./auth_info` फोल्डर में सेव रहता है, इसलिए बार-बार स्कैन नहीं करना पड़ता।
- **सावधानी:** Unofficial WhatsApp automation का उपयोग बल्क/स्पैम मैसेज के लिए न करें, वरना WhatsApp अकाउंट बैन कर सकता है। इसलिए इसमें सुरक्षित delay (`MIN_SEND_DELAY_MS`) और bulk limit (max 50) रखा गया है।

## चलाने का तरीका (Quick Start)

```powershell
cd "C:\Users\vm909\.gemini\antigravity\scratch\whatsapp-local-api"
npm start
```

फिर ब्राउज़र में खोलें:
`http://127.0.0.1:3000`

1. स्क्रीन पर आए **QR Code** को सेकेंडरी/लोकल WhatsApp से स्कैन करें (या फोन नंबर डालकर 8-अंकों का **Pairing Code** लें)।
2. Status **Connected** दिखने के बाद नंबर और मैसेज डालकर सीधे टेस्ट करें या API कॉल करें।

## API Configuration (`.env`)

`.env.example` को `.env` के नाम से कॉपी करके अपनी सेटिंग्स बदल सकते हैं:
- `PORT=3000`
- `HOST=127.0.0.1` (LAN पर चलाने के लिए `0.0.0.0`)
- `DEFAULT_COUNTRY_CODE=91` (10-अंकों के नंबर में अपने-आप `+91` जोड़ेगा)
- `API_KEY=` (यदि सेट करेंगे तो हर `/api/*` रिक्वेस्ट में `x-api-key` हेडर जरूरी होगा)
- `MIN_SEND_DELAY_MS=1500`

## REST API Endpoints

| Method | Endpoint | विवरण |
| --- | --- | --- |
| `GET` | `/api/health` | सर्वर हेल्थ चेक |
| `GET` | `/api/status` | WhatsApp कनेक्शन स्टेटस और लिंक्ड नंबर |
| `GET` | `/api/qr` | QR कोड (raw string + `qrDataUrl` PNG) |
| `POST` | `/api/pair` | `{ "phoneNumber": "919876543210" }` से Pairing Code |
| `GET`/`POST` | `/api/check-number` | नंबर WhatsApp पर है या नहीं (बिना contact सेव किए) |
| `POST` | `/api/send-message` | नंबर सर्च करके तुरंत मैसेज भेजें |
| `POST` | `/api/send-bulk` | अधिकतम 50 नंबरों को सुरक्षित delay से भेजें |
| `POST` | `/api/reconnect` | कनेक्शन फिर से जोड़ें |
| `POST` | `/api/logout` | सेशन हटाकर नया नंबर जोड़ने के लिए तैयार करें |
| `GET` | `/api/logs` | हाल की चेक/सेंड एक्टिविटी |

### उदाहरण: `POST /api/send-message`

```bash
curl -X POST http://127.0.0.1:3000/api/send-message \
  -H "Content-Type: application/json" \
  -d '{
    "number": "9876543210",
    "message": "नमस्ते! यह ऑटोमेटिक WhatsApp मैसेज है।"
  }'
```

### उदाहरण: `GET /api/check-number`

```bash
curl "http://127.0.0.1:3000/api/check-number?number=9876543210"
```


---

## 24/7 क्लाउड होस्टिंग (लैपटॉप बंद रहने पर भी चले)

**Cloudflare Tunnel** तभी तक चलता है जब तक आपका लैपटॉप ऑन रहता है। लैपटॉप बंद रहने पर भी API हमेशा चालू रखने के लिए इस प्रोजेक्ट को किसी **24/7 Node.js/Docker क्लाउड सर्वर** पर **Persistent Volume** के साथ होस्ट करें:

### ऑप्शन 1: Railway (सबसे आसान — 5 मिनट)
1. एक नया **Private GitHub Repository** बनाएं और `src/`, `public/`, `package.json`, `package-lock.json`, `Dockerfile`, `.dockerignore`, `railway.json`, `render.yaml`, `.env.example`, `.gitignore`, `README.md` अपलोड करें।
   *(कभी भी `auth_info/`, `data/`, `.env`, `bin/`, या `node_modules/` अपलोड न करें!)*
2. [Railway](https://railway.app) पर लॉगिन करें → **New Project** → **Deploy from GitHub Repo** → अपना Private Repo चुनें।
3. **Volume जोड़ें:** Service Settings → **Volumes** → Mount Path: **`/storage`** (इससे रीस्टार्ट होने पर भी WhatsApp लॉगिन और API Keys सुरक्षित रहेंगी)।
4. **Variables सेट करें:**
   - `ADMIN_TOKEN` = `<आपका_मजबूत_पासवर्ड>`
   - `DEFAULT_PAIR_PHONE` = `919369416506`
   - `DEFAULT_COUNTRY_CODE` = `91`
   - *(Dockerfile में `HOST=0.0.0.0`, `AUTH_DIR=/storage/auth_info`, `DATA_DIR=/storage/data` पहले से सेट हैं।)*
5. Railway आपको **स्थायी HTTPS लिंक** (`https://<app>.up.railway.app`) देगा। वहाँ लॉगिन करके:
   - WhatsApp (`+919369416506`) को एक बार लिंक करें।
   - अपनी API Key बनाएं और **Enforce API Key: ON** कर दें।

### ऑप्शन 2: Render (Starter Plan + Persistent Disk)
इस प्रोजेक्ट में `render.yaml` पहले से मौजूद है — GitHub Repo जोड़कर **Blueprint** के रूप में डिप्लॉय करें और `ADMIN_TOKEN` सेट करें।

### ऑप्शन 3: Oracle Cloud Always Free / Linux VPS (PM2)
किसी भी Ubuntu VPS पर Docker से चलाएं:
```bash
docker build -t whatsapp-local-api .
docker run -d --restart unless-stopped \
  -p 3000:3000 \
  -v $(pwd)/storage:/storage \
  -e ADMIN_TOKEN="अपना_मजबूत_पासवर्ड" \
  --name whatsapp-api whatsapp-local-api
```
