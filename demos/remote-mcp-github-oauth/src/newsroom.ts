import { env } from "cloudflare:workers";

// Client for the INDONIGHTCLUB Newsroom plugin, contract 1.0.
const CONTRACT = "1.0";

/** Calls the WordPress REST API as the connector's user. `plugin` names the plugin in error messages. */
export async function wpCall(route: string, plugin: string, body?: unknown): Promise<any> {
	if (!env.WP_USER || !env.WP_APP_PASSWORD) {
		throw new Error("Secret WP_USER dan WP_APP_PASSWORD belum dipasang di Cloudflare Worker.");
	}
	const credentials = new TextEncoder().encode(`${env.WP_USER}:${env.WP_APP_PASSWORD}`);
	const base = env.WP_URL.replace(/\/+$/, "");
	const response = await fetch(`${base}/wp-json/${route}`, {
		method: body ? "POST" : "GET",
		headers: {
			Authorization: `Basic ${btoa(String.fromCharCode(...credentials))}`,
			"Content-Type": "application/json",
		},
		body: body ? JSON.stringify(body) : undefined,
	});
	const text = await response.text();
	let data: any;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error(`Website tidak membalas JSON (HTTP ${response.status}). Mungkin diblokir firewall hosting.`);
	}
	if (data?.code === "rest_no_route") throw new Error(`Fungsi ${plugin} belum aktif di website. Plugin perlu dipasang atau diperbarui.`);
	if (!response.ok) {
		const reasons = data?.errors?.map((e: any) => `${e.field}: ${e.reason}`).join("; ");
		throw new Error(`${plugin} menolak (HTTP ${response.status}): ${reasons || data?.message || "tanpa pesan"}`);
	}
	return data;
}

const call = (path: string, body?: unknown) =>
	wpCall(`indonightclub/v1/editorial/${path}`, "Newsroom", body);

export async function recentStories() {
	const { stories } = await call("recent-stories");
	return stories.map((s: any) => ({
		judul: s.title,
		sumber_url: s.source_url,
		tanggal: s.published_date,
		status: s.state,
	}));
}

/** Same result as incnr_norm_url() in the plugin, which rejects any other form. */
export function canonicalUrl(url: string): string {
	const m = url.trim().match(/^https?:\/\/([^/?#@]+)([^?#]*)(?:\?([^#]*))?/i);
	if (!m) throw new Error("sumber_url tidak sah.");
	const host = m[1].toLowerCase().replace(/:(80|443)$/, "");
	const query = (m[3] ?? "")
		.split("&")
		.filter((x) => x && !/^(utm_[^=]*|fbclid|gclid)(=|$)/i.test(x))
		.join("&");
	const path = m[2].replace(/\/+$/, "");
	if (!path && !query) throw new Error("sumber_url harus link artikel, bukan beranda.");
	return `https://${host}${path}${query ? `?${query}` : ""}`;
}

async function sha256(text: string): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type Article = {
	judul: string;
	ringkasan: string;
	isi: string;
	sumber_nama: string;
	sumber_url: string;
	terbit: string;
	judul_seo?: string;
	deskripsi_seo?: string;
	topik: string[];
	tag: string[];
	catatan?: string;
};

export async function sendArticle(a: Article) {
	const canonical = canonicalUrl(a.sumber_url);
	const id = `inc-${(await sha256(canonical)).slice(0, 32)}`;
	const now = new Date();
	const slug = a.judul
		.normalize("NFD")
		.toLowerCase()
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 180)
		.replace(/^-+|-+$/g, "");
	const result = await call("receive", {
		contract_version: CONTRACT,
		external_article_id: id,
		idempotency_key: `${id}:1`,
		canonical_url: canonical,
		article_fingerprint: await sha256(canonical),
		source_name: a.sumber_nama,
		source_url: a.sumber_url,
		original_published_at: a.terbit,
		original_published_timezone: "UTC",
		timestamp_evidence: "PUBLISHER_FEED",
		research_started_at: now.toISOString(),
		reporting_window_start: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
		reporting_window_end: now.toISOString(),
		eligibility_status: "WITHIN_24_HOURS",
		eligibility_checked_at: now.toISOString(),
		title: a.judul,
		slug: slug || id,
		excerpt: a.ringkasan,
		body: a.isi,
		seo_title: a.judul_seo || a.judul,
		seo_description: a.deskripsi_seo || a.ringkasan.slice(0, 600),
		update_type: "NEW",
		related_to: null,
		entities: [],
		topics: a.topik,
		tags: a.tag,
		research_notes: a.catatan ?? "",
	});
	return {
		status: result.status,
		article_id: result.article_id,
		mirip_dengan: result.matches,
		langkah_admin:
			result.status === "DELIVERED"
				? "Newsroom > Unselected News"
				: result.status === "DUPLICATE_REVIEW"
					? "Newsroom > Duplicate Review"
					: "Tidak perlu; berita ini sudah ada.",
	};
}
