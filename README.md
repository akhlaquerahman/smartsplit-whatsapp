# SmartSplit WhatsApp Bridge (Render Deployment)

Standalone persistent Baileys WhatsApp microservice designed to run on **Render** while your Frontend and Main Backend stay on **Vercel**.

## Why MongoDB Auth Storage?
Render free-tier instances reset their local disk on redeploys and sleep/wake cycles. By setting `MONGODB_URI`, this bridge persists WhatsApp pairing credentials inside MongoDB (`whatsapp_bridge_auth` collection) so you stay linked without re-scanning the QR code.

## Deploy on Render (Step-by-Step)
1. Push the `whatsapp-bridge/` folder to a GitHub repository (or deploy from repo with **Root Directory**: `whatsapp-bridge`).
2. Create a **New Web Service** on Render:
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
3. Add **Environment Variables** on Render:
   - `WHATSAPP_BRIDGE_SECRET` = `<any strong random secret>`
   - `MONGODB_URI` = `<same MongoDB URI as your SmartSplit Backend>`
4. Copy your Render URL (e.g. `https://smartsplit-whatsapp-bridge.onrender.com`) and add these **Environment Variables** on **Vercel (`Smartsplit-Backend`)**:
   - `WHATSAPP_PROVIDER` = `baileys`
   - `WHATSAPP_BRIDGE_URL` = `https://smartsplit-whatsapp-bridge.onrender.com`
   - `WHATSAPP_BRIDGE_SECRET` = `<exact same secret as Render>`
5. Redeploy Vercel Backend, open `https://smartsplitakhlaque.vercel.app/admin/whatsapp`, and scan the QR code once!

> Tip: Add a free cron ping (e.g. cron-job.org / UptimeRobot) every 14 minutes to `https://smartsplit-whatsapp-bridge.onrender.com/health` to prevent Render free-tier cold starts.
