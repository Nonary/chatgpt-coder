# Patchwork ChatGPT Proxy Compatibility

This unpacked Chrome extension fixes ChatGPT CDN script loads that fail behind
enterprise proxies with `net::ERR_INVALID_CHUNKED_ENCODING` despite an HTTP 200
response.

The failure occurs before a userscript can intercept the parser-created script
request. This extension uses Manifest V3 Declarative Net Request rules to send
`Accept-Encoding: identity` for `https://chatgpt.com/cdn/assets/*` and the legacy
`chat.openai.com` host. That prevents the affected proxy path from returning the
malformed Brotli plus chunked response.
The CDN's normal long-lived cache headers remain enabled, so the large asset is
downloaded only once per browser cache lifecycle.
The rule is intentionally scoped to the currently failing `385910.*.js` bundle;
all other CDN assets retain their normal compressed transport.

## Install

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked**.
4. Select this directory.
5. Reload ChatGPT with DevTools open and confirm the CDN request no longer fails.

The extension has no background process, content script, storage, or access to
page contents. Its only behavior is the static request-header rule in
`rules.json`.
