---
title: Features
description: Turn optional OpenFlare features on or off for the whole installation or for one team, from the console, the of CLI or the management API, and what hiding a feature does and does not affect.
---

OpenFlare keeps a **feature registry**: a list of optional platform features, each with a stage, a default, the scopes it can be switched at, its dependencies and the surfaces it owns (console navigation, console pages, management API routes, background jobs and MCP tools). Turning a feature off hides those surfaces without restarting the control plane. It does not delete resources or stop Workers that already use them.

## Scopes

- **Instance.** The installation administrator turns a feature on or off for every team. The instance state is the ceiling: when the instance turns a feature off, it is off for every team, whatever the team says.
- **Team.** A team owner can hide a team-scoped feature the instance allows, for that team only. A team can also opt into a beta or labs feature, but only when the administrator has enabled it at the instance.

A feature can also be **unavailable**: a dependency is off, the deployment did not install a pipeline it needs, or no cell reports a capability it needs. An unavailable feature starts no new work, but its pages stay visible so existing resources can still be inspected.

## Registered features

All features below are stable and default on.

| Feature | Scopes | Depends on | Needs |
| --- | --- | --- | --- |
| `apps` | instance | | a cell with standalone containers |
| `workerContainers` | instance | | a cell with containers |
| `imageBuilds` | instance | `apps` | the image-build pipeline |
| `gitDeploy` | instance | | the Git deployment pipeline |
| `previews` | instance | | |
| `browserRun` | instance | | a cell with the browser capability |
| `analytics` | instance | | a cell with Analytics Engine |
| `mcp` | instance | | |
| `queues` | instance, team | | |
| `hyperdrive` | instance, team | | |
| `workflows` | instance, team | | |
| `durableObjects` | instance, team | | |
| `r2PublicAccess` | instance, team | | |
| `d1TimeTravel` | instance, team | | |

The six team-scoped entries are core primitives. A small team that does not use them can hide them to keep its console uncluttered.

### Labs features

Labs features are off by default. Each needs an explicit override at every scope it lists: the administrator enables it for the installation, then a team opts in.

| Feature | Scopes | Depends on | Needs |
| --- | --- | --- | --- |
| `tcpIngress` | instance, team | | a cell with a TCP ingress port range |

`tcpIngress` lets a Worker accept raw TCP connections through TCP routes. See [Inbound TCP for Workers](/guides/worker-tcp-routes/). Turning it off closes the listeners of existing routes; the routes stay stored and reopen when it is turned back on.

## Extension features

A registered out-of-process extension can declare optional features in its
manifest. They appear in the same registry and console settings page as core
features, listed under their extension's name with localized names and
descriptions. They are beta or labs, instance-scoped and off by default;
operators enable them through the unchanged feature override table.

An enabled extension feature is **unavailable** with reason
`extension_missing` when the extension is not registered, offline or
unhealthy. A degraded extension keeps its features available and its status
reason is shown. The extension reads the effective state of its own features
through `GET /api/internal/extensions/features` and must stop acting on a
feature that is off or unavailable. Removing an extension hides its features
but keeps their overrides, so reinstalling restores the previous state.

## What hiding a feature does

When a feature is off for an installation or a team:

- its console navigation entries and pages disappear (direct links land on a "feature off" page);
- its management API routes answer `404` with error code `OF_FEATURE_DISABLED` and the feature id;
- its operations are removed from the OpenAPI document and the MCP tool list;
- its background jobs that are marked to pause stop doing work for that scope;
- cell-wide lists (for example all queues on a cell) leave out the rows of a team that hid the feature.

What it does **not** do:

- Workers that already bind the feature keep running and serving. The Worker deploy, settings and bindings path is core, so a team that hid Queues or Durable Objects can still deploy a Worker that binds them.
- Existing resources are not deleted. Turning the feature back on shows them again.
- The feature API itself, core routes and the internal runner and cell channels stay reachable, so the feature can always be turned back on.

## Console

- **Installation:** administrators open **Settings → Features**. Each feature shows its status, stage, whether an override is set and, when unavailable, why. Turning a feature off first shows an impact preview with counts of resources that keep running. **Reset** removes the override and returns the feature to its default.
- **Team:** team owners see a **Team features** panel for each team they own on their workspace page. It shows the team status, the instance ceiling and the team override.

## CLI

`of features` (unreleased CLI) lists and switches features through the control plane:

```sh
of features list                          # the profile's team
of features list --scope instance         # the installation
of features impact queues                 # what keeps running if you disable it
of features disable queues --team team-a
of features enable queues --team team-a
of features reset queues --team team-a    # back to the registry default
of features disable mcp --scope instance  # needs the master token
```

Team scope is the default and uses `--team` or the profile's team. Every command accepts `--json` and `--profile <name>`. See the [CLI reference](/reference/cli/).

## Who can change what

| Scope | Read | Write |
| --- | --- | --- |
| Instance | any signed-in caller (members see only ids and on/off) | the master token |
| Team | team members (non-owners see only ids and on/off) | the team owner, with the member credential or a console session, or the master token |

Personal member API keys cannot write team features. Writes follow these rules:

- **Compare-and-swap.** Every write carries the revision it read. A stale revision fails with `OF_FEATURE_CONFLICT`; read again and retry.
- **Instance ceiling.** A team cannot turn on a feature the instance turned off (`OF_FEATURE_UNAVAILABLE`, reason `instance_off`).
- **Step-up.** Writes are the step-up actions `system.features.update` and `teams.features.update`. When step-up is required (`OF_STEP_UP_REQUIRED`), confirm in the console first.
- **Audit.** Every change is audited as `feature.update`, with its scope.

Deleting a team deletes its overrides, so a new team that reuses the id starts from the defaults.

## Management API

| Operation | Endpoint |
| --- | --- |
| Resolve every feature | `GET /api/v1/features` |
| Instance impact preview | `GET /api/v1/system/features/{id}/impact` |
| Set or clear an instance override | `PUT /api/v1/system/features/{id}` with `{"enabled": true \| false \| null, "revision": n}` |
| Resolve a team's features | `GET /api/v1/teams/{teamId}/features` |
| Team impact preview | `GET /api/v1/teams/{teamId}/features/{id}/impact` |
| Set or clear a team override | `PUT /api/v1/teams/{teamId}/features/{id}` with the same body |

`enabled: null` clears the override. Other replicas of the control plane pick up a change within about five seconds.

## For contributors

Every new optional feature must be registered in `packages/control/src/features.ts` with every surface it owns. See [AGENTS.md](https://github.com/becoolme/openflare-control/blob/main/AGENTS.md) and the "Registering an optional feature" section of [runtime settings](https://github.com/becoolme/openflare-control/blob/main/docs/runtime-settings.md#registering-an-optional-feature).
