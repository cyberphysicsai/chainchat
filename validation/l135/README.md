# Windows managed update qualification

This fixture exercises L135 through the managed desktop's packaged launcher and RPCs. It verifies actual staging against a private HTTPS fixture, one explicit Apply from the installed browser, a serial Gateway process handoff, reconnect and status for the same operation, and on-disk version and Timechain preservation.

Run the read-only integrity check against the complete installer artifact ZIP or its extracted asset directory.

    python -B prepare.py <canonical-2.0.3-installers-artifact> --combined-fork <canonical-openclaw-2026.11.13.tgz>

The check verifies all 3,764 payload members and the Windows wrapper. It computes the synthetic 2.0.4 manifest without writing an artifact. The original combined archive and desktop-owner-stamped archive have separate commitments.

After installer qualification, use a hosted Windows x64 job with the reconstructed 61e1e2f checkout and that job's verified Playwright Core and Chromium. Pass the already warmed qualification runtime cache under RUNNER_TEMP. The fixture copies it into its own short temporary profile before either installer uses it.

    python -B run.py --source <exact-61e1e2f-checkout> --assets <canonical-installer-artifact> --cache <warmed-runtime-cache> --playwright <playwright-core-directory> --chromium <pinned-chromium-executable>

The Windows wrapper builder only packages the synthetic successor. The runtime, extension, UI, and skill digests are preserved. The HTTPS proxy serves the exact test metadata and three committed asset files over loopback. Its TLS trust is scoped to the fixture environment. Budget four GiB of free scratch for the two installed trees, cache, and staging. The old handoff proof has no measured memory receipt, so run this lane serially.

After verifying the predecessor’s supervisor receipt and served asset, the browser driver uses the digest-pinned installed Dashboard issuer to create a one-use owner handoff inside the private installation. The driver follows the real loopback browser connection from bootstrap to the durable owner device credential. It verifies both Gateway instances through `system.info` on the authenticated browser sockets and confirms that the same update operation reaches ready on the successor.

On a failed browser run, the receipt reports the last named stage, a failure category, and bounded counts for the owned browser's connections, update RPCs, and errors. Browser probes report only fixed readiness flags. Captured subprocess output, URLs, paths, and credentials never enter the receipt. A separate cleanup result preserves the first failure.
