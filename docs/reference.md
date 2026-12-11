# Command reference

Every command and option of the `gateweave` command line, generated from the same catalogue as `--help` and `gateweave help --json`. Version 0.3.0.

## For agents

- Set `NO_DNA=1`: output is JSON by default and nobody is asked a question.
- Read `gateweave help --json` for this catalogue as JSON.
- `--json` prints one JSON object.
- With `NO_DNA` set, errors are JSON on stderr.
- `--yes` is never assumed: show the plan to the person you act for first.

See [For AI agents](../README.md#for-ai-agents-no_dna) in the README.

| Command                                                     | What it does                                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [`gateweave deploy track`](#gateweave-deploy-track)         | Deploy Track into your Cloudflare account and check it from outside.                 |
| [`gateweave deploy id`](#gateweave-deploy-id)               | Deploy ID into your Cloudflare account and check it from outside.                    |
| [`gateweave doctor track`](#gateweave-doctor-track)         | Say what is wrong with a Track deployment, in words. Changes nothing.                |
| [`gateweave doctor id`](#gateweave-doctor-id)               | Say what is wrong with an ID deployment, in words. Changes nothing.                  |
| [`gateweave update track`](#gateweave-update-track)         | Bring a Track deployment to a newer release, keeping its names.                      |
| [`gateweave update id`](#gateweave-update-id)               | Bring an ID deployment to a newer release, keeping its names.                        |
| [`gateweave connect id track`](#gateweave-connect-id-track) | Connect a Track deployment to an ID deployment, so Track signs people in through ID. |

## gateweave deploy track

Deploy Track into your Cloudflare account and check it from outside.

```sh
gateweave deploy track [options]
```

| Flag                | Short | Value      | Default            | Env var                 | Description                                                                                        |
| ------------------- | ----- | ---------- | ------------------ | ----------------------- | -------------------------------------------------------------------------------------------------- |
| `--name`            | —     | `<name>`   | gateweave-track    | —                       | Names the Worker, the D1 database and the R2 bucket (&lt;name&gt;-files). Default: gateweave-track |
| `--release`         | —     | `<vX.Y.Z>` | the newest release | —                       | A release of Track. Default: the newest.                                                           |
| `--account`         | —     | `<id>`     | —                  | `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account, when the sign-in reaches several. Default: CLOUDFLARE_ACCOUNT_ID.          |
| `--no-attachments`  | —     | —          | —                  | —                       | Deploy without the R2 bucket: attached files are off.                                              |
| `--no-account-name` | —     | —          | —                  | —                       | Print only the Cloudflare account id, never its name.                                              |
| `--yes`             | `-y`  | —          | —                  | —                       | Create without asking. Needed when there is no terminal.                                           |
| `--json`            | —     | —          | —                  | —                       | Print the result, or the failure, as one JSON object on stdout.                                    |
| `--no-json`         | —     | —          | —                  | —                       | Print text even when NO_DNA is set, which makes --json the default.                                |
| `--help`            | `-h`  | —          | —                  | —                       | Show this.                                                                                         |
| `--version`         | —     | —          | —                  | —                       | Print the version.                                                                                 |

## gateweave deploy id

Deploy ID into your Cloudflare account and check it from outside.

```sh
gateweave deploy id [options]
```

| Flag                | Short | Value      | Default            | Env var                 | Description                                                                                          |
| ------------------- | ----- | ---------- | ------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------- |
| `--name`            | —     | `<name>`   | gateweave-id       | —                       | Names the Worker, the D1 database and the logout Queue (&lt;name&gt;-logouts). Default: gateweave-id |
| `--release`         | —     | `<vX.Y.Z>` | the newest release | —                       | A release of ID. Default: the newest.                                                                |
| `--account`         | —     | `<id>`     | —                  | `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account, when the sign-in reaches several. Default: CLOUDFLARE_ACCOUNT_ID.            |
| `--no-account-name` | —     | —          | —                  | —                       | Print only the Cloudflare account id, never its name.                                                |
| `--yes`             | `-y`  | —          | —                  | —                       | Create without asking. Needed when there is no terminal.                                             |
| `--json`            | —     | —          | —                  | —                       | Print the result, or the failure, as one JSON object on stdout.                                      |
| `--no-json`         | —     | —          | —                  | —                       | Print text even when NO_DNA is set, which makes --json the default.                                  |
| `--help`            | `-h`  | —          | —                  | —                       | Show this.                                                                                           |
| `--version`         | —     | —          | —                  | —                       | Print the version.                                                                                   |

## gateweave doctor track

Say what is wrong with a Track deployment, in words. Changes nothing.

```sh
gateweave doctor track [options]
```

| Flag        | Short | Value       | Default              | Env var                 | Description                                                                               |
| ----------- | ----- | ----------- | -------------------- | ----------------------- | ----------------------------------------------------------------------------------------- |
| `--name`    | —     | `<name>`    | gateweave-track      | —                       | The Worker, and the D1 database of the same name. Default: gateweave-track                |
| `--url`     | —     | `<address>` | the record's address | —                       | The address to check from outside. Default: the record's.                                 |
| `--account` | —     | `<id>`      | —                    | `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account, when the sign-in reaches several. Default: CLOUDFLARE_ACCOUNT_ID. |
| `--json`    | —     | —           | —                    | —                       | Print the findings as a JSON array on stdout.                                             |
| `--no-json` | —     | —           | —                    | —                       | Print text even when NO_DNA is set, which makes --json the default.                       |
| `--help`    | `-h`  | —           | —                    | —                       | Show this.                                                                                |

## gateweave doctor id

Say what is wrong with an ID deployment, in words. Changes nothing.

```sh
gateweave doctor id [options]
```

| Flag        | Short | Value       | Default              | Env var                 | Description                                                                               |
| ----------- | ----- | ----------- | -------------------- | ----------------------- | ----------------------------------------------------------------------------------------- |
| `--name`    | —     | `<name>`    | gateweave-id         | —                       | The Worker, and the D1 database of the same name. Default: gateweave-id                   |
| `--url`     | —     | `<address>` | the record's address | —                       | The address to check from outside. Default: the record's.                                 |
| `--account` | —     | `<id>`      | —                    | `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account, when the sign-in reaches several. Default: CLOUDFLARE_ACCOUNT_ID. |
| `--json`    | —     | —           | —                    | —                       | Print the findings as a JSON array on stdout.                                             |
| `--no-json` | —     | —           | —                    | —                       | Print text even when NO_DNA is set, which makes --json the default.                       |
| `--help`    | `-h`  | —           | —                    | —                       | Show this.                                                                                |

## gateweave update track

Bring a Track deployment to a newer release, keeping its names.

```sh
gateweave update track [options]
```

| Flag               | Short | Value      | Default            | Env var                 | Description                                                                               |
| ------------------ | ----- | ---------- | ------------------ | ----------------------- | ----------------------------------------------------------------------------------------- |
| `--name`           | —     | `<name>`   | gateweave-track    | —                       | The record's Worker. Default: gateweave-track                                             |
| `--to`             | —     | `<vX.Y.Z>` | the newest release | —                       | The release to reach. Default: the newest.                                                |
| `--account`        | —     | `<id>`     | —                  | `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account, when the sign-in reaches several. Default: CLOUDFLARE_ACCOUNT_ID. |
| `--from`           | —     | `<vX.Y.Z>` | —                  | —                       | The present release of a deployment this tool did not record.                             |
| `--worker`         | —     | `<name>`   | —                  | —                       | The existing Worker of such a deployment.                                                 |
| `--database`       | —     | `<name>`   | —                  | —                       | Its existing D1 database.                                                                 |
| `--bucket`         | —     | `<name>`   | —                  | —                       | Its existing R2 bucket, or use --no-attachments.                                          |
| `--no-attachments` | —     | —          | —                  | —                       | The deployment has no R2 bucket.                                                          |
| `--yes`            | `-y`  | —          | —                  | —                       | Update without asking. Needed when there is no terminal.                                  |
| `--json`           | —     | —          | —                  | —                       | Print the result, or the failure, as one JSON object on stdout.                           |
| `--no-json`        | —     | —          | —                  | —                       | Print text even when NO_DNA is set, which makes --json the default.                       |
| `--help`           | `-h`  | —          | —                  | —                       | Show this.                                                                                |

## gateweave update id

Bring an ID deployment to a newer release, keeping its names.

```sh
gateweave update id [options]
```

| Flag         | Short | Value      | Default            | Env var                 | Description                                                                               |
| ------------ | ----- | ---------- | ------------------ | ----------------------- | ----------------------------------------------------------------------------------------- |
| `--name`     | —     | `<name>`   | gateweave-id       | —                       | The record's Worker. Default: gateweave-id                                                |
| `--to`       | —     | `<vX.Y.Z>` | the newest release | —                       | The release to reach. Default: the newest.                                                |
| `--account`  | —     | `<id>`     | —                  | `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account, when the sign-in reaches several. Default: CLOUDFLARE_ACCOUNT_ID. |
| `--from`     | —     | `<vX.Y.Z>` | —                  | —                       | The present release of a deployment this tool did not record.                             |
| `--worker`   | —     | `<name>`   | —                  | —                       | The existing Worker of such a deployment.                                                 |
| `--database` | —     | `<name>`   | —                  | —                       | Its existing D1 database.                                                                 |
| `--queue`    | —     | `<name>`   | —                  | —                       | Its existing logout Queue.                                                                |
| `--yes`      | `-y`  | —          | —                  | —                       | Update without asking. Needed when there is no terminal.                                  |
| `--json`     | —     | —          | —                  | —                       | Print the result, or the failure, as one JSON object on stdout.                           |
| `--no-json`  | —     | —          | —                  | —                       | Print text even when NO_DNA is set, which makes --json the default.                       |
| `--help`     | `-h`  | —          | —                  | —                       | Show this.                                                                                |

## gateweave connect id track

Connect a Track deployment to an ID deployment, so Track signs people in through ID.

```sh
gateweave connect id track [options]
```

| Flag                | Short | Value       | Default              | Env var                 | Description                                                                                                                                                                                               |
| ------------------- | ----- | ----------- | -------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--id-url`          | —     | `<address>` | the record's address | —                       | ID's address, which becomes the issuer for good. Default: the record's.                                                                                                                                   |
| `--track-url`       | —     | `<address>` | the record's address | —                       | Track's address, for its redirect URIs. Default: the record's.                                                                                                                                            |
| `--keep-secret-at`  | —     | `<path>`    | —                    | —                       | Writes OIDC_PAIRWISE_SECRET, the one value you must keep, to this new file outside the working directory. Without it the value is shown once on the terminal. Needed with --json, and without a terminal. |
| `--id-name`         | —     | `<name>`    | —                    | —                       | The recorded ID Worker, when the account has several.                                                                                                                                                     |
| `--track-name`      | —     | `<name>`    | —                    | —                       | The recorded Track Worker, when the account has several.                                                                                                                                                  |
| `--account`         | —     | `<id>`      | —                    | `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account, when the sign-in reaches several. Default: CLOUDFLARE_ACCOUNT_ID.                                                                                                                 |
| `--no-account-name` | —     | —           | —                    | —                       | Print only the Cloudflare account id, never its name. Addresses are still shown, so an account named after its workers.dev subdomain shows through a workers.dev address.                                 |
| `--yes`             | `-y`  | —           | —                    | —                       | Make the changes without asking. Needed when there is no terminal.                                                                                                                                        |
| `--json`            | —     | —           | —                    | —                       | Print the result, or the failure, as one JSON object on stdout.                                                                                                                                           |
| `--no-json`         | —     | —           | —                    | —                       | Print text even when NO_DNA is set, which makes --json the default.                                                                                                                                       |
| `--help`            | `-h`  | —           | —                    | —                       | Show this.                                                                                                                                                                                                |

## Environment variables

| Name                    | Meaning                                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `NO_DNA`                | Set and not empty: JSON output by default, never a question, errors as JSON on stderr. Never stands for --yes. |
| `NO_COLOR`              | Set and not empty: no colours, here or in the programs this starts.                                            |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account, when --account is not given.                                                           |

## Exit codes

| Code | Name            | Meaning                                                                                   |
| ---- | --------------- | ----------------------------------------------------------------------------------------- |
| 0    | `success`       | Done, or already done                                                                     |
| 1    | `unexpected`    | Something unexpected, or doctor found a fail; the reason says what                        |
| 2    | `usage`         | Wrong usage: an unknown command or option, a bad name, a release that does not exist      |
| 3    | `requirement`   | A requirement is missing: Node, git, npm, a Wrangler sign-in, or a list it could not read |
| 4    | `account`       | The account: several to choose from, or the one named is not reachable                    |
| 5    | `r2-off`        | R2 is off in the account: turn it on, or use --no-attachments                             |
| 6    | `name-taken`    | A planned name is taken by something this tool did not make; nothing was changed          |
| 7    | `not-confirmed` | No yes: declined, no terminal, or NO_DNA without --yes; nothing was changed               |
| 8    | `deploy-failed` | Fetching, installing or the product's own deploy failed                                   |
| 9    | `checks-failed` | Deployed, but a check from outside failed, or the address is unknown                      |
