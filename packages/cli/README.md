# gateweave

The Gateweave command line: deploy a Gateweave product into your own Cloudflare account.

Run it from npm, with Node 22 or newer and nothing else installed:

```sh
npx --yes gateweave --version
npx --yes gateweave deploy track --help
```

Each release is also a tarball on `pkg.gateweave.com`, the mirror. Whichever of npm and the mirror is
written second is compared with the first, and a difference stops it; two releases running at the
same moment are not covered. `npx` runs the mirror's tarball from its address:

```sh
npx --yes https://pkg.gateweave.com/cli/<version>/gateweave-<version>.tgz --version
```

[`cli/latest.json`](https://pkg.gateweave.com/cli/latest.json) names the newest stable release (a
prerelease never changes it), with its
SHA-256 and the `integrity` that npm keeps in a lockfile, and each release's folder has a
`SHA256SUMS`. A release never changes once it is there. Unlike the npm package, the mirror's
tarballs aren't seen by `npm update`, Dependabot and Renovate: change the address to move to a new
one.

See the [repository](https://github.com/gateweavehq/cli) for what the commands do.

## `gateweave connect id track`

```
gateweave connect id track [--id-url <address>] [--track-url <address>] [--keep-secret-at <path>]
                           [--id-name <name>] [--track-name <name>] [--account <id>] [--yes] [--json]
```

Connects a Track deployment to an ID deployment, so Track signs people in through ID. Both must be
deployments this tool made and recorded (`gateweave deploy id`, `gateweave deploy track`). With
several of one product in the account, choose with `--id-name` or `--track-name`. `--id-url` and
`--track-url` replace the recorded addresses, such as a Custom Domain you added since.

1. **Looks, changing nothing:** the secrets each Worker has (by name), whether ID's
   `/.well-known/openid-configuration` answers and with which issuer, whether Track's sign-in page
   already shows a provider, and whether Track is already registered with ID, with one fixed
   `SELECT` on ID's database.
2. **Shows the plan and waits for a yes:** both deployments and their addresses, and every setting
   by name, each marked `set now` or `already set; left as it is`. `--yes` answers for you; without
   a terminal and without `--yes` it stops at once.
3. **On ID:** sets `BETTER_AUTH_URL` to ID's address if it is unset, and `OIDC_PAIRWISE_SECRET` if it
   is unset, to 48 random bytes in base64, made here.
4. **Registers Track with ID's own `apps:add`**, from ID's release in your cache folder, against the
   deployed database: app `track`, redirect URI `<track>/api/auth/callback/oidc` and back-channel
   logout URI `<track>/api/auth/backchannel-logout/oidc`. Its output stays in memory; the command
   reads the client id and secret from its `client id:` and `client secret:` lines, and if the
   output has another form it stops and shows none of it.
5. **On Track:** sets `OIDC_CLIENT_SECRET`, `OIDC_CLIENT_ID`, `OIDC_ISSUER` and `OIDC_PROVIDER_NAME`
   (`Gateweave ID`), and `BETTER_AUTH_URL` if it is unset, which also turns MCP on.
6. **Checks:** ID's discovery answers with the issuer, Track's sign-in page shows "Continue with
   Gateweave ID", and the findings `doctor id` (`oidc-provider`) and `doctor track`
   (`sign-in-provider`) report for the connection are all `ok`.

Every value goes to `wrangler secret put` on stdin, never as an argument. A setting that is already
set is left alone, so a second run registers nothing again and replaces no secret; it only checks.
If ID already has Track registered but Track's `OIDC_CLIENT_SECRET` is not set (a run cut short in
between), the command stops and says how to recover, because ID shows a client secret once and keeps
only its hash. If Track already has a client of another provider, it stops and changes nothing.

**The issuer cannot change.** ID's `BETTER_AUTH_URL` becomes the issuer that apps compare, and
passkeys are bound to it for good. Once any app has signed anyone in, it can never change. Choose
the address people will always use before you run this: give ID a Custom Domain first and pass it
with `--id-url`.

**`workers.dev` has a limit.** Two Workers on `workers.dev` cannot reach each other unless each has
`global_fetch_strictly_public` in its `compatibility_flags`. Until then Track's sign-in through ID
fails with Cloudflare's error 1042, and ID's back-channel logout cannot reach Track. A
[Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) on
each Worker is the setup that works. The plan warns about both whenever an address is on
`workers.dev`.

**What to keep, and where.** `OIDC_PAIRWISE_SECRET` is the one value you must keep: it gives each app
its own id for each person, and losing or changing it gives everybody a new id in every app.
Cloudflare cannot show a secret back. When this run makes it:

- with `--keep-secret-at <path>`, it is written to that new file (mode 600 where the system has file
  modes) before it is set on ID. The path must be outside the folder you run the command from, and
  the file must not exist yet. Move the value into your password manager.
- without it, it is shown once on the terminal, with words to keep it. With `--json`, or without a
  terminal, the command refuses instead and asks for `--keep-secret-at`, so the value never lands
  in JSON or a log.

Nothing else needs keeping. The client secret goes from `apps:add` to Track and is never shown. No
secret, token or Wrangler sign-in is printed, logged, written to the record, to the working
directory or to the system's temporary folder; the generated and captured values join the output
filter, so even a child process that echoes one shows `[secret]`. The record keeps which Track
is connected to which ID, the issuer and the client id.

With `--json`, stdout holds one object: the result, or `{ "ok": false, "code", "reason" }`.

| Exit code | Meaning                                                                                                                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0         | Connected, or already connected, and every check passed                                                                                                                                               |
| 1         | Something unexpected; the reason says what                                                                                                                                                            |
| 2         | Wrong usage: an unknown option, an address that is not `https://<host>`, a `--keep-secret-at` inside the working directory or already there, or none given where it is needed                         |
| 3         | A requirement is missing: a deployment not recorded, a Worker gone, a list it could not read, an issuer other than the one given, Track registered without its secret, or Track with another provider |
| 4         | The account: several to choose from, or the one named is not reachable                                                                                                                                |
| 7         | No yes: declined, or no terminal and no `--yes`; nothing was changed                                                                                                                                  |
| 8         | Setting a secret, installing ID's release or its `apps:add` failed; the reason says what to do                                                                                                        |
| 9         | Connected, but a check failed, or ID's discovery did not answer before registering                                                                                                                    |

## License

[AGPL-3.0-only](LICENSE).
