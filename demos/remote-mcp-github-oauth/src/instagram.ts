import { env } from "cloudflare:workers";
import { INSTAGRAM_ACCOUNTS } from "./instagram-accounts";

// Reads public posts of other professional accounts through Meta's Business Discovery.
// It needs a Facebook login by someone who manages the Page that IG_USERNAME is linked to.
const GRAPH = "https://graph.facebook.com/v26.0";
const LOGIN = "https://www.facebook.com/v26.0/dialog/oauth";
const SCOPES = [
	"instagram_basic",
	"instagram_manage_insights",
	"pages_show_list",
	"pages_read_engagement",
	"business_management",
];
// One fetch per account; Workers limit how many fetches one request may make.
const BATCH_SIZE = 25;
export const MAX_PARTS = 6;
const MAX_ACCOUNTS = BATCH_SIZE * MAX_PARTS;
const DAY = 24 * 60 * 60 * 1000;
const SKIP_SECONDS = 7 * 24 * 60 * 60;
const KV_CONNECTION = "inc-ig:connection";
const KV_CONFIG = "inc-ig:config";
const KV_UNREADABLE = "inc-ig:unreadable:";
// Any professional account will do: it only shows whether the permissions are enough.
const TEST_ACCOUNT = "djmagofficial";

type Config = { app_id?: string; tambah: string[]; hapus: string[] };
type Connection = { token: string; ig_id: string; halaman: string; sejak: string; berlaku_sampai?: string };
type Media = {
	caption?: string;
	permalink?: string;
	timestamp?: string;
	media_type?: string;
	like_count?: number;
	comments_count?: number;
};

export const settingsUrl = () => new URL("/instagram", env.MCP_RESOURCE).href;
export const callbackUrl = () => new URL("/instagram/callback", env.MCP_RESOURCE).href;

class GraphError extends Error {
	constructor(
		message: string,
		readonly code: number,
		readonly subcode: number,
	) {
		super(message);
	}
	/** Expired, withdrawn or otherwise unusable login. */
	get loginEnded() {
		return this.code === 190 || this.code === 102;
	}
	get limited() {
		return [4, 17, 32, 613, 80002].includes(this.code);
	}
	/** No such username, or a personal account, which Meta does not show. */
	get unreadable() {
		return this.code === 110 || this.subcode === 2207013;
	}
}

async function graph<T>(path: string, token: string, params: Record<string, string> = {}): Promise<T> {
	const url = new URL(`${GRAPH}/${path}`);
	for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
	// The token goes in a header, so that it is in no logged address.
	const response = await fetch(url, {
		headers: token ? { Authorization: `Bearer ${token}` } : {},
		signal: AbortSignal.timeout(20_000),
	});
	const data = (await response.json().catch(() => null)) as any;
	if (data?.error) {
		const e = data.error;
		throw new GraphError(e.error_user_msg || e.message || "tanpa pesan", Number(e.code) || 0, Number(e.error_subcode) || 0);
	}
	if (!response.ok || !data) throw new Error(`Meta membalas HTTP ${response.status}`);
	return data as T;
}

// --- Storage -------------------------------------------------------------------------------

async function cipherKey(): Promise<CryptoKey> {
	const seed = new TextEncoder().encode(`${env.COOKIE_ENCRYPTION_KEY}:instagram`);
	return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", seed), "AES-GCM", false, [
		"encrypt",
		"decrypt",
	]);
}

async function saveConnection(connection: Connection) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const text = new TextEncoder().encode(JSON.stringify(connection));
	const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cipherKey(), text));
	const bytes = new Uint8Array(iv.length + sealed.length);
	bytes.set(iv);
	bytes.set(sealed, iv.length);
	await env.OAUTH_KV.put(KV_CONNECTION, bytes);
}

async function readConnection(): Promise<Connection | null> {
	const stored = await env.OAUTH_KV.get(KV_CONNECTION, "arrayBuffer");
	if (!stored) return null;
	try {
		const bytes = new Uint8Array(stored);
		const text = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: bytes.slice(0, 12) },
			await cipherKey(),
			bytes.slice(12),
		);
		return JSON.parse(new TextDecoder().decode(text));
	} catch {
		// Sealed with an older key: the login has to be done again.
		return null;
	}
}

async function readConfig(): Promise<Config> {
	const saved = await env.OAUTH_KV.get<Partial<Config>>(KV_CONFIG, "json");
	return { tambah: [], hapus: [], ...saved };
}

const accountList = (config: Config) => {
	const removed = new Set(config.hapus);
	return [...new Set([...INSTAGRAM_ACCOUNTS, ...config.tambah])].filter((name) => !removed.has(name));
};

async function unreadableAccounts(): Promise<Map<string, string>> {
	const { keys } = await env.OAUTH_KV.list<{ alasan: string }>({ prefix: KV_UNREADABLE });
	return new Map(keys.map((k) => [k.name.slice(KV_UNREADABLE.length), k.metadata?.alasan ?? "tidak terbaca"]));
}

// --- Reading posts -------------------------------------------------------------------------

const MEDIA_FIELDS = "caption,permalink,timestamp,media_type,like_count,comments_count";

// `username` must have passed cleanUsername: it becomes part of the query.
const discover = (connection: Pick<Connection, "ig_id" | "token">, username: string, media = 10) =>
	graph<{ business_discovery?: { followers_count?: number; media?: { data?: Media[] } } }>(
		connection.ig_id,
		connection.token,
		{ fields: `business_discovery.username(${username}){followers_count,media.limit(${media}){${MEDIA_FIELDS}}}` },
	);

/** Meta writes +0000, which not every parser takes. */
const time = (timestamp = "") => Date.parse(timestamp.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));

export async function findPosts(part: number) {
	const connection = await readConnection();
	if (!connection) throw new Error(`Instagram belum dihubungkan. Buka ${settingsUrl()} untuk menghubungkannya.`);
	const now = Date.now();
	const all = accountList(await readConfig());
	const parts = Math.ceil(all.length / BATCH_SIZE);
	const accounts = all.slice((part - 1) * BATCH_SIZE, part * BATCH_SIZE);
	const skip = await unreadableAccounts();
	const unreadable: { akun: string; alasan: string }[] = [];
	const failed: { akun: string; alasan: string }[] = [];
	let read = 0;
	let loginEnded = false;

	const results = await Promise.all(
		accounts.map(async (akun) => {
			const known = skip.get(akun);
			if (known) {
				unreadable.push({ akun, alasan: known });
				return [];
			}
			try {
				const { business_discovery: found } = await discover(connection, akun);
				read++;
				return (found?.media?.data ?? []).flatMap((m) => {
					const at = time(m.timestamp);
					if (!m.permalink || !(at > now - DAY && at <= now)) return [];
					return [
						{
							akun,
							pengikut: found?.followers_count,
							jenis: /\/reel\//.test(m.permalink) ? "REEL" : (m.media_type ?? ""),
							caption: (m.caption ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
							link: m.permalink,
							terbit: new Date(at).toISOString(),
							suka: m.like_count,
							komentar: m.comments_count,
						},
					];
				});
			} catch (error) {
				if (error instanceof GraphError && error.unreadable) {
					const alasan = "username tidak ditemukan atau akun pribadi";
					unreadable.push({ akun, alasan });
					// Asked again after a week, so that it does not use up the hourly allowance.
					await env.OAUTH_KV.put(`${KV_UNREADABLE}${akun}`, "1", {
						expirationTtl: SKIP_SECONDS,
						metadata: { alasan },
					}).catch(() => {});
					return [];
				}
				if (error instanceof GraphError && error.loginEnded) loginEnded = true;
				const limited = error instanceof GraphError && error.limited;
				failed.push({
					akun,
					alasan: limited ? "batas panggilan Meta per jam tercapai" : error instanceof Error ? error.message : String(error),
				});
				return [];
			}
		}),
	);
	if (loginEnded) throw new Error(`Izin Instagram sudah berakhir atau dicabut. Hubungkan lagi di ${settingsUrl()}.`);
	return {
		bagian: `${part} dari ${parts}`,
		akun_dibaca: read,
		akun_tidak_terbaca: unreadable,
		akun_gagal: failed,
		postingan: results.flat().sort((a, b) => b.terbit.localeCompare(a.terbit)),
	};
}

// --- Settings ------------------------------------------------------------------------------

export function cleanUsername(text: string): string {
	const name = text
		.trim()
		.toLowerCase()
		.replace(/^https?:\/\/(www\.)?instagram\.com\//, "")
		.replace(/^@/, "")
		.replace(/[/?#].*$/, "");
	if (!/^[a-z0-9._]{1,30}$/.test(name)) throw new Error(`"${text}" bukan username Instagram yang sah.`);
	return name;
}

export async function instagramStatus() {
	const [config, connection, unreadable] = await Promise.all([readConfig(), readConnection(), unreadableAccounts()]);
	const accounts = accountList(config);
	return {
		tersambung: !!connection,
		halaman_facebook: connection?.halaman,
		tersambung_sejak: connection?.sejak,
		berlaku_sampai: connection ? (connection.berlaku_sampai ?? "tanpa batas waktu") : undefined,
		app_id: config.app_id ?? "belum diisi",
		link_menghubungkan: settingsUrl(),
		redirect_uri_untuk_meta: callbackUrl(),
		jumlah_akun: accounts.length,
		jumlah_bagian: Math.ceil(accounts.length / BATCH_SIZE),
		akun: accounts,
		akun_tidak_terbaca: accounts.filter((name) => unreadable.has(name)),
	};
}

export async function updateInstagram(change: { app_id?: string; tambah: string[]; hapus: string[] }) {
	const add = change.tambah.map(cleanUsername);
	const remove = change.hapus.map(cleanUsername);
	const both = add.find((name) => remove.includes(name));
	if (both) throw new Error(`"${both}" ada di tambah dan di hapus.`);
	const config = await readConfig();
	if (change.app_id) config.app_id = change.app_id;
	config.hapus = [...new Set([...config.hapus.filter((n) => !add.includes(n)), ...remove])];
	config.tambah = [...new Set([...config.tambah, ...add])].filter((n) => !remove.includes(n));
	if (accountList(config).length > MAX_ACCOUNTS) throw new Error(`Daftar dibatasi ${MAX_ACCOUNTS} akun.`);
	await env.OAUTH_KV.put(KV_CONFIG, JSON.stringify(config));
	// An account that is added by hand is tried again at once.
	await Promise.all(add.map((name) => env.OAUTH_KV.delete(`${KV_UNREADABLE}${name}`)));
	return {
		status: "TERSIMPAN",
		app_id: config.app_id ?? "belum diisi",
		jumlah_akun: accountList(config).length,
		link_menghubungkan: settingsUrl(),
	};
}

// --- Connecting ----------------------------------------------------------------------------

/** The address of Meta's login page, or null while there is no App ID. */
export async function loginUrl(state: string): Promise<string | null> {
	const { app_id } = await readConfig();
	if (!app_id) return null;
	const url = new URL(LOGIN);
	url.searchParams.set("client_id", app_id);
	url.searchParams.set("display", "page");
	url.searchParams.set("extras", JSON.stringify({ setup: { channel: "IG_API_ONBOARDING" } }));
	url.searchParams.set("redirect_uri", callbackUrl());
	url.searchParams.set("response_type", "token");
	url.searchParams.set("scope", SCOPES.join(","));
	url.searchParams.set("state", state);
	return url.href;
}

type Page = { name: string; access_token?: string; instagram_business_account?: { id: string; username?: string } };

/** Checks what Meta's login gave, and keeps it if it is the login for IG_USERNAME. */
export async function connectInstagram(userToken: string): Promise<{ halaman: string; berlaku_sampai?: string }> {
	const { app_id } = await readConfig();
	const app = await graph<{ id: string }>("app", userToken);
	if (!app_id || app.id !== app_id) throw new Error("Izin ini berasal dari aplikasi Meta yang lain.");

	const { data: pages } = await graph<{ data: Page[] }>("me/accounts", userToken, {
		fields: "name,access_token,instagram_business_account{username}",
		limit: "100",
	});
	const wanted = env.IG_USERNAME.toLowerCase();
	const page = pages.find((p) => p.instagram_business_account?.username?.toLowerCase() === wanted);
	if (!page?.instagram_business_account) {
		if (!pages.length) {
			throw new Error("Tidak ada Halaman Facebook yang diizinkan. Ulangi, lalu centang Halaman Indonightclub saat diminta.");
		}
		throw new Error(
			`Halaman yang diizinkan belum tertaut ke Instagram @${env.IG_USERNAME}. Tautkan dulu di aplikasi Instagram, lalu ulangi.`,
		);
	}

	const ig_id = page.instagram_business_account.id;
	const base = { ig_id, halaman: page.name, sejak: new Date().toISOString() };
	// A Page token from a long-lived login has no end date. The login itself lasts 60 days.
	const choices: Connection[] = [
		...(page.access_token ? [{ ...base, token: page.access_token }] : []),
		{ ...base, token: userToken, berlaku_sampai: new Date(Date.now() + 60 * DAY).toISOString() },
	];
	let refusal: unknown;
	for (const choice of choices) {
		try {
			await discover(choice, TEST_ACCOUNT, 1);
		} catch (error) {
			if (!(error instanceof GraphError && error.unreadable)) {
				refusal = error;
				continue;
			}
		}
		await saveConnection(choice);
		return { halaman: choice.halaman, berlaku_sampai: choice.berlaku_sampai };
	}
	throw new Error(
		`Login berhasil, tetapi Meta belum mengizinkan pembacaan akun lain: ${refusal instanceof Error ? refusal.message : refusal}`,
	);
}

export const isConnected = async () => !!(await readConnection());
