# Hosted Windows L135 draft

This private draft targets the exact 61e1e2f desktop tree. The workflow can execute only in cyberphysicsai/chainchat on the dedicated codex-validation-native-l135-61e1e2f branch. The branch push trigger starts the single Windows lane. The lane uses read-only repository and Actions permissions.

The two input artifact IDs belong to run 47096642393. The downloader verifies the source run, branch, and head commit, then checks each exact ZIP digest and length. The repository token authorizes only GitHub API requests in the fetch step. The signed download request carries no repository authorization header. The workflow stops if the pinned artifact is unavailable.

The previous runner's temporary cache does not survive into a new job. A verified no-launch installation in this job warms chainchat-61e1e2f2-runtime-cache under RUNNER_TEMP. The fixture reuses that cache for the genuine predecessor install and successor stage. The candidate packages only a synthetic successor wrapper from the verified payload and preserves compiled bytes. Checkout credentials do not persist. The workflow uploads only fixture receipts.

The local copy has received structural and syntax checks. Hosted execution and artifact retrieval remain unverified.
