---
bump: patch
---

- When GitHub confirms that the same head returned to the queue, restore its queue-watch registration and discard the obsolete dequeue notice in one write. If the service cannot restore the watch, the notice remains eligible for delivery.
