import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { callbackUrl, connectInstagram, isConnected, loginUrl } from "./instagram";

// The pages on which the Instagram reading permission is given. They need no login of their own:
// connectInstagram only keeps a permission for the Page that IG_USERNAME is linked to.
const STATE_COOKIE = "__Host-INC_IG_STATE";

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, script = "") {
	const nonce = crypto.randomUUID();
	const html = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style nonce="${nonce}">
:root{color-scheme:light dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;font:17px/1.55 system-ui,sans-serif;background:light-dark(#fff,#111);color:light-dark(#151515,#f3f3f3)}
main{width:100%;max-width:460px}h1{font-size:28px;line-height:1.15;margin:0 0 12px}p{margin:0 0 16px}
.button{display:block;text-align:center;padding:14px 18px;border-radius:10px;background:#1463d8;color:#fff;font-weight:600;text-decoration:none}
.button:focus-visible{outline:3px solid #86b4ff;outline-offset:2px}
code{display:block;padding:12px;border-radius:8px;background:light-dark(#f0f0f0,#222);font-size:14px;overflow-wrap:anywhere;user-select:all}
small{display:block;margin-top:20px;font-size:14px;color:light-dark(#555,#aaa)}
</style></head><body><main>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
	return new Response(html, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"X-Frame-Options": "DENY",
			"Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
		},
	});
}

// Meta gives the permission in the part of the address after #, which never reaches a server.
const CALLBACK_SCRIPT = `
const t=document.getElementById("t"),p=document.getElementById("p"),b=document.getElementById("b");
const show=(a,c,again)=>{t.textContent=a;p.textContent=c;b.hidden=!again};
const q=new URLSearchParams(location.hash.slice(1)),e=new URLSearchParams(location.search);
history.replaceState(null,"",location.pathname);
const token=q.get("long_lived_token");
if(token){
 fetch("/instagram/simpan",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token,state:q.get("state")})})
 .then(r=>r.json()).then(r=>r.ok?show("Instagram tersambung",r.pesan,false):show("Belum tersambung",r.pesan,true))
 .catch(()=>show("Belum tersambung","Koneksi terputus. Coba lagi.",true));
}else if(q.get("access_token")){show("Belum tersambung","Meta hanya memberi izin sementara. Beri tahu Claude supaya pengaturannya disesuaikan.",true)}
else{show("Belum tersambung",e.get("error_description")||q.get("error_description")||"Izin dibatalkan atau tidak lengkap.",true)}
`;

const app = new Hono<{ Bindings: Env }>();

app.get("/", async () => {
	const ready = await loginUrl("");
	const connected = await isConnected();
	const account = `@${escape(env.IG_USERNAME)}`;
	if (!ready) {
		return page(
			"Hubungkan Instagram",
			`<h1>App ID belum diisi</h1><p>Buat aplikasi di Meta for Developers, lalu kirim App ID-nya ke Claude. Pasang alamat ini sebagai Valid OAuth Redirect URI:</p><code>${escape(callbackUrl())}</code>`,
		);
	}
	return page(
		"Hubungkan Instagram",
		`<h1>${connected ? "Instagram sudah tersambung" : "Hubungkan Instagram"}</h1>
<p>${connected ? `Claude bisa membaca postingan publik media nightlife lewat ${account}. Hubungkan ulang hanya kalau izinnya berakhir.` : `Masuk dengan Facebook yang mengelola Halaman ${account}, lalu setujui semua izin.`}</p>
<a class="button" href="/instagram/mulai">${connected ? "Hubungkan ulang" : "Lanjut dengan Facebook"}</a>
<small>Hanya untuk membaca. Tidak ada yang diposting, disukai, atau dikomentari.</small>`,
	);
});

app.get("/mulai", async (c) => {
	const state = crypto.randomUUID();
	const url = await loginUrl(state);
	if (!url) return c.redirect("/instagram");
	return new Response(null, {
		status: 302,
		headers: {
			Location: url,
			"Cache-Control": "no-store",
			"Set-Cookie": `${STATE_COOKIE}=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=900`,
		},
	});
});

app.get("/callback", () =>
	page(
		"Hubungkan Instagram",
		`<h1 id="t" aria-live="polite">Menyimpan izin</h1><p id="p">Tunggu sebentar.</p><a id="b" class="button" href="/instagram/mulai" hidden>Coba lagi</a>`,
		CALLBACK_SCRIPT,
	),
);

app.post("/simpan", async (c) => {
	const answer = (ok: boolean, pesan: string, status: 200 | 400 | 403 = 200) => c.json({ ok, pesan }, status);
	if (c.req.header("Origin") !== new URL(c.req.url).origin) return answer(false, "Permintaan ditolak.", 403);
	const state = c.req.header("Cookie")?.match(new RegExp(`(?:^|;\\s*)${STATE_COOKIE}=([^;]+)`))?.[1];
	const body = await c.req.json<{ token?: unknown; state?: unknown }>().catch(() => null);
	// Meta does not always send the state back; the cookie still shows that this browser began the login.
	if (!state || !body || (body.state && body.state !== state)) return answer(false, "Sesi sudah lewat. Tekan Coba lagi.", 403);
	if (typeof body.token !== "string" || body.token.length > 2000) return answer(false, "Izin tidak lengkap.", 400);
	c.header("Set-Cookie", `${STATE_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
	c.header("Cache-Control", "no-store");
	try {
		const { halaman, berlaku_sampai } = await connectInstagram(body.token);
		return answer(
			true,
			`Halaman ${halaman} berhasil dihubungkan${berlaku_sampai ? ", berlaku 60 hari" : ""}. Kembali ke Claude dan tulis "sudah".`,
		);
	} catch (error) {
		return answer(false, error instanceof Error ? error.message : "Gagal menyimpan.", 400);
	}
});

export { app as InstagramPages };
