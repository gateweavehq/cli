# Changelog

Notable changes to the Gateweave CLI, newest first. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org). Until 1.0, any release may change how things work:
read its entry before moving to it.

From 0.1.1, each release is published to npm and is also a tarball on `pkg.gateweave.com`, the
mirror. The mirror isn't a registry, so nothing updates an address there for
you: change the address to move to a new version. See [Install](README.md#install).

## [0.3.1] - 2027-01-01

Fixes only. One output moved: `gateweave help` now writes its command list to stdout.

### Fixed

- `deploy id` refuses a deployment name longer than 55 characters before anything is created.
  ID adds `-logouts` to the name for its Queue, so a 56- or 57-character name made a Queue name
  over Cloudflare's 63-character limit: the deploy failed only after the plan was confirmed, and
  could leave resources behind. Track's limit stays 57 characters (#39).
- When input ends at a yes/no question, the answer is no. The command stops as declined (exit
  code 7, `declined`) instead of ending with exit code 13 (#40).
- `gateweave --help` and a bare `gateweave` list every command with its summary, as
  `gateweave help` does, instead of printing `deploy track`'s help. An unknown command names every
  command without appending `deploy track`'s help (#46).
- `deploy id` refuses `--no-attachments` before anything runs: ID has no attachment bucket. Track
  keeps the option (#56).
- On Windows, an empty `APPDATA` or `LOCALAPPDATA` counts as unset. Before, the command line kept its
  files relative to the current folder (#55).

### Changed

- `gateweave help`, `gateweave --help` and a bare `gateweave` write the command list to stdout
  instead of stderr, so `gateweave help | less` shows it. One command's help
  (`gateweave <command> --help`) stays on stderr (#46).
- Node 22, the oldest version `engines` promises, is now tested in CI on Linux and Windows (#47).

## [0.3.0] - 2026-12-10

Read this before moving from 0.2.0: three outputs that scripts may rely on have changed.

### Added

- Agent mode: when `NO_DNA` is set to any non-empty value, the CLI never prompts, prints no
  colour or spinners, and writes errors as JSON. `NO_DNA` never means
  `--yes`: a change that needs confirmation stops with exit code 7 and `needs-confirmation`,
  and the error carries the plan. See [For AI agents](README.md#for-ai-agents-no_dna).
- `gateweave help` as a command, and `gateweave help --json` (or `--json --help`), which prints
  every command, option and exit code as JSON from the same catalogue as the help text.
- `--no-json` turns JSON output off, also under `NO_DNA`.
- Child processes the CLI starts get `NO_COLOR=1` when colour is off.

### Changed

- With `--json`, a failure is still the last line on stdout, and the same JSON object is now
  also written to stderr.
- `--json --help` prints the JSON catalogue on stdout instead of the help text on stderr.
- An unknown command is refused before any help text is printed.

## [0.2.0] - 2026-12-05

### Added

- Deploy, check and update a self-hosted Gateweave ID instance with `deploy id`, `doctor id` and
  `update id`.
- Connect a self-hosted ID and Track instance with `connect id track`. The command shows its plan
  before configuring sign-in. In a dedicated Cloudflare account, a second run reused the client
  registration without redeploying a Worker.

### Fixed

- Stop waiting when a child process such as Wrangler, git or pnpm times out.
- Validate deployment inputs, mask sensitive diagnostic output and check resource creation records
  against Wrangler output captured from real deployments.

## [0.1.1] - 2026-11-29

The package is published to npm, there is a command to update a Track deployment, `deploy track`
can keep the account's name out of its output, and it is stricter about what it counts as its own.
It is still early, so read this entry before moving to it. The README describes each command in
full.

### Added

- `gateweave update track` brings a deployment this tool recorded to a newer Track release, using
  the Wrangler and pnpm versions the target pins and Track's own deploy script. It shows a plan (the
  account, both releases, the pending migrations and the release notes it finds) and asks before it
  deploys. It refuses an older release. For an unrecorded deployment it trusts the Worker, database
  and present release you give with `--worker`, `--database` and `--from`; name the bucket with
  `--bucket`, or say there is none with `--no-attachments`. See the README for each step and the
  exit codes.
- `gateweave deploy track --no-account-name` shows the Cloudflare account by its id instead of its
  name, so output pasted into an issue does not carry the address in a name like
  `<email>'s Account`. An error about an `--account` it cannot find repeats what you typed.
  - It changes the plan, the name-in-use error, the list of accounts printed when there are several,
    the closing summary and the `--json` result, whose `account` is then `{ "id" }`.
  - Once the account is chosen, in the output of Wrangler, git and pnpm that the command passes on
    to you, it replaces the name of each account your sign-in reaches with `[account name]`, and the
    address after "associated with the email" (which Wrangler prints after an authentication error)
    with `[email]`. It looks for no other email addresses. Before the account is chosen, account
    names are not replaced yet (that address in Wrangler's output already is), and the error of
    listing Track's releases with git, for one, is printed as it is.
  - It is not complete redaction, and it is not free of side effects. An account named literally
    `email` can still leave the address visible. Wrangler's answers are redacted before the command
    reads them, so an account whose name is part of a resource name (an account named `gateweave`
    and a database named `gateweave-track`, say) can hide that resource from the check for names in
    use. Use an account whose name is not part of the names you deploy.
  - It does not change the record `deploy track` keeps: `deployments.json` still holds the account's
    name. `doctor track` and `update track` have no such option (they exit 2), and what they print can
    show the account's name.

### Changed

- Releases are published to npm from a `v<version>` tag, by a GitHub workflow that npm trusts. It
  signs in with an OIDC token, not an npm token, and the package carries provenance.
  `npx --yes gateweave` runs it. The package is no longer marked private and names this repository.
  - The tag must point at a commit on main and match the version in `packages/cli/package.json`, or
    nothing is published. A prerelease version goes to npm's `next` tag, so `npx gateweave` does not
    run it.
  - The tarball on `pkg.gateweave.com` stays as the mirror. Whichever of the two is written second
    is compared with the first, and a difference stops it. Two releases running at the same moment
    are not covered by that check.
- `deploy track` is stricter about when it counts a Worker, D1 database or R2 bucket as its own.
  It is not a guarantee.
  - Just before Track's own deploy it looks up the planned names again. One that has appeared since
    the plan was made stops it with the name-in-use error (exit 6), before anything is deployed. A
    resource that appears after that look is not caught: a successful deploy can still record a
    Worker or bucket that someone else made in that gap as its own.
  - The record gains `workerCreated` and `bucketCreated`. A record of a deploy that never finished
    no longer claims a Worker or bucket by name alone. A record of a finished deploy still does.
  - After a failed deploy, a D1 database is recorded, with its id, only when its name was free at the
    last look, Track's deploy output on stdout has Wrangler's creation lines for it, and a listing
    afterwards returns it. A bucket is recorded only when its name was free, stdout has its
    creation line, and a listing afterwards shows it. The Worker is never recorded then, because
    Wrangler prints "Uploaded" when it updates a Worker too. So a rerun stops with the name-in-use
    error (exit 6), changing nothing, when the Worker is already there or when a database or bucket
    exists without such a record; choose another `--name`. Otherwise it runs the deploy again.
    What the failed run made stays in the account.
  - After a successful deploy, a bucket's creation line in the output is kept as evidence even when
    the R2 listing after it fails briefly.

Internal: the Node 22 type definitions are updated, and CI and the release script check the tarball
before it is published. The commands are unchanged by either.

## [0.1.0] - 2026-11-26

The first release, with two commands for Gateweave Track. The tests fake Wrangler, git and pnpm.
Both commands were also rehearsed in a real, empty Cloudflare account, `deploy track` also from
the packed tarball. It is still early, so if you can, deploy first into an account that holds
nothing else. The README describes each command in full.

### Added

- `gateweave deploy track` puts Track into your own Cloudflare account. It needs Node 22 or newer
  with npm, git, and Wrangler signed in (`npx wrangler login`, or `CLOUDFLARE_API_TOKEN`).
  - It first reads, changing nothing in Cloudflare: the account (with several, it lists them and
    stops; choose one with `--account` or `CLOUDFLARE_ACCOUNT_ID`), Track's newest release (or
    `--release`), whether R2 is on when attachments are wanted, and whether a Worker, D1 database
    or R2 bucket of the planned names already exists. An existing one stops it, unless its
    deployment record names it; for the D1 database, a recorded database id must match too.
  - It shows the plan and asks before creating anything. The plan lists:
    - the account and the release
    - the Worker and the D1 database, named by `--name` (default `gateweave-track`)
    - the R2 bucket `<name>-files`, unless you pass `--no-attachments`
    - the Durable Objects the release declares
    - the secret `BETTER_AUTH_SECRET`, by name only

    `--yes` answers for you. If it needs to deploy and has neither a terminal nor `--yes`, it
    exits 7.
  - It then runs Track's own `pnpm run deploy` at that release tag. That script creates the
    resources, sets `BETTER_AUTH_SECRET` and applies the migrations.
  - It checks the address from outside, retrying for about two minutes. If every check passes, it
    says what it made and what to do next: create the first account, which owns the server, and
    set `BETTER_AUTH_URL` for MCP. If a check fails, it exits 9.
  - It keeps a record of names, ids and progress in `deployments.json`, with no secrets in it.
    The file is under `%APPDATA%\gateweave` on Windows, and under `$XDG_CONFIG_HOME/gateweave` or
    `~/.config/gateweave` elsewhere.
  - Run the same command again to retry an unfinished deploy at the recorded release. A finished
    deploy is only checked.
  - `--json` prints one object, or `{ "ok": false, "code", "reason" }` on failure. The README lists
    the exit codes 0 to 9.
- `gateweave doctor track` says what is wrong with a Track deployment, in words.
  - Each finding has a status (`ok`, `warn` or `fail`), a message and, where there is one, the
    fix.
  - It looks at:
    - the Worker and the required secrets
    - the release, against Track's newest
    - migrations not yet applied
    - sign-up, and whether a first account exists
    - signs that MCP is on
    - given an address, the same outside checks that `deploy track` ends with
  - It changes nothing in Cloudflare and uses secrets' names only.
  - It reads the record `deploy track` keeps. For a deployment made another way, pass `--name` and
    `--url`.
  - It exits 1 when any finding is a `fail`.
  - With `--json`, a completed check prints an array of `{ "id", "status", "message", "fix" }`,
    with `fix` null when there is none. A command error prints `{ "ok": false, "code", "reason" }`.
- `gateweave --version` prints the version.
- Install without cloning. With Node 22 or newer and npm, run the release's tarball address with
  `npx --yes`, as the README's Install section shows.
  - Each release folder has a `SHA256SUMS` file to check with `sha256sum -c`.
  - `https://pkg.gateweave.com/cli/latest.json` names the newest stable release. It gives the
    tarball address, the SHA-256, npm's `integrity`, the commit the release was built from, and
    when it was published.
  - A release never changes once it is there.

### Security

- In the `deploy track --json` result, `account` holds only the account's `id` and `name`. It
  leaves out the rest of Wrangler's account record, which can hold an email address. The name is
  kept as Wrangler returns it, so an address in it still shows. Cloudflare's default name,
  `<email>'s Account`, holds one.
