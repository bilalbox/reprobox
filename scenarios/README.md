# Repo-Local Challenge Scenarios

Each directory under `scenarios/<nn>-<slug>/` defines a self-contained challenge bundled directly into the app by Vite (`src/challenges/loader.ts`):

```text
scenarios/<nn>-<slug>/
  scenario.json    # Manifest (id, order, track, nodes, uploads, setupCommands, flagSha256, hints)
  assets/          # Files uploaded automatically via uart3 on boot (setup scripts, configs, .jar)
  src/             # Optional Java sources + build.sh to produce assets/*.jar
```

## Adding a Scenario

1. Create `scenarios/<nn>-<slug>/scenario.json` matching `ChallengeScenario` in `src/challenges/types.ts`.
2. Put any scripts, configs, or pre-built `.jar` files in `assets/` (kept under 16 MiB per file).
3. Compute `flagSha256` with `printf "FLAG{your_flag}" | sha256sum`.
4. Run `npm run typecheck && npm run build` to verify Vite bundles the manifest and assets cleanly.
