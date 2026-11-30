# Public Listing Decision (Unlisted, Self-Hosted)

## Decision

**Conclusion:** Based on the engineering and distribution tradeoffs below, the decision (KIAN-1241) is **not** to make Tab Volume Booster a public (listed) extension on addons.mozilla.org (AMO). The extension stays **unlisted and self-hosted via GitHub Releases**: `.github/workflows/release.yml` signs `--channel=unlisted` builds through Mozilla's signing service and publishes each signed `.xpi` plus an `updates.json` update manifest as a GitHub Release.

## Tradeoffs Against Going Public (Listed on AMO)

1. **`update_url` prohibition and update-check impact.** Listed AMO add-ons cannot declare `browser_specific_settings.gecko.update_url` (`web-ext lint` rejects it without `--self-hosted`), because Firefox updates listed add-ons natively through AMO. Removing `update_url` would require removing or replacing the `updates.json` update-status check in `background.js` / `popup.js`; keeping only the version and GitHub link in the footer would be the KISS option.
2. **AMO human review scrutiny.** Injecting `Access-Control-Allow-Origin` and `Access-Control-Allow-Credentials: true` with `webRequestBlocking` over `http://*/*` and `https://*/*` triggers human review on AMO. The extension is easy to audit (plain unminified JS, zero dependencies, `data_collection_permissions.required: ["none"]`, header injection restricted strictly to `types: ['media']` on user-activated tabs and scoped to the exact `requestOrigin`), but listed submissions add review delays (hours to days) and require reviewer notes justifying CORS and credentialed media handling.
3. **Release cadence and CI changes.** `.github/workflows/release.yml` currently signs `--channel=unlisted` automatically in minutes on every `manifest.json` version bump on `main`. Listed publishing cannot safely auto-submit on every push without jamming AMO's review queue, and would require switching to manual or tag-triggered releases (`workflow_dispatch` or `v*` tags) with non-blocking submission.
4. **Public listing and support overhead.** Listing publicly requires adding a `LICENSE` file (the repo currently has none), expanding `README.md`, maintaining AMO store metadata, screenshots, and a privacy disclosure, and handling public user expectations around Web Audio limitations (DRM/EME players such as Netflix and Spotify, and closed shadow DOM players).

## Sharing with Friends While Unlisted

Unlisted builds are still Mozilla-signed (`--channel=unlisted`), so friends can install directly from GitHub Releases by downloading the `.xpi` asset from `releases/latest`. Standard release Firefox installs it with no `about:config` tweaks and no Developer Edition; Firefox shows one *"Allow github.com to install an add-on?"* prompt. The add-on then auto-updates indefinitely through `update_url` (`updates.json`) as long as the repository remains public.

### Optional Future Ergonomics

While staying unlisted, installation could be simplified by attaching a stable-named `tab-volume-booster.xpi` asset to each release and adding a direct install link to `README.md`:

`https://github.com/KianBahasadri/tab-volume-booster/releases/latest/download/tab-volume-booster.xpi`

That would provide a permanent 1-click install URL. This is a possible future improvement, not current behavior.

### What Listed Would Have Added

Three AMO-listed benefits were intentionally traded off:

- No third-party site install warning banner.
- Firefox Sync across devices (unlisted add-ons do not sync via Firefox Sync).
- AMO search discoverability.

### Revisiting the Decision

If the decision is ever revisited, the existing add-on ID (`tab-volume-booster@kianbahasadri.github.io`) can be transitioned from unlisted to listed in the AMO Developer Hub without minting a new ID.
