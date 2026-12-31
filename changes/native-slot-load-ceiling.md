---
bump: patch
---

- Open the extra local native-build slots while the one-minute load is below three times the CPU count instead of below the CPU count, so a busy host no longer serializes every build; `AO_NATIVE_BUILD_MAX_LOAD` sets another ceiling. The memory headroom rule is unchanged.
