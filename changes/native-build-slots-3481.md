---
bump: patch
---

- Size the local native-build pool at one slot per ten available CPUs (minimum one), with an `AO_NATIVE_BUILD_SLOTS` override. Extra slots require Linux host memory and load headroom and account for other admitted builds. The first slot still coordinates with older checkouts.
