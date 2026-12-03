# Privacy Policy — Totem Extension

Last updated: 3 December 2026

## Data Collection

The Totem Extension collects minimal data necessary for wallet operation:

### Collected (always)
- **Wallet addresses** — stored locally in `chrome.storage.local`. Addresses are sent to the Axia API for portfolio/balance queries, transaction preparation and transaction submission. Axia is the wallet's current backend; a locally hosted Hawk node option is planned. Addresses are not sold or shared for advertising.
- **Encrypted seed phrase** — stored locally in `chrome.storage.local`. Never transmitted. Encrypted with a user-chosen password using AES-256-GCM.

### Collected (with consent)
- **Connected sites list** — origins of dApps the user has explicitly connected to. Stored locally.
- **Transaction permissions** — per-site transaction approval grants. Stored locally.
- **Anonymous usage telemetry** — **opt-in only, disabled by default**. When the user enables "Anonymous Usage Data" in Settings, the extension transmits anonymous performance and error metrics (see below). No telemetry is collected or sent without explicit consent.

### Network requests
The extension makes requests to:
- `api.axia.to` / `rpc.axia.to` — Axia API for balance/portfolio queries, transaction preparation and submission, and account state. Required for wallet operation. Wallet addresses are included in balance/portfolio requests. Axia also receives request metadata (project ID, method, timestamp, outcome, IP address, user agent) to operate rate limits, prevent abuse and monitor reliability. Its request logs are retained for 7 days for standard projects (up to 1 year for Enterprise). See `https://axia.to/privacy`.
- `telemetry.axia.to` — **opt-in anonymous usage telemetry only**. Not contacted unless the user enables "Anonymous Usage Data" in Settings. No personal data, wallet addresses, or keys.
- `api.coingecko.com` — MINIMA price ticker for fiat display in the wallet UI.
- `http://localhost:7789` / `http://127.0.0.1:7789` — optional local Axia/Hawk pairing endpoint.
- `ipfs.io` — IPFS gateway for token image loading.
- `api.github.com` — release metadata used for update notices in **direct-download** builds only. The Chrome Web Store build uses the Store's update mechanism and does not contact GitHub.

### Telemetry details
Telemetry is **strictly opt-in** (default off). When enabled, the telemetry payload is a JSON POST containing only the allowlisted fields defined in `src/telemetry.ts`:
- Extension version
- Event name (e.g., `wallet_init_sdk`, `feature_flag_change`, `sdk_auto_rollback`)
- Timestamp, latency, outcome, error class, retry count, credit usage
- No session ID is transmitted

Telemetry does NOT include: wallet addresses, seed phrases, private keys, transaction amounts, connected site URLs, page origins, or any personally identifiable information.

### NOT collected
Totem Extension never collects:
- Private keys or seed phrases (never leave the device)
- Browsing history
- Passwords
- Personal identifiable information
- Wallet balances and transaction history are queried from Axia using the wallet address. Axia's API/telemetry infrastructure may process request IP addresses and request metadata for security, rate limiting and operations; they are not used for advertising or sold.

### Local node (planned)

The wallet will support switching from Axia to a locally hosted Hawk node. When enabled, chain queries and transaction broadcast go to the user's node instead of Axia. The local node must expose RPC; the current recommended Hawk profile is `megammr` (current UTXO + RPC + MCP). `mobile-utxo` is the phone-embedded profile and, in the current tree, has no RPC/lookup/MCP, so it is not an extension backend unless RPC is added.

### Third-party sharing
Axia processes wallet data as the wallet's backend service. If Axia is a separate legal entity from Totem Edge, it acts as a service provider and is named as such in the Store privacy disclosures. No user data is sold or used for advertising. Network requests are limited to the services listed above, all of which are required for wallet functionality.

### Chrome Web Store Limited Use

The use of information received from Google APIs will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements.

### Data retention
- Wallet data persists in `chrome.storage.local` until the user removes the extension or explicitly clears wallet data.
- Axia API request logs, including IP addresses, are retained for 7 days for standard projects (up to 1 year for Enterprise).
- Axia authentication audit records are retained for 180 days; quota identity hashes for 30 days.
- Telemetry is aggregated into operational metrics (no individual events are stored) and retained for **30 days** on the Axia telemetry stack. See `https://axia.to/privacy` for the full policy.

## Changes
This policy may be updated. Continued use after changes constitutes acceptance of the updated policy.
