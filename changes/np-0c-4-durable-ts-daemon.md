---
bump: patch
---

- The Node daemon with `preferences.daemon.durability: on` starts in TypeScript instead of Python and syncs each keyed mutation before it replies. A daemon started with durability off gives the same barrier to a keyed call whose global assets file now says `on`.
- `AO_ALLOW_PYTHON=0` covers the daemon and its worker pools: a call that needs Python gets a JSON-RPC error before any write, and the daemon stays up. The daemon refuses to start on an unknown engine value, or on a Python pin with `AO_ALLOW_PYTHON=0`, and names the edit.
- With `AO_ALLOW_PYTHON=0`, a batch over several directories or lanes runs each call that TypeScript answers. When the form of one call already needs Python, the whole batch is refused before any write.
- A keyed call that cannot verify `preferences.daemon.durability` names the cause and its edit: file type, size above 1 MiB, encoding, read access, YAML shape, value, or the `durable` field of `daemon.hello`.
