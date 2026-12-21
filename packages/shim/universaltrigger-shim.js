// Universal Trigger Protocol concept: a small sheet that hands a web page's task to the person's own AI app.
// Add rel="universaltrigger" to a link. Nothing here names or favors an AI company.
const STYLE = `
.back{position:fixed;inset:0;background:#0007;display:grid;place-items:center;z-index:2147483647;font:16px/1.4 system-ui}
.card{background:#fff;color:#111;border-radius:16px;padding:20px;width:min(340px,90vw);box-sizing:border-box}
h2{margin:0 0 4px;font-size:19px}p{margin:0 0 12px;color:#555;font-size:14px;overflow-wrap:anywhere}
button{display:block;width:100%;margin:8px 0 0;padding:12px;border:0;border-radius:12px;background:#eee;color:#111;font:inherit;font-weight:600;cursor:pointer}
button:first-of-type{background:#111;color:#fff}`;

export async function openInApp({ url, title = "", allowLocalhost = false }) {
  const link = new URL(url, globalThis.location?.href);
  const isLocal = allowLocalhost && /^(localhost|127\.0\.0\.1)$/.test(link.hostname);
  if (link.protocol !== "https:" && !isLocal) throw new Error("Task links must use https");

  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>${STYLE}</style><div class="back"><div class="card" role="dialog" aria-modal="true" aria-labelledby="t"><h2 id="t">Open in your AI app</h2><p></p></div></div>`;
  root.querySelector("p").textContent = link.host + link.pathname;

  const previous = document.activeElement;
  const close = () => {
    document.removeEventListener("keydown", onKey);
    host.remove();
    previous?.focus?.();
  };
  const onKey = (event) => {
    if (event.key === "Escape") close();
  };
  const add = (label, run) => {
    const button = document.createElement("button");
    button.textContent = label;
    button.onclick = () => run(button);
    root.querySelector(".card").append(button);
  };

  if (navigator.share) {
    // A dismissed share sheet rejects. Leave ours open so the person can pick another way.
    add("Share to an app", () => navigator.share({ title, url: link.href }).then(close, () => {}));
  }
  add("Copy link", async (button) => {
    await navigator.clipboard.writeText(link.href);
    button.textContent = "Copied";
  });
  add("Continue on this website", () => {
    close();
    globalThis.location.assign(link.href);
  });
  add("Cancel", close);

  document.addEventListener("keydown", onKey);
  document.body.append(host);
  root.querySelector("button").focus();
  return { close };
}

globalThis.document?.addEventListener("click", (event) => {
  const link = event.target.closest?.('a[rel~="universaltrigger"]');
  if (!link) return;
  event.preventDefault();
  openInApp({ url: link.href, title: link.title }).catch(() => globalThis.location.assign(link.href));
});
