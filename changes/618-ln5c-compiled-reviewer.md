---
bump: patch
---

- **Native engine `orch launch` compiled reviewer dispatch (LN-5c, #618):** Launch reviewers with `brief_inputs` without Python, for each reviewer independence stage. Apply `Review-skip` rules to `--paths`, and add the reviewed head, prior rounds and review settings to the brief. Shapes the engine cannot reproduce still defer to Python before any payload or ledger write.
