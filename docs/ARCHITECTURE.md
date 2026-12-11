# LiveDocs architecture

## The problem

Two people edit "Hello world" at the same moment: one inserts "," at position 5, the other
inserts "!" at position 11. If each just sends "insert X at position N", the second edit lands in
the wrong place on the first person's screen, because the positions shifted. Locks would make
everyone wait. Google Docs-style Operational Transformation rewrites positions on a central
server, and its correctness depends on getting every pair of transforms right.

A **CRDT** (conflict-free replicated data type) avoids the problem: edits never say *where by
number*, they say *between which characters*. Any replica can apply any edit in any order and
all replicas end up identical, with no central coordination. The server here is just another
replica that also stores and relays.

## The CRDT (`shared/crdt.js`)

- **Identity.** Every character ever typed gets a permanent id `(client, clock)`: the author's
  random 31-bit id and that author's running counter. Ids never change, unlike positions.
- **Origins.** A new character records its left and right neighbours at the moment it was typed
  (`originLeft`, `originRight`). That is all it needs to be placed anywhere, any time later.
- **Integration (YATA).** When characters were typed concurrently at the same spot, they all have
  the same origins. `_integrate` scans the characters between the origins and applies fixed rules:
  ties are broken by client id, and a character never jumps over one whose origin lies inside the
  conflict. Every replica therefore picks the same order. Runs typed by one person stay together,
  so "Alice" and "Bob" typed at the same spot never interleave into "AlBiocbe".
- **Deletion.** A deleted character becomes a tombstone (hidden but kept), because other
  characters may still use it as an origin.
- **Causality.** A character can only be placed once its origins and its author's previous
  character are present. Anything that arrives early waits in a map keyed by the missing id, and
  is placed the moment that id arrives. This makes delivery order irrelevant.
- **Sync.** A *state vector* (`client -> how many of their characters I have`) summarises a
  replica in a few bytes. `encodeDiff(sv)` returns exactly what the other side lacks, plus the
  delete set. Reconnecting after any amount of offline editing is just one exchange each way.
- **Compact updates.** A run of typed characters is sent as one entry `[client, clock, origin,
  origin, "text"]`: the 182,315 inserts of the benchmark trace become a 0.4 MB snapshot.
- **Cursors.** A cursor is stored as the id of the character after it, not a number, so other
  people's edits can't push it to the wrong place. The same trick keeps *your* cursor still
  while remote edits re-render the textarea.
- **Speed.** Local edits find their position with a cached cursor (edits cluster), and are
  linked in O(1). The paper trace replays at about 0.6 million edits per second.
- **Verified against Yjs.** The rules match Yjs, including where an insert goes relative to
  tombstones. `bench/compare_yjs.js` runs 10,000 random multi-user sessions through both and
  checks the text is identical at every sync point.

## The network (`server/ws.js`, `shared/client.js`)

**WebSocket from scratch** on Node's TCP sockets:
- the HTTP `Upgrade` handshake (`Sec-WebSocket-Accept` = base64(SHA-1(key + GUID)));
- frame parsing with 7/16/64-bit lengths, client masking, fragmented messages and control frames
  (ping/pong/close);
- the close handshake, an 8 MB message limit (close 1009) and protocol errors (close 1002);
- a heartbeat that drops connections which stop answering pings.

The server encodes each broadcast **once** and writes the same bytes to every socket (server
frames aren't masked), which made 100 concurrent typists go from multi-second lag to a 12 ms p99.

**Messages** (JSON):
- `hello {client, name, color, sv}` is answered with `sync {update: what you lack, sv: server's
  vector, peers, cursors}`. The client then sends `update` with everything the server lacks:
  that's how offline edits merge.
- `update` carries edits. The server validates them, applies them to its copy, logs them,
  broadcasts them and acks with a sequence number.
- `presence` carries cursors; `join` and `leave` announce people.

**Client:** local edits made within 20 ms are batched into one message; when offline nothing is
queued, because the next sync recomputes exactly what's missing. It reconnects with exponential
backoff.

## Storage and history (`server/store.js`, `server/room.js`)

- **Log.** Every accepted update is appended to `data/<doc>.log` (JSON lines, optional fsync).
  The log *is* the version history: version N is the document after the first N updates.
- **Snapshots.** Every 500 updates the full state is written to `<doc>.snapshot.json`
  atomically (temp file + rename), so startup loads the snapshot and replays only the tail.
- **Crash safety.** A torn last line from a crash is skipped on load.
- **Old versions.** Rebuilt by replaying the log; checkpoints every 200 updates are cached in
  memory so scrubbing the history slider stays fast.
- **Restore.** Restoring an old version is a normal edit (diff current -> old), so it syncs to
  everyone and can itself be undone from history.

## The editor (`client/`)

- **Typing.** The textarea's `input` event is diffed against the previous text (common prefix
  and suffix) and turned into CRDT inserts and deletes. Remote updates re-render the text and
  restore your selection from its CRDT positions.
- **Other people's cursors** are drawn on a "mirror" div behind the transparent textarea, with
  identical font and wrapping; carets, selections and authorship colours are spans placed at the
  right character offsets. A `ResizeObserver` re-wraps it when the layout changes.

## Limits and next steps

- Tombstones are never garbage-collected. Fine for documents of this size; Yjs-style GC of
  tombstones that no one can reference would be next.
- One character per list node: simple and fast, but about 95 MB for the 260k-edit trace. Yjs
  stores runs of characters per node and uses far less memory.
- Plain text only (no bold or headings). Rich text would add formatting marks as CRDT items.
- No accounts or permissions: anyone with the link can edit.
- One server process. Scaling out would mean sharding documents across processes (each
  document lives on one) or relaying updates between servers through pub/sub.
