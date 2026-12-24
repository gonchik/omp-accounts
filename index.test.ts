import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The registry subpath only exists inside omp; this mirrors the handle methods the extension uses.
const DEFAULTS: Record<string, unknown> = {
	"auth.accountPolicies": [],
	"retry.fallbackChains": {},
	"retry.usageAwareFallback": false,
	"retry.usageReservePct": 10,
	"retry.usageReservePolicy": "confirm",
	"retry.modelFallback": true,
};
let stored: Record<string, unknown> = {};
let overrides: Record<string, unknown> = {};
const flush = mock(async () => {});
mock.module("@oh-my-pi/pi-coding-agent/config/registry", () => ({
	lookup: (id: string) =>
		id in DEFAULTS
			? {
					get: () => overrides[id] ?? stored[id] ?? DEFAULTS[id],
					override: (_scope: unknown, value: unknown) => void (overrides[id] = value),
					clearOverride: () => void delete overrides[id],
					set: (_scope: unknown, value: unknown) => void (stored[id] = value),
					setEntry: (_scope: unknown, key: string, value: unknown) => {
						const next = { ...(stored[id] as Record<string, unknown> | undefined) };
						if (value === undefined) delete next[key];
						else next[key] = value;
						stored[id] = next;
					},
					provenance: () => (id in overrides ? "runtime" : id in stored ? "global" : "default"),
				}
			: undefined,
}));

// Static imports are hoisted above mock.module(), and the mocked module does not exist outside omp.
const {
	default: accountsExtension,
	accountLabel,
	buildSubcommandInlineHint,
	describeLimit,
	effectiveRules,
	findDraining,
	mainCwdFromSessionFile,
	parseConfig,
	parseDrainHours,
	parseModelFallbackCommand,
	parsePolicyFields,
	policyError,
	updateConfig,
} = await import("./index.ts");

let root: string;
let project: string;
let configFile: string;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(() => {
	root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omp-accounts-")));
	project = path.join(root, "work", "app");
	mkdirSync(project, { recursive: true });
	configFile = path.join(root, "accounts.config.json");
	process.env.PI_CODING_AGENT_DIR = root;
	stored = {};
	overrides = {};
	flush.mockReset();
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

const TEAM = "email:a@example.com|org:team";
const PERSONAL = "email:a@example.com|org:me";

/** Two accounts sharing one email, behind a fake with omp's restrict/permits semantics. */
function harness(options: { cwd?: string; kind?: "main" | "sub"; sessionFile?: string } = {}) {
	const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
	const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
	const output: string[] = [];
	const accounts = [
		{ position: 0, credentialId: 1, email: "a@example.com", accountId: "acc1", orgId: "team", orgName: "Team", active: true },
		{ position: 1, credentialId: 2, email: "a@example.com", accountId: "acc2", orgId: "me", orgName: "Personal", active: false },
	];
	const keys = new Map([
		[1, TEAM],
		[2, PERSONAL],
	]);
	const restrictions = new Map<string, { keys: string[]; lease: symbol }>();
	const at = (provider: string, sessionId: string) => `${provider}/${sessionId}`;
	const sessions = {
		pin: mock((_provider: string, _sessionId: string, id: number) => {
			for (const account of accounts) account.active = account.credentialId === id;
			return true;
		}),
		release: mock(() => true),
		sticky: () => ({ explicit: true }),
		restrict: mock((provider: string, sessionId: string, allowed: string[]) => {
			const lease = Symbol();
			restrictions.set(at(provider, sessionId), { keys: allowed, lease });
			return lease;
		}),
		unrestrict: (provider: string, sessionId: string, lease: symbol) => {
			if (restrictions.get(at(provider, sessionId))?.lease === lease) restrictions.delete(at(provider, sessionId));
		},
		permits: (provider: string, sessionId: string, id: number) => {
			const restriction = restrictions.get(at(provider, sessionId));
			return !restriction || restriction.keys.includes(keys.get(id) ?? "");
		},
	};
	const removeById = mock(async () => true);
	const reports = mock(async (): Promise<unknown[]> => [
		{
			metadata: { credentialId: 2 },
			limits: [
				{ label: "Claude 5 Hour", window: { label: "5 Hour" }, amount: { usedFraction: 0.1, unit: "percent" } },
				{ label: "Claude 7 Day", window: { label: "7 Day" }, amount: { usedFraction: 0.7, unit: "percent" } },
			],
		},
	]);
	const authStorage = {
		oauth: { accounts: (provider: string) => (provider === "anthropic" ? accounts : []) },
		sessions,
		health: {
			model: async () => ({
				accounts: [
					{ credentialId: 1, credentialType: "oauth", state: "healthy", remainingFraction: 0.2 },
					{ credentialId: 2, credentialType: "oauth", state: "healthy", remainingFraction: 0.9 },
				],
			}),
		},
		credentials: {
			removeById,
			snapshot: () => ({ credentials: accounts.map(a => ({ id: a.credentialId, provider: "anthropic", identityKey: keys.get(a.credentialId)! })) }),
		},
		keys: { describe: () => "stored key" },
		usage: { providerFor: () => ({}), reports },
	};
	const models = ["opus", "sonnet"].map(id => ({ provider: "anthropic", id, baseUrl: undefined }));
	const setModel = mock(async () => true);
	const ctx = {
		cwd: options.cwd ?? project,
		agent: { kind: options.kind ?? "main" },
		sessionManager: { getSessionId: () => "sess1", getSessionFile: () => options.sessionFile },
		modelRegistry: { authStorage },
		model: models[0],
		models: {
			list: () => models,
			resolve: (spec: string) => models.find(m => m.id === spec || `${m.provider}/${m.id}` === spec),
		},
		hasUI: true,
		ui: { notify: (text: string) => void output.push(text), confirm: async () => true },
		isIdle: () => true,
	};
	accountsExtension({
		setLabel: () => {},
		on: (name: string, fn: (typeof hooks)[string]) => void (hooks[name] = fn),
		registerCommand: (name: string, def: (typeof commands)[string]) => void (commands[name] = def),
		setModel,
		pi: { settings: { flush } },
	} as unknown as Parameters<typeof accountsExtension>[0]);
	return {
		accounts,
		output,
		sessions,
		removeById,
		reports,
		setModel,
		ctx,
		fire: (name: string) => hooks[name]!({}, ctx),
		run: async (line: string) => {
			output.length = 0;
			const [name, ...args] = line.split(" ");
			await commands[name!]!.handler(args.join(" "), ctx);
			return output.join("\n");
		},
		allowed: () => restrictions.get("anthropic/sess1")?.keys,
	};
}

describe("account choice stays with omp", () => {
	test("turns never pin an account or switch the model, whatever the old config says", async () => {
		writeFileSync(configFile, JSON.stringify({ rotationPolicy: "smart", rotationMargin: 0.1, models: {} }));
		const h = harness();
		await h.fire("session_start");
		await h.fire("before_agent_start");
		await h.fire("turn_start");
		expect(h.sessions.pin).not.toHaveBeenCalled();
		expect(h.setModel).not.toHaveBeenCalled();
	});

	test("a manual pin survives the next turns", async () => {
		const h = harness();
		await h.fire("session_start");
		await h.run("accounts set 1");
		await h.fire("before_agent_start");
		await h.fire("turn_start");
		expect(h.sessions.pin.mock.calls).toEqual([["anthropic", "sess1", 1]]);
	});

	test("reports a switch between two accounts with the same email, but not the user's own pin", async () => {
		const h = harness();
		await h.fire("session_start");
		await h.run("accounts set 2");
		h.output.length = 0;
		await h.fire("turn_start");
		expect(h.output).toEqual([]);
		h.accounts[0]!.active = true;
		h.accounts[1]!.active = false;
		await h.fire("turn_start");
		expect(h.output.join()).toContain("2. a@example.com (Personal) → 1. a@example.com (Team)");
	});

	test("logout removes the selected credential", async () => {
		const h = harness();
		await h.run("accounts logout 2");
		expect(h.removeById).toHaveBeenCalledWith("anthropic", 2);
	});
});

describe("config file", () => {
	test("an update keeps what another session wrote and leaves no temporary file", () => {
		updateConfig(config => void (config.projects["/a"] = { anthropic: [TEAM] }));
		updateConfig(config => void (config.projects["/b"] = { anthropic: [PERSONAL] }));
		expect(Object.keys(parseConfig(readFileSync(configFile, "utf8")).projects)).toEqual(["/a", "/b"]);
		expect(readdirSync(root).filter(name => name.includes("tmp"))).toEqual([]);
	});

	test("a malformed file is reported, and backed up before it is replaced", async () => {
		writeFileSync(configFile, '{"projects": ');
		const h = harness();
		await h.fire("before_agent_start");
		expect(h.output.join()).toContain("NOT applied");
		await h.run("accounts project allow 1");
		const backup = readdirSync(root).find(name => name.includes(".invalid-"));
		expect(readFileSync(path.join(root, backup!), "utf8")).toBe('{"projects": ');
		expect(h.allowed()).toEqual([TEAM]);
	});

	test("a rule of the wrong shape is an error, not an absent rule", () => {
		expect(() => parseConfig('{"projects":{"/a":{"anthropic":"x"}}}')).toThrow("identity keys");
	});
});

describe("/accounts project", () => {
	test("allow restricts this session and later ones, below the directory too", async () => {
		await harness().run("accounts project allow 2");
		const nested = path.join(project, "packages", "x");
		mkdirSync(nested, { recursive: true });
		const h = harness({ cwd: nested });
		await h.fire("session_start");
		expect(h.allowed()).toEqual([PERSONAL]);
		expect(await h.run("accounts set 1")).toContain("not allowed here");
		expect(h.sessions.pin).not.toHaveBeenCalled();
	});

	test("does not affect a sibling directory with the same prefix", async () => {
		await harness().run("accounts project allow 2");
		const sibling = `${project}-other`;
		mkdirSync(sibling);
		const h = harness({ cwd: sibling });
		await h.fire("session_start");
		expect(h.allowed()).toBeUndefined();
	});

	test("the nearest directory wins per provider", () => {
		const rules = effectiveRules({ "/w": { anthropic: ["a"], codex: ["c"] }, "/w/app": { anthropic: ["b"] } }, "/w/app/src");
		expect(rules.get("anthropic")).toEqual({ dir: "/w/app", keys: ["b"] });
		expect(rules.get("codex")).toEqual({ dir: "/w", keys: ["c"] });
	});

	test("clear lifts the restriction in the running session", async () => {
		const h = harness();
		await h.run("accounts project allow 2");
		await h.run("accounts project clear");
		expect(h.allowed()).toBeUndefined();
		expect(parseConfig(readFileSync(configFile, "utf8")).projects).toEqual({});
	});

	test("a rule whose account is logged out still blocks the others", async () => {
		writeFileSync(configFile, JSON.stringify({ projects: { [project]: { anthropic: ["email:gone@example.com"] } } }));
		const h = harness();
		await h.fire("session_start");
		expect(h.allowed()).toEqual(["email:gone@example.com"]);
		expect(await h.run("accounts project")).toContain("not logged in");
	});

	test("a rule changed by another session applies at the next prompt", async () => {
		const h = harness();
		await h.fire("session_start");
		await harness().run("accounts project allow 1");
		await h.fire("before_agent_start");
		expect(h.allowed()).toEqual([TEAM]);
	});

	test("never widens an omp agent pool, and gives it back on clear", async () => {
		const h = harness();
		h.sessions.restrict("anthropic", "sess1", [TEAM]);
		await h.run("accounts project allow 2");
		expect(h.allowed()).toEqual([]);
		await h.run("accounts project clear");
		expect(h.allowed()).toEqual([TEAM]);
	});

	test("a subagent in a worktree elsewhere follows the main session's directory", async () => {
		await harness().run("accounts project allow 2");
		await harness().fire("session_start");
		const worktree = path.join(root, "worktree");
		mkdirSync(worktree);
		const sub = harness({ cwd: worktree, kind: "sub" });
		await sub.fire("session_start");
		expect(sub.allowed()).toEqual([PERSONAL]);
	});

	test("the main directory can be read from a nested subagent's session file", () => {
		writeFileSync(path.join(root, "main.jsonl"), `${JSON.stringify({ type: "title" })}\n${JSON.stringify({ type: "session", cwd: project })}\n`);
		mkdirSync(path.join(root, "main", "Child"), { recursive: true });
		writeFileSync(path.join(root, "main", "Child.jsonl"), `${JSON.stringify({ type: "session", cwd: "/worktree" })}\n`);
		expect(mainCwdFromSessionFile(path.join(root, "main", "Child", "Grandchild.jsonl"))).toBe(project);
		expect(mainCwdFromSessionFile(path.join(root, "main.jsonl"))).toBeUndefined();
	});

	test("shutdown releases the restriction", async () => {
		const h = harness();
		await h.run("accounts project allow 2");
		await h.fire("session_shutdown");
		expect(h.allowed()).toBeUndefined();
	});
});

describe("/accounts policy", () => {
	test("names one of two accounts sharing an email, and updates in place", async () => {
		const h = harness();
		await h.run("accounts policy set 2 priority=5");
		await h.run("accounts policy set 2 reserve=20 reclaim=50");
		expect(stored["auth.accountPolicies"]).toEqual([
			{
				provider: "anthropic",
				account: { email: "a@example.com", accountId: "acc2", orgId: "me" },
				priority: 5,
				reservePct: 20,
				reclaimAbovePct: 50,
			},
		]);
		await h.run("accounts policy unset 2");
		expect(stored["auth.accountPolicies"]).toEqual([]);
	});

	test("refuses values omp would fail to start on", async () => {
		const h = harness();
		expect(await h.run("accounts policy set 1 reclaim=10")).toContain("above the account's reserve (10%)");
		expect(stored["auth.accountPolicies"]).toBeUndefined();
		await h.run("accounts policy set 1 reclaim=30");
		expect(await h.run("model-fallback reserve 30")).toContain("must stay below");
		expect(stored["retry.usageReservePct"]).toBeUndefined();
	});

	test("checks ranges and rejects unknown options", () => {
		expect(policyError({ provider: "p", account: {}, reservePct: 101 }, 10)).toBeDefined();
		expect(policyError({ provider: "p", account: {}, reservePct: 20, reclaimAbovePct: 21 }, 10)).toBeUndefined();
		expect(parsePolicyFields(["priority=-1"])).toEqual({ fields: { priority: -1 } });
		expect(parsePolicyFields(["weight=1"])).toHaveProperty("error");
	});
});

describe("/model-fallback", () => {
	test("set stores an ordered canonical chain and turns quota-aware fallback on", async () => {
		const h = harness();
		await h.run("model-fallback set opus sonnet:low");
		expect(stored["retry.fallbackChains"]).toEqual({ "anthropic/opus": ["anthropic/sonnet:low"] });
		expect(stored["retry.usageAwareFallback"]).toBe(true);
		await h.run("model-fallback unset opus");
		expect(stored["retry.fallbackChains"]).toEqual({});
	});

	test("rejects unknown models and a model falling back to itself", async () => {
		const h = harness();
		expect(await h.run("model-fallback set opus nope")).toContain("Unknown model: nope");
		expect(await h.run("model-fallback set opus anthropic/opus")).toContain("its own fallback");
		expect(stored).toEqual({});
	});

	test("the old percent syntax explains the replacement", () => {
		const parsed = parseModelFallbackCommand(["set", "opus", "90", "sonnet"]);
		expect(parsed.kind === "error" && parsed.message).toContain("/model-fallback reserve");
	});

	test("reserve accepts 0-100 only", () => {
		expect(parseModelFallbackCommand(["reserve", "15"])).toEqual({ kind: "reserve", percent: 15 });
		for (const bad of [undefined, "101", "-1", "10abc"]) {
			expect(parseModelFallbackCommand(["reserve", ...(bad ? [bad] : [])]).kind).toBe("error");
		}
	});

	test("old ceilings move to omp settings once; unresolvable ones stay", async () => {
		writeFileSync(
			configFile,
			JSON.stringify({
				rotationPolicy: "smart",
				models: { opus: { maxUsedFraction: 0.8, fallback: "sonnet" }, gone: { maxUsedFraction: 0.5, fallback: "sonnet" } },
			}),
		);
		const h = harness();
		await h.fire("session_start");
		expect(stored["retry.fallbackChains"]).toEqual({ "anthropic/opus": ["anthropic/sonnet"] });
		expect(stored["retry.usageReservePct"]).toBe(20);
		expect(Object.keys(parseConfig(readFileSync(configFile, "utf8")).models)).toEqual(["gone"]);
		await h.run("model-fallback unset gone");
		expect(parseConfig(readFileSync(configFile, "utf8")).models).toEqual({});
	});

	test("old ceilings survive when omp cannot save its settings", async () => {
		const legacy = JSON.stringify({ models: { opus: { maxUsedFraction: 0.8, fallback: "sonnet" } } });
		writeFileSync(configFile, legacy);
		flush.mockRejectedValue(new Error("disk full"));
		const h = harness();
		await h.fire("session_start");
		expect(readFileSync(configFile, "utf8")).toBe(legacy);
		expect(h.output.join()).toContain("disk full");
	});

	test("migration keeps a chain and reserve the user already set", async () => {
		stored = { "retry.fallbackChains": { "anthropic/opus": ["x/y"] }, "retry.usageReservePct": 5 };
		writeFileSync(configFile, JSON.stringify({ models: { opus: { maxUsedFraction: 0.8, fallback: "sonnet" } } }));
		await harness().fire("session_start");
		expect(stored).toEqual({ "retry.fallbackChains": { "anthropic/opus": ["x/y"] }, "retry.usageReservePct": 5 });
	});
});

describe("quota in /accounts list", () => {
	test("shows every window under its own account, and the summary where there is no report", async () => {
		const lines = (await harness().run("accounts list")).split("\n");
		expect(lines.slice(1)).toEqual([
			"1. a@example.com (Team) (active) — 20% left",
			"2. a@example.com (Personal)",
			"   Claude 5 Hour: 90% left",
			"   Claude 7 Day: 30% left",
		]);
	});

	test("still lists accounts when the usage lookup fails", async () => {
		const h = harness();
		h.reports.mockRejectedValue(new Error("offline"));
		expect(await h.run("accounts list")).toContain("2. a@example.com (Personal) — 90% left");
	});

	test("formats resets, unlabelled windows and spend without a limit", () => {
		const minute = 60_000;
		const limit = (label: string, window: string, resetsAt?: number) => ({
			label,
			window: { label: window, resetsAt },
			amount: { remainingFraction: 0.5, unit: "percent" },
		});
		expect(describeLimit(limit("7 days", "7 days", (4 * 1440 + 23 * 60) * minute), 0)).toBe("7 days: 50% left, resets in 4d 23h");
		expect(describeLimit(limit("AI Credits", "Monthly", 125 * minute), 0)).toBe("AI Credits (Monthly): 50% left, resets in 2h 5m");
		expect(describeLimit(limit("5 hours", "5 hours", 1), 2)).toBe("5 hours: 50% left");
		expect(describeLimit({ label: "Extra", amount: { used: 3, unit: "usd" } }, 0)).toBe("Extra: 3 usd used");
	});
});

describe("/accounts drain", () => {
	const HOUR = 3_600_000;
	const weekly = (hoursToReset: number, left = 0.5) => ({
		label: "Claude 7 Day",
		window: { label: "7 Day", durationMs: 168 * HOUR, resetsAt: Date.now() + hoursToReset * HOUR },
		amount: { remainingFraction: left, unit: "percent" },
	});
	const report = (credentialId: number, ...limits: unknown[]) => ({ metadata: { credentialId }, limits });
	const active = () => overrides["auth.accountPolicies"] as Array<{ account: { accountId: string }; priority: number; reservePct: number }> | undefined;

	test("puts the account that resets soon first, without a reserve, only in memory", async () => {
		const h = harness();
		// The check at session start has nothing to do yet and must not block the command.
		await h.fire("session_start");
		h.reports.mockResolvedValue([report(1, weekly(100)), report(2, weekly(10))]);
		expect(await h.run("accounts drain 24")).toContain("2. a@example.com (Personal) — Claude 7 Day: 50% left");
		expect(active()).toEqual([
			{
				provider: "anthropic",
				account: { email: "a@example.com", accountId: "acc2", orgId: "me" },
				priority: 1,
				reservePct: 0,
				reclaimAbovePct: 5,
			},
		] as never);
		expect(stored).toEqual({});
		expect(await h.run("accounts list")).toContain("(Personal) (using up first)");
		await h.run("accounts drain off");
		expect(active()).toBeUndefined();
	});

	test("outranks the user's priorities, the soonest reset first", async () => {
		const h = harness();
		h.reports.mockResolvedValue([report(1, weekly(20)), report(2, weekly(10))]);
		await h.run("accounts policy set 1 priority=7 reserve=30");
		await h.run("accounts drain 1d");
		const rank = Object.fromEntries(active()!.map(p => [p.account.accountId, [p.priority, p.reservePct]]));
		expect(rank).toEqual({ acc1: [8, 0], acc2: [9, 0] });
	});

	test("policy commands show and save the user's own values while the rule is active", async () => {
		const h = harness();
		h.reports.mockResolvedValue([report(2, weekly(10))]);
		await h.run("accounts drain 24");
		await h.run("accounts policy set 2 priority=3");
		expect(stored["auth.accountPolicies"]).toMatchObject([{ priority: 3 }]);
		expect((stored["auth.accountPolicies"] as object[])[0]).not.toHaveProperty("reservePct");
		expect(await h.run("accounts policy")).toContain("(Personal) — priority=3");
		expect(active()).toMatchObject([{ priority: 4, reservePct: 0 }]);
	});

	test("a later session applies the saved rule before its first request; shutdown removes it", async () => {
		await harness().run("accounts drain 24");
		overrides = {};
		const h = harness();
		h.reports.mockResolvedValue([report(2, weekly(10))]);
		await h.fire("before_agent_start");
		expect(active()).toHaveLength(1);
		await h.fire("session_shutdown");
		expect(active()).toBeUndefined();
	});

	test("subagents and foreign runtime overrides are left alone", async () => {
		await harness().run("accounts drain 24");
		const foreign = [{ provider: "x", account: { email: "e" } }];
		overrides = { "auth.accountPolicies": foreign };
		const h = harness();
		h.reports.mockResolvedValue([report(2, weekly(10))]);
		expect(await h.run("accounts drain")).toContain("inactive");
		await h.fire("session_shutdown");
		expect(overrides["auth.accountPolicies"]).toBe(foreign);
		overrides = {};
		const sub = harness({ kind: "sub" });
		sub.reports.mockResolvedValue([report(2, weekly(10))]);
		await sub.fire("before_agent_start");
		expect(active()).toBeUndefined();
	});

	test("ignores spent, short, single-model and already reset windows", () => {
		const accounts = [{ position: 0, credentialId: 1, email: "a", active: false }];
		const now = Date.now();
		const found = (limit: object) => findDraining(accounts, () => [limit as never], 24, now).length;
		expect(found(weekly(23))).toBe(1);
		expect(found(weekly(25))).toBe(0);
		expect(found(weekly(-1))).toBe(0);
		expect(found(weekly(10, 0))).toBe(0);
		expect(found({ ...weekly(10), scope: { tier: "fable" } })).toBe(0);
		expect(found({ ...weekly(3), window: { label: "5 Hour", durationMs: 5 * HOUR, resetsAt: now + HOUR } })).toBe(0);
	});

	test("reads hours and days, and keeps the rule when project rules change", async () => {
		expect(["24", "24h", "2d", "0", "31d", "-1", "x"].map(parseDrainHours)).toEqual([24, 24, 48, undefined, undefined, undefined, undefined]);
		const h = harness();
		await h.run("accounts drain 36h");
		await h.run("accounts project allow 1");
		expect(parseConfig(readFileSync(configFile, "utf8")).drainHours).toBe(36);
	});
});

describe("labels and hints", () => {
	test("a default organization name adds nothing to the email", () => {
		const account = { position: 0, credentialId: 1, email: "u@x.io", active: false };
		expect(accountLabel({ ...account, orgName: "Acme" })).toBe("u@x.io (Acme)");
		expect(accountLabel({ ...account, orgName: "u@x.io's Organization" })).toBe("u@x.io");
		expect(accountLabel({ ...account, email: undefined, accountId: "acc" })).toBe("acc");
	});

	test("inline hint completes the name, then shows remaining arguments", () => {
		const hint = buildSubcommandInlineHint([{ name: "set", description: "", usage: "<model> <fallback>" }]);
		expect(hint("se")).toBe("t <model> <fallback>");
		expect(hint("set opus")).toBe("<fallback>");
	});
});
