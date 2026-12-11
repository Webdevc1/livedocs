# LiveDocs results

Measured in a 4-core Linux VM with Node 22. Every number can be reproduced with the command
next to it.

## 1. Correctness against Yjs

`npm install --no-save yjs && node bench/compare_yjs.js 10000`

Each session has 2 to 4 people making 200 random inserts and deletes, syncing pairwise at random
moments. The same session runs on LiveDocs and on Yjs 13. The text must match at every step and
after the final sync.

**10,000 sessions, 0 differences** (41 s).

The first version of the CRDT converged among its own copies but differed from Yjs in 86% of
sessions. The cause: when you type right after a deleted character, Yjs places the new character
*after* the tombstone, and LiveDocs placed it before. Both rules converge, but matching Yjs exactly
makes the behaviour verifiable, so LiveDocs now follows Yjs.

## 2. A real editing history

`node bench/trace.js`

The trace is the keystroke-by-keystroke history of writing an actual LaTeX paper, published by
the Automerge project (github.com/automerge/automerge-perf).

```
trace: 259,778 edits (182,315 inserts, 77,463 deletes), final document 104,852 characters

local typing:     415 ms  (0.63M edits/s), text correct, memory ~94.8 MB
remote replica:   328 ms  (259,778 JSON messages parsed and merged), text correct
snapshot:         0.4 MB (3.6x the plain text, keeps full history), save 15 ms, load 145 ms

Yjs (reference): local typing 1251 ms, snapshot 0.3 MB (binary encoding), text correct
```

(Median of 3 runs; individual runs varied between 400 and 650 ms.)

- Local typing is faster than Yjs here, because LiveDocs does less per keystroke (no rich-text
  types, no observers).
- LiveDocs uses much more memory (one node per character, versus runs of characters in Yjs).
- The snapshot is JSON; Yjs uses a binary encoding.

## 3. Many people in one document

`node bench/load.js`

The server runs as its own process. Simulated people connect over real WebSockets from worker
threads and type at random positions (20% deletes), with human-like timing jitter. Each keystroke
carries its send time, so latency is measured from one person's keystroke to its arrival in every
other person's copy. At the end, every copy is compared with the server's.

| Clients | Keystrokes/s (total) | Deliveries/s | Latency p50 | p95 | p99 | Server CPU | Server RAM | All copies identical |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 50 | 446 | 0.6 ms | 0.9 ms | 1.2 ms | 2% | 63 MB | yes |
| 50 | 251 | 12,284 | 0.6 ms | 1.4 ms | 2.3 ms | 15% | 71 MB | yes |
| 100 | 498 | 49,292 | 2.6 ms | 8.2 ms | 12.0 ms | 66% | 77 MB | yes |
| 200 | 398 | 78,088 | 740 ms | 2,501 ms | 3,666 ms | 88% | 75 MB | yes |

- Every keystroke goes to everyone else, so the work grows with the square of the number of
  people: 200 people typing means 78,000 deliveries per second.
- On this 4-core machine the server and all simulated clients share the CPU. The slowdown at
  200 people is the whole machine saturating, so it is a lower bound for a dedicated server.

**The optimisation that mattered:** the server used to convert each broadcast into a WebSocket
frame separately for every recipient. Encoding it once and writing the same bytes to every
socket took the 100-person case from **p99 6.4 s** (server pinned at 100% CPU, messages piling
up) to **p99 12 ms**.

## 4. Tests

`npm test`: 24 tests, including:
- a single replica checked against a plain string over 5,000 random edits;
- 8 seeded fuzz runs, each with 4 replicas, 600 edits, random out-of-order delivery, duplicates
  and occasional full-state syncs; all must converge;
- concurrent words never interleave;
- offline edits merge on reconnect;
- the document and every past version survive a server restart;
- cursors follow the text;
- WebSocket protocol cases: fragmented messages, ping/pong, an unmasked client frame (1002), a
  100 MB frame header (1009), not-JSON (1003), a bad handshake (400);
- static-file path traversal attempts are refused.
