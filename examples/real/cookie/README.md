# jshttp/cookie 2.0.2 (vendored)

`index.ts` is `src/index.ts` of [jshttp/cookie](https://github.com/jshttp/cookie)
at version 2.0.2 (commit a437ef0), unmodified, under its MIT license
(`LICENSE`). It is a real-world benchmark target for the explorer.

`harness.ts` wraps it with oracles (round trips, no throws on parsing). The
explorer finds that `stringifySetCookie` accepts paths with leading or
trailing whitespace that `parseSetCookie` trims away.
