# omp-accounts

Multi-OAuth-account management for [Oh My Pi](https://github.com/can1357/oh-my-pi): list and pin accounts, limit which accounts a project may use, and set fallback models for low quota.

omp picks the account for every request. This extension never rotates accounts itself; its commands steer omp's choice.

Requires omp with `sessions.restrict` and the settings registry. Tested on **omp 19.8.14**.

## Installation

```sh
omp plugin install git+https://git.hyperide.ai/ultrabricks/omp-accounts.git
omp plugin upgrade omp-accounts   # after releases
```

Restart omp after installing (extension modules load at session start).

Development checkout:

```sh
omp plugin link /path/to/omp-accounts
```

## Commands

```
/accounts                                  same as /accounts list
/accounts list [provider|all]              accounts with quota and the active one
/accounts set <account>                    pin an account to this session
/accounts unset                            release the pin

/accounts project allow <account…>         use only these accounts in this directory
/accounts project clear [all]              remove the rule for the current provider, or all
/accounts project status                   rules in effect here

/accounts policy set <account> [priority=N] [reserve=PCT] [reclaim=PCT]
/accounts policy unset <account>
/accounts policy status

/accounts drain <hours>|off|status         use up accounts whose weekly quota resets soon

/accounts login [provider]                 pre-fills /login in the editor
/accounts logout [account]                 remove a stored account

/model-fallback set <model> <fallback> [more…]
/model-fallback unset <model>
/model-fallback reserve <percent>
/model-fallback status
```

`/accounts list` shows every quota window the provider reports for each account, with the time to its reset. Which windows exist depends on the provider and plan: Claude and ChatGPT Plus have 5-hour and weekly ones, for example.

`<account>` is the number from `/accounts list`, an email, or an account id. Commands act on the current model's provider.

### Accounts per project

```
cd ~/work/corp
/accounts project allow 1
```

The rule covers that directory and everything below it; the nearest directory with a rule for the provider wins. Subagents follow the main session's directory. If no allowed account can serve a request, it fails: other accounts and API keys of that provider are not used. Providers without a rule are unaffected.

This is a routing rule, not a security boundary:

- It covers agent sessions and their subagents. Helper requests that omp sends under a different session id are not covered.
- If the config file is malformed, rules are not applied and an error is shown.
- With `--no-session`, isolated subagents running in worker threads (nine or more at once) cannot find the project directory.

### Account policies

Policies are stored in omp's `auth.accountPolicies`:

- `priority`: higher is used first among healthy accounts
- `reserve`: remaining quota percentage omp avoids spending on this account
- `reclaim`: running sessions return to this account once it has this much quota left

A manual pin (`/accounts set`) is not moved by policies.

### Using up quota before it resets

```
/accounts drain 24
```

Accounts whose weekly or longer quota resets within 24 hours are used first, down to zero, so the remainder is not lost. `2d` means two days; the limit is 30 days. The soonest reset goes first. The rule applies to all providers and all sessions, and is checked about once a minute.

It works by raising the account's policy (priority, no reserve) in memory while it qualifies; your own policies in `config.yml` are not changed. omp still skips an account while its 5-hour quota is spent. Running sessions switch accounts too, which costs one prompt-cache rebuild. Sessions pinned with `/accounts set` do not move.

### Model fallback

```
/model-fallback set anthropic/claude-opus-4-6 anthropic/claude-sonnet-4-6
/model-fallback reserve 15
```

This writes omp's `retry.fallbackChains` and `retry.usageReservePct`, and turns on `retry.usageAwareFallback`. omp tries your other accounts of the provider first, then the fallback models, and returns to the primary model after its cooldown. The reserve is one threshold for all models.

By default omp asks before switching at the reserve. To switch without asking: `omp config set retry.usageReservePolicy auto`.

## Upgrading from 0.3

- `/accounts rotation` and smart rotation are gone. Use `/accounts policy` to prefer an account.
- `/accounts auto` is gone; use `/accounts unset`. `/accounts ceiling` is gone; use `/model-fallback`.
- Ceilings with a fallback move to omp settings at the first start. The strictest one sets the shared reserve, unless you already set `retry.usageReservePct`.

## Configuration

Project rules and the drain rule are in `<agent dir>/accounts.config.json` (`$PI_CODING_AGENT_DIR` or `~/.omp/agent`). Values are omp identity keys, as listed by `omp usage accounts`:

```json
{
  "drainHours": 24,
  "projects": {
    "/Users/me/work/corp": { "anthropic": ["email:me@corp.com|org:1234"] }
  }
}
```

Everything else is in omp's `config.yml`.

## License

MIT
