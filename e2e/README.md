# Browser tests

The Playwright suite covers the guided human check, phone sensor handling, recording and verification, and production HTTPS and routing.

```sh
pnpm e2e
```

Run from the repository root. This command installs the isolated Playwright dependencies from their lockfile and starts the local app when `BASE_URL` is unset. It uses synthetic camera and audio inputs. Local tests cover both advisory and enforcement behaviour without changing production settings.

The live smoke suite targets [SaiNT](https://id.sick7.tech) by default. To run it against a deployment you operate, set `BASE_URL` to its HTTPS URL.

```sh
pnpm e2e:prod
```

The production suite checks HTTPS and security headers, local media handling, and that development routes are unavailable. Recording smoke tests finalize a test recording. A deployment with anchoring enabled may publish that recording's root hash to its configured chain. Outputs stay under `e2e/out/` for local inspection.
