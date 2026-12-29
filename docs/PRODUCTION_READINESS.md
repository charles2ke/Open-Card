# Production readiness assessment

Open-Card is an in-memory payment sandbox. The controls marked implemented
improve development and repository hygiene; they do not make the application
safe for real card data, production payments, or PCI-DSS compliance. Operators
must close the gaps in [PCI-DSS.md](PCI-DSS.md) before any production
deployment.

| Checklist item | Status | Scope / reason |
| --- | --- | --- |
| Dependencies current and vulnerabilities resolved | Implemented | There are no third-party runtime or development dependencies. The npm lockfile supports reproducible installs, CI audits production dependencies, and Dependabot checks npm and GitHub Actions weekly. |
| Pin and lock dependency versions | Implemented | `package-lock.json` records the dependency tree; CI uses `npm ci`. |
| CI on pull requests | Implemented | GitHub Actions runs tests and the production dependency audit on Node.js 22 and 24 for pull requests and pushes to `main`. |
| Build and lint | N/A | This is plain CommonJS JavaScript with no compilation step or configured linter. CI tests the source directly; introducing a build or linter without a defined need would add tooling rather than validate a build artifact. |
| Core test coverage; no skipped tests | Implemented | The built-in Node test suite covers card validation, issuer and payment flows, HTTP behavior, auth controls, and CLI/MCP integrations. CI runs the complete suite. |
| Secrets management | Partially implemented | Credentials are read from environment variables and documented in the README; no credentials belong in source or test fixtures. Deployments must use their platform's secret store and review GitHub secret-scanning settings and repository history. |
| Authentication, authorization, input validation | Implemented for sandbox scope | Merchant and optional issuer authentication, request validation, body/header limits, rate limiting, and safe audit events exist. This is not a substitute for an independent security assessment. |
| Dependency and code scanning | Implemented | CI runs `npm audit`; GitHub CodeQL scanning is enabled for the repository. Dependabot monitors npm and workflow actions. |
| Observability | Partially implemented | `/health` is available and security audit events are emitted as JSON lines without card data or credentials. General metrics, distributed tracing, and external error tracking are N/A for this standalone sandbox; a production operator would need managed telemetry and retention. |
| Environment configuration | Partially implemented | Runtime variables are listed in the README. Separate development, staging, and production profiles are N/A because the application has no persistent or isolated deployment environments; operators must supply isolated configuration and data stores if they build such deployments. |
| Setup, architecture, deployment docs | Implemented for sandbox | README covers setup, API, configuration, and the sandbox security model; `docs/PCI-DSS.md` documents controls and deployment gaps. No production deployment procedure is provided because the application is not production-ready. |
| CONTRIBUTING, LICENSE, SECURITY | Implemented | Contributor and vulnerability-reporting guidance are provided; the existing license is AGPL-3.0-only. |
| Release process and reproducible builds | Partially implemented | `CHANGELOG.md` and `CONTRIBUTING.md` describe semantic versions, Git tags, and changelog updates; `npm ci` reproduces the dependency tree. Automated release publishing and build artifacts are N/A because there is no build step or production release channel. |
| Timeouts, retries, graceful shutdown, load sanity | Partially implemented | HTTP request timeouts and graceful shutdown on SIGINT/SIGTERM are in place; remaining connections, including incomplete TLS handshakes, are closed after a 30-second drain period. Payment-creation idempotency is per merchant within one gateway instance only; its in-memory records are lost on restart and not shared across processes. Refunds have no idempotency protection: retrying a partial refund may refund again, so reconcile the payment's refund history after a lost response instead of blindly retrying. Automatic retries are intentionally not used. A production load test is N/A for this in-memory sandbox and must be designed for the target deployment. |

Do not treat this table as a production approval. Open-Card loses all business
state on restart and has no durable datastore, key-management service, or
production service-level commitments.
