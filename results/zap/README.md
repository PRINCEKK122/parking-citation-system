# Security scan: OWASP ZAP baseline (card S3-06)

The target is the deployed site, https://parking-citation-pcs.northcentralus.cloudapp.azure.com.
The scan uses ZAP 2.17.1 (`ghcr.io/zaproxy/zaproxy:stable`) in baseline mode: the traditional
spider plus the AJAX spider (which runs the React app in a browser), with passive rules only. It
sends no attacks.

```bash
docker run --rm -v "$PWD/results/zap":/zap/wrk:rw ghcr.io/zaproxy/zaproxy:stable \
  zap-baseline.py -t https://parking-citation-pcs.northcentralus.cloudapp.azure.com \
  -j -m 2 -r zap-baseline.html -J zap-baseline.json -w zap-baseline.md
```

| Report                                | Scan                                            | Fail | Warn | Pass |
| ------------------------------------- | ----------------------------------------------- | ---: | ---: | ---: |
| `zap-baseline-initial.{html,json,md}` | First scan, before fixes (Dec 9, 2026)          |    0 |    7 |   61 |
| `zap-baseline.{html,json,md}`         | After the fixes (Dec 9, 2026, commit `fa07118`) |    0 |    4 |   64 |

**No high-risk findings, in either scan.** The only medium was fixed. Every finding:

| Finding (ZAP rule)                                   | Risk          | Outcome                                                                                                                                                                                                                         |
| ---------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Content Security Policy header not set (10038)       | Medium        | **Fixed.** Caddy sends a strict CSP: everything from this origin, no inline script or style, `frame-ancestors 'none'`. `/docs` gets the same policy plus `style-src 'unsafe-inline'`, because Swagger UI applies inline styles. |
| Cross-Origin-Embedder/Opener/Resource-Policy (90004) | Low           | **Fixed.** `COEP: require-corp`, `COOP: same-origin`, `CORP: same-origin`. Every resource is same-origin.                                                                                                                       |
| Permissions Policy header not set (10063)            | Low           | **Fixed.** Camera, microphone, geolocation, Payment Request API and USB are disabled.                                                                                                                                           |
| Cookie no HttpOnly flag: `pcs_csrf` (10010)          | Low           | **Accepted, by design.** It is the double-submit CSRF token. The page must read it to copy it into `X-CSRF-Token`, which an attacker on another site cannot do. The session cookie _is_ HttpOnly, Secure and SameSite=Lax.      |
| Modern Web Application (10109)                       | Informational | No action. ZAP notes the app is a single-page app, which is why the AJAX spider is used.                                                                                                                                        |
| Re-examine Cache-control directives (10015)          | Informational | No action. HTML is `no-cache` on purpose, so a deploy takes effect immediately.                                                                                                                                                 |
| Storable / non-storable / cacheable content (10049)  | Informational | No action. Hashed assets are cached for a year (`immutable`), and API responses and pages are revalidated. That is the intended split.                                                                                          |

**Found by the fix, not by ZAP:** the new CSP blocked Swagger's "Try it out" on the live
`/docs` page. The OpenAPI spec named `http://localhost:4000` as its server, so on the deployed
site those requests went to the visitor's own machine. The server URL is now relative (`/`), and
a test checks it.

The headers were checked in a browser (Playwright) against the production images before
deploying. The full resident flow (typo lookup → near match → checkout → receipt) and Swagger
"Try it out" both ran with no CSP violations or console errors.
