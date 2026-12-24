"""Agent-orchestration test suite.

A harness may export its own engine choice; a test names the engine it needs.
"""

import os

for _name in ("AO_ENGINE", "AO_NATIVE"):
    os.environ.pop(_name, None)
