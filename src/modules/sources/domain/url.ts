/** Parametri che identificano la campagna di provenienza, non la pagina: vanno tolti. */
const TRACKING_PARAM = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|_gl)$/i;

/**
 * Forma canonica di un URL, così che lo stesso indirizzo scritto in modi diversi
 * (frammento, parametri di tracciamento, slash finale, ordine dei parametri) sia una sola pagina.
 * Restituisce `null` per URL non validi o non http(s) (mailto:, tel:, javascript:, …).
 */
export function normalizeUrl(input: string, base?: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  url.hash = "";
  url.username = "";
  url.password = "";
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  return url.toString();
}

/** Il sito a cui appartiene un URL: l'host senza `www.`, così `www.x.it` e `x.it` coincidono. */
export function siteKey(url: string): string {
  return new URL(url).hostname.replace(/^www\./, "");
}

export function isSameSite(url: string, rootUrl: string): boolean {
  return siteKey(url) === siteKey(rootUrl);
}
