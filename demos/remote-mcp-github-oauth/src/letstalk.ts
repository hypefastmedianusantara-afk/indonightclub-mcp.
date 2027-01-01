import { wpCall } from "./newsroom";

// Client for the scheduled sessions of the Let's Talk plugin.
//   GET  lt/v1/connector/schedule        -> { sessions: Session[] }
//   POST lt/v1/connector/schedule        { title, description, at }            -> { session }
//   POST lt/v1/connector/schedule/{id}   { action: "update", title?, description?, at? } -> { session }
//   POST lt/v1/connector/schedule/{id}   { action: "cancel" }                  -> { ok: true }
// `at` is a Unix time in seconds.
const ROUTE = "lt/v1/connector/schedule";
const MIN_LEAD_SECONDS = 10 * 60;
const MAX_LEAD_SECONDS = 180 * 24 * 60 * 60;

type Session = { id: number; title: string; description?: string; at: number; url?: string };

const call = (path: string, body?: unknown) => wpCall(`${ROUTE}${path}`, "Let's Talk", body);

const wib = new Intl.DateTimeFormat("id-ID", {
	timeZone: "Asia/Jakarta",
	weekday: "long",
	day: "numeric",
	month: "long",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
});

const view = (s: Session) => ({
	id: s.id,
	judul: s.title,
	deskripsi: s.description ?? "",
	waktu: `${wib.format(new Date(s.at * 1000))} WIB`,
	link: s.url,
});

const same = (a: string, b: string) => normal(a) === normal(b);
const normal = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

function startTime(iso: string): number {
	const at = Math.floor(Date.parse(iso) / 1000);
	const lead = at - Math.floor(Date.now() / 1000);
	if (!Number.isFinite(at)) throw new Error("Waktu tidak sah.");
	if (lead < MIN_LEAD_SECONDS) throw new Error("Waktu mulai minimal 10 menit dari sekarang.");
	if (lead > MAX_LEAD_SECONDS) throw new Error("Waktu mulai maksimal 180 hari dari sekarang. Cek tahunnya.");
	return at;
}

async function scheduled(): Promise<Session[]> {
	const { sessions } = await call("");
	return sessions;
}

/** The title must match, so a wrong id can never change or cancel another session. */
async function find(id: number, title: string): Promise<Session> {
	const session = (await scheduled()).find((s) => s.id === id);
	if (!session) throw new Error(`Tidak ada sesi terjadwal dengan id ${id}. Cek dengan daftar_sesi.`);
	if (!same(session.title, title)) {
		throw new Error(`Id ${id} adalah sesi "${session.title}", bukan "${title}". Tidak ada yang diubah.`);
	}
	return session;
}

export async function listSessions() {
	return (await scheduled()).sort((a, b) => a.at - b.at).map(view);
}

export async function createSession(input: { judul: string; deskripsi: string; waktu: string }) {
	const at = startTime(input.waktu);
	const sessions = await scheduled();
	const twin = sessions.find((s) => same(s.title, input.judul));
	if (twin) {
		return { status: "SUDAH_ADA", pesan: "Sesi dengan judul ini sudah dijadwalkan. Tidak dibuat ulang.", sesi: view(twin) };
	}
	const { session } = await call("", { title: input.judul, description: input.deskripsi, at });
	return {
		status: "DIBUAT",
		sesi: view(session),
		jam_sama: sessions.filter((s) => s.at === at).map((s) => s.title),
	};
}

export async function updateSession(input: {
	id: number;
	judul_sekarang: string;
	judul_baru?: string;
	deskripsi_baru?: string;
	waktu_baru?: string;
}) {
	const change = {
		title: input.judul_baru,
		description: input.deskripsi_baru,
		at: input.waktu_baru === undefined ? undefined : startTime(input.waktu_baru),
	};
	if (Object.values(change).every((v) => v === undefined)) {
		throw new Error("Isi minimal satu: judul_baru, deskripsi_baru, atau waktu_baru.");
	}
	const before = await find(input.id, input.judul_sekarang);
	const { session } = await call(`/${input.id}`, { action: "update", ...change });
	return { status: "DIUBAH", sebelum: view(before), sesudah: view(session) };
}

export async function cancelSession(input: { id: number; judul: string }) {
	const session = await find(input.id, input.judul);
	await call(`/${input.id}`, { action: "cancel" });
	return { status: "DIBATALKAN", sesi: view(session) };
}
