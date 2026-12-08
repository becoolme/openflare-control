# OpenFlare MCP agent plugin

`plugin.json` is the thin agent plugin manifest for an OpenFlare control plane.
It declares one remote Streamable HTTP MCP endpoint and metadata. It contains no
credentials, tokens, tenant identifiers or guide text.

- **Endpoint:** set `OPENFLARE_MCP_URL` to the plane's externally visible MCP
  endpoint, for example `https://plane.example.com/mcp`.
- **Authentication:** the client runs the plane's MCP OAuth flow. The resulting
  access token is never part of this manifest.
- **Guides:** task guides are served by the plane as resources under
  `openflare://guides/` and as prompts named `openflare-<guide>`. They are not
  bundled into the plugin, so guidance can change without publishing a new
  manifest.
- **Injection guidance:** the manifest advertises that the server includes
  prompt-injection guidance. The actual guidance is served with the MCP
  instructions and every guide.

Validate the manifest from the repository root:

```sh
node scripts/test/mcp-plugin-manifest.test.mjs
```

See [`docs/mcp.md`](../../docs/mcp.md) for the endpoint, OAuth and guide
contracts.
