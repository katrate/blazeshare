# BlazeShare

Ephemeral peer-to-peer file sharing — nothing stored, instant transfer.

Drop a file, get a link or QR, send it to someone on the same network (or reachable over the internet), and the file moves directly between browsers. Nothing is persisted on the server; the server only helps the two peers find each other.

## What it does

- Select a file in the browser.
- A lobby code/link is created.
- The receiver opens the link and the file transfers peer-to-peer.
- When the transfer is done, the session is gone.

## Stack

- React + Vite frontend.
- Node.js + Express backend that serves the app and brokers the initial handshake.
- Socket.IO for the signaling/transfer flow.

## Get started

```bash
npm install
npm run dev      # development
npm run build    # production build
npm start        # serve the built app
```

Open the app in two browsers (or devices on the same network) and send a file.

## How it works (short)

1. Sender opens the app, picks a file, and gets a room link/code.
2. Receiver opens the same link.
3. The server introduces the two browsers; after that the file moves between them directly.
4. The server does not store the file — it only helps set up the transfer.

## Limitations

- Transfer size and speed depend on the browsers, network, and the browser's available memory for the in-memory transfer path.
- This is a demo/personal project, not a hardened file-delivery service.