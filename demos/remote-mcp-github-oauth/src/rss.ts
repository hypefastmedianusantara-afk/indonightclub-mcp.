import { env } from "cloudflare:workers";
import { FEEDS } from "./feeds";

// Workers limit how many fetches one request may make, so the list is read in parts.
const BATCH_SIZE = 24;
export const BATCHES = 3;
const MAX_FEEDS = BATCH_SIZE * BATCHES;
const MAX_BYTES = 400_000;
const DAY = 24 * 60 * 60 * 1000;
const STALE_DAYS = 45;
// Each search costs up to three fetches, so only a few run per request.
const MAX_SEARCHES = 3;
const KV_PREFIX = "inc-rss:";
const KV_EXTRA = "inc-rss-new:";

type Saved = { nama: string; url: string; umum?: boolean };
type Feed = Saved & { key: string };

type Item = { sumber: string; judul: string; link: string; terbit: string; ringkasan: string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
		if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
		const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
		return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
	});
}

function tag(xml: string, name: string): string {
	const match = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
	if (!match) return "";
	const cdata = match[1].match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
	return (cdata ? cdata[1] : decode(match[1])).trim();
}

const plain = (html: string) => decode(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

const NIGHTLIFE =
	/hiburan malam|dunia malam|diskoti?e?k|(kelab|klub|club) malam|night ?club|nightlife|beach club|live house|karaoke|pajak hiburan|minuman (beralkohol|keras)|\bmiras\b|disjoki|disc? jockey|musik elektronik|electronic music|\bedm\b|\bdwp\b|djakarta warehouse|tomorrowland|ultra (music|beach)|festival musik|music festival|rave part|\btechno\b|house music|\bdugem\b|(razia|segel|izin)\S*\s.{0,60}\bbar\b|\bbar\b.{0,60}\s(di)?(razia|segel|izin)/i;

const DANCE_MUSIC =
	/\bdjs?\b|\bfdj\b|turntablis|beatport|dj ?mag\b|\btrance\b|hardstyle|\bdubstep\b|drum ?(and|&|n|'n'?) ?bass|\bfunkot\b|jedag[- ]?jedug|\bamapiano\b|(afro|tech|deep|progressive|melodic) house|musik (house|dance|remix)|(house|dance) music|dance[- ]pop|remix (koplo|dangdut|viral)|(dangdut|koplo) remix|produser (edm|musik elektronik|house|trance|remix)/i;

/** Nama yang sering ditulis media umum tanpa kata "DJ" atau "EDM". */
const DANCE_ACTS =
	/dipha barus|weird genius|whisnu santika|angger dimas|adnan veron|eka gustiwana|feel koplo|bottlesmoker|kimokal|diskoria|mantra vutura|bleu clair|aprilia sky|bobby suryadi|martin garrix|alan walker|david guetta|calvin harris|skrillex|marshmello|steve aoki|\bti[eë]sto\b|armin van buuren|\bzedd\b|the chainsmokers|peggy gou|fred again|john summit|dom dolla|charlotte de witte|carl cox|swedish house mafia|major lazer|\bdiplo\b|\bkygo\b|\banyma\b|keinemusik|four tet|kaytranada|afrojack|\bhardwell\b|don diablo|\billenium\b|subtronics|james hype|sara landry|nina kraviz|amelie lens|adam beyer|\bhugel\b|r3hab|deadmau5|oliver heldens|\balesso\b|eric prydz|paul van dyk|\bkshmr\b|timmy trumpet|vini vici|dimitri vegas|lost frequencies|robin schulz|\bsolomun\b|boris brejcha|jeff mills|richie hawtin|aphex twin|daft punk|porter robinson|\bkaskade\b|fatboy slim|paul oakenfold|seth troxler|nicole moudaber|indira paganotto|laidback luke|\bnervo\b|\bmau p\b/i;

const aboutNightlife = (text: string) =>
	NIGHTLIFE.test(text) || DANCE_MUSIC.test(text) || DANCE_ACTS.test(text);

export function parseFeed(xml: string, source: string, now: number, general = false): Item[] {
	const items: Item[] = [];
	for (const [entry] of xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)) {
		const date = Date.parse(tag(entry, "pubDate") || tag(entry, "published") || tag(entry, "dc:date"));
		if (Number.isNaN(date) || date > now || date <= now - DAY) continue;
		const atom = (entry.match(/<link\s[^>]*>/gi) ?? []).find((l) => !/rel=["'](?!alternate)/i.test(l));
		const link = tag(entry, "link") || decode(atom?.match(/href=["']([^"']+)/i)?.[1] ?? "");
		const title = plain(tag(entry, "title"));
		if (!title || !/^https?:\/\//i.test(link)) continue;
		const summary = plain((tag(entry, "description") || tag(entry, "summary")).slice(0, 3000));
		if (general && !aboutNightlife(`${title} ${summary}`)) continue;
		items.push({
			sumber: source,
			judul: title,
			link,
			terbit: new Date(date).toISOString(),
			ringkasan: summary.slice(0, 300),
		});
	}
	return items;
}

async function readStart(response: Response): Promise<string> {
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = "";
	while (text.length < MAX_BYTES) {
		const { done, value } = await reader.read();
		if (done) return text;
		text += decoder.decode(value, { stream: true });
	}
	await reader.cancel();
	return text;
}

/** Newest entry of a feed, also when it is older than a day. */
function newestDate(xml: string, now: number): number {
	let newest = 0;
	for (const [entry] of xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)) {
		const date = Date.parse(
			tag(entry, "pubDate") || tag(entry, "published") || tag(entry, "updated") || tag(entry, "dc:date"),
		);
		if (date <= now && date > newest) newest = date;
	}
	return newest;
}

async function get(url: string, accept: string): Promise<string> {
	const response = await fetch(url, {
		headers: { Accept: accept, "User-Agent": "IndoNightClub-Newsroom/1.0 (+https://indonightclub.com)" },
		signal: AbortSignal.timeout(12_000),
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`HTTP ${response.status}`);
	}
	return readStart(response);
}

async function loadFeed(url: string): Promise<string> {
	const xml = await get(url, "application/rss+xml, application/atom+xml, application/xml, text/xml");
	if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml.slice(0, 5000))) throw new Error("bukan RSS");
	return xml;
}

const host = (url: string) => new URL(url).hostname.replace(/^www\./, "");

/** The feed that the site itself announces on its front page. Other domains are ignored. */
async function searchFeed(oldUrl: string): Promise<{ url: string; xml: string } | null> {
	const home = `${new URL(oldUrl).origin}/`;
	const html = await get(home, "text/html");
	const found = new Set<string>();
	for (const [link] of html.matchAll(/<link\s[^>]*>/gi)) {
		if (!/type=["']application\/(rss|atom)\+xml/i.test(link)) continue;
		const href = link.match(/href=["']([^"']+)/i)?.[1];
		if (!href || !URL.canParse(decode(href), home)) continue;
		const url = new URL(decode(href), home).href;
		if (url !== oldUrl && host(url) === host(home) && !/comments/i.test(url)) found.add(url);
	}
	for (const url of [...found].slice(0, 2)) {
		try {
			return { url, xml: await loadFeed(url) };
		} catch {
			// Try the next address.
		}
	}
	return null;
}

async function readSaved(prefix: string): Promise<Feed[]> {
	const { keys } = await env.OAUTH_KV.list<Saved>({ prefix });
	return keys.flatMap((k) => (k.metadata ? [{ ...k.metadata, key: k.name }] : []));
}

/** The built-in list with its replacements, followed by the feeds added later. */
async function allFeeds(): Promise<Feed[]> {
	const [replaced, extra] = await Promise.all([readSaved(KV_PREFIX), readSaved(KV_EXTRA)]);
	const byKey = new Map(replaced.map((f) => [f.key, f]));
	const builtIn = FEEDS.map(([nama, url, umum]) => {
		const key = `${KV_PREFIX}${nama}`;
		return byKey.get(key) ?? { nama, url, umum, key };
	});
	return [...builtIn, ...extra];
}

const save = ({ key, nama, url, umum }: Feed) =>
	env.OAUTH_KV.put(key, "1", { metadata: { nama, url, umum } satisfies Saved });

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function findNews(part: number) {
	const now = Date.now();
	const feeds = (await allFeeds()).slice((part - 1) * BATCH_SIZE, part * BATCH_SIZE);
	const failed: { sumber: string; alasan: string; perlu_diganti: boolean }[] = [];
	const replaced: { sumber: string; rss_baru: string }[] = [];
	const stale: { sumber: string; terakhir_terbit: string }[] = [];
	let searches = 0;
	const results = await Promise.all(
		feeds.map(async (feed) => {
			const { nama: name, url, umum: general } = feed;
			let xml: string;
			try {
				xml = await loadFeed(url);
			} catch (error) {
				const reason = message(error);
				// Blocks, server errors and timeouts often pass; a wrong address does not.
				const wrongAddress = /^(bukan RSS|HTTP (404|410))$/.test(reason);
				let found: Awaited<ReturnType<typeof searchFeed>> = null;
				if (wrongAddress && searches++ < MAX_SEARCHES) found = await searchFeed(url).catch(() => null);
				if (!found) {
					failed.push({ sumber: name, alasan: reason, perlu_diganti: wrongAddress });
					return [];
				}
				await save({ ...feed, url: found.url }).catch(() => {});
				replaced.push({ sumber: name, rss_baru: found.url });
				xml = found.xml;
			}
			const newest = newestDate(xml, now);
			if (newest < now - STALE_DAYS * DAY) {
				stale.push({ sumber: name, terakhir_terbit: newest ? new Date(newest).toISOString() : "tidak ada tanggal" });
			}
			return parseFeed(xml, name, now, general);
		}),
	);
	return {
		bagian: `${part} dari ${BATCHES}`,
		sumber_dibaca: feeds.length - failed.length,
		sumber_gagal: failed,
		rss_diperbarui_otomatis: replaced,
		sumber_basi: stale,
		berita: results.flat().sort((a, b) => b.terbit.localeCompare(a.terbit)),
	};
}

/** Checks a new feed before it joins the list. Returns the date of its newest item. */
async function checkNew(feeds: Feed[], name: string, url: string, now: number): Promise<string> {
	const same = (a: string, b: string) => {
		const [x, y] = [new URL(a), new URL(b)];
		return host(a) === host(b) && x.pathname.replace(/\/+$/, "") + x.search === y.pathname.replace(/\/+$/, "") + y.search;
	};
	if (feeds.some((f) => f.nama.toLowerCase() === name.toLowerCase() || same(f.url, url))) {
		throw new Error("Sumber atau RSS itu sudah ada di daftar.");
	}
	const newest = newestDate(await loadFeed(url), now);
	if (newest < now - 14 * DAY) throw new Error("RSS baru tidak punya berita dalam 14 hari terakhir.");
	return new Date(newest).toISOString();
}

/** Puts another feed in the place of a dead one. Takes effect at the next cari_berita. */
export async function replaceFeed(oldName: string, nama: string, url: string, umum: boolean) {
	const now = Date.now();
	const feeds = await allFeeds();
	const target = feeds.find((f) => f.nama === oldName);
	if (!target) throw new Error(`Sumber "${oldName}" tidak ada di daftar.`);
	// A source that still works stays, so a mistake cannot push out a good one.
	const works = await loadFeed(target.url).then(
		(xml) => newestDate(xml, now) >= now - STALE_DAYS * DAY,
		() => false,
	);
	if (works) throw new Error(`RSS "${oldName}" masih aktif, jadi tidak diganti.`);
	const terakhir_terbit = await checkNew(feeds.filter((f) => f !== target), nama, url, now);
	await save({ key: target.key, nama, url, umum });
	return { status: "DIGANTI", dari: oldName, menjadi: nama, rss: url, terakhir_terbit };
}

export async function addFeed(nama: string, url: string, umum: boolean) {
	const feeds = await allFeeds();
	if (feeds.length >= MAX_FEEDS) throw new Error(`Daftar sudah penuh (${MAX_FEEDS} sumber).`);
	const terakhir_terbit = await checkNew(feeds, nama, url, Date.now());
	await save({ key: `${KV_EXTRA}${nama.toLowerCase()}`, nama, url, umum });
	return { status: "DITAMBAHKAN", sumber: nama, rss: url, terakhir_terbit, sisa_tempat: MAX_FEEDS - feeds.length - 1 };
}
