# Update from the web, and confirming that it is you

Phase 13. The decisions, and exactly where it is, are in `RECORD/2026-12-27.self-update`.

| Phase | Deliverable | Done when |
|---|---|---|
| 13a. Confirming (written, not tested) | Administrators confirm what matters with a passkey or a code by mail, as they choose | A session of somebody else cannot take the server |
| 13b. Notice (written, not tested) | Administrators see that there is a new version, with the command or the button | Server shows it, and `updateCheck: false` turns it off |
| 13c. Button (written, not tested) | `selfUpdate.enabled` in the chart: an updater checks who signed the chart and runs `helm upgrade` | An update, and one that fails and is undone, in a real k3s |
| 13d. Tests, docs and pull request | Tests of the server and of the editor, STACK, README and the one of the chart | Every check of `STACK.md` passes |

```mermaid
gantt
    title Update from the web
    dateFormat YYYY-MM-DD
    Confirming, notice and button, the code :active, a, 2026-12-27, 1d
    Tests of the server and the editor      :b, after a, 1d
    Trial in k3s                            :c, after b, 1d
    Docs and pull request                   :d, after c, 1d
```

## Risks

- An update between two published releases that both have this can only be tried after two releases. Try it in a cluster that does not matter first.
- The updater can write the Secrets of its namespace, so 1sight needs one of its own.
- With `cosign` and `helm`, the image is larger. It was not measured yet.
