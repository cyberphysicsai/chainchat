# ChainChat Native 2.0.3 setup

Download the installer for your operating system from the [ChainChat Native release](https://github.com/cyberphysicsai/chainchat/releases/tag/v2.0.3). First setup requires internet access to download the pinned runtimes.

- **Windows x64** — Open the installer executable.
- **macOS on Apple silicon or Intel** — Extract the ZIP and open `Install ChainChat.command` alongside `chainchat-setup.zip`.
- **Linux on x64 or ARM64 with glibc** — Extract the archive and run `sh 'Install ChainChat.sh'` from the extracted folder.

The Windows installer is unsigned and the macOS installer is unnotarized. SHA-256 checksums are attached to the release.

Open **Launch ChainChat** in the native installation folder to reopen the local Control UI. Use the OpenClaw settings to connect your model provider, choose an agent and configure its tool permissions. Cypher Tempre (`cypher-tempre-self-model`, Proof-of-Qualia) loads automatically per agent. Each skill bar button sends a chat prompt requesting that ability.

If an earlier ChainChat Gateway is still running during the upgrade, wait for its work to finish. Run `gateway stop` through the installed **Launch ChainChat** script, then launch again.

Start the first Goal by typing `/goal start <objective>` in the composer. In an existing session, the Goal controls can start a Goal, pause or resume it, or replace a running objective. Replacing a running Goal stops its current turn and continues with the new objective after Cypher Tempre approval.

## Installation paths

- Windows — `%LOCALAPPDATA%\CypherTempre\ChainChatNative`
- macOS — `~/Library/Application Support/CypherTempre/ChainChatNative`
- Linux — `${XDG_DATA_HOME:-~/.local/share}/CypherTempre/ChainChatNative`

The native installation keeps its configuration and Timechains in the `state` folder. The managed 1.1.4 installation can be used alongside it.

## Continue an existing Timechain

Choose a native agent before its first chat. In the command below, use the existing Timechain folder containing `chain/` and `registry/`, the native installation's `state` folder, and the target agent's ID. The helper lives in `releases/2.0.3` under the native installation.

```sh
python -B import-timechain.py --source "<existing Timechain folder>" --state-dir "<native state folder>" --agent my-agent
```

Use Python 3.10 or newer. The importer verifies the ledger and its attachments before making a copy available to that agent. Future turns continue on that copy. If the source is actively writing and changes during the import, retry after the current write completes.

## Source and verification

The [source record](native-distribution/source.json) pins the OpenClaw source, the fork commit, and the bundled skill. [Build instructions](native-distribution/README.md) explain how to reconstruct the fork. The release notes list the checks exercised for this release and the remaining limits.
