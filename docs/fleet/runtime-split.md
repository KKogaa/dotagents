# Fleet commands after the runtime split

`fleet-route` used to route, run workers and merge. It now only routes; workers belong to
`fleet-worker` and merging to `fleet-merge`. Arguments, output and exit codes are unchanged.

| Old command | New command |
|---|---|
| `fleet-route spawn` | `fleet-worker spawn` |
| `fleet-route wait` | `fleet-worker wait` |
| `fleet-route send` | `fleet-worker send` |
| `fleet-route approve` | `fleet-worker approve` |
| `fleet-route deny` | `fleet-worker deny` |
| `fleet-route handoff` | `fleet-worker handoff` |
| `fleet-route cleanup` | `fleet-worker cleanup` |
| `fleet-route autonomy` | `fleet-worker autonomy` |
| `fleet-route merge` | `fleet-merge` |
| `fleet-route merge-watch` | `fleet-merge merge-watch` |

`pick`, `sync`, `usage`, `mark`, `roles`, `permissions` and `foreman-cycle` stay on `fleet-route`.

## Old names

The old forms still work for one release, so live workers, running merge watchers and an
already installed cleanup timer need nothing. Each prints
`fleet-route <cmd> is now <tool> <cmd>` on stderr, except `merge-watch`, which is silent.
After updating:

1. Run `bin/dotagents setup` to link the new tools and rewrite the
   `dotagents-cleanup.timer` unit to `fleet-worker cleanup`.
2. Replace the old names in your own scripts, aliases and permission rules.

The aliases are removed in a later release.
