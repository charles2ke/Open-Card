# Contributing

Open-Card is a zero-dependency Node.js sandbox. Do not use real card data in
development, tests, issues, or pull requests.

## Development

- Use a supported Node.js release (22 or 24).
- Install OpenSSL to run the HTTPS test.
- Run `npm ci` to install exactly the dependency tree in `package-lock.json`.
- Run `npm test` before opening a pull request.
- The project has no compile/build or lint step; CI runs the test suite and a
  production dependency audit on Node.js 22 and 24.
- Add focused tests for behavior changes. Keep card numbers, CVCs, API keys,
  and other secrets out of logs and fixtures.

Pull requests run the same CI checks. GitHub CodeQL scanning is also enabled
for this repository.

## Dependencies and releases

Avoid adding runtime dependencies unless they are essential. If a dependency
is added, update `package-lock.json`, run `npm audit`, and explain the need in
the pull request. Dependabot checks npm packages and GitHub Actions weekly.

Releases use semantic versions in `package.json` and corresponding Git tags.
Update `CHANGELOG.md` with user-visible changes before publishing a release.
