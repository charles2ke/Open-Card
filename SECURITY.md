# Security Policy

Open-Card v0 is a payment sandbox, not a production payment service. It is not
PCI-DSS certified, stores state in memory, and must never receive real card
data. See [the PCI-DSS assessment](docs/PCI-DSS.md) and
[production readiness notes](docs/PRODUCTION_READINESS.md).

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/charles2ke/Open-Card/security/advisories/new)
for this repository. Do not include real card numbers, CVCs, API keys, or other
secrets in a report. Include steps to reproduce using only the documented test
data. We will acknowledge reports and coordinate a fix and disclosure through
the advisory.

## Supported versions

Only the latest version on the default branch is supported. Because this is a
sandbox project, no production security response or service-level commitment
is implied.
