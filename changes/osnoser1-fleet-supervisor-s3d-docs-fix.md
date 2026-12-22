---
bump: patch
---

- Fleet supervisor docs (`#615`): the systemd removal check lists the timer with `systemctl --user list-timers --all --full --no-pager ao-supervision.timer`, since a narrow terminal truncates the unit name without `--full`.
- The migration dry run copies only the plan files and the snapshot into its two rehearsal dirs, so no claim state comes along and a rehearsal after a rollback still shows the notice.
