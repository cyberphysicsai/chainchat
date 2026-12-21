# ChainChat Native distribution

This release packages OpenClaw 2026.11.13 with ChainChat’s bundled Cypher Tempre (`cypher-tempre-self-model`, Proof-of-Qualia) activation and native Control UI skill bar. The installers create a separate local profile. ChainChat 1.1.4 remains available for existing managed installations.

ChainChat Native 2.0.3 retries an explicit skill refresh if the Gateway configuration reloads during discovery. The retry rechecks access against the current configuration and session. It bundles the original [Cypher Tempre Genesis v3.30.09](https://github.com/cyberphysicsai/cypher-tempre-genesis) skill directly (SQLite WAL Hippocampus, lazy imports, single-pass verification/recall, `recall.py brief`, `audit.py step`, `ct_mcp.py` persistent worker, and zero-spawn OpenClaw dormancy check) and guides agents to those fast paths in native activation.

The [source record](source.json) identifies the ChainChat version, the OpenClaw base commit, the reviewed fork commit and tree, and the SHA-256 digest of the Git bundle. Reconstruct the fork from a clean upstream checkout with `python -B native-distribution/reconstruct.py /path/to/openclaw`. The distribution workflow builds and tests that exact commit.

The [ChainChat releases](https://github.com/cyberphysicsai/chainchat/releases) list tested behavior and installer downloads for published versions.
