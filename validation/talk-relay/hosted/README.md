# Hosted Windows Talk relay delegation qualification

This check runs the existing Talk scenario against the canonical Windows 2.0.3 qualification package from source `61e1e2f259fd7c00ff0bb1c0f7040308303f6b52`. The source, build, manifest, Gateway SDK, and ChainChat plugin pins are specific to that package. Its compiled Talk chunk matches the shipped 2.0.2 chunk byte for byte.

Use a Windows x64 GitHub-hosted job in `cyberphysicsai/chainchat`. Reuse the authenticated artifact fetch in the existing L135 qualification:

- Read installer artifact `15714411848` from run `47096642393`. The ZIP SHA-256 is `9f1ebfbeb34480fd44cc44e212b11fa3f3b57bdbc83a66b70fe1fa15205ec151`.
- Verify the installer, installer manifest, and embedded payload with the existing `validation/l135/prepare.py` checks. The Windows Setup EXE SHA-256 is `2ef40a28826af5c507ad41566bc9ca8a1241be1641b50888cfb654651315fa35`. The script separately checks the installed desktop fork archive against `ddead32d667fb6786cba5e90f7355dcfd0749444927e95c0f77416a5e8159077`.
- Install that EXE with `--quiet --no-launch --install-root` pointing to a fresh short directory in `RUNNER_TEMP`. Use the verified runtime cache from the ordinary qualification workflow. Pass the resulting `releases/2.0.3` directory to the validator. Keep GitHub API credentials scoped to artifact retrieval. The validator requires only the standard hosted-runner identity variables.

Copy this folder with its parent `fixture.mjs` and `loopback.mjs`, preserving their bytes. Provide the existing Windows Job monitor `work/cc-f468065/settings-apply-202-source/monitor_windows_build.py` as a separate validation file. The wrapper checks the monitor and fixture digests. Invoke it in a separate PowerShell step:

```powershell
$release = Join-Path $env:RUNNER_TEMP 'cc-l31-install/releases/2.0.3'
& ./validation/talk-relay/hosted/qualify.ps1 -Release $release -JobMonitor ./validation/monitor_windows_build.py
```

Give this step an ID and upload only its `l31_receipts` output directory. The receipt contains the stage log, terminal Windows Job census, source input hashes, and scratch disposition. The validator does not install anything or start the normal desktop supervisor. It launches one stock foreground Gateway from the verified release, uses an owned empty profile, and reserves 2,304 MiB physical memory with a 2,048 MiB owned Job cap and 4,608 MiB admission. The text model and realtime peer share one dynamically allocated literal loopback port. A second dynamically allocated loopback port belongs to the Gateway.

The actual validation uses synthetic credentials and provider traffic, no browser or microphone, and one fixed read of an owned synthetic workspace file. The Node boundary refuses outbound destination addresses beyond the fixture's two ports and denies DNS and datagram calls. This is a test-local Node guard. The outer Windows Job provides process containment and bounded retirement.

The test checks that the configured session text model receives the delegated prompt with Proof of Interaction active, the available tools respect configuration, the authorized read comes back, steering reaches the same run, foreign control is refused, and cancellation closes the correct held provider stream. Browser-owned GPT-Live sideband, newer-speech supersession, backend-only voice plugins, and physical or vendor media remain separate.
