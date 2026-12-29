---
title: Inbound TCP for Workers (labs)
description: "Accept raw TCP connections in a Worker's connect() handler: open a host port range on the cell, turn on the tcpIngress labs feature, create TCP routes from the console or the management API, and know the limits and gaps."
---

A Worker that exports a `connect(socket, env, ctx)` handler can accept raw TCP connections. A **TCP route** opens one public port on the Worker's cell and hands each accepted connection to that handler. Bytes pass through unchanged: there is no edge TLS, no HTTP parsing and no protocol detection.

:::caution[Labs]
Inbound TCP is a labs feature. It is off by default at every level: the cell opens no extra port until an operator gives it a port range, and the console and API hide TCP routes until the `tcpIngress` feature is on for both the installation and the team.
:::

## Turn it on

1. **Give the cell a port range.** On a one-click install, run the installer with a range of host ports (at least 1024, at most 8192 ports):

   ```bash
   sudo ./install.sh --reconfigure --tcp-ingress-ports 30000-30099
   ```

   The installer writes `OF_TCP_INGRESS_PORTS` to the env file and starts the `worker-tcp-ingress` service (compose profile `tcpingress`). The range must not overlap the Standalone public TCP pool. `--tcp-ingress-ports off` turns it off again. For a manual deployment, set `OF_TCP_INGRESS_PORTS=FROM-TO` (or `[tcpIngress] ports` in the `of-host` config file) and run `of-tcp-ingress` against the same socket directory.

2. **Open the range in the firewall.** Allow the TCP range in the host firewall and in any cloud security group. The installer summary prints this reminder.

3. **Turn the feature on.** In the console, open **Settings → Features** and enable **Worker TCP ingress** for the installation, then for each team that should use it (a team owner can do the team step). With the of CLI or the API, set the `tcpIngress` override at both scopes. The feature stays **unavailable** with reason `capability_missing` until the Worker's cell reports the `tcpIngress` capability.

## Write the handler

```js
export default {
  async connect(socket, env, ctx) {
    const writer = socket.writable.getWriter()
    await writer.write(new TextEncoder().encode('hello\n'))
    for await (const chunk of socket.readable) {
      await writer.write(chunk) // echo
    }
  },
}
```

## Create a route

In the console, open the Worker and select the **TCP** tab. Pick a port (or let OpenFlare choose the lowest free one), optionally add a host name label, and list the client networks allowed to connect.

The same operations are on the management API:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/tcp-routes` | List the routes, the cell's port range and the per-Worker limit |
| `POST` | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/tcp-routes` | Create a route |
| `PATCH` | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/tcp-routes/{port}` | Change the host name label or the allow-list |
| `DELETE` | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/tcp-routes/{port}` | Close the port and release it |

```json
{
  "port": 30010,
  "hostname": "mqtt.example.com",
  "allowCidrs": ["203.0.113.0/24"]
}
```

- `port` is optional; it must sit inside the cell's range and be free on that cell.
- `hostname` is a display label for the name your clients dial. Point its DNS at the cell yourself; OpenFlare issues no certificate and does no SNI routing for it.
- `allowCidrs` (1 to 32 entries) is enforced at accept time. An allow-list that admits every address (`0.0.0.0/0` or `::/0`) also needs `"confirmOpenToInternet": true`.

Route changes require step-up authentication in the console and publish through the ordinary cell snapshot. Turning `tcpIngress` off for the installation or the team closes the listeners of existing routes; the routes stay stored and reopen when it is turned back on.

| Error code | Meaning |
| --- | --- |
| `OF_TCP_ROUTE_LIMIT` | The Worker already has the maximum number of routes (16). |
| `OF_TCP_ROUTE_PORT_OUT_OF_RANGE` | The port is outside the cell's TCP range. |
| `OF_TCP_ROUTE_PORT_TAKEN` | Another route on the cell already uses the port. |
| `OF_TCP_ROUTE_POOL_EXHAUSTED` | No free port is left in the cell's range. |
| `OF_TCP_ROUTE_NOT_FOUND` | No route on that port for this Worker. |

## Limits

| Limit | Default | On hit |
| --- | --- | --- |
| Routes per Worker | 16 | `OF_TCP_ROUTE_LIMIT` |
| Accept (wake the Worker and connect) | 30 s | connection closed |
| Idle (no bytes either way) | 5 min | connection closed |
| Lifetime | 24 h | connection closed |
| Connections per Worker on a cell | 256 | new connection closed |
| Connections per cell | 4096 | new connection closed |
| Connections per port | 1024 | new connection closed |
| Per client address | 64 concurrent, 20 new per second | new connection closed |

A connection never queues: when a limit is hit it is closed at once. Half-close is preserved.

## Known gaps

- `socket.opened.remoteAddress` is `undefined`; the Worker does not see the client address.
- No edge TLS termination. Terminate TLS inside the Worker's protocol or in the client tunnel; `startTls()` on an inbound socket is unsupported.
- No UDP.
