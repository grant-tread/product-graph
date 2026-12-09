# Test-only TLS fixtures

These certificates and private keys exist only for `test/plain-fetch-tls.test.ts`. They are not secrets and
protect nothing:

- `trusted.crt` / `trusted.key`: self-signed for `shop.test`. The test adds `trusted.crt` to its own
  process's CA list, so the plain fetcher accepts it.
- `untrusted.crt` / `untrusted.key`: self-signed for `shop.test`, never trusted. The test expects the fetcher
  to refuse it.

Both are valid until 2126-11-15. Never use them outside the tests, and never add them to a system trust store.

If secret scanning or push protection flags the `.key` files, this README is the explanation: they are
public test fixtures. To make new ones, generate a self-signed pair for `CN=shop.test` and keep the file names.
