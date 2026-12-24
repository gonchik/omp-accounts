/**
 * accounts — multi-OAuth-account management for omp.
 *
 * Installed as an omp plugin (`omp plugin install git+https://git.hyperide.ai/ultrabricks/omp-accounts.git`)
 * or dropped into ~/.omp/agent/extensions/accounts/ for native auto-discovery.
 *
 * omp itself picks the account for every request. This extension only configures
 * that choice: session pins, `auth.accountPolicies`, per-project account
 * allow-lists (`sessions.restrict`), and the `retry.*` quota fallback settings.
 *
 * Project rules live in <agent dir>/accounts.config.json (see configPath);
 * everything else is stored in omp's own config.yml.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

// ---------------------------------------------------------------------------
// Minimal structural types for the AuthStorage surface we use (public API,
// re-declared here so the extension stays self-contained).
// ---------------------------------------------------------------------------

export interface OAuthAccountSummary {
	position: number;
	credentialId: number;
	accountId?: string;
	email?: string;
	projectId?: string;
	orgId?: string;
	orgName?: string;
	active: boolean;
}

interface ModelUsageAccountHealth {
	credentialId: number;
	credentialType: string;
	state: "healthy" | "reserve" | "depleted" | "unknown";
	remainingFraction?: number;
	resetsAt?: number;
}

interface AuthStorageLike {
	oauth: {
		accounts(provider: string, sessionId?: string): OAuthAccountSummary[];
	};
	sessions: {
		pin(provider: string, sessionId: string, credentialId: number): boolean;
		release(provider: string, sessionId: string): boolean;
		sticky?(provider: string, sessionId: string): { explicit?: boolean } | undefined;
		restrict(provider: string, sessionId: string, identityKeys: string[]): symbol;
		unrestrict(provider: string, sessionId: string, lease: symbol): void;
		permits(provider: string, sessionId: string, credentialId: number): boolean;
	};
	health: {
		model(
			provider: string,
			options: { modelId?: string; sessionId?: string; baseUrl?: string },
		): Promise<{ accounts: ModelUsageAccountHealth[] }>;
	};
	credentials: {
		removeById(provider: string, credentialId: number): Promise<boolean>;
		/** Rows also carry credential material: read only id/provider/identityKey, never log or store the rest. */
		snapshot(): { credentials: Array<{ id: number; provider: string; identityKey: string | null }> };
	};
	keys: {
		describe?(provider: string, sessionId?: string): string | undefined;
	};
	usage?: {
		providerFor?(provider: string): unknown;
		reports(options: {
			provider: string;
			baseUrlResolver?: (provider: string) => string | undefined;
		}): Promise<UsageReport[] | null>;
	};
}

/** One provider quota window, e.g. "Claude 7 Day". */
export interface UsageLimit {
	label: string;
	/** `tier` marks a limit that covers only one model family. */
	scope?: { tier?: string };
	window?: { label: string; durationMs?: number; resetsAt?: number };
	amount: { used?: number; usedFraction?: number; remainingFraction?: number; unit: string };
}

interface UsageReport {
	limits: UsageLimit[];
	metadata?: { credentialId?: unknown };
}

/** The part of an omp settings-registry handle we use. */
interface SettingHandle<T> {
	get(scope: unknown): T;
	set(scope: unknown, value: T): void;
	setEntry(scope: unknown, key: string, value: unknown): void;
	/** In-memory only; never written to config.yml. */
	override(scope: unknown, value: T): void;
	clearOverride(scope: unknown): void;
	provenance(scope: unknown): string;
}

function setting<T>(id: string): SettingHandle<T> {
	const handle = lookup(id);
	if (!handle) throw new Error(`This omp version has no "${id}" setting; upgrade omp.`);
	return handle as unknown as SettingHandle<T>;
}

// ---------------------------------------------------------------------------
// Config file
// ---------------------------------------------------------------------------

/** Provider id -> identity keys allowed there. An absent provider is unrestricted. */
export type ProjectRules = Record<string, string[]>;

interface LegacyCeiling {
	maxUsedFraction: number;
	fallback?: string;
}

export interface AccountsConfig {
	/** Absolute directory -> rules for that directory and everything below it. */
	projects: Record<string, ProjectRules>;
	/** Pre-0.4 ceilings that could not be moved to omp settings yet. */
	models: Record<string, LegacyCeiling>;
	/** Use an account first once its long quota window resets within this many hours. */
	drainHours?: number;
}

const MODULE_CONFIG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "accounts.config.json");

/** The agent-dir file wins; a file next to the module serves legacy drop-in installs. */
export function configPath(): string {
	const user = path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".omp", "agent"), "accounts.config.json");
	return existsSync(user) || !existsSync(MODULE_CONFIG_PATH) ? user : MODULE_CONFIG_PATH;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLegacyCeilings(raw: unknown): Record<string, LegacyCeiling> {
	const models: Record<string, LegacyCeiling> = {};
	if (!isRecord(raw)) return models;
	for (const [key, value] of Object.entries(raw)) {
		// Rules without a fallback never switched anything, so there is nothing to carry over.
		if (!isRecord(value) || typeof value.fallback !== "string" || !value.fallback.trim()) continue;
		models[key] = {
			maxUsedFraction: typeof value.maxUsedFraction === "number" ? value.maxUsedFraction : 0.9,
			fallback: value.fallback.trim(),
		};
	}
	return models;
}

/** Throws on malformed content: guessing would silently lift a project restriction. */
export function parseConfig(text: string): AccountsConfig {
	const raw: unknown = JSON.parse(text);
	if (!isRecord(raw)) throw new Error("expected a JSON object");
	const projects: Record<string, ProjectRules> = {};
	if (raw.projects !== undefined) {
		if (!isRecord(raw.projects)) throw new Error('"projects" must be an object');
		for (const [dir, rules] of Object.entries(raw.projects)) {
			if (!isRecord(rules)) throw new Error(`projects["${dir}"] must be an object`);
			const parsed: ProjectRules = {};
			for (const [provider, keys] of Object.entries(rules)) {
				if (!Array.isArray(keys) || !keys.every(key => typeof key === "string")) {
					throw new Error(`projects["${dir}"]["${provider}"] must be an array of identity keys`);
				}
				parsed[provider] = keys;
			}
			projects[dir] = parsed;
		}
	}
	const { drainHours } = raw;
	if (drainHours !== undefined && !(typeof drainHours === "number" && drainHours > 0)) {
		throw new Error('"drainHours" must be a positive number');
	}
	return { projects, models: parseLegacyCeilings(raw.models), drainHours };
}

export function readConfig(): AccountsConfig {
	const file = configPath();
	if (!existsSync(file)) return { projects: {}, models: {} };
	return parseConfig(readFileSync(file, "utf8"));
}

/**
 * Re-read, change, and atomically replace the config file, so a crash cannot
 * truncate it and another session's earlier edit is kept. A malformed file is
 * copied aside first; returns that backup's path.
 */
export function updateConfig(change: (config: AccountsConfig) => void): string | undefined {
	const file = configPath();
	let config: AccountsConfig;
	let backup: string | undefined;
	try {
		config = readConfig();
	} catch {
		backup = `${file}.invalid-${Date.now()}.bak`;
		copyFileSync(file, backup);
		config = { projects: {}, models: {} };
	}
	change(config);
	const payload: Partial<AccountsConfig> = { projects: config.projects, drainHours: config.drainHours };
	if (Object.keys(config.models).length > 0) payload.models = config.models;
	mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.tmp-${process.pid}`;
	try {
		writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(temporary, file);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
	return backup;
}

export interface EffectiveRule {
	dir: string;
	keys: string[];
}

/** Per provider, the rule of the nearest directory at or above `cwd`. */
export function effectiveRules(projects: Record<string, ProjectRules>, cwd: string): Map<string, EffectiveRule> {
	const result = new Map<string, EffectiveRule>();
	for (let dir = cwd; ; dir = path.dirname(dir)) {
		if (Object.hasOwn(projects, dir)) {
			for (const [provider, keys] of Object.entries(projects[dir]!)) {
				if (!result.has(provider)) result.set(provider, { dir, keys });
			}
		}
		if (path.dirname(dir) === dir) return result;
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Ctx = ExtensionContext | ExtensionCommandContext;

function authOf(ctx: Ctx): AuthStorageLike {
	return ctx.modelRegistry.authStorage as unknown as AuthStorageLike;
}

async function usageReports(ctx: Ctx, provider: string): Promise<UsageReport[] | null | undefined> {
	return authOf(ctx).usage?.reports({ provider, baseUrlResolver: id => ctx.modelRegistry.getProviderBaseUrl?.(id) });
}

function limitsFor(reports: UsageReport[], credentialId: number): UsageLimit[] {
	return reports.find(report => report.metadata?.credentialId === credentialId)?.limits ?? [];
}

/** Command/status output: UI notification in interactive mode, stderr otherwise. */
function say(ctx: Ctx, text: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(text, type);
	} else {
		process.stderr.write(`[accounts] ${text}\n`);
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRedundantOrgName(org: string, email: string): boolean {
	return org === `${email}'s Organization` || org === `${email}'s organisation`;
}

/** Best-effort readable label: email → orgName (if meaningful) → accountId → credential id. */
export function accountLabel(account: OAuthAccountSummary): string {
	const org = account.orgName?.trim();
	if (account.email) {
		return org && !isRedundantOrgName(org, account.email) ? `${account.email} (${org})` : account.email;
	}
	return org || account.accountId || `credential ${account.credentialId}`;
}

function numberedLabel(account: OAuthAccountSummary): string {
	return `${account.position + 1}. ${accountLabel(account)}`;
}

function describeReset(resetsAt: number | undefined, now: number): string {
	if (resetsAt === undefined || resetsAt <= now) return "";
	const minutes = Math.ceil((resetsAt - now) / 60_000);
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	const parts = days > 0 ? [`${days}d`, hours && `${hours}h`] : [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`];
	return `, resets in ${parts.filter(Boolean).join(" ")}`;
}

function fractionLeft({ amount }: UsageLimit): number | undefined {
	return amount.remainingFraction ?? (amount.usedFraction === undefined ? undefined : 1 - amount.usedFraction);
}

/** One line per quota window, e.g. "Claude 7 Day: 91% left, resets in 4d 23h". */
export function describeLimit(limit: UsageLimit, now: number): string {
	const { used, unit } = limit.amount;
	const left = fractionLeft(limit);
	const amount =
		left !== undefined ? `${Math.round(Math.max(0, left) * 100)}% left` : used !== undefined ? `${used} ${unit} used` : "unknown";
	const window = limit.window?.label;
	const label = window && !limit.label.toLowerCase().includes(window.toLowerCase()) ? `${limit.label} (${window})` : limit.label;
	return `${label}: ${amount}${describeReset(limit.window?.resetsAt, now)}`;
}

interface AccountUsage {
	health?: ModelUsageAccountHealth;
	limits: UsageLimit[];
}

/** Account state for the list; the percentage only when no window lines will show it. */
function describeHealth({ health, limits }: AccountUsage): string {
	if (!health || health.state === "unknown") return "";
	const state = health.state === "reserve" ? "in reserve" : health.state;
	if (health.remainingFraction === undefined || limits.length > 0) return health.state === "healthy" ? "" : ` — ${state}`;
	const reserve = health.state === "reserve" ? `, ${state}` : "";
	return ` — ${Math.round(health.remainingFraction * 100)}% left${reserve}${describeReset(health.resetsAt, Date.now())}`;
}

/** credential id -> omp identity key, for one provider. */
function identityKeys(auth: AuthStorageLike, provider: string): Map<number, string> {
	const keys = new Map<number, string>();
	for (const row of auth.credentials.snapshot().credentials) {
		if (row.provider === provider && row.identityKey) keys.set(row.id, row.identityKey);
	}
	return keys;
}

function providersWithStoredAccounts(ctx: Ctx, auth: AuthStorageLike): string[] {
	const sessionId = ctx.sessionManager.getSessionId();
	const providers = new Set(auth.credentials.snapshot().credentials.map(row => row.provider));
	return [...providers].filter(provider => auth.oauth.accounts(provider, sessionId).length > 0).sort();
}

export function resolveAccount(
	accounts: OAuthAccountSummary[],
	selector: string,
): { account: OAuthAccountSummary; error?: undefined } | { account?: undefined; error: string } {
	const trimmed = selector.trim();
	if (/^\d+$/.test(trimmed)) {
		const position = Number.parseInt(trimmed, 10) - 1;
		const account = accounts.find(a => a.position === position);
		return account ? { account } : { error: `No account #${trimmed}.` };
	}
	const wanted = trimmed.toLowerCase();
	const exact = accounts.filter(a => a.email?.toLowerCase() === wanted || a.accountId?.toLowerCase() === wanted);
	const matches =
		exact.length > 0
			? exact
			: accounts.filter(a => a.email?.toLowerCase().includes(wanted) || a.accountId?.toLowerCase().includes(wanted));
	const [first] = matches;
	if (!first) return { error: `No account matches "${trimmed}".` };
	if (matches.length > 1) {
		return {
			error: `"${trimmed}" matches multiple accounts: ${matches.map(numberedLabel).join(", ")}. Use the account number.`,
		};
	}
	return { account: first };
}

// ---------------------------------------------------------------------------
// auth.accountPolicies
// ---------------------------------------------------------------------------

type AccountSelector = Partial<Record<"email" | "accountId" | "projectId" | "orgId", string>>;

export interface AccountPolicy {
	provider: string;
	account: AccountSelector;
	priority?: number;
	reservePct?: number;
	reclaimAbovePct?: number;
}

const SELECTOR_FIELDS = ["email", "accountId", "projectId", "orgId"] as const;

export function policyMatches(policy: AccountPolicy, provider: string, account: OAuthAccountSummary): boolean {
	return (
		policy.provider === provider &&
		SELECTOR_FIELDS.every(field => {
			const wanted = policy.account[field];
			return wanted === undefined || wanted === account[field];
		})
	);
}

export type PolicyFields = Pick<AccountPolicy, "priority" | "reservePct" | "reclaimAbovePct">;

const POLICY_OPTIONS: Record<string, keyof PolicyFields> = {
	priority: "priority",
	reserve: "reservePct",
	reclaim: "reclaimAbovePct",
};

export function parsePolicyFields(tokens: string[]): { fields: PolicyFields } | { error: string } {
	const usage = "Usage: /accounts policy set <n|email|accountId> [priority=N] [reserve=PCT] [reclaim=PCT]";
	const fields: PolicyFields = {};
	for (const token of tokens) {
		const match = /^(priority|reserve|reclaim)=(-?\d+(?:\.\d+)?)$/.exec(token);
		if (!match) return { error: `Cannot read "${token}".\n${usage}` };
		fields[POLICY_OPTIONS[match[1]!]!] = Number(match[2]);
	}
	return tokens.length > 0 ? { fields } : { error: usage };
}

/** omp refuses to start on an invalid policy, so reject here what its own validation would. */
export function policyError(policy: AccountPolicy, defaultReservePct: number): string | undefined {
	const { reservePct, reclaimAbovePct } = policy;
	if (reservePct !== undefined && (reservePct < 0 || reservePct > 100)) return "reserve must be between 0 and 100.";
	const reserve = reservePct ?? defaultReservePct;
	if (reclaimAbovePct !== undefined && (reclaimAbovePct <= reserve || reclaimAbovePct > 100)) {
		return `reclaim must be above the account's reserve (${reserve}%) and at most 100.`;
	}
	return undefined;
}

function describePolicy(policy: AccountPolicy | undefined): string {
	if (!policy) return "no policy";
	const parts = Object.entries(POLICY_OPTIONS).flatMap(([name, field]) =>
		policy[field] === undefined ? [] : [`${name}=${policy[field]}`],
	);
	return parts.join(" ") || "no policy";
}

/** Selector naming `account` as precisely as omp can; undefined when omp would reject it. */
function accountSelector(account: OAuthAccountSummary): AccountSelector | undefined {
	const selector: AccountSelector = {};
	for (const field of SELECTOR_FIELDS) {
		if (account[field]) selector[field] = account[field];
	}
	return selector.email || selector.accountId || selector.projectId ? selector : undefined;
}

// ---------------------------------------------------------------------------
// /accounts drain
// ---------------------------------------------------------------------------

const HOUR_MS = 3_600_000;

/**
 * Remaining % at which running sessions move to a draining account. Above zero,
 * so sessions do not hop back to an account that is nearly out of 5-hour quota.
 */
const DRAIN_RECLAIM_PCT = 5;

/** "24", "24h" or "2d" in hours; undefined when unreadable or out of range. */
export function parseDrainHours(text: string): number | undefined {
	const match = /^(\d+(?:\.\d+)?)([hd]?)$/i.exec(text);
	if (!match) return undefined;
	const hours = Number(match[1]) * (match[2]?.toLowerCase() === "d" ? 24 : 1);
	return hours > 0 && hours <= 720 ? hours : undefined;
}

export interface Draining {
	account: OAuthAccountSummary;
	limit: UsageLimit;
	resetsAt: number;
}

/**
 * Accounts with unused quota in a window of a day or longer that resets within
 * `hours`, soonest first. Shorter windows are always about to reset, and
 * single-model ones say nothing about the account's other quota.
 */
export function findDraining(
	accounts: OAuthAccountSummary[],
	limitsOf: (credentialId: number) => UsageLimit[],
	hours: number,
	now: number,
): Draining[] {
	const draining: Draining[] = [];
	for (const account of accounts) {
		let soonest: Draining | undefined;
		for (const limit of limitsOf(account.credentialId)) {
			const { durationMs = 0, resetsAt = 0 } = limit.window ?? {};
			if (limit.scope?.tier !== undefined || durationMs < 24 * HOUR_MS) continue;
			if (resetsAt <= now || resetsAt - now > hours * HOUR_MS || !((fractionLeft(limit) ?? 0) > 0)) continue;
			if (!soonest || resetsAt < soonest.resetsAt) soonest = { account, limit, resetsAt };
		}
		if (soonest) draining.push(soonest);
	}
	return draining.sort((a, b) => a.resetsAt - b.resetsAt);
}

/** `base` with the draining accounts ranked above all others of the provider and no reserve held back. */
export function drainPolicies(
	base: AccountPolicy[],
	provider: string,
	accounts: OAuthAccountSummary[],
	draining: Draining[],
): AccountPolicy[] {
	const policies = [...base];
	const top = Math.max(0, ...base.filter(p => p.provider === provider).map(p => p.priority ?? 0));
	for (const [index, { account }] of draining.entries()) {
		const existing = policies.findIndex(p => policyMatches(p, provider, account));
		const selector = existing === -1 ? accountSelector(account) : policies[existing]!.account;
		if (!selector) continue;
		const policy: AccountPolicy = {
			provider,
			account: selector,
			priority: top + draining.length - index,
			reservePct: 0,
			reclaimAbovePct: DRAIN_RECLAIM_PCT,
		};
		// omp rejects the whole list when one policy matches several accounts.
		if (accounts.filter(a => policyMatches(policy, provider, a)).length > 1) continue;
		if (existing === -1) policies.push(policy);
		else policies[existing] = policy;
	}
	return policies;
}

// ---------------------------------------------------------------------------
// /model-fallback
// ---------------------------------------------------------------------------

export type ModelFallbackParse =
	| { kind: "status" }
	| { kind: "help" }
	| { kind: "set"; model: string; fallbacks: string[] }
	| { kind: "unset"; model: string }
	| { kind: "reserve"; percent: number }
	| { kind: "error"; message: string };

export const MODEL_FALLBACK_HELP_TEXT = [
	"Fallback models for low quota — configures omp's own retry.* settings.",
	"",
	"/model-fallback set <model> <fallback> [more…] — ordered fallbacks for one model; turns on usage-aware fallback",
	"/model-fallback unset <model> — remove the model's fallbacks",
	"/model-fallback reserve <percent> — remaining quota that counts as low, for all models",
	"/model-fallback status — show the settings in effect",
	"",
	"omp tries your other accounts of the same provider first, and returns to the",
	"primary model once its cooldown ends (retry.fallbackRevertPolicy).",
].join("\n");

/** Parse tokens after /model-fallback (bare = status). */
export function parseModelFallbackCommand(tokens: string[]): ModelFallbackParse {
	const [action = "status", ...rest] = tokens;
	const verb = action.toLowerCase();
	const [model, ...others] = rest;
	switch (verb) {
		case "status":
		case "help":
			return { kind: verb };
		case "set":
			if (!model || others.length === 0) {
				return {
					kind: "error",
					message:
						"Usage: /model-fallback set <model> <fallback> [more…]\nExample: /model-fallback set anthropic/claude-opus-4-6 anthropic/claude-sonnet-4-6",
				};
			}
			if (/^\d+(\.\d+)?%?$/.test(others[0]!)) {
				return {
					kind: "error",
					message:
						"Per-model percentages are gone: omp has one threshold for all models.\nUse /model-fallback set <model> <fallback>, and /model-fallback reserve <remaining percent>.",
				};
			}
			return { kind: "set", model, fallbacks: others };
		case "unset":
			if (!model || others.length > 0) return { kind: "error", message: "Usage: /model-fallback unset <model>" };
			return { kind: "unset", model };
		case "reserve": {
			const percent = /^\d+(\.\d+)?$/.test(model ?? "") ? Number(model) : Number.NaN;
			if (others.length > 0 || !(percent >= 0 && percent <= 100)) {
				return { kind: "error", message: "Usage: /model-fallback reserve <percent remaining, 0-100>" };
			}
			return { kind: "reserve", percent };
		}
		default:
			return { kind: "error", message: `Unknown action "${action}". Use set, unset, reserve, status or help.` };
	}
}

const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max|persistent|auto)$/;

/** Canonical "provider/id" selector, keeping a thinking suffix; undefined when omp does not know the model. */
function canonicalModel(ctx: Ctx, spec: string): string | undefined {
	const suffix = THINKING_SUFFIX.exec(spec)?.[0] ?? "";
	const model = ctx.models.resolve(spec.slice(0, spec.length - suffix.length));
	return model ? `${model.provider}/${model.id}${suffix}` : undefined;
}

// ---------------------------------------------------------------------------
// Command metadata
// ---------------------------------------------------------------------------

interface SubcommandSpec {
	name: string;
	description: string;
	/** Dim ghost-hint shown inline after the cursor while the item is selected. */
	usage?: string;
}

const SUBCOMMANDS: SubcommandSpec[] = [
	{ name: "list", description: "Show OAuth accounts with quota (current provider expanded; others summarized)", usage: "[provider|all]" },
	{ name: "set", description: "Pin one account for this session; omp stops moving it", usage: "<n|email|accountId>" },
	{ name: "unset", description: "Release the pin; omp picks the account again" },
	{ name: "project", description: "Limit which accounts this directory may use", usage: "allow <n|email|accountId…> | clear [all] | status" },
	{ name: "policy", description: "Steer omp's account choice (auth.accountPolicies)", usage: "set <account> [priority=N] [reserve=PCT] [reclaim=PCT] | unset <account> | status" },
	{ name: "drain", description: "Use up accounts whose weekly quota resets soon", usage: "<hours> | off | status" },
	{ name: "login", description: "Start OAuth login — pre-fills /login so you only press Enter", usage: "[provider]" },
	{ name: "logout", description: "Remove a stored OAuth account from disk (interactive picker without args)", usage: "[n|email|accountId]" },
	{ name: "help", description: "Show command reference" },
];

const MODEL_FALLBACK_SUBCOMMANDS: SubcommandSpec[] = [
	{ name: "set", description: "Set ordered fallback models for one model", usage: "<model> <fallback> [more…]" },
	{ name: "unset", description: "Remove a model's fallbacks", usage: "<model>" },
	{ name: "reserve", description: "Remaining quota that counts as low", usage: "<percent>" },
	{ name: "status", description: "Show the settings in effect" },
	{ name: "help", description: "Command reference" },
];

const HELP_TEXT = [
	"OAuth account management. omp picks the account; these commands steer it.",
	"",
	...SUBCOMMANDS.map(s => `/accounts ${s.name}${s.usage ? ` ${s.usage}` : ""} — ${s.description}`),
	"",
	"Fallback models for low quota: /model-fallback help",
].join("\n");

export function buildSubcommandInlineHint(subcommands: SubcommandSpec[]): (argumentText: string) => string | null {
	return (argumentText: string) => {
		const trimmed = argumentText.trimStart();
		const spaceIndex = trimmed.indexOf(" ");
		if (spaceIndex === -1) {
			const prefix = trimmed.toLowerCase();
			if (prefix.length === 0) return null;
			const match = subcommands.find(s => s.name.startsWith(prefix));
			if (!match) return null;
			return match.name.slice(prefix.length) + (match.usage ? ` ${match.usage}` : "");
		}
		const sub = subcommands.find(s => s.name === trimmed.slice(0, spaceIndex).toLowerCase());
		if (!sub?.usage) return null;
		const typed = trimmed.slice(spaceIndex + 1).trim();
		if (!typed) return sub.usage;
		// Alternatives ("a | b") have no single remainder to show once one is being typed.
		if (sub.usage.includes(" | ")) return null;
		return sub.usage.split(" ").slice(typed.split(/\s+/).length).join(" ") || null;
	};
}

/** Structural mirror of pi-tui's AutocompleteItem, which pi-coding-agent does not re-export. */
interface CompletionItem {
	value: string;
	label: string;
	description?: string;
	hint?: string;
}

function subcommandItems(specs: SubcommandSpec[], prefix: string, valuePrefix = ""): CompletionItem[] {
	return specs
		.filter(s => s.name.startsWith(prefix.toLowerCase()))
		.map(s => ({ value: `${valuePrefix}${s.name} `, label: s.name, description: s.description, hint: s.usage }));
}

const PROJECT_ACTIONS: SubcommandSpec[] = [
	{ name: "allow", description: "Use only these accounts here (replaces the current list)", usage: "<n|email|accountId…>" },
	{ name: "clear", description: "Remove the rule for the current provider, or all", usage: "[all]" },
	{ name: "status", description: "Show the rules in effect here" },
];

const POLICY_ACTIONS: SubcommandSpec[] = [
	{ name: "set", description: "Change an account's policy", usage: "<account> [priority=N] [reserve=PCT] [reclaim=PCT]" },
	{ name: "unset", description: "Remove an account's policy", usage: "<account>" },
	{ name: "status", description: "Show policies for the current provider" },
];

const DRAIN_ACTIONS: SubcommandSpec[] = [
	{ name: "12h", description: "Use accounts first that reset within 12 hours" },
	{ name: "24h", description: "Use accounts first that reset within a day" },
	{ name: "2d", description: "Use accounts first that reset within two days" },
	{ name: "off", description: "Stop preferring accounts that reset soon" },
	{ name: "status", description: "Show the rule and the accounts it applies to now" },
];

/**
 * The main session's directory. Subagents may run in an isolated worktree
 * outside the project, so project rules follow this one instead of theirs.
 */
let mainCwd: string | undefined;

/**
 * The same directory for a subagent in a worker thread, where `mainCwd` is
 * unset: a child's session file lives in a directory named after its parent's.
 */
export function mainCwdFromSessionFile(sessionFile: string | undefined): string | undefined {
	if (!sessionFile) return undefined;
	let main: string | undefined;
	for (let file = `${path.dirname(sessionFile)}.jsonl`; existsSync(file); file = `${path.dirname(file)}.jsonl`) main = file;
	if (!main) return undefined;
	for (const line of readFileSync(main, "utf8").split("\n", 5)) {
		try {
			const entry: unknown = JSON.parse(line);
			if (isRecord(entry) && entry.type === "session" && typeof entry.cwd === "string") return entry.cwd;
		} catch {
			// Not the header line.
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

export default function accountsExtension(pi: ExtensionAPI) {
	pi.setLabel("Accounts");

	/** Last known active credential per "sessionId:provider", for switch detection. */
	const lastActive = new Map<string, number>();

	/** Restrictions this instance holds, per session id and provider. */
	interface HeldRestriction {
		sessionId: string;
		provider: string;
		lease: symbol;
		signature: string;
		/** Keys an omp agent pool had already limited the session to; undefined when it was unrestricted. */
		hostKeys?: string[];
	}
	const held = new Map<string, HeldRestriction>();

	// -- argument completion ---------------------------------------------------
	// getArgumentCompletions receives no ctx and must return synchronously, so
	// completion reads this cache, refreshed from session events and commands.
	const completionCache = {
		currentProvider: undefined as string | undefined,
		providers: [] as string[],
		loggedInProviders: [] as string[],
		accounts: [] as OAuthAccountSummary[],
		modelIds: [] as string[],
	};

	function refreshCompletionCache(ctx: Ctx): void {
		const auth = authOf(ctx);
		const provider = ctx.model?.provider;
		const models = ctx.models.list();
		completionCache.currentProvider = provider;
		completionCache.providers = [...new Set(models.map(model => model.provider))].sort();
		completionCache.modelIds = models.map(model => `${model.provider}/${model.id}`);
		completionCache.loggedInProviders = providersWithStoredAccounts(ctx, auth);
		completionCache.accounts = provider ? auth.oauth.accounts(provider, ctx.sessionManager.getSessionId()) : [];
	}

	function accountItems(valuePrefix: string, typed: string): CompletionItem[] {
		const wanted = typed.toLowerCase();
		return completionCache.accounts
			.filter(
				a =>
					String(a.position + 1).startsWith(wanted) ||
					a.email?.toLowerCase().includes(wanted) ||
					a.accountId?.toLowerCase().includes(wanted),
			)
			.map(a => ({
				value: `${valuePrefix}${a.position + 1} `,
				label: numberedLabel(a),
				description: a.active ? "active" : undefined,
			}));
	}

	function completeAccounts(argumentPrefix: string): CompletionItem[] | null {
		const spaceIndex = argumentPrefix.indexOf(" ");
		// The TUI may not reopen the dropdown on the first space after a subcommand,
		// so a fully typed name already offers that subcommand's arguments.
		const sub = (spaceIndex === -1 ? argumentPrefix : argumentPrefix.slice(0, spaceIndex)).toLowerCase();
		const rest = spaceIndex === -1 ? "" : argumentPrefix.slice(spaceIndex + 1);
		let items: CompletionItem[] = [];
		if (sub === "list" || sub === "login") {
			const names = sub === "list" ? ["all", ...completionCache.loggedInProviders] : completionCache.providers;
			items = names
				.filter(name => name.startsWith(rest.toLowerCase()))
				.map(name => ({
					value: `${sub} ${name} `,
					label: name,
					description: name === completionCache.currentProvider ? "current provider" : undefined,
				}));
		} else if ((sub === "set" || sub === "logout") && !rest.includes(" ")) {
			items = accountItems(`${sub} `, rest);
		} else if (sub === "drain") {
			items = subcommandItems(DRAIN_ACTIONS, rest, "drain ");
		} else if (sub === "project" || sub === "policy") {
			const actionEnd = rest.indexOf(" ");
			if (actionEnd === -1) {
				items = subcommandItems(sub === "project" ? PROJECT_ACTIONS : POLICY_ACTIONS, rest, `${sub} `);
			} else {
				const action = rest.slice(0, actionEnd);
				const typed = rest.slice(rest.lastIndexOf(" ") + 1);
				const before = `${sub} ${rest.slice(0, rest.length - typed.length)}`;
				const firstArgument = rest.slice(actionEnd + 1) === typed;
				if (action === "allow" || (sub === "policy" && action !== "status" && firstArgument)) {
					items = accountItems(before, typed);
				}
			}
		}
		if (items.length === 0 && spaceIndex === -1) items = subcommandItems(SUBCOMMANDS, argumentPrefix);
		return items.length > 0 ? items : null;
	}

	function completeModelFallback(argumentPrefix: string): CompletionItem[] | null {
		const typed = argumentPrefix.slice(argumentPrefix.lastIndexOf(" ") + 1);
		const before = argumentPrefix.slice(0, argumentPrefix.length - typed.length);
		const [verb, ...done] = before.trim().split(/\s+/);
		let items: CompletionItem[] = [];
		if (!verb) {
			items = subcommandItems(MODEL_FALLBACK_SUBCOMMANDS, typed);
		} else if (verb === "set" || (verb === "unset" && done.length === 0)) {
			items = completionCache.modelIds
				.filter(id => id.toLowerCase().includes(typed.toLowerCase()) && !done.includes(id))
				.map(id => ({
					value: `${before}${id} `,
					label: id,
					description: verb === "set" && done.length > 0 ? "fallback" : undefined,
				}));
		}
		return items.length > 0 ? items : null;
	}

	// -- account switch notice ---------------------------------------------------

	/** Notify when omp moved the session to another account; commands update lastActive themselves. */
	function detectAccountSwitch(ctx: Ctx): void {
		const provider = ctx.model?.provider;
		if (!provider) return;
		const sessionId = ctx.sessionManager.getSessionId();
		const accounts = authOf(ctx).oauth.accounts(provider, sessionId);
		const active = accounts.find(a => a.active);
		if (!active) return;
		const key = `${sessionId}:${provider}`;
		const previousId = lastActive.get(key);
		lastActive.set(key, active.credentialId);
		if (previousId === undefined || previousId === active.credentialId) return;
		const previous = accounts.find(a => a.credentialId === previousId);
		say(ctx, `Account switched by omp: ${previous ? numberedLabel(previous) : "removed account"} → ${numberedLabel(active)}`);
	}

	// -- project rules -----------------------------------------------------------

	function projectDir(ctx: Ctx): string {
		if (ctx.agent?.kind !== "sub") return realpathSync(ctx.cwd);
		return realpathSync(mainCwd ?? mainCwdFromSessionFile(ctx.sessionManager.getSessionFile()) ?? ctx.cwd);
	}

	/** Bring this session's omp restrictions in line with the project rules. Throws on a malformed config. */
	function applyProjectRules(ctx: Ctx): void {
		const auth = authOf(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		const rules = effectiveRules(readConfig().projects, projectDir(ctx));

		for (const [key, entry] of held) {
			if (entry.sessionId === sessionId && rules.has(entry.provider)) continue;
			auth.sessions.unrestrict(entry.provider, entry.sessionId, entry.lease);
			// Our restriction replaced the agent pool's, so removing ours must put that one back.
			if (entry.hostKeys && entry.sessionId === sessionId) {
				auth.sessions.restrict(entry.provider, sessionId, entry.hostKeys);
			}
			held.delete(key);
		}

		for (const [provider, { keys }] of rules) {
			const key = `${sessionId}\0${provider}`;
			const signature = JSON.stringify(keys);
			const current = held.get(key);
			if (current?.signature === signature) continue;
			let hostKeys = current?.hostKeys;
			// An unrestricted session permits any id; a restricted one refuses ids that do not exist.
			if (!current && !auth.sessions.permits(provider, sessionId, -1)) {
				hostKeys = [...identityKeys(auth, provider)]
					.filter(([id]) => auth.sessions.permits(provider, sessionId, id))
					.map(([, identity]) => identity);
			}
			// restrict() replaces an existing restriction: intersect so an agent pool is never widened.
			const allowed = hostKeys ? keys.filter(identity => hostKeys.includes(identity)) : keys;
			held.set(key, {
				sessionId,
				provider,
				lease: auth.sessions.restrict(provider, sessionId, allowed),
				signature,
				hostKeys,
			});
		}
	}

	function enforceProjectRules(ctx: Ctx): void {
		try {
			applyProjectRules(ctx);
		} catch (error) {
			say(ctx, `Project account rules are NOT applied: ${configPath()}: ${errorText(error)}`, "error");
		}
	}

	/** Write the config and re-apply it to this session. */
	function saveProjectRules(ctx: Ctx, change: (config: AccountsConfig) => void): void {
		const backup = updateConfig(change);
		if (backup) say(ctx, `The config file was malformed; its old content is in ${backup}.`, "warning");
		applyProjectRules(ctx);
	}

	function projectStatusText(ctx: Ctx): string {
		const dir = projectDir(ctx);
		const rules = effectiveRules(readConfig().projects, dir);
		if (rules.size === 0) return `No account rules for ${dir}: every stored account may be used.`;
		const auth = authOf(ctx);
		const lines = [`Account rules for ${dir}:`];
		for (const [provider, rule] of rules) {
			lines.push(`${provider} (set for ${rule.dir}):`);
			const identities = identityKeys(auth, provider);
			const accounts = auth.oauth.accounts(provider, ctx.sessionManager.getSessionId());
			for (const key of rule.keys) {
				const account = accounts.find(a => identities.get(a.credentialId) === key);
				lines.push(account ? `- ${numberedLabel(account)}` : `- ${key} — not logged in`);
			}
		}
		lines.push("", "Other accounts and API keys of these providers are not used here; requests fail instead.");
		return lines.join("\n");
	}

	async function handleProject(ctx: ExtensionCommandContext, tokens: string[]): Promise<void> {
		const [action = "status", ...selectors] = tokens;
		if (action === "status") {
			say(ctx, projectStatusText(ctx));
			return;
		}
		if (action !== "allow" && action !== "clear") {
			say(ctx, "Usage: /accounts project allow <n|email|accountId…> | clear [all] | status", "warning");
			return;
		}
		if (!ctx.isIdle()) {
			say(ctx, "Cannot change project accounts while the session is streaming.", "warning");
			return;
		}
		const provider = ctx.model?.provider;
		const dir = projectDir(ctx);

		if (action === "clear") {
			const all = selectors[0] === "all";
			if (selectors.length > (all ? 1 : 0)) {
				say(ctx, "Usage: /accounts project clear [all]", "warning");
				return;
			}
			const targets = [...effectiveRules(readConfig().projects, dir)].filter(([name]) => all || name === provider);
			if (targets.length === 0) {
				say(ctx, `No account rule ${all ? "" : `for ${provider ?? "the current provider"} `}applies to ${dir}.`, "warning");
				return;
			}
			saveProjectRules(ctx, config => {
				for (const [name, rule] of targets) {
					const rules = config.projects[rule.dir];
					if (!rules) continue;
					delete rules[name];
					if (Object.keys(rules).length === 0) delete config.projects[rule.dir];
				}
			});
			say(ctx, `Removed: ${targets.map(([name, rule]) => `${name} (${rule.dir})`).join(", ")}.\n${projectStatusText(ctx)}`);
			return;
		}

		if (!provider) {
			say(ctx, "Select a model first: the rule applies to its provider.", "warning");
			return;
		}
		const auth = authOf(ctx);
		const accounts = auth.oauth.accounts(provider, ctx.sessionManager.getSessionId());
		const identities = identityKeys(auth, provider);
		const chosen: OAuthAccountSummary[] = [];
		if (selectors.length > 0) {
			for (const selector of selectors) {
				const resolved = resolveAccount(accounts, selector);
				if (!resolved.account) {
					say(ctx, resolved.error, "warning");
					return;
				}
				chosen.push(resolved.account);
			}
		} else {
			const picked = await pickAccount(ctx, accounts, `Use only which ${provider} account in ${dir}?`);
			if (!picked) return;
			chosen.push(picked);
		}
		const keys = new Set<string>();
		for (const account of chosen) {
			const key = identities.get(account.credentialId);
			if (!key) {
				say(ctx, `omp has no identity key for ${accountLabel(account)}, so a rule cannot name it.`, "error");
				return;
			}
			keys.add(key);
		}
		saveProjectRules(ctx, config => {
			config.projects[dir] = { ...config.projects[dir], [provider]: [...keys] };
		});
		say(ctx, projectStatusText(ctx));
	}

	// -- account policies ----------------------------------------------------------

	async function handlePolicy(ctx: Ctx, tokens: string[]): Promise<void> {
		const [action = "status", selector, ...options] = tokens;
		const provider = ctx.model?.provider;
		if (!provider) {
			say(ctx, "Select a model first: policies are shown for its provider.", "warning");
			return;
		}
		const auth = authOf(ctx);
		const scope = pi.pi.settings;
		const handle = setting<AccountPolicy[]>("auth.accountPolicies");
		const policies = handle.get(scope);
		const accounts = auth.oauth.accounts(provider, ctx.sessionManager.getSessionId());
		const defaultReserve = setting<number>("retry.usageReservePct").get(scope);

		if (action === "status") {
			say(
				ctx,
				[
					`Account policies for ${provider} (default reserve ${defaultReserve}%):`,
					...accounts.map(a => `${numberedLabel(a)} — ${describePolicy(policies.find(p => policyMatches(p, provider, a)))}`),
					"",
					"Higher priority is used first. reserve: remaining % omp avoids spending.",
					"reclaim: running sessions return to this account at that remaining %.",
				].join("\n"),
			);
			return;
		}
		if ((action !== "set" && action !== "unset") || !selector || (action === "unset" && options.length > 0)) {
			say(ctx, "Usage: /accounts policy set <account> [priority=N] [reserve=PCT] [reclaim=PCT] | unset <account> | status", "warning");
			return;
		}
		const resolved = resolveAccount(accounts, selector);
		if (!resolved.account) {
			say(ctx, resolved.error, "warning");
			return;
		}
		const account = resolved.account;
		const source = handle.provenance(scope);
		if (source !== "global" && source !== "default") {
			say(ctx, `auth.accountPolicies comes from the ${source} settings here; edit it there.`, "warning");
			return;
		}
		const existing = policies.find(p => policyMatches(p, provider, account));

		if (action === "unset") {
			if (!existing) {
				say(ctx, `${accountLabel(account)} has no policy.`, "warning");
				return;
			}
			handle.set(scope, policies.filter(p => p !== existing));
			await flushSettings();
			say(ctx, `Removed the policy for ${accountLabel(account)}.`);
			return;
		}

		const parsed = parsePolicyFields(options);
		if ("error" in parsed) {
			say(ctx, parsed.error, "warning");
			return;
		}
		const identity = accountSelector(account);
		const policy: AccountPolicy = { ...(existing ?? { provider, account: identity ?? {} }), ...parsed.fields };
		let problem = policyError(policy, defaultReserve);
		if (!identity) {
			problem = "omp knows no email, account id or project id for this account, so a policy cannot name it.";
		} else if (accounts.filter(a => policyMatches(policy, provider, a)).length > 1) {
			problem = "This policy would match several stored accounts; make auth.accountPolicies more specific by hand.";
		} else if ((policy.reservePct ?? policy.reclaimAbovePct) !== undefined && auth.usage?.providerFor && !auth.usage.providerFor(provider)) {
			problem = `omp cannot read quota for ${provider}, so only priority works there.`;
		}
		if (problem) {
			say(ctx, problem, "warning");
			return;
		}
		handle.set(scope, existing ? policies.map(p => (p === existing ? policy : p)) : [...policies, policy]);
		await flushSettings();
		say(ctx, `Policy for ${accountLabel(account)}: ${describePolicy(policy)}.`);
	}

	// -- drain -----------------------------------------------------------------------
	// The rule only adjusts omp's account policies, as an in-memory override of this
	// process: omp still chooses, and config.yml keeps the user's own policies.

	const policies = () => setting<AccountPolicy[]>("auth.accountPolicies");
	let drainHours: number | undefined;
	let drainOverride = false;
	/** Accounts drained now, per provider. */
	let draining = new Map<string, Draining[]>();
	let reportsByProvider = new Map<string, UsageReport[]>();
	let drainCheckedAt = 0;
	let drainCheck: Promise<void> | undefined;

	function clearDrain(): void {
		if (drainOverride) policies().clearOverride(pi.pi.settings);
		drainOverride = false;
	}

	/** Recompute the override from the last usage reports. */
	function applyDrain(ctx: Ctx): void {
		clearDrain();
		const before = draining;
		draining = new Map();
		if (drainHours === undefined) return;
		const scope = pi.pi.settings;
		// Someone else's runtime override cannot be restored after ours, so leave it alone.
		if (policies().provenance(scope) === "runtime") return;
		const auth = authOf(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		let next = policies().get(scope);
		for (const [provider, reports] of reportsByProvider) {
			const accounts = auth.oauth.accounts(provider, sessionId);
			const found = findDraining(accounts, id => limitsFor(reports, id), drainHours, Date.now());
			if (found.length === 0) continue;
			draining.set(provider, found);
			next = drainPolicies(next, provider, accounts, found);
		}
		if (draining.size === 0) return;
		policies().override(scope, next);
		drainOverride = true;
		for (const [provider, found] of draining) {
			const ids = (list: Draining[] = []) => list.map(entry => entry.account.credentialId).join();
			if (ids(found) !== ids(before.get(provider))) say(ctx, `Using up first on ${provider}:\n${drainLines(found).join("\n")}`);
		}
	}

	function drainLines(found: Draining[]): string[] {
		return found.map(({ account, limit }) => `- ${numberedLabel(account)} — ${describeLimit(limit, Date.now())}`);
	}

	/** Re-read the rule and quota, at most once a minute unless forced. Main session only: subagents share its accounts. */
	function refreshDrain(ctx: Ctx, force = false): Promise<void> {
		if (ctx.agent?.kind === "sub") return Promise.resolve();
		if (drainCheck) return force ? drainCheck.then(() => refreshDrain(ctx, true)) : drainCheck;
		if (!force && Date.now() - drainCheckedAt < 60_000) return Promise.resolve();
		drainCheckedAt = Date.now();
		const check = (async () => {
			try {
				drainHours = readConfig().drainHours;
				if (drainHours !== undefined) {
					const auth = authOf(ctx);
					const sessionId = ctx.sessionManager.getSessionId();
					const providers = providersWithStoredAccounts(ctx, auth).filter(p => auth.oauth.accounts(p, sessionId).length > 1);
					const results = await Promise.allSettled(providers.map(provider => usageReports(ctx, provider)));
					// A failed lookup keeps the previous report: its reset times are still right.
					const next = new Map<string, UsageReport[]>();
					for (const [index, provider] of providers.entries()) {
						const result = results[index]!;
						const reports = (result.status === "fulfilled" && result.value) || reportsByProvider.get(provider);
						if (reports) next.set(provider, reports);
					}
					reportsByProvider = next;
				}
				applyDrain(ctx);
			} catch (error) {
				say(ctx, `Drain rule not updated: ${errorText(error)}`, "error");
			}
		})();
		// Cleared from outside: the check may finish before this assignment.
		drainCheck = check.then(() => void (drainCheck = undefined));
		return drainCheck;
	}

	/** Run a command that reads or edits account policies against the user's own ones. */
	async function withUserPolicies(ctx: Ctx, command: () => Promise<void>): Promise<void> {
		clearDrain();
		try {
			await command();
		} finally {
			applyDrain(ctx);
		}
	}

	async function handleDrain(ctx: Ctx, argument: string): Promise<void> {
		const action = argument.toLowerCase() || "status";
		if (action !== "status") {
			const hours = action === "off" ? undefined : parseDrainHours(action);
			if (action !== "off" && hours === undefined) {
				say(ctx, "Usage: /accounts drain <hours, e.g. 24 or 2d; at most 30d> | off | status", "warning");
				return;
			}
			const backup = updateConfig(config => void (config.drainHours = hours));
			if (backup) say(ctx, `The config file was malformed; its old content is in ${backup}.`, "warning");
		}
		await refreshDrain(ctx, true);
		if (drainHours === undefined) {
			say(ctx, "Drain rule: off. Turn it on with /accounts drain <hours>.");
			return;
		}
		if (!drainOverride && policies().provenance(pi.pi.settings) === "runtime") {
			say(ctx, "Drain rule is on but inactive: something else overrides auth.accountPolicies in this session.", "warning");
			return;
		}
		const lines = [
			`Drain rule: accounts whose weekly or longer quota resets within ${drainHours}h are used first, with no reserve.`,
			"Accounts pinned with /accounts set stay where they are.",
			"",
		];
		if (draining.size === 0) lines.push("No account qualifies now.");
		for (const [provider, found] of draining) lines.push(`${provider}:`, ...drainLines(found));
		say(ctx, lines.join("\n"));
	}

	// -- model fallback --------------------------------------------------------------

	const fallbackChains = () => setting<Record<string, string[]>>("retry.fallbackChains");

	/** omp writes settings to config.yml after a delay; wait for it so an exit right after the command loses nothing. */
	const flushSettings = (): Promise<void> => (pi.pi.settings as unknown as { flush(): Promise<void> }).flush();

	/** Store a chain and turn on quota-aware switching. Returns what still keeps it from working. */
	function setFallbackChain(model: string, fallbacks: string[]): string[] {
		const scope = pi.pi.settings;
		const chains = fallbackChains();
		const usageAware = setting<boolean>("retry.usageAwareFallback");
		chains.setEntry(scope, model, fallbacks);
		if (!usageAware.get(scope)) usageAware.set(scope, true);
		const problems: string[] = [];
		if (JSON.stringify(chains.get(scope)[model]) !== JSON.stringify(fallbacks)) {
			problems.push(`retry.fallbackChains is overridden by the ${chains.provenance(scope)} settings.`);
		}
		if (!usageAware.get(scope)) {
			problems.push(`retry.usageAwareFallback is turned off by the ${usageAware.provenance(scope)} settings.`);
		}
		if (!setting<boolean>("retry.modelFallback").get(scope)) {
			problems.push("retry.modelFallback is off, so omp will not switch models.");
		}
		return problems;
	}

	function fallbackStatusText(): string {
		const scope = pi.pi.settings;
		const chains = Object.entries(fallbackChains().get(scope));
		const usageAware = setting<boolean>("retry.usageAwareFallback").get(scope);
		const policy = setting<string>("retry.usageReservePolicy").get(scope);
		const lines = [
			`Switch on low quota: ${usageAware ? "on" : "off (turned on by /model-fallback set)"}`,
			`Low quota: under ${setting<number>("retry.usageReservePct").get(scope)}% remaining (/model-fallback reserve <percent>)`,
			`At low quota: ${policy} (retry.usageReservePolicy: confirm asks first, auto switches, fail-closed stops)`,
		];
		if (!setting<boolean>("retry.modelFallback").get(scope)) lines.push("retry.modelFallback is off: omp will not switch models.");
		lines.push("", chains.length > 0 ? "Fallbacks:" : "No fallbacks configured. See /model-fallback help.");
		for (const [key, fallbacks] of chains) lines.push(`- ${key} → ${fallbacks.join(" → ") || "none"}`);
		return lines.join("\n");
	}

	async function handleModelFallback(ctx: Ctx, tokens: string[]): Promise<void> {
		const parsed = parseModelFallbackCommand(tokens);
		const scope = pi.pi.settings;
		switch (parsed.kind) {
			case "status":
				say(ctx, fallbackStatusText());
				return;
			case "help":
				say(ctx, MODEL_FALLBACK_HELP_TEXT);
				return;
			case "error":
				say(ctx, parsed.message, "warning");
				return;
			case "reserve": {
				const reserve = setting<number>("retry.usageReservePct");
				// A policy's reclaim threshold must stay above the reserve or omp rejects the settings.
				const conflict = setting<AccountPolicy[]>("auth.accountPolicies")
					.get(scope)
					.find(policy => policyError(policy, parsed.percent));
				if (conflict) {
					say(ctx, `An account policy for ${conflict.provider} has reclaim=${conflict.reclaimAbovePct}; the reserve must stay below it.`, "warning");
					return;
				}
				reserve.set(scope, parsed.percent);
				await flushSettings();
				const effective = reserve.get(scope);
				say(
					ctx,
					effective === parsed.percent
						? `Quota counts as low under ${effective}% remaining.`
						: `Saved, but the ${reserve.provenance(scope)} settings keep it at ${effective}%.`,
					effective === parsed.percent ? "info" : "warning",
				);
				return;
			}
			case "set": {
				const [model, ...fallbacks] = [parsed.model, ...parsed.fallbacks].map(spec => ({ spec, id: canonicalModel(ctx, spec) }));
				const unknown = [model!, ...fallbacks].filter(entry => !entry.id).map(entry => entry.spec);
				if (unknown.length > 0) {
					say(ctx, `Unknown model: ${unknown.join(", ")}.`, "warning");
					return;
				}
				const primary = model!.id!.replace(THINKING_SUFFIX, "");
				const chain = fallbacks.map(entry => entry.id!);
				if (chain.some(id => id.replace(THINKING_SUFFIX, "") === primary)) {
					say(ctx, `${primary} cannot be its own fallback.`, "warning");
					return;
				}
				const problems = setFallbackChain(primary, chain);
				await flushSettings();
				say(ctx, [`${primary} → ${chain.join(" → ")}`, ...problems].join("\n"), problems.length > 0 ? "warning" : "info");
				return;
			}
			case "unset": {
				const chains = fallbackChains();
				const key = [parsed.model, canonicalModel(ctx, parsed.model)].find(id => id && Object.hasOwn(chains.get(scope), id));
				const legacy = Object.hasOwn(readConfig().models, parsed.model);
				if (!key && !legacy) {
					say(ctx, `No fallbacks configured for ${parsed.model}.`, "warning");
					return;
				}
				if (legacy) updateConfig(config => void delete config.models[parsed.model]);
				if (key) {
					chains.setEntry(scope, key, undefined);
					await flushSettings();
					if (Object.hasOwn(chains.get(scope), key)) {
						say(ctx, `${key} is also set in the ${chains.provenance(scope)} settings; remove it there.`, "warning");
						return;
					}
				}
				say(ctx, `Removed fallbacks for ${key ?? parsed.model}.`);
			}
		}
	}

	/** Move pre-0.4 ceilings into omp settings, once. Existing omp settings win. */
	async function migrateLegacyCeilings(ctx: Ctx): Promise<void> {
		const legacy = Object.entries(readConfig().models);
		if (legacy.length === 0) return;
		const scope = pi.pi.settings;
		const notes: string[] = [];
		const moved: string[] = [];
		let reservePct = 0;
		for (const [name, rule] of legacy) {
			const model = canonicalModel(ctx, name);
			const fallback = canonicalModel(ctx, rule.fallback!);
			if (!model || !fallback) {
				notes.push(`- ${name} → ${rule.fallback}: unknown model, not moved. /model-fallback unset ${name} drops it.`);
				continue;
			}
			moved.push(name);
			if (Object.hasOwn(fallbackChains().get(scope), model)) {
				notes.push(`- ${model}: kept the fallbacks already in retry.fallbackChains`);
				continue;
			}
			notes.push(`- ${model} → ${fallback}`, ...setFallbackChain(model, [fallback]));
			reservePct = Math.max(reservePct, Math.round((1 - rule.maxUsedFraction) * 100));
		}
		const reserve = setting<number>("retry.usageReservePct");
		if (reservePct > 0 && reservePct <= 100 && reserve.provenance(scope) === "default") {
			const conflict = setting<AccountPolicy[]>("auth.accountPolicies").get(scope).some(p => policyError(p, reservePct));
			if (!conflict) reserve.set(scope, reservePct);
		}
		if (moved.length > 0) {
			await flushSettings();
			updateConfig(config => {
				for (const name of moved) delete config.models[name];
			});
		}
		say(ctx, ["Quota ceilings are now omp fallback settings (see /model-fallback status):", ...notes].join("\n"), "warning");
	}

	// -- events ------------------------------------------------------------------------

	function onSession(ctx: Ctx): void {
		if (ctx.agent?.kind !== "sub") mainCwd = ctx.cwd;
		enforceProjectRules(ctx);
		refreshCompletionCache(ctx);
		detectAccountSwitch(ctx);
	}

	pi.on("session_start", async (_event, ctx) => {
		onSession(ctx);
		if (ctx.agent?.kind === "sub") return;
		try {
			await migrateLegacyCeilings(ctx);
		} catch (error) {
			say(ctx, `Could not move quota ceilings to omp settings: ${errorText(error)}`, "error");
		}
		void refreshDrain(ctx);
	});
	pi.on("session_switch", async (_event, ctx) => onSession(ctx));
	pi.on("session_branch", async (_event, ctx) => onSession(ctx));

	// Awaited by omp before the prompt's first request, unlike turn_start.
	pi.on("before_agent_start", async (_event, ctx) => {
		if (ctx.agent?.kind !== "sub") mainCwd = ctx.cwd;
		enforceProjectRules(ctx);
		// Do not hold the prompt for a slow usage endpoint; a late result applies to the next request.
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([refreshDrain(ctx), new Promise<void>(resolve => (timer = setTimeout(resolve, 3000)))]);
		clearTimeout(timer);
	});

	pi.on("turn_start", async (_event, ctx) => {
		detectAccountSwitch(ctx);
		void refreshDrain(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const { sessions } = authOf(ctx);
		for (const { provider, sessionId, lease } of held.values()) sessions.unrestrict(provider, sessionId, lease);
		held.clear();
		clearDrain();
	});

	pi.on("credential_disabled", async (event, ctx) => {
		say(ctx, `Credential disabled for ${event.provider}: ${event.disabledCause}`, "warning");
	});

	// -- /accounts -----------------------------------------------------------------------

	/** Quota per credential id. A failed lookup is left out: the accounts are still worth showing. */
	async function usageByCredential(ctx: Ctx, provider: string): Promise<(credentialId: number) => AccountUsage> {
		const auth = authOf(ctx);
		const model = ctx.model?.provider === provider ? ctx.model : undefined;
		const [health, reports] = await Promise.allSettled([
			auth.health.model(provider, {
				modelId: model?.id,
				baseUrl: model?.baseUrl,
				sessionId: ctx.sessionManager.getSessionId(),
			}),
			usageReports(ctx, provider),
		]);
		const accounts = health.status === "fulfilled" ? health.value.accounts : [];
		const found = (reports.status === "fulfilled" && reports.value) || [];
		return credentialId => ({
			health: accounts.find(a => a.credentialId === credentialId),
			limits: limitsFor(found, credentialId),
		});
	}

	async function pickAccount(
		ctx: ExtensionCommandContext,
		accounts: OAuthAccountSummary[],
		title: string,
	): Promise<OAuthAccountSummary | undefined> {
		if (accounts.length === 0) {
			say(ctx, "No stored OAuth accounts for this provider. Use /login to add one.", "warning");
			return undefined;
		}
		if (!ctx.hasUI) {
			say(ctx, "Name an account: <number|email|account id>.", "warning");
			return undefined;
		}
		const usage = await usageByCredential(ctx, ctx.model!.provider);
		const picked = await ctx.ui.select(
			title,
			accounts.map(a => {
				const quota = usage(a.credentialId);
				const state = `${a.active ? "active" : "inactive"}${describeHealth(quota)}`;
				return {
					label: numberedLabel(a),
					description: [state, ...quota.limits.map(limit => describeLimit(limit, Date.now()))].join(" · "),
				};
			}),
		);
		return picked ? accounts.find(a => numberedLabel(a) === picked) : undefined;
	}

	function missingAccountsText(ctx: Ctx, provider: string): string {
		const source = authOf(ctx).keys.describe?.(provider, ctx.sessionManager.getSessionId());
		return `No stored OAuth accounts for ${provider}. ${source ? `Current auth comes from ${source}.` : "Use /login to add one."}`;
	}

	async function providerLines(ctx: Ctx, provider: string): Promise<string[]> {
		const auth = authOf(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		const accounts = auth.oauth.accounts(provider, sessionId);
		if (accounts.length === 0) return [missingAccountsText(ctx, provider)];
		const usage = await usageByCredential(ctx, provider);
		const drained = new Set(draining.get(provider)?.map(entry => entry.account.credentialId));
		return [
			`OAuth accounts for ${provider}:`,
			...accounts.flatMap(a => {
				const blocked = auth.sessions.permits(provider, sessionId, a.credentialId) ? "" : " (not allowed here)";
				const quota = usage(a.credentialId);
				return [
					`${numberedLabel(a)}${a.active ? " (active)" : ""}${blocked}${drained.has(a.credentialId) ? " (using up first)" : ""}${describeHealth(quota)}`,
					...quota.limits.map(limit => `   ${describeLimit(limit, Date.now())}`),
				];
			}),
		];
	}

	async function handleList(ctx: Ctx, query: string): Promise<void> {
		const auth = authOf(ctx);
		const loggedIn = providersWithStoredAccounts(ctx, auth);
		const current = ctx.model?.provider;
		if (query.toLowerCase() === "all") {
			const blocks = await Promise.all(loggedIn.map(provider => providerLines(ctx, provider)));
			say(ctx, blocks.map(lines => lines.join("\n")).join("\n\n") || "No stored OAuth accounts. Use /login to add one.");
			return;
		}
		const provider = query || current;
		if (!provider) {
			say(ctx, "No model selected and no provider given. Use /accounts list <provider|all>.", "warning");
			return;
		}
		const lines = await providerLines(ctx, provider);
		const others = query ? [] : loggedIn.filter(p => p !== provider);
		if (others.length > 0) {
			const sessionId = ctx.sessionManager.getSessionId();
			lines.push("", "Other providers (use /accounts list all to expand):");
			for (const other of others) {
				const count = auth.oauth.accounts(other, sessionId).length;
				lines.push(`- ${other}: ${count} stored account${count === 1 ? "" : "s"}`);
			}
		}
		say(ctx, lines.join("\n"));
	}

	/** The account named by `selector`, or picked in the UI; reports its own failures. */
	async function chooseAccount(
		ctx: ExtensionCommandContext,
		provider: string,
		selector: string,
		title: string,
	): Promise<OAuthAccountSummary | undefined> {
		const accounts = authOf(ctx).oauth.accounts(provider, ctx.sessionManager.getSessionId());
		if (!selector) return pickAccount(ctx, accounts, title);
		const resolved = resolveAccount(accounts, selector);
		if (!resolved.account) say(ctx, resolved.error, "warning");
		return resolved.account;
	}

	async function handleSet(ctx: ExtensionCommandContext, provider: string, selector: string): Promise<void> {
		if (!ctx.isIdle()) {
			say(ctx, "Cannot pin an account while the session is streaming.", "warning");
			return;
		}
		const account = await chooseAccount(ctx, provider, selector, `Pin which ${provider} account to this session?`);
		if (!account) return;
		const auth = authOf(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		if (!auth.sessions.permits(provider, sessionId, account.credentialId)) {
			say(ctx, `${accountLabel(account)} is not allowed here. See /accounts project status.`, "warning");
			return;
		}
		if (!auth.sessions.pin(provider, sessionId, account.credentialId)) {
			say(ctx, `${accountLabel(account)} is no longer available to pin.`, "error");
			return;
		}
		lastActive.set(`${sessionId}:${provider}`, account.credentialId);
		say(ctx, `Pinned ${accountLabel(account)} to this session for ${provider}.`);
	}

	function handleUnset(ctx: ExtensionCommandContext, provider: string): void {
		if (!ctx.isIdle()) {
			say(ctx, "Cannot unpin an account while the session is streaming.", "warning");
			return;
		}
		const { sessions } = authOf(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		// omp also remembers the account it chose itself; that one is not the user's pin to release.
		const automatic = sessions.sticky !== undefined && sessions.sticky(provider, sessionId)?.explicit !== true;
		say(
			ctx,
			!automatic && sessions.release(provider, sessionId)
				? `Released the pinned ${provider} account; omp picks the account again.`
				: `No ${provider} account was pinned for this session.`,
		);
	}

	async function handleLogout(ctx: ExtensionCommandContext, provider: string, selector: string): Promise<void> {
		const account = await chooseAccount(ctx, provider, selector, `Remove which ${provider} account?`);
		if (!account) return;
		if (ctx.hasUI) {
			const confirmed = await ctx.ui.confirm(
				"Remove OAuth account",
				`Remove ${accountLabel(account)} from ${provider}? This cannot be undone (you can /login again).`,
			);
			if (!confirmed) return;
		}
		const auth = authOf(ctx);
		if (account.active) auth.sessions.release(provider, ctx.sessionManager.getSessionId());
		const removed = await auth.credentials.removeById(provider, account.credentialId);
		say(
			ctx,
			removed ? `Removed ${accountLabel(account)} from ${provider}.` : `Failed to remove ${accountLabel(account)}.`,
			removed ? "info" : "error",
		);
	}

	function handleLogin(ctx: ExtensionCommandContext, target: string): void {
		const command = target ? `/login ${target}` : "/login";
		// The Extension API has no OAuth-login entry point, so hand over to the built-in command.
		if (ctx.hasUI) {
			ctx.ui.setEditorText(command);
			say(ctx, `Press Enter to start the OAuth login flow${target ? ` for ${target}` : ""}.`);
		} else {
			say(ctx, `Extensions cannot start OAuth login headlessly. Run omp interactively and use ${command}.`, "warning");
		}
	}

	async function handleAccounts(ctx: ExtensionCommandContext, args: string): Promise<void> {
		const [sub = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean);
		const argument = rest.join(" ");
		switch (sub) {
			case "list":
				return handleList(ctx, argument);
			case "project":
				return handleProject(ctx, rest);
			case "policy":
				return withUserPolicies(ctx, () => handlePolicy(ctx, rest));
			case "drain":
				return handleDrain(ctx, argument);
			case "login":
				return handleLogin(ctx, argument);
			case "help":
				return say(ctx, HELP_TEXT);
			case "set":
			case "unset":
			case "logout": {
				const provider = ctx.model?.provider;
				if (!provider) return say(ctx, "Select a model first: this applies to its provider.", "warning");
				if (sub === "set") return handleSet(ctx, provider, argument);
				if (sub === "unset") return handleUnset(ctx, provider);
				return handleLogout(ctx, provider, argument);
			}
			default:
				say(ctx, `Unknown subcommand "${sub}".\n${HELP_TEXT}`, "warning");
		}
	}

	/** Run a command, report its failure, and refresh completions with whatever it changed. */
	async function run(ctx: ExtensionCommandContext, command: () => void | Promise<void>): Promise<void> {
		try {
			await command();
		} catch (error) {
			say(ctx, errorText(error), "error");
		}
		refreshCompletionCache(ctx);
	}

	pi.registerCommand("accounts", {
		description: "Manage OAuth accounts: list, pin, project rules, policies",
		getArgumentCompletions: completeAccounts,
		getInlineHint: buildSubcommandInlineHint(SUBCOMMANDS),
		handler: (args, ctx) => run(ctx, () => handleAccounts(ctx, args)),
	});

	pi.registerCommand("model-fallback", {
		description: "Fallback models for low quota",
		getArgumentCompletions: completeModelFallback,
		getInlineHint: buildSubcommandInlineHint(MODEL_FALLBACK_SUBCOMMANDS),
		handler: (args, ctx) => run(ctx, () => withUserPolicies(ctx, () => handleModelFallback(ctx, args.trim().split(/\s+/).filter(Boolean)))),
	});
}
