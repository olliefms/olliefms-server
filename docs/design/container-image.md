# The container image: decisions

A record of what was chosen for the image leftovers of issue #26 (2026-12-22)
and why. The code is `Dockerfile`, `scripts/image/` and the last steps of
`.github/workflows/ci.yml`. Nothing here changes how the image is run or
configured.

## How the image's packages are chosen

`npm ci --omit=dev --omit=peer` still installs packages the lockfile marks
`devOptional`: npm drops those only when dev and optional are both omitted. In
this lockfile that is drizzle-kit, vitest, tsx, esbuild and what they need.
`--omit=optional` is not the way out, because the server's own tree has
optional packages (pg's `pg-cloudflare`).

So `scripts/image/prune.ts` works out the production tree from the lockfile and
removes the rest:

- It starts at the root's `dependencies`, `optionalDependencies` and
  `peerDependencies`, and follows each package's `dependencies`,
  `optionalDependencies` and non-optional peers, looking each name up as node
  does: the package's own `node_modules`, then each parent's.
- An optional package that npm did not install is skipped with what only it
  needs, and counted apart from the dev-only packages.
- Links in `.bin` that no longer lead anywhere go, and so do the removed
  packages' entries in npm's `node_modules/.package-lock.json`.
- The build fails on a lockfile it does not understand, a required package that
  is missing, a dev tool that is left, or an `npm ls` that finds a problem.

CI then checks the built image again, from outside: no dev tools by name, no
broken links, no leaked devDependencies, nothing extraneous to npm.

## Decisions

- **CI1. The script is a file with tests, not text in the Dockerfile.** It is
  TypeScript like the rest of the repository, and node runs it directly, so
  the build stage needs no tool of its own. Tests build small trees on disk
  and prune them. It takes the directory to prune as an argument and has no
  default, so running it by hand in a checkout does nothing.
- **CI2. A devDependency may be in the image when production needs it too.**
  The check used to fail for any devDependency on disk, which would have failed
  a good image the day a package was in both trees. It now asks the same
  production tree the prune uses. The checks by name (esbuild, vitest and the
  others) do not use that tree, so a mistake in it does not silence them, and
  they still fail if production starts to need one of those tools: that should
  be a decision, not a side effect. The other devDependencies (typescript,
  biome, the type packages, testcontainers) have only the tree, which is why it
  has its own tests, and CI's log names any it lets through.
- **CI3. No devDependencies is a pass.** npm removes the field with its last
  entry. A field that is there and is not an object still fails.
- **CI4. Every CI run says what the image weighs and what changed.** The job
  summary shows the whole image, `node_modules`, `dist` and the rest, next to
  main's last build; the numbers are also in the `image-size` artifact. Most
  self-hosted servers publish only a total, if that; splitting it says at once
  whether a dependency, our own bundled data or the node base image grew.
- **CI5. The size is the exported file system.** Docker's own figure counts
  differently from one version and image store to the next, so it would move
  when the runner is updated. This one is what the image takes unpacked, as a
  tar stream; the download is smaller. The parts are measured the same way.
- **CI6. The size is reported, not limited.** A limit would mostly fail on node
  base image updates, which nobody here controls.
- **CI7. Main's size is kept in the Actions cache.** That needs no token, no
  branch of numbers and no outside service. GitHub drops a cache nobody has
  read for a week; the next run then shows its size with nothing to compare,
  and the next build of main records it again. Re-running an old build of main
  records that build until the next one, and a branch behind main is compared
  with a newer main on its push run (the pull request run builds the merge). The
  summary names the commit it compared with.
