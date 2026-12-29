---
bump: patch
---

- Handle more `defer --user-hold` calls natively, including provider aliases, holds on a quiet host without an assets file, and repeat holds with compact or short ISO timestamps. Prepare the assets update before taking its write lock.
