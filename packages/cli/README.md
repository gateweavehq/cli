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
                           [--id-name <name>] [--track-name <name>] [--account <id>]
                           [--no-account-name] [--yes] [--json]
```

Connects a Track deployment to an ID deployment, so Track signs people in through ID. Both must be
on this tool's record (`gateweave deploy id`, `gateweave deploy track`). With several of one product
in the account, choose with `--id-name` or `--track-name`. A deployment that `gateweave update`
recorded without having made it is used only when named that way, never picked on its own.
`--id-url` and `--track-url` replace the recorded addresses, such as a Custom Domain you added since.
`--no-account-name` keeps the Cloudflare account's name out of the plan, the errors and `--json`,
which then name the account by its id. Addresses are still shown, so an account named after its
`workers.dev` subdomain still shows through a `workers.dev` address.

1. **Looks, changing nothing.** For each Worker: its secrets (`secret list`), and every binding of
   its deployed version (`deployments status`, `versions view`), so a setting kept as a text
   variable in `vars` counts as set too, and its compatibility flags. Then ID's
   `/.well-known/openid-configuration`, ID's D1 database by name, and whether Track is already
   registered with ID, with one fixed `SELECT` on that database. A look that fails, listings that
   disagree, or a deployment split across versions stop the run with exit 3: a setting this tool
   could not see is never taken for one that is not there.
2. **Shows the plan and waits for a yes:** both deployments and their addresses, ID's database by
   name and id, and every setting by name, each marked `set now`, `already set; left as it is` or
   `already set as a text variable; left as it is`. `--yes` answers for you; without a terminal and
   without `--yes` it stops at once.
3. **On ID:** sets `BETTER_AUTH_URL` to ID's address if it is unset, and `OIDC_PAIRWISE_SECRET` if it
   is unset, to 48 random bytes in base64, made here.
4. **Registers Track with ID's own `apps:add`**, from ID's release in your cache folder, in ID's
   database: app `track`, redirect URI `<track>/api/auth/callback/oidc` and back-channel logout URI
   `<track>/api/auth/backchannel-logout/oidc`. Its output stays in memory. It is read only when it is
   exactly the three lines `apps:add` prints, with a client id and a secret of the shapes ID makes;
   anything else stops the run, and no part of the output is shown, whatever the exit code.
   An existing registration must have the exact back-channel logout URI before connect can use it.
5. **On Track:** sets `OIDC_CLIENT_SECRET`, `OIDC_CLIENT_ID`, `OIDC_ISSUER` and `OIDC_PROVIDER_NAME`
   (`Gateweave ID`), and `BETTER_AUTH_URL` if it is unset, which also turns MCP on.
6. **Checks:** ID's discovery answers with the issuer, Track's sign-in page shows the button with the
   exact provider name, and the findings `doctor id` (`oidc-provider`) and `doctor track`
   (`sign-in-provider`) report for the connection are all `ok`.

Every value goes to `wrangler secret put` on stdin, never as an argument. A setting that is already
set, as a secret or as a text variable, is left alone and never replaced. A text variable's value
is used where it matters: ID's `BETTER_AUTH_URL` names the issuer, and Track's `OIDC_PROVIDER_NAME`
is the button the check looks for, read as the page shows it (`Acme &amp; Co` is `Acme & Co`).
If Track holds `BETTER_AUTH_URL` as a secret, connect checks the selected Track address's public
`/.well-known/oauth-protected-resource` without signing in or following redirects. The response's
`resource` must be exactly the selected address followed by `/mcp`. If this check fails, connect
stops before making changes. Verify the address in Track's deployment configuration and make sure
its public metadata is reachable before running connect again.
Track's `OIDC_CLIENT_ID` and `OIDC_ISSUER` as text variables are kept when they are exactly ID's
client id and issuer, path and all. A secret cannot be read back, so the command stops where it
would have to guess one: Track's `OIDC_PROVIDER_NAME` set as a secret by someone else, a client id
on record that differs from the one ID has registered for Track, or Track's `OIDC_CLIENT_ID` or
`OIDC_ISSUER` as a secret this tool's record does not show it set. The record names a Track setting
as this tool's only once its put is confirmed, by Wrangler or by Track's list; one tried and never
confirmed makes no claim. Each stop says what to do, and changes nothing; the advice to restore a
known client secret also names the settings to remove so the rerun finishes. Every address in a
message, whether given or read from a Worker, is shown without a name and password, whatever
characters the password holds.

Only one run at a time: a run takes the lock file `connect-id-track.lock` beside the record, and
removes it when it ends. A run that finds the file stops, whatever its age: it gives the file's
path, the process id and start time of the run that took it, and whether that process is running
on this machine now. This tool never removes a lock it did not take; delete the file yourself only
once you are sure no run is going.

**The issuer cannot change.** ID's `BETTER_AUTH_URL` becomes the issuer that apps compare, and
passkeys are bound to it for good. Once any app has signed anyone in, it can never change. Choose
the address people will always use before you run this: give ID a Custom Domain first and pass it
with `--id-url`.

**`workers.dev` has a limit.** A Worker reaches another Worker's `workers.dev` address only when
the calling Worker has `global_fetch_strictly_public` in its `compatibility_flags`. Track calls ID
to sign people in, and ID calls Track for back-channel logout. As released, Track has the flag and
ID does not, so signing out of ID does not end Track's sessions on `workers.dev`. The plan reads
each Worker's own flag and warns once for each direction that lacks it. A
[Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) on
Track, or on both, is the setup that works.

**What to keep, and where.** `OIDC_PAIRWISE_SECRET` is the one value you must keep: it gives each app
its own id for each person, and losing or changing it gives everybody a new id in every app.
Cloudflare cannot show a secret back. When this run makes it:

- with `--keep-secret-at <path>`, it is written to that new file, readable by its owner alone where
  the system has file modes, before it is set on ID. The path must be outside the folder you run the
  command from, and the file must not exist yet. Both are checked for the plan and again when the
  file is opened: it is made new, never through a link in its last part, and then looked for where
  its folder really leads, so a folder changed in between cannot carry the value into the working
  directory. Move the value into your password manager.
- without it, it is shown once on the terminal, with words to keep it, before it is set on ID. With
  `--json`, or without a terminal, the command refuses instead and asks for `--keep-secret-at`, so
  the value never lands in JSON or a log.

When ID already has `OIDC_PAIRWISE_SECRET`, nothing is made: `--json` and a run without a terminal
need no `--keep-secret-at`. The keep path can stay on a rerun even if its file already exists.

Nothing else needs keeping. The client secret goes from `apps:add` to Track and is never shown. No
secret, token or Wrangler sign-in is printed, logged, written to the record, to the working
directory or to the system's temporary folder; the generated and captured values join the output
filter, so even a child process that echoes one shows `[secret]`. Every program this tool starts
gets its environment without `NODE_DEBUG` and without `WRANGLER_LOG_SANITIZE`, so Wrangler keeps
its log sanitised; and since Node prints what it hands a child once `NODE_DEBUG` asks for it, every
command stops at once while `NODE_DEBUG` is set. The record keeps which Track is connected to which
ID, the address and issuer, the provider name and the client id, and no field for a secret.

**A run cut short, and what the next run does.** Each run looks again before it changes anything,
so running the same command again is the way to finish:

| Where it stopped                                                                                              | What the next run does                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the yes                                                                                                | Starts over; nothing was changed.                                                                                                                                                                                                                                                                          |
| Setting ID's `BETTER_AUTH_URL`                                                                                | Sets it.                                                                                                                                                                                                                                                                                                   |
| Writing the keep file                                                                                         | Nothing was set on ID; it makes a new value.                                                                                                                                                                                                                                                               |
| Setting the pairwise secret                                                                                   | The keep file is never removed once the put was tried. If ID's list shows the value, the put counted. If the list failed too, the value may be set: keep the file and run again, which makes no new value when ID has one. If the list shows it is not set, delete the file and run again with a new path. |
| ID's discovery not answering yet                                                                              | Leaves ID's settings alone and registers Track once discovery answers.                                                                                                                                                                                                                                     |
| `apps:add` failing before it registered                                                                       | Registers Track.                                                                                                                                                                                                                                                                                           |
| After `apps:add` registered, before Track had the secret (output unreadable, or three failed tries to set it) | The registration needs cleaning up, as the client secret is gone with the run; the message gives the steps: remove the registration (and any Track OIDC settings), then the run after registers anew.                                                                                                      |
| Setting Track's other settings                                                                                | The client id is on record before Track is given anything, and ID has the registration: it sets what is missing and registers nothing again.                                                                                                                                                               |
| The checks                                                                                                    | Changes nothing and checks again.                                                                                                                                                                                                                                                                          |

`gateweave doctor track` and `gateweave doctor id` report the connection at the addresses it was made
on. Doctor track says what it can see from outside: the button by its exact name, and the issuer
Track names in its sign-in page's Content-Security-Policy. The client id Track holds is a secret it
cannot read, and it says so; it says this tool gave Track its client id only when the record shows
this tool set `OIDC_CLIENT_ID`. Doctor id reads ID's database and says whether Track is still
registered with the client id on record. A message that says to run again gives the command with
the options you gave (`--id-name`, `--track-name`, `--id-url`, `--track-url`, `--keep-secret-at`
with its path, `--yes`, `--json`), each quoted where it needs it: single quotes off Windows,
double quotes on Windows, which PowerShell and cmd both read. Inside those double quotes
PowerShell still expands `$name` and cmd still expands `%name%`, so on Windows a path holding
`$` or `%` must be edited by hand before the command is pasted.

With `--json`, stdout holds one object: the result, or `{ "ok": false, "code", "reason" }`.

| Exit code | Meaning                                                                                                                                                                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0         | Connected, or already connected, and every check passed                                                                                                                                                                                                                                                                   |
| 1         | Something unexpected; the reason says what                                                                                                                                                                                                                                                                                |
| 2         | Wrong usage: an unknown option, an address that is not `https://<host>`, an external deployment not named, a `--keep-secret-at` inside the working directory, already there or moved, or none given where it is needed                                                                                                    |
| 3         | A requirement is missing: a deployment not recorded, a Worker or database gone, a look that failed, another run going, `NODE_DEBUG` set, an issuer other than the one given, a setting it cannot read, Track registered without its secret or holding OIDC settings this tool did not set, or Track with another provider |
| 4         | The account: several to choose from, or the one named is not reachable                                                                                                                                                                                                                                                    |
| 7         | No yes: declined, or no terminal and no `--yes`; nothing was changed                                                                                                                                                                                                                                                      |
| 8         | Setting a secret (or not knowing whether it was set), installing ID's release or its `apps:add` failed; the reason says what to do                                                                                                                                                                                        |
| 9         | Connected, but a check failed, or ID's discovery did not answer before registering                                                                                                                                                                                                                                        |

## License

[AGPL-3.0-only](LICENSE).
