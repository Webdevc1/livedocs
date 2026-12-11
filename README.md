# LiveDocs

A real-time collaborative text editor, like a small Google Docs, built from scratch with **no
dependencies**: the sync algorithm (a CRDT), the WebSocket protocol, the server, the storage and
the browser app are all in this repo.

Open the same link in two windows (or on your phone) and type in both at once:
- everyone's edits merge, nothing is lost, and every copy ends up identical;
- you see other people's cursors and names as they type;
- go offline, keep editing, reconnect, and your edits merge with everyone else's;
- colour the text by who wrote it;
- scrub through the complete history and restore any version.

## Results

| What | Result |
| --- | --- |
| Correctness vs **Yjs** (the most widely used CRDT library) | **10,000** random concurrent editing sessions: **0** differences, character for character |
| Real editing history of a 104,852-character paper (**259,778** keystrokes) | replayed in **0.42 s** while typing (Yjs: 1.25 s), **0.33 s** as a remote copy receiving every keystroke, text exactly right |
| 100 people typing 5 keys/s each into one document | **~49,000** deliveries/s, latency p50 **2.6 ms**, p99 **12 ms**, all copies identical |
| Tests | 24 tests: convergence under random delivery order and duplicates, offline merge, restart and history, cursors, WebSocket protocol errors, path safety |

Details and how to reproduce them: [`docs/RESULTS.md`](docs/RESULTS.md).

## Run it (Windows)

You need Node.js 22 or newer. In the Anaconda Prompt:

```bat
conda activate servellm
conda install -c conda-forge nodejs -y
cd C:\The_5_Seas\livedocs
npm start
```

Then open http://localhost:3000 in two browser windows. To try it from your phone on the same
Wi-Fi, run `node server/server.js --host 0.0.0.0` and open `http://<your laptop's IP>:3000`
(anyone on that network can then open it).

```bat
npm test                      :: 24 tests
node bench/trace.js           :: the real editing-history benchmark (downloads 4.5 MB once)
node bench/load.js            :: many simulated people typing at once
npm install --no-save yjs && node bench/compare_yjs.js   :: cross-check against Yjs
```

## How it fits together

```
 browser (client/app.js)                        server (server/*.js)
 textarea --diff--> CRDT Doc --updates-->  WebSocket  --> Room: server's copy of the Doc
     ^                  |                   (ws.js)         |-- append-only log (= history)
     |            relative cursors                          |-- snapshot every 500 updates
     +---- re-render <-- remote updates <----- broadcast ---+-- cursors of everyone present
```

| Folder | What's in it |
| --- | --- |
| `shared/crdt.js` | The CRDT: characters with unique ids, YATA merge rules, state vectors, tombstones, cursor positions |
| `shared/client.js` | Connect, sync by state vector, batch fast typing, reconnect with backoff (used by the browser and the tests) |
| `server/ws.js` | WebSocket (RFC 6455) from raw TCP: handshake, framing, masking, fragmentation, ping/pong, limits |
| `server/room.js`, `store.js` | One document: validation, broadcast, durable log, snapshots, history and version reconstruction |
| `server/server.js` | HTTP: static files, JSON API (`/api/docs/<id>/text`, `/history`, `/version/<n>`), `/metrics` |
| `client/` | The editor page: live cursors overlay, offline button, authorship colours, history slider |
| `test/`, `bench/` | Tests and benchmarks |

How each part works and why: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
