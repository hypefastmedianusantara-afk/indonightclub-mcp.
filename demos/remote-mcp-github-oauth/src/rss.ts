import { FEEDS } from "./feeds";

// Workers limit how many fetches one request may make, so the list is read in parts.
const BATCH_SIZE = 19;
export const BATCHES = Math.ceil(FEEDS.length / BATCH_SIZE);
const MAX_BYTES = 400_000;
const DAY = 24 * 60 * 60 * 1000;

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

export function parseFeed(xml: string, source: string, now: number): Item[] {
	const items: Item[] = [];
	for (const [entry] of xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)) {
		const date = Date.parse(tag(entry, "pubDate") || tag(entry, "published") || tag(entry, "dc:date"));
		if (Number.isNaN(date) || date > now || date <= now - DAY) continue;
		const atom = (entry.match(/<link\s[^>]*>/gi) ?? []).find((l) => !/rel=["'](?!alternate)/i.test(l));
		const link = tag(entry, "link") || decode(atom?.match(/href=["']([^"']+)/i)?.[1] ?? "");
		const title = plain(tag(entry, "title"));
		if (!title || !/^https?:\/\//i.test(link)) continue;
		items.push({
			sumber: source,
			judul: title,
			link,
			terbit: new Date(date).toISOString(),
			ringkasan: plain((tag(entry, "description") || tag(entry, "summary")).slice(0, 3000)).slice(0, 300),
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

export async function findNews(part: number) {
	const now = Date.now();
	const feeds = FEEDS.slice((part - 1) * BATCH_SIZE, part * BATCH_SIZE);
	const failed: { sumber: string; alasan: string }[] = [];
	const results = await Promise.all(
		feeds.map(async ([name, url]) => {
			try {
				const response = await fetch(url, {
					headers: {
						Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
						"User-Agent": "IndoNightClub-Newsroom/1.0 (+https://indonightclub.com)",
					},
					signal: AbortSignal.timeout(12_000),
				});
				if (!response.ok) {
					await response.body?.cancel();
					throw new Error(`HTTP ${response.status}`);
				}
				const xml = await readStart(response);
				if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml.slice(0, 5000))) throw new Error("bukan RSS");
				return parseFeed(xml, name, now);
			} catch (error) {
				failed.push({ sumber: name, alasan: error instanceof Error ? error.message : String(error) });
				return [];
			}
		}),
	);
	return {
		bagian: `${part} dari ${BATCHES}`,
		sumber_dibaca: feeds.length - failed.length,
		sumber_gagal: failed,
		berita: results.flat().sort((a, b) => b.terbit.localeCompare(a.terbit)),
	};
}
